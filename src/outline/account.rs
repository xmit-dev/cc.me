// Passkeys identify contributors across devices. The account store has no
// document identifiers and a session grants no access to any outline.
use super::*;
use axum::{extract::rejection::JsonRejection, http::HeaderMap, routing::post};
use cc_me::storage::{Record, Write, unix_millis};
use ed25519_dalek::{Signer, SigningKey};
use ring::{
    digest,
    rand::{SecureRandom, SystemRandom},
};
use std::sync::Arc;
use tokio::sync::OnceCell;
use webauthn_rs::prelude::*;

const CHALLENGE_SECONDS: u64 = 180;
const SESSION_SECONDS: u64 = 7 * 24 * 3600;

#[derive(Clone)]
struct Accounts {
    db: Store,
    origin: Url,
    auth: Webauthn,
    issuer: Arc<OnceCell<SigningKey>>,
}

pub(super) fn routes<S: Clone + Send + Sync + 'static>(db: Store) -> Router<S> {
    let origin = Url::parse(
        &std::env::var("OUTLINE_PASSKEY_ORIGIN").unwrap_or_else(|_| "https://cc.me".into()),
    )
    .expect("valid Outliner passkey origin");
    let id = origin.domain().expect("passkey origin needs a domain");
    assert!(origin.scheme() == "https" || (id == "localhost" && origin.scheme() == "http"));
    let auth = WebauthnBuilder::new(id, &origin)
        .expect("valid Outliner RP")
        .rp_name("cc.me Outliner")
        .build()
        .expect("initialize Outliner passkeys");
    Router::new()
        .route("/outline/account", post(account))
        .layer(DefaultBodyLimit::max(96 * 1024))
        .with_state(Accounts {
            db,
            origin,
            auth,
            issuer: Arc::default(),
        })
}

// All gateways use one issuer, independent of any outline's signing key.
// The first successful create wins even if gateways start simultaneously.
async fn load_issuer(db: &Store) -> AppResult<SigningKey> {
    const KEY: &str = "outline-issuer:v1";
    loop {
        if let Some(record) = db.get(KEY).await? {
            return Ok(SigningKey::from_bytes(&record.decode()?));
        }
        let mut seed = [0; 32];
        SystemRandom::new()
            .fill(&mut seed)
            .map_err(crate::internal)?;
        if db.commit(vec![Write::put(KEY, None, &seed, None)?]).await? {
            return Ok(SigningKey::from_bytes(&seed));
        }
    }
}

#[derive(Deserialize)]
struct AccountRequest {
    key: String,
    #[serde(flatten)]
    command: Command,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Command {
    State,
    Register {
        #[serde(default)]
        name: String,
    },
    Registered {
        credential: RegisterPublicKeyCredential,
    },
    Login,
    Authenticated {
        credential: PublicKeyCredential,
    },
    Rename {
        name: String,
    },
    Logout,
}

#[derive(Serialize, Deserialize)]
struct Account {
    name: String,
    #[serde(default = "first_revision")]
    revision: u32,
    passkey: Passkey,
}

fn first_revision() -> u32 {
    1
}

// The browser uses JSON.stringify on the same tuple. Only the authenticated
// account supplies the ID, display name and revision.
fn certificate(issuer: &SigningKey, id: Uuid, name: &str, revision: u32, key: &str) -> Value {
    let message =
        serde_json::to_vec(&("cc.me/outline/account/v1", id, name, revision, key)).unwrap();
    let signature = URL_SAFE_NO_PAD.encode(issuer.sign(&message).to_bytes());
    json!({"account":{"id":id,"name":name,"revision":revision,"key":key,"signature":signature}})
}

#[derive(Serialize, Deserialize)]
enum Session {
    Register {
        id: Uuid,
        name: String,
        state: PasskeyRegistration,
    },
    Login(DiscoverableAuthentication),
    SignedIn(Uuid),
}

fn display_name(name: &str) -> AppResult<String> {
    let name = name.trim();
    if name.chars().count() > 40 || name.chars().any(char::is_control) {
        return Err(AppError::new(
            StatusCode::BAD_REQUEST,
            "Use a single line of up to 40 characters.",
        ));
    }
    Ok(name.to_owned())
}

fn invalid_passkey() -> AppError {
    AppError::new(
        StatusCode::BAD_REQUEST,
        "Passkey verification failed. Start again.",
    )
}

fn digest_id(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(digest::digest(&digest::SHA256, bytes))
}

async fn session(db: &Store, headers: &HeaderMap) -> AppResult<Option<(String, Record)>> {
    let token = headers
        .get(header::COOKIE)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| {
            s.split(';')
                .find_map(|s| s.trim().strip_prefix("cc_outline="))
        });
    let Some(token) = token else { return Ok(None) };
    let key = key("outline-session", &digest_id(token.as_bytes()));
    Ok(db
        .get(&key)
        .await?
        .filter(|r| r.expires.is_some_and(|until| until > unix_millis() as f64))
        .map(|r| (key, r)))
}

// Consume the challenge and issue a fresh token atomically with the account
// change. Only hashes of session tokens are stored in Flower.
fn new_session(writes: &mut Vec<Write>, session: Session) -> AppResult<(String, u64)> {
    let mut bytes = [0; 32];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(crate::internal)?;
    let token = URL_SAFE_NO_PAD.encode(bytes);
    let key = key("outline-session", &digest_id(token.as_bytes()));
    let age = match session {
        Session::SignedIn(_) => SESSION_SECONDS,
        _ => CHALLENGE_SECONDS,
    };
    let expires = Some((unix_millis() + 1000 * age) as f64);
    writes.push(Write::put(&key, None, &session, expires)?);
    Ok((token, age))
}

async fn account(
    State(Accounts {
        db,
        origin,
        auth,
        issuer,
    }): State<Accounts>,
    headers: HeaderMap,
    request: Result<Json<AccountRequest>, JsonRejection>,
) -> AppResult<Response> {
    if !crate::room::same_origin(&headers)
        || headers.get(header::ORIGIN).and_then(|v| v.to_str().ok())
            != Some(&origin.origin().ascii_serialization())
    {
        return Err(AppError::new(
            StatusCode::FORBIDDEN,
            "Invalid account origin.",
        ));
    }
    let Json(AccountRequest {
        key: browser_key,
        command: cmd,
    }) = request.map_err(|e| AppError::new(e.status(), "Invalid account request."))?;
    if decode_public_key(&browser_key)?.is_weak() {
        return Err(AppError::new(
            StatusCode::BAD_REQUEST,
            "Invalid browser key.",
        ));
    }
    let issuer = issuer.get_or_try_init(|| load_issuer(&db)).await?;
    let profile = |id, account: &Account| {
        certificate(issuer, id, &account.name, account.revision, &browser_key)
    };
    let prior = session(&db, &headers).await?;
    let current = prior
        .as_ref()
        .map(|(_, r)| r.decode::<Session>())
        .transpose()?;
    let mut writes = Vec::new();
    let mut cookie = None;
    let mut result = match (cmd, current) {
        (cmd @ (Command::State | Command::Rename { .. }), Some(Session::SignedIn(id))) => {
            let key = format!("outline-account:{id}");
            let record = db.get(&key).await?.ok_or_else(invalid_passkey)?;
            let mut account: Account = record.decode()?;
            if let Command::Rename { name } = cmd {
                account.name = display_name(&name)?;
                account.revision = account
                    .revision
                    .checked_add(1)
                    .ok_or_else(|| crate::internal("account revision exhausted"))?;
                writes.push(Write::put(&key, Some(&record), &account, None)?);
                let (key, session) = prior.as_ref().unwrap();
                writes.push(Write::put(
                    key,
                    Some(session),
                    &session.data,
                    session.expires,
                )?);
            }
            profile(id, &account)
        }
        (Command::State, _) => json!({"account": null}),
        (Command::Logout, _) => {
            cookie = Some((String::new(), 0));
            json!({"account": null})
        }
        (Command::Rename { .. }, _) => {
            return Err(AppError::new(StatusCode::UNAUTHORIZED, "Sign in again."));
        }
        (_, Some(Session::SignedIn(_))) => {
            return Err(AppError::new(StatusCode::CONFLICT, "Already signed in."));
        }
        (Command::Register { name }, _) => {
            let name = display_name(&name)?;
            let id = Uuid::new_v4();
            let label = format!("Outliner {}", &id.to_string()[..8]);
            let display = if name.is_empty() { &label } else { &name };
            let (options, state) = auth
                .start_passkey_registration(id, &label, display, None)
                .map_err(|_| invalid_passkey())?;
            // The default passkey policy also allows non-discoverable keys.
            // There is no username prompt to locate such a credential here.
            let mut options = json!(options.public_key);
            options["authenticatorSelection"]["residentKey"] = json!("required");
            options["authenticatorSelection"]["requireResidentKey"] = json!(true);
            cookie = Some(new_session(
                &mut writes,
                Session::Register { id, name, state },
            )?);
            json!({"options": options})
        }
        (Command::Login, _) => {
            let (options, state) = auth
                .start_discoverable_authentication()
                .map_err(|_| invalid_passkey())?;
            cookie = Some(new_session(&mut writes, Session::Login(state))?);
            json!({"options": options.public_key})
        }
        (Command::Registered { credential }, Some(Session::Register { id, name, state })) => {
            if credential.extensions.cred_props.as_ref().and_then(|p| p.rk) == Some(false) {
                return Err(invalid_passkey());
            }
            let passkey = auth
                .finish_passkey_registration(&credential, &state)
                .map_err(|_| invalid_passkey())?;
            let unique = key("outline-credential", &digest_id(passkey.cred_id().as_ref()));
            writes.push(Write::put(&unique, None, &id, None)?);
            let account = Account {
                name,
                revision: first_revision(),
                passkey,
            };
            writes.push(Write::put(
                &format!("outline-account:{id}"),
                None,
                &account,
                None,
            )?);
            cookie = Some(new_session(&mut writes, Session::SignedIn(id))?);
            profile(id, &account)
        }
        (Command::Authenticated { credential }, Some(Session::Login(state))) => {
            let (id, _) = auth
                .identify_discoverable_authentication(&credential)
                .map_err(|_| invalid_passkey())?;
            let key = format!("outline-account:{id}");
            let record = db.get(&key).await?.ok_or_else(invalid_passkey)?;
            let mut account: Account = record.decode()?;
            let result = auth
                .finish_discoverable_authentication(
                    &credential,
                    state,
                    &[(&account.passkey).into()],
                )
                .map_err(|_| invalid_passkey())?;
            account.passkey.update_credential(&result);
            writes.push(Write::put(&key, Some(&record), &account, None)?);
            cookie = Some(new_session(&mut writes, Session::SignedIn(id))?);
            profile(id, &account)
        }
        _ => return Err(invalid_passkey()),
    };

    result["issuer"] = json!(URL_SAFE_NO_PAD.encode(issuer.verifying_key().as_bytes()));
    let mut response = ([(header::CACHE_CONTROL, "no-store")], Json(result)).into_response();
    if let Some((token, age)) = cookie {
        if let Some((key, record)) = prior {
            writes.push(Write::delete(&key, &record));
        }
        let secure = if origin.scheme() == "https" {
            "; Secure"
        } else {
            ""
        };
        let cookie = format!(
            "cc_outline={token}; Path=/outline/account; Max-Age={age}; HttpOnly; SameSite=Strict{secure}"
        );
        response
            .headers_mut()
            .insert(header::SET_COOKIE, cookie.parse().unwrap());
    }
    if !writes.is_empty() && !db.commit(writes).await? {
        return Err(AppError::new(
            StatusCode::CONFLICT,
            "Account changed. Start again.",
        ));
    }
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, http::Request};
    use tower::ServiceExt;

    #[test]
    fn optional_display_names_are_trimmed_and_bounded() {
        assert_eq!(display_name("  ").unwrap(), "");
        let name = "🦊".repeat(40);
        assert_eq!(display_name(&format!("  {name}  ")).unwrap(), name);
        assert!(display_name(&format!("{name}!")).is_err());
        assert!(display_name("Ada\nGrace").is_err());
    }

    #[test]
    fn certificates_verify_with_the_browser_message_format() {
        let issuer = SigningKey::from_bytes(&[1; 32]);
        let key = URL_SAFE_NO_PAD.encode(SigningKey::from_bytes(&[2; 32]).verifying_key());
        let id = Uuid::new_v4();
        let profile = certificate(&issuer, id, "Ada \"🦊\"", 3, &key);
        let bytes = URL_SAFE_NO_PAD
            .decode(profile["account"]["signature"].as_str().unwrap())
            .unwrap();
        let signature = Signature::from_slice(&bytes).unwrap();
        let message = format!(r#"["cc.me/outline/account/v1","{id}","Ada \"🦊\"",3,"{key}"]"#);
        issuer
            .verifying_key()
            .verify_strict(message.as_bytes(), &signature)
            .unwrap();
        let changed = message.replace("Ada", "Grace");
        assert!(
            issuer
                .verifying_key()
                .verify_strict(changed.as_bytes(), &signature)
                .is_err()
        );
    }

    fn post(body: Value) -> Request<Body> {
        let origin =
            std::env::var("OUTLINE_PASSKEY_ORIGIN").unwrap_or_else(|_| "https://cc.me".into());
        let url = Url::parse(&origin).unwrap();
        Request::post("/outline/account")
            .header(header::HOST, url.authority())
            .header(header::ORIGIN, url.origin().ascii_serialization())
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
            .unwrap()
    }

    #[tokio::test]
    async fn reject_invalid_origin_or_key_before_storage() {
        let db = Store::new("http://127.0.0.1:0", "unused".into(), None).unwrap();
        let app = routes::<()>(db);
        let mut req = post(json!({"op":"state"}));
        req.headers_mut()
            .insert(header::HOST, HeaderValue::from_static("unrelated.invalid"));
        assert_eq!(
            app.clone().oneshot(req).await.unwrap().status(),
            StatusCode::FORBIDDEN
        );
        let weak = post(json!({"op":"state","key":URL_SAFE_NO_PAD.encode([0; 32])}));
        assert_eq!(
            app.oneshot(weak).await.unwrap().status(),
            StatusCode::BAD_REQUEST
        );
    }

    #[tokio::test]
    async fn flower_gateways_share_one_issuer_and_guests_cannot_rename() {
        use http_body_util::BodyExt;
        let Ok(endpoint) = std::env::var("FLOWER_TEST_ENDPOINT") else {
            return;
        };
        let database =
            std::env::var("FLOWER_TEST_DATABASE").unwrap_or_else(|_| "cc-me-test".into());
        let db = Store::new(
            &endpoint,
            database,
            std::env::var("FLOWER_CC_ME_TOKEN").ok(),
        )
        .unwrap();
        let key = URL_SAFE_NO_PAD.encode(SigningKey::from_bytes(&[2; 32]).verifying_key());
        let state = || async {
            let req = post(json!({"op":"state","key":key}));
            let response = routes::<()>(db.clone()).oneshot(req).await.unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            assert!(!response.headers().contains_key(header::SET_COOKIE));
            assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
            let body = response.into_body().collect().await.unwrap().to_bytes();
            serde_json::from_slice::<Value>(&body).unwrap()
        };
        let (a, b) = tokio::join!(state(), state());
        assert_eq!(a, b);
        let issuer = load_issuer(&db).await.unwrap();
        assert_eq!(
            a,
            json!({"account":null,"issuer":URL_SAFE_NO_PAD.encode(issuer.verifying_key())})
        );
        let rename = post(json!({"op":"rename","name":"Ada","key":key}));
        assert_eq!(
            routes::<()>(db).oneshot(rename).await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
    }
}
