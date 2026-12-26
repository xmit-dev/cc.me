//! Collaborative outlines. Browsers exchange end-to-end encrypted Loro updates
//! through Flower. The gateway sees a derived identifier, sealed text and the
//! editing token, whose digest Flower checks before it stores a change.
use super::{
    room::{KEEPALIVE, derived_id, encoded, message_owner, same_origin},
    script,
};

use std::{
    io::Write,
    sync::{Arc, OnceLock},
    time::Duration,
};

use axum::{
    Router,
    extract::{
        Path, Query, State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::{HeaderMap, StatusCode, header},
    response::{Html, IntoResponse, Response},
    routing::get,
};
use bytes::Bytes;
use cc_me::storage::Store;
use flate2::{Compression, write::GzEncoder};
use flower_client::FlowerError;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::{
    sync::Semaphore,
    time::{Instant, interval_at, timeout},
};
use tracing::warn;
use uuid::Uuid;

/// Largest sealed change or snapshot part, matching the storage module.
const CHUNK_MAX: usize = 512 * 1024;
const FRAME_MAX: usize = CHUNK_MAX + 1024;
const SEND_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Clone)]
struct OutlineService {
    db: Store,
    sockets: Arc<Semaphore>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
enum Outcome {
    Stored,
    Denied,
    Full,
    Stale,
}

#[derive(Deserialize)]
struct Snapshot {
    folded: u32,
    snapshot: Option<String>,
    parts: u32,
}

#[derive(Deserialize)]
struct Changes {
    changes: Vec<String>,
    next: u32,
    more: bool,
    reset: bool,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Incoming {
    Ping {
        request: Uuid,
    },
    Push {
        request: Uuid,
        token: String,
        data: String,
    },
    Stage {
        request: Uuid,
        token: String,
        fold: Uuid,
        part: u32,
        data: String,
    },
    Fold {
        request: Uuid,
        token: String,
        fold: Uuid,
        parts: u32,
        through: u32,
    },
}

/// Files published in `loro-crdt`, served unmodified.
struct Vendored {
    path: &'static str,
    body: &'static [u8],
    gzip: OnceLock<Bytes>,
}

macro_rules! loro {
    ($($path:literal),* $(,)?) => {
        [$(Vendored {
            path: $path,
            body: include_bytes!(concat!("../docs/loro/", $path)),
            gzip: OnceLock::new(),
        }),*]
    };
}

static LORO: [Vendored; 10] = loro![
    "LICENSE",
    "index.js",
    "loro_wasm.js",
    "loro_wasm_bg.wasm",
    "snippets/loro-wasm-49e3006aa8296eb1/inline0.js",
    "snippets/loro-wasm-49e3006aa8296eb1/inline1.js",
    "snippets/loro-wasm-49e3006aa8296eb1/inline2.js",
    "snippets/loro-wasm-49e3006aa8296eb1/inline3.js",
    "snippets/loro-wasm-49e3006aa8296eb1/inline4.js",
    "snippets/loro-wasm-49e3006aa8296eb1/inline5.js",
];

pub(super) fn routes<S: Clone + Send + Sync + 'static>(db: Store) -> Router<S> {
    Router::new()
        .route("/outlines", get(page))
        .route(
            "/outlines/outline.css",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/css; charset=utf-8")],
                    include_str!("../docs/outline.css"),
                )
            }),
        )
        .route(
            "/outlines/app.js",
            get(|| async { script(include_str!("../docs/outline.js")) }),
        )
        .route(
            "/outlines/keys.js",
            get(|| async { script(include_str!("../docs/outline-keys.js")) }),
        )
        .route(
            "/outlines/sync.js",
            get(|| async { script(include_str!("../docs/outline-sync.js")) }),
        )
        .route(
            "/outlines/model.js",
            get(|| async { script(include_str!("../docs/outline-model.js")) }),
        )
        .route(
            "/outlines/editor.js",
            get(|| async { script(include_str!("../docs/outline-editor.js")) }),
        )
        .route(
            "/outlines/markdown.js",
            get(|| async { script(include_str!("../docs/outline-markdown.js")) }),
        )
        .route(
            "/outlines/text.js",
            get(|| async { script(include_str!("../docs/outline-text.js")) }),
        )
        // The version in the path lets browsers keep these files for good.
        .route("/outlines/loro-1.21.3/{*path}", get(vendored))
        .route("/outlines/ws/{id}", get(connect))
        .with_state(OutlineService {
            db,
            sockets: Arc::new(Semaphore::new(512)),
        })
}

async fn page() -> impl IntoResponse {
    (
        [
            (header::REFERRER_POLICY, "no-referrer"),
            (
                header::CONTENT_SECURITY_POLICY,
                "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' data:; connect-src 'self' wss://cc.me; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
            ),
        ],
        Html(include_str!("../docs/outline.html")),
    )
}

async fn vendored(Path(path): Path<String>, headers: HeaderMap) -> Response {
    let Some(file) = LORO.iter().find(|file| file.path == path) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let kind = match path.rsplit('.').next() {
        Some("wasm") => "application/wasm",
        Some("js") => "text/javascript; charset=utf-8",
        _ => "text/plain; charset=utf-8",
    };
    let common = [
        (header::CONTENT_TYPE, kind),
        (header::CACHE_CONTROL, "public, max-age=31536000, immutable"),
        (header::VARY, "accept-encoding"),
    ];
    let gzip = headers
        .get_all(header::ACCEPT_ENCODING)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .any(|coding| coding.split(';').next().unwrap_or_default().trim() == "gzip");
    if !gzip {
        return (common, file.body).into_response();
    }
    let body = file.gzip.get_or_init(|| {
        let mut encoder = GzEncoder::new(Vec::new(), Compression::best());
        encoder
            .write_all(file.body)
            .and_then(|()| encoder.finish())
            .expect("writing to memory succeeds")
            .into()
    });
    (common, [(header::CONTENT_ENCODING, "gzip")], body.clone()).into_response()
}

#[derive(Deserialize)]
struct Resume {
    /// Number of the first change the browser has not seen.
    #[serde(default)]
    after: u32,
}

async fn connect(
    State(service): State<OutlineService>,
    Path(id): Path<String>,
    Query(resume): Query<Resume>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    if !derived_id(&id) {
        return StatusCode::NOT_FOUND.into_response();
    }
    if !same_origin(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Ok(permit) = service.sockets.try_acquire_owned() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    ws.max_message_size(FRAME_MAX)
        .max_frame_size(FRAME_MAX)
        .on_upgrade(move |socket| async move {
            let _permit = permit;
            if let Err(error) = outline_socket(socket, service.db, id, resume.after).await {
                warn!(%error, "outline connection closed");
            }
        })
}

async fn send(socket: &mut WebSocket, message: Message) -> bool {
    matches!(
        timeout(SEND_TIMEOUT, socket.send(message)).await,
        Ok(Ok(()))
    )
}

async fn send_json(socket: &mut WebSocket, value: Value) -> bool {
    send(socket, Message::Text(value.to_string().into())).await
}

/// Send everything stored after `cursor`. Returns false once the socket is done.
async fn catch_up(
    socket: &mut WebSocket,
    db: &Store,
    id: &str,
    cursor: &mut u32,
) -> Result<bool, FlowerError> {
    let mut restarts = 0;
    loop {
        let page: Changes = db
            .query("outline_changes", &json!({ "id": id, "after": *cursor }))
            .await?;
        if page.reset {
            // Another fold can replace the snapshot while it is being read.
            restarts += 1;
            if restarts > 3 || !send_snapshot(socket, db, id, cursor).await? {
                return Ok(false);
            }
            continue;
        }
        *cursor = page.next;
        if !page.changes.is_empty()
            && !send_json(
                socket,
                json!({ "changes": page.changes, "next": page.next }),
            )
            .await
        {
            return Ok(false);
        }
        if !page.more {
            return Ok(true);
        }
    }
}

async fn send_snapshot(
    socket: &mut WebSocket,
    db: &Store,
    id: &str,
    cursor: &mut u32,
) -> Result<bool, FlowerError> {
    let state: Option<Snapshot> = db.query("outline_state", &json!({ "id": id })).await?;
    let Some(Snapshot {
        folded,
        snapshot: Some(fold),
        parts,
    }) = state
    else {
        *cursor = 0;
        return Ok(true);
    };
    for part in 0..parts {
        let data: Option<String> = db
            .query("outline_part", &json!({ "fold": fold, "part": part }))
            .await?;
        let Some(data) = data else {
            return Ok(false);
        };
        let frame = json!({ "snapshot": data, "part": part, "parts": parts, "next": folded });
        if !send_json(socket, frame).await {
            return Ok(false);
        }
    }
    *cursor = folded;
    Ok(true)
}

async fn outline_socket(
    mut socket: WebSocket,
    db: Store,
    id: String,
    after: u32,
) -> Result<(), FlowerError> {
    let mut cursor = after;
    let mut watch = db
        .watch::<u32>("outline_cursor", &json!({ "id": id }))
        .await?;
    if !catch_up(&mut socket, &db, &id, &mut cursor).await?
        || !send_json(&mut socket, json!({ "ready": cursor })).await
    {
        return Ok(());
    }
    let mut seen = Instant::now();
    let mut heartbeat = interval_at(seen + KEEPALIVE, KEEPALIVE);
    let mut frame_window = seen;
    let mut frames = 0;
    loop {
        tokio::select! {
            inbound = socket.recv() => {
                seen = Instant::now();
                if seen.duration_since(frame_window) >= Duration::from_secs(1) {
                    frame_window = seen;
                    frames = 0;
                }
                match inbound {
                    Some(Ok(Message::Text(text))) if frames < 128 => {
                        frames += 1;
                        let Ok(message) = serde_json::from_str::<Incoming>(&text) else { break };
                        let Some((request, outcome)) = store(&db, &id, message).await? else { break };
                        if !send_json(&mut socket, json!({ "reply": request, "outcome": outcome })).await { break; }
                    }
                    Some(Ok(Message::Pong(_) | Message::Ping(_))) => {}
                    _ => break,
                }
            }
            update = watch.next() => {
                let Some(update) = update else { break };
                if update?.value != cursor && !catch_up(&mut socket, &db, &id, &mut cursor).await? { break; }
            }
            _ = heartbeat.tick() => {
                if seen.elapsed() >= KEEPALIVE * 3 || !send(&mut socket, Message::Ping(Default::default())).await {
                    break;
                }
            }
        }
    }
    Ok(())
}

/// Apply one request, or return None to drop a client that sent a malformed one.
async fn store(
    db: &Store,
    id: &str,
    message: Incoming,
) -> Result<Option<(Uuid, Outcome)>, FlowerError> {
    let (request, token, method, mut args) = match message {
        Incoming::Ping { request } => return Ok(Some((request, Outcome::Stored))),
        Incoming::Push {
            request,
            token,
            data,
        } if encoded(&data, CHUNK_MAX) => (request, token, "outline_push", json!({ "data": data })),
        Incoming::Stage {
            request,
            token,
            fold,
            part,
            data,
        } if sealed_part(&data) => (
            request,
            token,
            "outline_stage",
            json!({ "fold": fold, "part": part, "data": data }),
        ),
        Incoming::Fold {
            request,
            token,
            fold,
            parts,
            through,
        } => (
            request,
            token,
            "outline_fold",
            json!({ "fold": fold, "parts": parts, "through": through }),
        ),
        _ => return Ok(None),
    };
    let Some(editor) = message_owner(&token) else {
        return Ok(None);
    };
    args["id"] = json!(id);
    args["editor"] = json!(editor);
    Ok(Some((request, db.mutate(method, &args).await?)))
}

/// The last part of a snapshot can be shorter than any complete sealed value.
fn sealed_part(data: &str) -> bool {
    !data.is_empty()
        && data.len() <= CHUNK_MAX
        && data
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}
