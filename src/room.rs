use super::script;

mod broker;
mod moderation;

use std::{
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use axum::{
    Router,
    extract::{
        Path, State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::{HeaderMap, StatusCode, header},
    response::{Html, IntoResponse, Response},
    routing::get,
};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use cc_me::storage::Store;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::{
    sync::Semaphore,
    time::{Instant, interval_at, timeout},
};
use tracing::warn;
use url::Url;

const FRAME_MAX: usize = 48 * 1024;
const KEEPALIVE: Duration = Duration::from_secs(25);

#[derive(Clone)]
struct RoomService {
    gate: moderation::Gate,
    broker: Option<Arc<broker::Broker>>,
    db: Store,
    sockets: Arc<Semaphore>,
    turn_key: Option<Arc<ring::hmac::Key>>,
}

#[derive(Serialize, Deserialize)]
struct Reaction {
    owner: String,
    data: String,
}

#[derive(Serialize, Deserialize)]
struct RoomMessage {
    #[serde(skip_serializing_if = "Option::is_none")]
    member: Option<uuid::Uuid>,
    index: Option<u32>,
    owner: Option<String>,
    #[serde(default)]
    revision: u32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    reactions: Vec<Reaction>,
    timestamp: f64,
    data: String,
}

#[derive(Deserialize)]
struct History {
    title: Option<String>,
    messages: Vec<RoomMessage>,
    before: Option<u32>,
    cursor: u32,
}

#[derive(Deserialize)]
struct Events {
    events: Vec<RoomEvent>,
    cursor: u32,
    reset: bool,
}

#[derive(Deserialize)]
struct RoomEvent {
    member: Option<uuid::Uuid>,
    title: Option<String>,
    changed: Option<u32>,
    signal: Option<String>,
    message: Option<RoomMessage>,
    wiped: bool,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Incoming {
    SetTitle {
        request: uuid::Uuid,
        previous: Option<String>,
        data: String,
    },
    VideoTicket {
        request: String,
        #[serde(default)]
        preview: bool,
    },
    Signal {
        data: String,
    },
    Message {
        data: String,
        proof: Option<String>,
    },
    Revise {
        request: String,
        id: u32,
        revision: u32,
        proof: String,
        data: Option<String>,
    },
    React {
        request: String,
        id: u32,
        proof: String,
        data: Option<String>,
    },
    History {
        before: u32,
    },
    Wipe,
}

pub(super) fn routes<S: Clone + Send + Sync + 'static>(db: Store) -> Router<S> {
    Router::new()
        .route("/rooms", get(page))
        .route("/rooms/activity", get(activity))
        .route(
            "/rooms/title.js",
            get(|| async { script(include_str!("../docs/room-title.js")) }),
        )
        .route(
            "/rooms/room.css",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/css; charset=utf-8")],
                    include_str!("../docs/room.css"),
                )
            }),
        )
        .route(
            "/rooms/app.js",
            get(|| async { script(include_str!("../docs/room.js")) }),
        )
        .route(
            "/rooms/rtc.js",
            get(|| async { script(include_str!("../docs/room-rtc.js")) }),
        )
        .route(
            "/rooms/chat.js",
            get(|| async { script(include_str!("../docs/room-chat.js")) }),
        )
        .route(
            "/rooms/emoji.js",
            get(|| async { script(include_str!("../docs/room-emoji.js")) }),
        )
        .route(
            "/rooms/shortcodes.js",
            get(|| async { script(include_str!("../docs/room-shortcodes.js")) }),
        )
        .route(
            "/rooms/reactions.js",
            get(|| async { script(include_str!("../docs/room-reactions.js")) }),
        )
        .route(
            "/rooms/vendor.js",
            get(|| async { script(include_str!("../docs/room-vendor.js")) }),
        )
        .route(
            "/rooms/devices.js",
            get(|| async { script(include_str!("../docs/room-devices.js")) }),
        )
        .route(
            "/rooms/media.js",
            get(|| async { script(include_str!("../docs/room-media.js")) }),
        )
        .route(
            "/rooms/transfers.js",
            get(|| async { script(include_str!("../docs/room-transfers.js")) }),
        )
        .route(
            "/rooms/partials.js",
            get(|| async { script(include_str!("../docs/room-partials.js")) }),
        )
        .route(
            "/rooms/disk.js",
            get(|| async { script(include_str!("../docs/room-disk.js")) }),
        )
        .route(
            "/rooms/folders.js",
            get(|| async { script(include_str!("../docs/room-folders.js")) }),
        )
        .route(
            "/rooms/zip.js",
            get(|| async { script(include_str!("../docs/room-zip.js")) }),
        )
        .route(
            "/rooms/workspace.js",
            get(|| async { script(include_str!("../docs/room-workspace.js")) }),
        )
        .route(
            "/rooms/broker.js",
            get(|| async { script(include_str!("../docs/room-broker.js")) }),
        )
        .route(
            "/rooms/livekit/client.mjs",
            get(|| async { script(include_str!("../docs/livekit/client.mjs")) }),
        )
        .route(
            "/rooms/livekit/worker.js",
            get(|| async { script(include_str!("../docs/livekit/worker.js")) }),
        )
        .route(
            "/rooms/livekit/LICENSE",
            get(|| async { include_str!("../docs/livekit/LICENSE") }),
        )
        .route("/rooms/ws/{room}", get(connect))
        .merge(moderation::routes())
        .route(
            "/rooms/access.js",
            get(|| async { script(include_str!("../docs/room-access.js")) }),
        )
        .with_state(RoomService {
            gate: moderation::Gate::new(),
            broker: broker::Broker::configured().map(Arc::new),
            db,
            // Shared by all rooms on this gateway, independent of room membership.
            sockets: Arc::new(Semaphore::new(
                super::env_usize("ROOMS_MAX_SOCKETS", 1_000_000).clamp(1, Semaphore::MAX_PERMITS),
            )),
            turn_key: std::env::var("TURN_SECRET")
                .ok()
                .filter(|key| !key.trim().is_empty())
                .map(|key| {
                    Arc::new(ring::hmac::Key::new(
                        ring::hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY,
                        key.trim().as_bytes(),
                    ))
                }),
        })
}

#[derive(Deserialize, Serialize)]
struct ActivityDay {
    day: u32,
    active_rooms: u64,
    messages: u64,
    events: u64,
}

#[derive(Deserialize, Serialize)]
struct ActivityHour {
    hour: u32,
    active_rooms: u64,
    messages: u64,
    events: u64,
}

#[derive(Deserialize, Serialize)]
struct ActivityWindow {
    hour: u32,
    hours: Vec<ActivityHour>,
    today: u32,
    days: Vec<ActivityDay>,
}

async fn activity(State(service): State<RoomService>) -> super::AppResult<impl IntoResponse> {
    let window: ActivityWindow = service.db.query("room_activity", &json!({})).await?;
    Ok((
        [(header::CACHE_CONTROL, "public, max-age=60")],
        axum::Json(window),
    ))
}

async fn page() -> impl IntoResponse {
    (
        [
            (header::REFERRER_POLICY, "no-referrer"),
            (
                header::CONTENT_SECURITY_POLICY,
                "default-src 'none'; script-src 'self'; style-src 'self'; worker-src 'self'; img-src 'self' data:; connect-src 'self' wss://cc.me; media-src 'self' blob:; base-uri 'none'; form-action 'none'; frame-ancestors https://pcarrier.com",
            ),
        ],
        Html(include_str!("../docs/room.html")),
    )
}

async fn connect(
    State(service): State<RoomService>,
    Path(room): Path<String>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    if room.len() != 43
        || !URL_SAFE_NO_PAD
            .decode(&room)
            .is_ok_and(|decoded| decoded.len() == 32)
    {
        return StatusCode::NOT_FOUND.into_response();
    }
    if !same_origin(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    upgrade(service, room, ws, None)
}

fn upgrade(
    service: RoomService,
    room: String,
    ws: WebSocketUpgrade,
    grant: Option<moderation::Grant>,
) -> Response {
    let Ok(permit) = service.sockets.try_acquire_owned() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    ws.read_buffer_size(4096)
        .max_message_size(FRAME_MAX)
        .max_frame_size(FRAME_MAX)
        .on_upgrade(move |socket| async move {
            let _permit = permit;
            if let Err(error) = room_socket(
                socket,
                service.db,
                room,
                service.turn_key,
                service.broker,
                grant,
            )
            .await
            {
                warn!(%error, "room connection closed");
            }
        })
}

pub(super) fn same_origin(headers: &HeaderMap) -> bool {
    let origin = headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| Url::parse(value).ok());
    let host = headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok());
    let (Some(origin), Some(host)) = (origin, host) else {
        return false;
    };
    matches!(origin.scheme(), "http" | "https")
        && Url::parse(&format!("{}://{host}", origin.scheme()))
            .is_ok_and(|expected| expected.origin() == origin.origin())
}

pub(super) async fn send(socket: &mut WebSocket, message: Message) -> bool {
    matches!(
        timeout(Duration::from_secs(5), socket.send(message)).await,
        Ok(Ok(()))
    )
}

async fn send_json(socket: &mut WebSocket, value: Value) -> bool {
    send(socket, Message::Text(value.to_string().into())).await
}

fn message_owner(value: &str) -> Option<String> {
    if value.len() != 43 {
        return None;
    }
    let token: [u8; 32] = URL_SAFE_NO_PAD.decode(value).ok()?.try_into().ok()?;
    Some(URL_SAFE_NO_PAD.encode(ring::digest::digest(&ring::digest::SHA256, &token)))
}

fn encoded(data: &str, max: usize) -> bool {
    data.len() >= 38
        && data.len() <= max
        && data
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn ice_servers(key: Option<&ring::hmac::Key>) -> Vec<Value> {
    let mut servers = vec![json!({ "urls": "stun:turn.xmit.dev:3478" })];
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let ticket = if let Some(key) = key {
        let user = format!("{}:cc-me-{}", now + 86_400, uuid::Uuid::new_v4());
        let password = STANDARD.encode(ring::hmac::sign(key, user.as_bytes()).as_ref());
        Some((user, password))
    } else {
        // Isolated previews can use a single pre-issued ticket.
        std::env::var("TURN_USERNAME")
            .ok()
            .zip(std::env::var("TURN_CREDENTIAL").ok())
            .filter(|(user, _)| {
                user.split(':')
                    .next()
                    .and_then(|v| v.parse::<u64>().ok())
                    .is_some_and(|expiry| expiry > now)
            })
    };
    if let Some((username, credential)) = ticket {
        servers.push(json!({
            "urls": ["turn:turn.xmit.dev:3478?transport=udp", "turn:turn.xmit.dev:3478?transport=tcp"],
            "username": username, "credential": credential,
        }));
    }
    servers
}

async fn room_socket(
    mut socket: WebSocket,
    db: Store,
    room: String,
    turn_key: Option<Arc<ring::hmac::Key>>,
    broker: Option<Arc<broker::Broker>>,
    mut grant: Option<moderation::Grant>,
) -> Result<(), flower_client::FlowerError> {
    let mut privileges = if let Some(grant) = &mut grant {
        let watch = db.watch_version(&grant.watch_key()).await?;
        if !grant.refresh(&db, &mut socket).await? {
            return Ok(());
        }
        Some(watch)
    } else {
        None
    };
    let history: History = db
        .query("room_history", &json!({ "room": room, "before": null }))
        .await?;
    let mut cursor = history.cursor;
    let identity = uuid::Uuid::new_v4();
    if !send_json(
        &mut socket,
        json!({ "title": history.title, "videoBroker": broker.is_some(), "mediaAccess": grant.as_ref().and_then(|g| g.media()), "history": history.messages, "before": history.before, "iceServers": ice_servers(turn_key.as_deref()) }),
    )
    .await
    {
        return Ok(());
    }
    let mut watch = db
        .watch::<u32>("room_cursor", &json!({ "room": room }))
        .await?;
    let mut seen = Instant::now();
    let mut heartbeat = interval_at(seen + KEEPALIVE, KEEPALIVE);
    let mut ice_issued = seen;
    let mut frame_window = seen;
    let mut frames = 0;
    loop {
        // During simultaneous joins every socket has a backlog of signals to write.
        // Catch up on the bounded relay before another write can push us past it.
        tokio::select! {
            biased;
            revoked = async { privileges.as_mut().unwrap().next().await }, if privileges.is_some() => {
                let Some(update) = revoked else { break };
                update?;
                if !grant.as_mut().unwrap().refresh(&db, &mut socket).await? { break; }
            }
            _ = heartbeat.tick() => {
                if let Some(grant) = &mut grant && !grant.refresh(&db, &mut socket).await? { break; }
                if turn_key.is_some() && ice_issued.elapsed() >= Duration::from_secs(3600) {
                    if !send_json(&mut socket, json!({"iceServers": ice_servers(turn_key.as_deref())})).await { break; }
                    ice_issued = Instant::now();
                }
                if seen.elapsed() >= KEEPALIVE * 3 || !send(&mut socket, Message::Ping(Default::default())).await {
                    break;
                }
            }
            update = watch.next() => {
                let Some(update) = update else { break };
                // A single query may cover several buffered cursor notifications.
                if update?.value <= cursor { continue; }
                if let Some(grant) = &mut grant && !grant.refresh(&db, &mut socket).await? { break; }
                let events: Events = db.query("room_events", &json!({ "room": room, "after": cursor })).await?;
                if events.reset { break; }
                cursor = events.cursor;
                for event in events.events {
                    let message = if let Some(title) = event.title { json!({ "title": title }) }
                        else if let Some(data) = event.signal {
                            let member = if let Some(g) = &grant {
                                let Some(member) = event.member.and_then(|id| g.signal_member(id)) else { continue; };
                                Some(member)
                            } else { None };
                            json!({ "sig": data, "member": member })
                        }
                        else if let Some(id) = event.changed { json!({ "change": id, "message": event.message }) }
                        else if let Some(message) = event.message { json!({ "message": message }) }
                        else { json!({ "cl": event.wiped }) };
                    if !send_json(&mut socket, message).await { return Ok(()); }
                }
            }
            inbound = socket.recv() => {
                seen = Instant::now();
                if seen.duration_since(frame_window) >= Duration::from_secs(1) {
                    frame_window = seen;
                    frames = 0;
                }
                match inbound {
                    Some(Ok(Message::Text(text))) if frames < 128 => {
                        frames += 1;
                        if let Some(grant) = &mut grant && !grant.refresh(&db, &mut socket).await? { break; }
                        let Ok(message) = serde_json::from_str::<Incoming>(&text) else { break };
                        let (kind, data) = match message {
                            Incoming::SetTitle { request, previous, data } => {
                                let applied = if grant.is_none() && encoded(&data, 2048) {
                                    db.mutate::<bool>("room_set_title", &json!({ "room": room, "previous": previous, "data": data })).await?
                                } else { false };
                                if !send_json(&mut socket, json!({ "reply": request, "applied": applied })).await { break; }
                                continue;
                            }
                            Incoming::VideoTicket { request, preview } if uuid::Uuid::parse_str(&request).is_ok() => {
                                let ticket = broker.as_ref().map(|b| b.ticket(&room, grant.as_ref().map(|g| g.relay_epoch()), identity, preview));
                                if !send_json(&mut socket, json!({ "reply": request, "applied": ticket })).await { break; }
                                continue;
                            }
                            Incoming::Signal { data } if encoded(&data, 24_000) => ("signal", Some(data)),
                            Incoming::Message { data, proof: Some(proof) } if encoded(&data, 40_000) => {
                                let Some(owner) = message_owner(&proof) else { break };
                                if let Some(g) = &grant {
                                    db.mutate::<()>("room_member_write", &json!({"room":room,"kind":"message","data":data,"owner":owner,"member":g.member()})).await?;
                                } else {
                                    db.mutate::<()>("room_post", &json!({ "room": room, "data": data, "owner": owner })).await?;
                                }
                                continue;
                            }
                            Incoming::Revise { request, id, revision, proof, data } if uuid::Uuid::parse_str(&request).is_ok() && data.as_ref().is_none_or(|s| encoded(s, 40_000)) => {
                                let applied = if let Some(owner) = message_owner(&proof) {
                                    db.mutate::<bool>("room_revise", &json!({ "room": room, "id": id, "revision": revision, "owner": owner, "data": data })).await?
                                } else { false };
                                if !send_json(&mut socket, json!({ "reply": request, "applied": applied })).await { break; }
                                continue;
                            }
                            Incoming::Message { data, proof: None } if encoded(&data, 40_000) => ("message", Some(data)),
                            Incoming::React { request, id, proof, data } if uuid::Uuid::parse_str(&request).is_ok() && data.as_ref().is_none_or(|s| encoded(s, 1024)) => {
                                let applied = if let Some(owner) = message_owner(&proof) {
                                    db.mutate::<bool>("room_react", &json!({ "room": room, "id": id, "owner": owner, "data": data })).await?
                                } else { false };
                                if !send_json(&mut socket, json!({ "reply": request, "applied": applied })).await { break; }
                                continue;
                            }
                            Incoming::Wipe if grant.is_none() => ("wipe", None),
                            Incoming::Wipe => continue,
                            Incoming::History { before } => {
                                let history: History = db.query("room_history", &json!({ "room": room, "before": before })).await?;
                                if !send_json(&mut socket, json!({ "history": history.messages, "before": history.before, "older": true })).await { break; }
                                continue;
                            }
                            _ => break,
                        };
                        if let Some(g) = &grant {
                            let author = if kind == "signal" { g.admission() } else { g.member() };
                            db.mutate::<()>("room_member_write", &json!({"room":room,"kind":kind,"data":data,"owner":null,"member":author})).await?;
                        } else {
                            db.mutate::<()>("room_write", &json!({ "room": room, "kind": kind, "data": data })).await?;
                        }
                    }
                    Some(Ok(Message::Pong(_) | Message::Ping(_))) => {}
                    _ => break,
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn relay_signaling_for_twenty_simultaneous_joins() {
        use futures_util::{SinkExt, StreamExt};
        use tokio::{net::TcpListener, sync::Barrier};
        use tokio_tungstenite::{
            connect_async,
            tungstenite::{Message, client::IntoClientRequest},
        };

        let Ok(endpoint) = std::env::var("FLOWER_TEST_ENDPOINT") else {
            return;
        };
        let db = Store::new(
            &endpoint,
            std::env::var("FLOWER_TEST_DATABASE").unwrap_or_else(|_| "cc-me-test".into()),
            std::env::var("FLOWER_CC_ME_TOKEN").ok(),
        )
        .unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(axum::serve(listener, routes::<()>(db)).into_future());
        let room = URL_SAFE_NO_PAD.encode(uuid::Uuid::new_v4().as_bytes().repeat(2));
        let url = format!("ws://{addr}/rooms/ws/{room}");

        const PEOPLE: usize = 20;
        // One initial presence, then a directed presence, SDP and ICE batch per peer.
        const FRAMES: usize = 1 + (PEOPLE - 1) * 3;
        let barrier = Arc::new(Barrier::new(PEOPLE));
        let mut participants = tokio::task::JoinSet::new();
        for id in 0..PEOPLE {
            let mut request = url.as_str().into_client_request().unwrap();
            request
                .headers_mut()
                .insert("origin", format!("http://{addr}").parse().unwrap());
            let barrier = barrier.clone();
            participants.spawn(async move {
                let (mut client, _) = connect_async(request).await.unwrap();
                let initial = client.next().await.unwrap().unwrap().into_text().unwrap();
                assert!(serde_json::from_str::<Value>(&initial).unwrap()["history"].is_array());
                barrier.wait().await;
                for i in 0..FRAMES {
                    let size = [700, 350, 4_600][i % 3];
                    let data = format!("{id:02}{i:02}{}", "x".repeat(size));
                    let frame = json!({"type": "signal", "data": data});
                    client.send(Message::text(frame.to_string())).await.unwrap();
                }
                let mut next = [0; PEOPLE];
                while next != [FRAMES; PEOPLE] {
                    let frame = client.next().await.unwrap().unwrap_or_else(|err| {
                        panic!("participant {id} disconnected after {next:?}: {err}")
                    });
                    if let Message::Text(text) = frame {
                        let event: Value = serde_json::from_str(&text).unwrap();
                        let signal = event["sig"].as_str().unwrap();
                        let sender = signal[..2].parse::<usize>().unwrap();
                        assert_eq!(signal[2..4].parse::<usize>().unwrap(), next[sender]);
                        next[sender] += 1;
                    }
                }
            });
        }
        timeout(Duration::from_secs(30), participants.join_all())
            .await
            .unwrap();
        server.abort();
    }

    #[tokio::test]
    async fn room_titles_survive_history_wipes_and_reject_stale_edits() {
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
        let room = uuid::Uuid::new_v4().to_string();
        let title = "e".repeat(80);
        let initial = json!({ "room": room, "previous": null, "data": title });
        assert!(db.mutate::<bool>("room_set_title", &initial).await.unwrap());
        assert!(!db.mutate::<bool>("room_set_title", &initial).await.unwrap());
        let updates: Events = db
            .query("room_events", &json!({ "room": room, "after": 0 }))
            .await
            .unwrap();
        assert_eq!(updates.events[0].title.as_ref(), Some(&title));
        db.mutate::<()>(
            "room_write",
            &json!({ "room": room, "kind": "wipe", "data": null }),
        )
        .await
        .unwrap();
        let history: History = db
            .query("room_history", &json!({ "room": room, "before": null }))
            .await
            .unwrap();
        assert_eq!(history.title.as_ref(), Some(&title));
        assert!(history.messages.is_empty());
        let moderated = json!({ "room": format!("mod/{room}"), "previous": null, "data": title });
        assert!(
            !db.mutate::<bool>("room_set_title", &moderated)
                .await
                .unwrap()
        );
    }

    #[tokio::test]
    async fn reactions_are_idempotent_and_independent_of_message_edits() {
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
        let room = uuid::Uuid::new_v4().to_string();
        let author = URL_SAFE_NO_PAD.encode([1; 32]);
        db.mutate::<()>(
            "room_post",
            &json!({"room":room,"owner":author,"data":"original"}),
        )
        .await
        .unwrap();
        let react = |actor: u8, data: Option<&str>| {
            let args =
                json!({"room":room,"id":0,"owner":URL_SAFE_NO_PAD.encode([actor;32]),"data":data});
            let db = &db;
            async move { db.mutate::<bool>("room_react", &args).await.unwrap() }
        };
        let (a, b) = tokio::join!(react(2, Some("reaction A")), react(3, Some("reaction B")));
        assert!(a && b);
        assert!(react(2, Some("retry")).await);
        let edit = json!({"room":room,"owner":author,"id":0,"revision":0,"data":"edited"});
        assert!(db.mutate::<bool>("room_revise", &edit).await.unwrap());
        let args = json!({"room":room,"before":null});
        let history: History = db.query("room_history", &args).await.unwrap();
        assert_eq!(history.messages[0].reactions.len(), 2);
        assert_eq!(history.messages[0].revision, 1);
        assert!(react(3, None).await);
        assert!(react(3, None).await);
        let history: History = db.query("room_history", &args).await.unwrap();
        assert_eq!(history.messages[0].reactions.len(), 1);
        assert_eq!(history.messages[0].reactions[0].data, "reaction A");
        assert!(
            db.mutate::<bool>(
                "room_revise",
                &json!({"room":room,"owner":author,"id":0,"revision":1,"data":null})
            )
            .await
            .unwrap()
        );
        assert!(!react(2, Some("late")).await);
    }

    #[tokio::test]
    async fn room_revisions_require_the_author_and_current_revision() {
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
        let room = uuid::Uuid::new_v4().to_string();
        let proof = URL_SAFE_NO_PAD.encode([42; 32]);
        let owner = message_owner(&proof).unwrap();
        db.mutate::<()>(
            "room_post",
            &json!({"room":room,"owner":owner,"data":"original"}),
        )
        .await
        .unwrap();
        let revise = |proof: &str, revision: u32, data: Option<&str>| {
            let args = json!({"room":room,"id":0,"revision":revision,"owner":message_owner(proof),"data":data});
            let db = &db;
            async move { db.mutate::<bool>("room_revise", &args).await.unwrap() }
        };
        // Knowing the public verifier gives a reader no authority to edit or delete.
        assert!(!revise(&owner, 0, None).await);
        assert!(revise(&proof, 0, Some("revised")).await);
        assert!(!revise(&proof, 0, Some("stale")).await);
        let args = json!({"room":room,"after":0});
        let events: Events = db.query("room_events", &args).await.unwrap();
        assert_eq!(events.events.len(), 2);
        assert!(events.events.iter().all(|e| {
            e.message
                .as_ref()
                .is_some_and(|m| m.data == "revised" && m.revision == 1)
        }));
        assert!(revise(&proof, 1, None).await);
        assert!(!revise(&proof, 1, Some("resurrected")).await);
        let history: History = db
            .query("room_history", &json!({"room":room,"before":null}))
            .await
            .unwrap();
        assert!(history.messages.is_empty());
        let events: Events = db.query("room_events", &args).await.unwrap();
        assert!(
            events
                .events
                .iter()
                .all(|e| e.changed == Some(0) && e.message.is_none())
        );
    }
}
