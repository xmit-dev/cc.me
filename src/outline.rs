//! Clients merge Loro state. The gateway verifies signed changes and Flower
//! stores the latest sealed snapshot and counts successful writes atomically.
mod account;
mod assets;
mod presence;

use super::{AppError, AppResult, decode_public_key, wait_for_change};
use std::time::Duration;

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, Query, State},
    http::{HeaderValue, StatusCode, header},
    middleware,
    response::{IntoResponse, Response},
    routing::get,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use cc_me::storage::{Store, key};
use ed25519_dalek::Signature;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::time::Instant;
use uuid::Uuid;

const MAX_DATA: usize = 1024 * 1024;
const POLL: Duration = Duration::from_secs(20);

pub(super) fn routes<S: Clone + Send + Sync + 'static>(db: Store) -> Router<S> {
    Router::new()
        .route("/outline/data/{id}", get(read).put(save))
        .layer(DefaultBodyLimit::max(MAX_DATA + 1024))
        .layer(middleware::map_response(
            |mut response: Response| async move {
                response
                    .headers_mut()
                    .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
                response
            },
        ))
        .route("/outline/activity", get(activity))
        .merge(account::routes(db.clone()))
        .with_state(db.clone())
        .merge(presence::routes(db))
        .merge(assets::routes())
}

// Only site-wide counts and time boundaries belong in this public response.
#[derive(Deserialize, Serialize)]
struct Counts {
    start_unix: u64,
    active_outlines: u64,
    new_outlines: u64,
    outline_updates: u64,
}

#[derive(Deserialize, Serialize)]
struct Activity {
    hours: Vec<Counts>,
    days: Vec<Counts>,
}

async fn activity(State(db): State<Store>) -> AppResult<impl IntoResponse> {
    let window: Activity = db.query("outline_activity", &json!({})).await?;
    Ok((
        [(header::CACHE_CONTROL, "public, max-age=60")],
        Json(window),
    ))
}

#[derive(Deserialize)]
struct Poll {
    since: Option<Uuid>,
}

async fn read(
    State(db): State<Store>,
    Path(id): Path<String>,
    Query(poll): Query<Poll>,
) -> AppResult<Response> {
    decode_public_key(&id)?;
    let key = key("outline", &id);
    if let Some(version) = poll.since
        && !wait_for_change(&db, &key, Some(version.to_string()), Instant::now() + POLL).await?
    {
        return Ok(StatusCode::NO_CONTENT.into_response());
    }
    let Some(record) = db.get(&key).await? else {
        return Err(AppError::new(StatusCode::NOT_FOUND, "outline not found"));
    };
    Ok(Json(json!({ "version": record.version, "data": record.data })).into_response())
}

#[derive(Deserialize)]
struct Update {
    version: String,
    data: String,
    #[serde(default)]
    signature: String,
}

impl Update {
    fn verify(&self, id: &str) -> AppResult<()> {
        let public = decode_public_key(id)?;
        if self.data.len() > MAX_DATA {
            return Err(AppError::new(
                StatusCode::PAYLOAD_TOO_LARGE,
                "outline is too large",
            ));
        }
        if !self.version.is_empty() && Uuid::parse_str(&self.version).is_err() {
            return Err(AppError::new(StatusCode::BAD_REQUEST, "invalid version"));
        }
        if self.data.is_empty() || URL_SAFE_NO_PAD.decode(&self.data).is_err() {
            return Err(AppError::new(
                StatusCode::BAD_REQUEST,
                "invalid outline data",
            ));
        }
        let forbidden = || AppError::new(StatusCode::FORBIDDEN, "invalid outline signature");
        let bytes = URL_SAFE_NO_PAD
            .decode(&self.signature)
            .map_err(|_| forbidden())?;
        let signature = Signature::from_slice(&bytes).map_err(|_| forbidden())?;
        let message = format!("cc.me/outline/v1\n{id}\n{}\n{}", self.version, self.data);
        public
            .verify_strict(message.as_bytes(), &signature)
            .map_err(|_| forbidden())
    }
}

async fn save(
    State(db): State<Store>,
    Path(id): Path<String>,
    Json(update): Json<Update>,
) -> AppResult<Json<Value>> {
    update.verify(&id)?;
    // An empty version is create-only. On conflict the client imports the
    // winning snapshot before signing its merged state against that version.
    let expected = (!update.version.is_empty()).then_some(update.version.as_str());
    let version = Uuid::new_v4();
    let saved: bool = db
        .mutate(
            "outline_save",
            &json!({
                "id": id, "expected": expected, "version": version, "data": update.data
            }),
        )
        .await?;
    if !saved {
        return Err(AppError::new(StatusCode::CONFLICT, "outline changed"));
    }
    Ok(Json(json!({ "version": version })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, http::Request};
    use crypto_box::aead::rand_core::{OsRng, TryRngCore};
    use ed25519_dalek::{Signer, SigningKey};
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    fn signed(key: &SigningKey, id: &str, version: &str, data: &str) -> Value {
        let message = format!("cc.me/outline/v1\n{id}\n{version}\n{data}");
        let signature = URL_SAFE_NO_PAD.encode(key.sign(message.as_bytes()).to_bytes());
        json!({ "version": version, "data": data, "signature": signature })
    }

    #[test]
    fn signatures_bind_the_editor_version_and_snapshot() {
        let editor = SigningKey::from_bytes(&[1; 32]);
        let id = URL_SAFE_NO_PAD.encode(editor.verifying_key().as_bytes());
        let body = signed(&editor, &id, "", "YWJj");
        let verify = |value| serde_json::from_value::<Update>(value).unwrap().verify(&id);
        verify(body.clone()).unwrap();

        // Using the public key in the read link as a signing seed cannot grant write access.
        let reader = SigningKey::from_bytes(editor.verifying_key().as_bytes());
        let forged = signed(&reader, &id, "", "YWJj");
        assert_eq!(verify(forged).unwrap_err().status, StatusCode::FORBIDDEN);
        for (field, value) in [
            ("version", Uuid::new_v4().to_string()),
            ("data", "YWJk".into()),
            ("signature", String::new()),
        ] {
            let mut changed = body.clone();
            changed[field] = json!(value);
            assert_eq!(verify(changed).unwrap_err().status, StatusCode::FORBIDDEN);
        }
    }

    #[tokio::test]
    async fn malformed_outlines_are_rejected_before_storage() {
        let db = Store::new("http://127.0.0.1:0", "unused".into(), None).unwrap();
        let app = routes::<()>(db).layer(DefaultBodyLimit::max(crate::SECRET_MAX_REQUEST_BYTES));
        let id =
            URL_SAFE_NO_PAD.encode(SigningKey::from_bytes(&[1; 32]).verifying_key().as_bytes());
        for (data, status) in [
            ("bad==".to_owned(), StatusCode::BAD_REQUEST),
            ("a".repeat(MAX_DATA), StatusCode::FORBIDDEN),
            ("a".repeat(MAX_DATA + 4), StatusCode::PAYLOAD_TOO_LARGE),
        ] {
            let request = Request::put(format!("/outline/data/{id}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(json!({"data":data,"version":""}).to_string()))
                .unwrap();
            let response = app.clone().oneshot(request).await.unwrap();
            assert_eq!(response.status(), status);
            assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        }
    }

    #[tokio::test]
    async fn flower_serializes_competing_saves_and_notifies_readers() {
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
        let app = routes::<()>(db);
        let mut seed = [0; 32];
        OsRng.try_fill_bytes(&mut seed).unwrap();
        let editor = SigningKey::from_bytes(&seed);
        let id = URL_SAFE_NO_PAD.encode(editor.verifying_key().as_bytes());
        let path = format!("/outline/data/{id}");
        let get = || {
            app.clone()
                .oneshot(Request::get(&path).body(Body::empty()).unwrap())
        };
        let put = |version, data| {
            let request = Request::put(&path)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(signed(&editor, &id, version, data).to_string()))
                .unwrap();
            app.clone().oneshot(request)
        };
        async fn json(response: Response) -> Value {
            assert_eq!(response.status(), StatusCode::OK);
            let bytes = response.into_body().collect().await.unwrap().to_bytes();
            serde_json::from_slice(&bytes).unwrap()
        }
        let activity = || {
            app.clone().oneshot(
                Request::get("/outline/activity")
                    .body(Body::empty())
                    .unwrap(),
            )
        };
        let before = json(activity().await.unwrap()).await;
        assert_eq!(get().await.unwrap().status(), StatusCode::NOT_FOUND);
        let created = json(put("", "YWJj").await.unwrap()).await;
        let version = created["version"].as_str().unwrap();
        assert_eq!(
            put("", "YWJj").await.unwrap().status(),
            StatusCode::CONFLICT
        );
        let poll = Request::get(format!("{path}?since={version}"))
            .body(Body::empty())
            .unwrap();
        let (read, a, b) = tokio::join!(
            app.clone().oneshot(poll),
            put(version, "YWJk"),
            put(version, "YWJl")
        );
        let (a, b) = (a.unwrap(), b.unwrap());
        let (winner, other, data) = if a.status().is_success() {
            (a, b, "YWJk")
        } else {
            (b, a, "YWJl")
        };
        assert_eq!(other.status(), StatusCode::CONFLICT);
        let new = json(winner).await;
        assert_ne!(new["version"], version);
        let expected = json!({ "version": new["version"], "data": data });
        assert_eq!(json(read.unwrap()).await, expected);
        assert_eq!(json(get().await.unwrap()).await, expected);
        let after = json(activity().await.unwrap()).await;
        assert!(!after.to_string().contains(&id));
        for (window, len, step) in [("hours", 48, 3600), ("days", 30, 86400)] {
            let rows = after[window].as_array().unwrap();
            assert_eq!(rows.len(), len);
            for pair in rows.windows(2) {
                assert_eq!(
                    pair[1]["start_unix"].as_u64().unwrap()
                        - pair[0]["start_unix"].as_u64().unwrap(),
                    step
                );
            }
            let last = rows.last().unwrap();
            let baseline = before[window].as_array().unwrap().last().unwrap();
            if baseline["start_unix"] == last["start_unix"] {
                // One creation, one successful update and two rejected writes.
                for metric in ["active_outlines", "new_outlines", "outline_updates"] {
                    assert_eq!(last[metric], baseline[metric].as_u64().unwrap() + 1);
                }
            }
        }
    }
}
