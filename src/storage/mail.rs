use flower_client::FlowerError;
use serde::{Deserialize, Serialize};

use super::{RETRIES, Store, Write, contention, key, unix_seconds};

#[derive(Default, Deserialize, Serialize)]
pub struct EmailAccount {
    pub aliases: Vec<String>,
    pub links: Vec<String>,
}

#[derive(Deserialize, Serialize)]
pub struct EmailAlias {
    pub email: String,
    pub last_received_at_unix: Option<i64>,
    pub expires_at_unix: Option<i64>,
}

#[derive(Deserialize, Serialize)]
pub struct MagicLink {
    pub id: String,
    pub email: String,
    pub created_at_unix: i64,
    pub last_used_at_unix: Option<i64>,
    pub expires_at_unix: i64,
    pub revoked_at_unix: Option<i64>,
}

impl Store {
    pub async fn create_magic_link(
        &self,
        hash: &str,
        link: &MagicLink,
    ) -> Result<bool, FlowerError> {
        let account_key = key("email-account", &link.email);
        let link_key = key("email-link", hash);
        let id_key = key("email-link-id", &link.id);
        for _ in 0..RETRIES {
            let records = self
                .read(&[account_key.clone(), link_key.clone(), id_key.clone()])
                .await?;
            let [account, existing, id] = records.as_slice() else {
                return Err(contention());
            };
            if existing.is_some() || id.is_some() {
                return Ok(false);
            }
            let mut data: EmailAccount = super::decode(account.as_ref())?.unwrap_or_default();
            data.links.push(hash.to_owned());
            if self
                .commit(vec![
                    Write::put(&account_key, account.as_ref(), &data, None)?,
                    Write::put(&link_key, None, link, None)?,
                    Write::put(&id_key, None, &hash, None)?,
                ])
                .await?
            {
                return Ok(true);
            }
        }
        Err(contention())
    }

    pub async fn authenticate_email(&self, hash: &str) -> Result<Option<String>, FlowerError> {
        let key = key("email-link", hash);
        for _ in 0..RETRIES {
            let Some(record) = self.get(&key).await? else {
                return Ok(None);
            };
            let mut link: MagicLink = record.decode()?;
            let now = unix_seconds() as i64;
            if link.revoked_at_unix.is_some() || link.expires_at_unix <= now {
                return Ok(None);
            }
            link.last_used_at_unix = Some(now);
            if self
                .commit(vec![Write::put(&key, Some(&record), &link, None)?])
                .await?
            {
                return Ok(Some(link.email));
            }
        }
        Err(contention())
    }

    pub async fn revoke_magic_link(
        &self,
        id: &str,
        email: &str,
    ) -> Result<Option<(String, MagicLink)>, FlowerError> {
        let Some(record) = self.get(&key("email-link-id", id)).await? else {
            return Ok(None);
        };
        let hash: String = record.decode()?;
        let key = key("email-link", &hash);
        for _ in 0..RETRIES {
            let Some(record) = self.get(&key).await? else {
                return Ok(None);
            };
            let mut link: MagicLink = record.decode()?;
            if link.email != email {
                return Ok(None);
            }
            if link.revoked_at_unix.is_some() {
                return Ok(Some((hash, link)));
            }
            link.revoked_at_unix = Some(unix_seconds() as i64);
            if self
                .commit(vec![Write::put(&key, Some(&record), &link, None)?])
                .await?
            {
                return Ok(Some((hash, link)));
            }
        }
        Err(contention())
    }

    pub async fn email_account(&self, email: &str) -> Result<EmailAccount, FlowerError> {
        Ok(
            super::decode(self.get(&key("email-account", email)).await?.as_ref())?
                .unwrap_or_default(),
        )
    }

    pub async fn add_email_alias(
        &self,
        alias: &str,
        value: &EmailAlias,
    ) -> Result<bool, FlowerError> {
        let account_key = key("email-account", &value.email);
        let alias_key = key("email-alias", alias);
        for _ in 0..RETRIES {
            let records = self.read(&[account_key.clone(), alias_key.clone()]).await?;
            let [account, current] = records.as_slice() else {
                return Err(contention());
            };
            if current.is_some() {
                return Ok(false);
            }
            let mut data: EmailAccount = super::decode(account.as_ref())?.unwrap_or_default();
            data.aliases.push(alias.to_owned());
            if self
                .commit(vec![
                    Write::put(&account_key, account.as_ref(), &data, None)?,
                    Write::put(&alias_key, None, value, None)?,
                ])
                .await?
            {
                return Ok(true);
            }
        }
        Err(contention())
    }

    pub async fn delete_email_alias(&self, alias: &str, email: &str) -> Result<bool, FlowerError> {
        let account_key = key("email-account", email);
        let alias_key = key("email-alias", alias);
        for _ in 0..RETRIES {
            let records = self.read(&[account_key.clone(), alias_key.clone()]).await?;
            let [account, Some(current)] = records.as_slice() else {
                return Ok(false);
            };
            if current.decode::<EmailAlias>()?.email != email {
                return Ok(false);
            }
            let mut data: EmailAccount = super::decode(account.as_ref())?.unwrap_or_default();
            data.aliases.retain(|name| name != alias);
            if self
                .commit(vec![
                    Write::put(&account_key, account.as_ref(), &data, None)?,
                    Write::delete(&alias_key, current),
                ])
                .await?
            {
                return Ok(true);
            }
        }
        Err(contention())
    }

    pub async fn edit_email_alias(
        &self,
        alias: &str,
        update: impl Fn(&mut EmailAlias) -> bool,
    ) -> Result<Option<EmailAlias>, FlowerError> {
        let key = key("email-alias", alias);
        for _ in 0..RETRIES {
            let Some(record) = self.get(&key).await? else {
                return Ok(None);
            };
            let mut value = record.decode()?;
            if !update(&mut value) {
                return Ok(None);
            }
            if self
                .commit(vec![Write::put(&key, Some(&record), &value, None)?])
                .await?
            {
                return Ok(Some(value));
            }
        }
        Err(contention())
    }
}
