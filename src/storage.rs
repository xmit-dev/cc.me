use std::{env, time::Duration};

use flower_client::watch::{ValueWatch, WatchOptions};
use flower_client::{Credentials, FlowerClient, FlowerError, MutationOptions, RequestOptions};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use uuid::Uuid;

const MODULE: &str = "storage";
pub const RETRIES: usize = 24;

#[derive(Clone)]
pub struct Store {
    client: FlowerClient,
    database: String,
}

#[derive(Deserialize, Serialize)]
pub struct Record {
    pub version: String,
    pub data: Value,
    pub expires: Option<f64>,
}

#[derive(Serialize)]
pub struct Write {
    key: String,
    expected: Option<String>,
    value: Option<Record>,
}

impl Store {
    pub fn from_env() -> Result<Self, FlowerError> {
        let endpoint =
            env::var("FLOWER_ENDPOINT").unwrap_or_else(|_| "http://127.0.0.1:18420".to_owned());
        let database = env::var("FLOWER_DATABASE").unwrap_or_else(|_| "cc-me".to_owned());
        let token = env::var("FLOWER_CC_ME_TOKEN").ok();
        Self::new(&endpoint, database, token)
    }

    pub fn new(
        endpoint: &str,
        database: String,
        token: Option<String>,
    ) -> Result<Self, FlowerError> {
        let mut builder = FlowerClient::builder(endpoint).timeout(Duration::from_secs(8));
        if let Some(token) = token {
            builder = builder.credentials(Credentials::Token(token));
        }
        Ok(Self {
            client: builder.build()?,
            database,
        })
    }

    pub async fn read(&self, keys: &[String]) -> Result<Vec<Option<Record>>, FlowerError> {
        if keys.is_empty() {
            return Ok(Vec::new());
        }
        let result = self
            .client
            .query(
                &self.database,
                MODULE,
                "read",
                &json!({ "keys": keys }),
                &RequestOptions::retrying(),
            )
            .await?;
        Ok(result.value)
    }

    pub async fn get(&self, key: &str) -> Result<Option<Record>, FlowerError> {
        Ok(self
            .read(&[key.to_owned()])
            .await?
            .into_iter()
            .next()
            .flatten())
    }

    pub async fn commit(&self, writes: Vec<Write>) -> Result<bool, FlowerError> {
        if writes.is_empty() {
            return Ok(true);
        }
        let result = self
            .client
            .mutate(
                &self.database,
                MODULE,
                "commit",
                &json!({ "writes": writes }),
                &MutationOptions::retrying(),
            )
            .await?;
        Ok(result.value)
    }

    pub async fn watch_version(
        &self,
        key: &str,
    ) -> Result<ValueWatch<Option<String>>, FlowerError> {
        self.watch("version", &json!({ "key": key })).await
    }

    pub async fn replace<T: Serialize>(
        &self,
        key: &str,
        data: &T,
        expires: Option<f64>,
    ) -> Result<(), FlowerError> {
        for _ in 0..RETRIES {
            let record = self.get(key).await?;
            if self
                .commit(vec![Write::put(key, record.as_ref(), data, expires)?])
                .await?
            {
                return Ok(());
            }
        }
        Err(contention())
    }
}

impl Record {
    pub fn decode<T: DeserializeOwned>(&self) -> Result<T, FlowerError> {
        serde_json::from_value(self.data.clone()).map_err(codec_error)
    }
}

impl Write {
    pub fn put<T: Serialize>(
        key: &str,
        prior: Option<&Record>,
        data: &T,
        expires: Option<f64>,
    ) -> Result<Self, FlowerError> {
        Ok(Self {
            key: key.to_owned(),
            expected: prior.map(|prior| prior.version.clone()),
            value: Some(Record {
                version: Uuid::new_v4().to_string(),
                data: serde_json::to_value(data).map_err(codec_error)?,
                expires,
            }),
        })
    }

    pub fn version(&self) -> Option<&str> {
        self.value.as_ref().map(|record| record.version.as_str())
    }

    pub fn delete_version(key: &str, version: &str) -> Self {
        Self {
            key: key.to_owned(),
            expected: Some(version.to_owned()),
            value: None,
        }
    }

    pub fn delete(key: &str, prior: &Record) -> Self {
        Self::delete_version(key, &prior.version)
    }
}

fn codec_error(error: serde_json::Error) -> FlowerError {
    FlowerError::Decode(error.to_string())
}

pub fn contention() -> FlowerError {
    FlowerError::RetryExhausted("record changed too often".to_owned())
}

mod mail;
pub use mail::{EmailAlias, MagicLink};

pub fn key(namespace: &str, id: &str) -> String {
    format!("{namespace}:{id}")
}

pub fn decode<T: DeserializeOwned>(record: Option<&Record>) -> Result<Option<T>, FlowerError> {
    record.map(Record::decode).transpose()
}

pub fn unix_seconds() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

pub fn unix_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[derive(Deserialize, Serialize)]
pub struct StatBucket {
    pub counts: std::collections::BTreeMap<String, usize>,
    pub inbox_bits: Vec<u8>,
}

impl Default for StatBucket {
    fn default() -> Self {
        Self {
            counts: Default::default(),
            inbox_bits: vec![0; 256],
        }
    }
}

pub fn stats_key(period: &str, bucket: u64) -> String {
    key("stats", &format!("{period}:{bucket}"))
}

impl Store {
    pub async fn add_stats(&self, increment: &StatBucket) -> Result<(), FlowerError> {
        let now = unix_seconds();
        let keys = [stats_key("h", now / 3600), stats_key("d", now / 86_400)];
        let expires = [
            ((now / 3600 + 48) * 3600) as f64 * 1000.0,
            ((now / 86_400 + 30) * 86_400) as f64 * 1000.0,
        ];
        for _ in 0..RETRIES {
            let records = self.read(&keys).await?;
            let mut writes = Vec::with_capacity(keys.len());
            for ((key, record), expiry) in keys.iter().zip(&records).zip(expires) {
                let mut value: StatBucket = decode(record.as_ref())?.unwrap_or_default();
                for (kind, count) in &increment.counts {
                    *value.counts.entry(kind.clone()).or_default() += count;
                }
                for (current, bits) in value.inbox_bits.iter_mut().zip(&increment.inbox_bits) {
                    *current |= bits;
                }
                writes.push(Write::put(key, record.as_ref(), &value, Some(expiry))?);
            }
            if self.commit(writes).await? {
                return Ok(());
            }
        }
        Err(contention())
    }

    pub async fn query<T: DeserializeOwned + 'static>(
        &self,
        name: &str,
        args: &Value,
    ) -> Result<T, FlowerError> {
        let result = self
            .client
            .query(
                &self.database,
                MODULE,
                name,
                args,
                &RequestOptions::retrying(),
            )
            .await?;
        Ok(result.value)
    }

    pub async fn mutate<T: DeserializeOwned + 'static>(
        &self,
        name: &str,
        args: &Value,
    ) -> Result<T, FlowerError> {
        let result = self
            .client
            .mutate(
                &self.database,
                MODULE,
                name,
                args,
                &MutationOptions::retrying(),
            )
            .await?;
        Ok(result.value)
    }

    pub async fn watch<T: DeserializeOwned + 'static>(
        &self,
        name: &str,
        args: &Value,
    ) -> Result<ValueWatch<T>, FlowerError> {
        self.client
            .watch(&self.database, MODULE, name, args, &WatchOptions::default())
            .await
    }
}
