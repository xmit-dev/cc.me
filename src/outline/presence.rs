//! Gateways share only the most recent sealed cursor per connection. A separate
//! expiring record keeps heartbeats out of outline history and activity counts.
use std::{collections::BTreeMap, sync::Arc, time::Duration};

use axum::{
    Router,
    extract::{
        Path, State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use bytes::Bytes;
use cc_me::storage::{self, Record, Store, Write, unix_millis};
use ed25519_dalek::{Signature, VerifyingKey};
use flower_client::FlowerError;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::{
    sync::Semaphore,
    time::{Instant, interval_at},
};
use uuid::Uuid;

use crate::{
    AppResult, decode_public_key,
    room::{same_origin, send},
};

const FRAME_MAX: usize = 1024;
const KEEPALIVE: Duration = Duration::from_secs(5);
const TTL_MS: u64 = 20_000;

#[derive(Serialize, Deserialize)]
struct Live {
    until: u64,
    frame: String,
}
type Peers = BTreeMap<Uuid, Live>;

pub(super) fn routes<S: Clone + Send + Sync + 'static>(db: Store) -> Router<S> {
    Router::new()
        .route("/outline/presence/{id}", get(connect))
        .with_state((db, Arc::new(Semaphore::new(512))))
}

async fn connect(
    State((db, sockets)): State<(Store, Arc<Semaphore>)>,
    Path(id): Path<String>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> AppResult<Response> {
    let public = decode_public_key(&id)?;
    if !same_origin(&headers) {
        return Ok(StatusCode::FORBIDDEN.into_response());
    }
    let Ok(permit) = sockets.try_acquire_owned() else {
        return Ok(StatusCode::SERVICE_UNAVAILABLE.into_response());
    };
    Ok(ws
        .read_buffer_size(2048)
        .max_frame_size(FRAME_MAX)
        .max_message_size(FRAME_MAX)
        .on_upgrade(move |socket| async move {
            let _permit = permit;
            let challenge = Uuid::new_v4();
            let key = storage::key("outline-live", &id);
            if let Err(error) = forward(socket, &db, &key, &id, public, challenge).await {
                tracing::warn!(%error, "outline presence disconnected");
            }
            // Expiry handles a lost connection even if cleanup fails.
            let _ = publish(&db, &key, challenge, None).await;
        }))
}

async fn publish(
    db: &Store,
    key: &str,
    connection: Uuid,
    frame: Option<&str>,
) -> Result<(), FlowerError> {
    for _ in 0..storage::RETRIES {
        let prior = db.get(key).await?;
        let mut peers: Peers = storage::decode(prior.as_ref())?.unwrap_or_default();
        let now = unix_millis();
        peers.retain(|_, p| p.until > now);
        let until = now + TTL_MS;
        if let Some(frame) = frame {
            if peers.len() >= 128 && !peers.contains_key(&connection) {
                return Err(storage::contention());
            }
            peers.insert(
                connection,
                Live {
                    until,
                    frame: frame.to_owned(),
                },
            );
        } else if peers.remove(&connection).is_none() {
            return Ok(());
        }
        let write = if peers.is_empty() {
            Write::delete(key, prior.as_ref().unwrap())
        } else {
            Write::put(key, prior.as_ref(), &peers, Some(until as f64))?
        };
        if db.commit(vec![write]).await? {
            return Ok(());
        }
    }
    Err(storage::contention())
}

async fn forward(
    mut socket: WebSocket,
    db: &Store,
    key: &str,
    id: &str,
    public: VerifyingKey,
    challenge: Uuid,
) -> Result<(), FlowerError> {
    publish(db, key, challenge, Some("")).await?;
    let mut watch = db
        .watch::<Vec<Option<Record>>>("read", &json!({"keys":[key]}))
        .await?;
    if !send(&mut socket, Message::Text(challenge.to_string().into())).await {
        return Ok(());
    }
    let mut prior = Peers::new();
    let mut editor = false;
    let mut seen = Instant::now();
    let mut heartbeat = interval_at(seen + KEEPALIVE, KEEPALIVE);
    let mut window = seen;
    let mut frames = 0;
    let mut current = String::new();
    let mut last_write = seen;
    loop {
        tokio::select! {
            incoming = socket.recv() => {
                seen = Instant::now();
                if seen.duration_since(window) >= Duration::from_secs(1) {
                    window = seen;
                    frames = 0;
                }
                frames += 1;
                if frames > 32 { break; }
                match incoming {
                    Some(Ok(Message::Text(proof))) if !editor => {
                        let Ok(bytes) = URL_SAFE_NO_PAD.decode(proof.as_str()) else { break };
                        let Ok(signature) = Signature::from_slice(&bytes) else { break };
                        let message = format!("cc.me/outline/presence/v1\n{id}\n{challenge}");
                        if public.verify_strict(message.as_bytes(), &signature).is_err() { break; }
                        editor = true;
                    }
                    Some(Ok(Message::Binary(data))) if editor && !data.is_empty() => {
                        current = URL_SAFE_NO_PAD.encode(data);
                        // No need to relay each keystroke for a lone editor.
                        if prior.len() > 1 {
                            publish(db, key, challenge, Some(&current)).await?;
                            last_write = Instant::now();
                        }
                    }
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                    _ => break,
                }
            }
            update = watch.next() => {
                let Some(update) = update else { break };
                let record = update?.value.into_iter().next().flatten();
                let peers: Peers = storage::decode(record.as_ref())?.unwrap_or_default();
                if !peers.contains_key(&challenge) { break; }
                if peers.len() != prior.len() && !count(&mut socket, peers.len()).await { break; }
                if !prior.is_empty() && peers.keys().any(|id| !prior.contains_key(id))
                    && !send(&mut socket, Message::Binary(Bytes::new())).await { break; }
                for (other, live) in &peers {
                    if *other == challenge || live.frame.is_empty() ||
                        prior.get(other).is_some_and(|p| p.frame == live.frame) { continue; }
                    if let Ok(frame) = URL_SAFE_NO_PAD.decode(&live.frame)
                        && !send(&mut socket, Message::Binary(frame.into())).await { return Ok(()); }
                }
                prior = peers;
            }
            _ = heartbeat.tick() => {
                if seen.elapsed() >= 3 * KEEPALIVE || !send(&mut socket, Message::Ping(Bytes::new())).await { break; }
                if last_write.elapsed() >= KEEPALIVE {
                    publish(db, key, challenge, Some(&current)).await?;
                    last_write = Instant::now();
                }
                if !count(&mut socket, prior.len()).await { break; }
            }
        }
    }
    Ok(())
}

async fn count(socket: &mut WebSocket, connections: usize) -> bool {
    send(
        socket,
        Message::Text(json!({"connections":connections}).to_string().into()),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};
    use futures_util::{SinkExt, StreamExt};
    use tokio::{
        net::{TcpListener, TcpStream},
        time::timeout,
    };
    use tokio_tungstenite::{
        MaybeTlsStream, WebSocketStream, connect_async,
        tungstenite::{Message, client::IntoClientRequest},
    };

    type Client = WebSocketStream<MaybeTlsStream<TcpStream>>;

    async fn receive(client: &mut Client) -> Option<Message> {
        loop {
            let frame = timeout(Duration::from_secs(2), client.next())
                .await
                .unwrap()
                .and_then(Result::ok);
            match frame {
                Some(Message::Ping(_)) => continue,
                Some(Message::Text(ref msg)) if msg.starts_with('{') => continue,
                _ => return frame,
            }
        }
    }

    #[tokio::test]
    async fn only_authenticated_editors_can_publish_to_their_outline() {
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
        let server = tokio::spawn(axum::serve(listener, routes::<()>(db.clone())).into_future());
        let second = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let other_addr = second.local_addr().unwrap();
        let replica = tokio::spawn(axum::serve(second, routes::<()>(db)).into_future());
        let connect = |addr, id: String| async move {
            let url = format!("ws://{addr}/outline/presence/{id}");
            let mut request = url.into_client_request().unwrap();
            request
                .headers_mut()
                .insert("origin", format!("http://{addr}").parse().unwrap());
            let (mut client, _) = connect_async(request).await.unwrap();
            let challenge = receive(&mut client).await.unwrap().into_text().unwrap();
            (client, challenge)
        };
        let mut seed = [0; 32];
        ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut seed).unwrap();
        let key = SigningKey::from_bytes(&seed);
        let id = URL_SAFE_NO_PAD.encode(key.verifying_key().as_bytes());
        let other_id =
            URL_SAFE_NO_PAD.encode(SigningKey::from_bytes(&[2; 32]).verifying_key().as_bytes());
        let (mut editor, challenge) = connect(addr, id.clone()).await;
        let (mut other, _) = connect(addr, other_id.clone()).await;
        let (mut viewer, _) = connect(other_addr, id.clone()).await;
        let refresh = Message::Binary(Bytes::new());
        assert_eq!(receive(&mut editor).await, Some(refresh.clone()));

        let message = format!("cc.me/outline/presence/v1\n{id}\n{challenge}");
        let proof = Message::text(URL_SAFE_NO_PAD.encode(key.sign(message.as_bytes()).to_bytes()));
        let cursor = Message::Binary(Bytes::from_static(b"sealed cursor"));
        editor.send(proof.clone()).await.unwrap();
        editor.send(cursor.clone()).await.unwrap();
        assert_eq!(receive(&mut viewer).await, Some(cursor.clone()));

        viewer.send(cursor.clone()).await.unwrap();
        assert!(receive(&mut viewer).await.is_none());
        let (mut replay, _) = connect(other_addr, id).await;
        // A newly connected reader sees the last live frame before authenticating.
        assert_eq!(receive(&mut replay).await, Some(cursor));
        replay.send(proof).await.unwrap();
        assert!(receive(&mut replay).await.is_none());

        // The next messages should be join requests, never echoes or cross-outline cursors.
        assert_eq!(receive(&mut editor).await, Some(refresh.clone()));
        let _ = connect(other_addr, other_id).await;
        assert_eq!(receive(&mut other).await, Some(refresh));
        server.abort();
        replica.abort();
    }
}
