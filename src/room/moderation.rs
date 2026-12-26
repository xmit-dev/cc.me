// Room names, lobby nicknames and the code of conduct stay encrypted or derived
// in the browser. Flower stores authorization separately from chat content.
use super::*;
use axum::{
    Json,
    extract::{DefaultBodyLimit, rejection::JsonRejection},
    routing::post,
};
use cc_me::storage::{Record, Write, unix_seconds};
use std::collections::BTreeMap;
use uuid::Uuid;
use webauthn_rs::prelude::*;

const SESSION_SECONDS: u64 = 7 * 24 * 3600;
type Failure = (StatusCode, Json<Value>);
type Answer<T> = Result<T, Failure>;

fn error(code: StatusCode, reason: &str) -> Failure {
    (code, Json(json!({"error":reason})))
}
fn denied() -> Failure {
    error(StatusCode::FORBIDDEN, "Permission denied.")
}
fn conflict() -> Failure {
    error(
        StatusCode::CONFLICT,
        "Room membership changed. Refresh and try again.",
    )
}
fn unavailable(e: flower_client::FlowerError) -> Failure {
    warn!(%e, "room access store");
    error(
        StatusCode::SERVICE_UNAVAILABLE,
        "Room access is temporarily unavailable.",
    )
}
fn invalid() -> Failure {
    error(StatusCode::BAD_REQUEST, "Invalid room access request.")
}
fn auth_error(_: impl std::fmt::Debug) -> Failure {
    error(
        StatusCode::BAD_REQUEST,
        "Passkey verification failed. Start again.",
    )
}
fn expiry(seconds: u64) -> Option<f64> {
    Some(((unix_seconds() + seconds) * 1000) as f64)
}
fn policy_key(room: &str) -> String {
    format!("room-policy:{room}")
}
fn epoch_key(room: &str) -> String {
    format!("room-epoch:{room}")
}

#[derive(Clone)]
pub(super) struct Gate {
    origin: Url,
    auth: Webauthn,
}
impl Gate {
    pub fn new() -> Self {
        let origin = Url::parse(
            &std::env::var("ROOMS_PASSKEY_ORIGIN").unwrap_or_else(|_| "https://cc.me".into()),
        )
        .expect("valid Rooms passkey origin");
        let id = origin.domain().expect("passkey origin needs a domain");
        assert!(origin.scheme() == "https" || (id == "localhost" && origin.scheme() == "http"));
        let auth = WebauthnBuilder::new(id, &origin)
            .expect("valid Rooms RP")
            .rp_name("cc.me Rooms")
            .build()
            .expect("initialize Rooms passkeys");
        Self { origin, auth }
    }
    fn check(&self, room: &str, headers: &HeaderMap) -> Answer<()> {
        if room.len() != 43
            || !URL_SAFE_NO_PAD
                .decode(room)
                .is_ok_and(|raw| raw.len() == 32)
        {
            return Err(invalid());
        }
        if !same_origin(headers)
            || headers.get(header::ORIGIN).and_then(|v| v.to_str().ok())
                != Some(&self.origin.origin().ascii_serialization())
        {
            return Err(denied());
        }
        Ok(())
    }
}

#[derive(Serialize, Deserialize, Copy, Clone, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Role {
    Waiting,
    Member,
    Nominated,
    Admin,
}

#[derive(Serialize, Deserialize)]
struct Person {
    id: Uuid,
    // Older memberships used the member ID itself to authenticate signaling.
    admission: Option<Uuid>,
    label: String,
    role: Role,
    agreed: Option<Uuid>,
    key: Option<Passkey>,
    elevation: Option<Uuid>,
}
#[derive(Serialize, Deserialize)]
struct Policy {
    title: Option<String>,
    people: Vec<Person>,
    code: Option<String>,
    revision: Option<Uuid>,
    epoch: Uuid,
    #[serde(default)]
    legacy_video: bool,
}
impl Policy {
    fn member(&self, id: Uuid) -> Option<&Person> {
        self.people.iter().find(|p| p.id == id)
    }
    fn admins(&self) -> usize {
        self.people.iter().filter(|p| p.role == Role::Admin).count()
    }
    fn agrees(&self, p: &Person) -> bool {
        self.code.is_none() || p.agreed == self.revision
    }
    fn admin(&self, s: &Session) -> bool {
        self.member(s.id).is_some_and(|p| {
            p.role == Role::Admin && p.elevation.is_some() && p.elevation == s.elevation
        })
    }
    fn admitted(&self, s: &Session) -> bool {
        self.member(s.id)
            .is_some_and(|p| matches!(p.role, Role::Member | Role::Nominated) || self.admin(s))
    }
    fn state(&self, s: &Session) -> Value {
        let admin = self.admin(s);
        let me = self.member(s.id);
        let role = me.map(|p| p.role);
        let stale = me.is_some_and(|p| p.role == Role::Waiting && !self.agrees(p));
        let people: Vec<_> = self
            .people
            .iter()
            .filter(|p| admin && (p.role != Role::Waiting || self.agrees(p)))
            .map(|p| json!({"id":p.id,"label":p.label,"role":p.role}))
            .collect();
        json!({"exists":true,"me":s.id,"role":role,"stale":stale,"admitted":self.admitted(s),"admin":admin,"people":people,"title":self.title,"admins":self.admins(),"code":self.code,"revision":self.revision})
    }
}
#[derive(Serialize, Deserialize)]
struct Session {
    id: Uuid,
    elevation: Option<Uuid>,
    until: u64,
}
struct Browser {
    key: String,
    record: Record,
    session: Session,
}
fn cookie_key(room: &str, headers: &HeaderMap) -> Option<String> {
    let token = headers
        .get(header::COOKIE)?
        .to_str()
        .ok()?
        .split(';')
        .map(str::trim)
        .find_map(|s| s.strip_prefix("cc_room="))?;
    Some(format!("room-session:{room}:{}", message_owner(token)?))
}
async fn browser(db: &Store, room: &str, headers: &HeaderMap) -> Answer<Option<Browser>> {
    let Some(key) = cookie_key(room, headers) else {
        return Ok(None);
    };
    let Some(record) = db.get(&key).await.map_err(unavailable)? else {
        return Ok(None);
    };
    let session: Session = record.decode().map_err(unavailable)?;
    Ok((session.until > unix_seconds()).then_some(Browser {
        key,
        record,
        session,
    }))
}
fn new_session(
    room: &str,
    id: Uuid,
    elevation: Option<Uuid>,
    secure: bool,
) -> Answer<(Write, String)> {
    use ring::rand::{SecureRandom, SystemRandom};
    let mut bytes = [0; 32];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| invalid())?;
    let token = URL_SAFE_NO_PAD.encode(bytes);
    let key = format!("room-session:{room}:{}", message_owner(&token).unwrap());
    let session = Session {
        id,
        elevation,
        until: unix_seconds() + SESSION_SECONDS,
    };
    let secure = if secure { "; Secure" } else { "" };
    Ok((
        Write::put(&key, None, &session, expiry(SESSION_SECONDS)).map_err(unavailable)?,
        format!(
            "cc_room={token}; Path=/rooms/access/{room}; Max-Age={SESSION_SECONDS}; HttpOnly; SameSite=Strict{secure}"
        ),
    ))
}
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub(super) enum Command {
    State,
    Wipe,
    DeleteMessage {
        id: u32,
        revision: u32,
    },
    Request {
        label: String,
        accepted: Option<Uuid>,
    },
    SetLabel {
        label: String,
    },
    SetTitle {
        previous: Option<String>,
        data: String,
    },
    SetCode {
        data: Option<String>,
        revision: Option<Uuid>,
    },
    Decide {
        action: String,
        person: Uuid,
        revision: Option<Uuid>,
    },
    Register {
        setup: Option<String>,
        label: String,
    },
    Registered {
        credential: RegisterPublicKeyCredential,
    },
    Login,
    Authenticated {
        credential: PublicKeyCredential,
    },
}
#[derive(Serialize, Deserialize)]
enum Ceremony {
    Register {
        state: PasskeyRegistration,
        creating: bool,
        label: String,
    },
    Login(PasskeyAuthentication),
}

pub(super) fn routes() -> Router<RoomService> {
    Router::new()
        .route("/rooms/access/{room}", post(access))
        .route("/rooms/access/{room}/socket", get(socket))
        .layer(DefaultBodyLimit::max(96 * 1024))
}
async fn access(
    State(svc): State<RoomService>,
    Path(room): Path<String>,
    headers: HeaderMap,
    command: Result<Json<Command>, JsonRejection>,
) -> Answer<Response> {
    let Json(cmd) = command.map_err(|e| error(e.status(), "Invalid room access request."))?;
    let gate = &svc.gate;
    gate.check(&room, &headers)?;
    let db = &svc.db;
    let pk = policy_key(&room);
    let prior = db.get(&pk).await.map_err(unavailable)?;
    let mut policy: Option<Policy> = prior
        .as_ref()
        .map(Record::decode)
        .transpose()
        .map_err(unavailable)?;
    let secure = gate.origin.scheme() == "https";
    let Some(b) = browser(db, &room, &headers).await? else {
        if !matches!(cmd, Command::State) {
            return Err(error(
                StatusCode::UNAUTHORIZED,
                "Refresh room access and try again.",
            ));
        }
        let id = Uuid::new_v4();
        let (write, cookie) = new_session(&room, id, None, secure)?;
        commit(db, vec![write]).await?;
        let state = policy
            .as_ref()
            .map(|p| {
                p.state(&Session {
                    id,
                    elevation: None,
                    until: 0,
                })
            })
            .unwrap_or(json!({"exists":false}));
        return Ok(reply(state, Some(cookie)));
    };
    let session = &b.session;
    let id = session.id;
    let ck = format!("room-ceremony:{}", b.key);
    let mut writes = Vec::new();
    let mut cookie = None;
    let response = match cmd {
        Command::State => policy
            .as_ref()
            .map(|p| p.state(session))
            .unwrap_or(json!({"exists":false})),
        action @ (Command::Wipe | Command::DeleteMessage { .. }) => {
            let prior = prior.as_ref().ok_or_else(denied)?;
            if !policy.as_ref().is_some_and(|p| p.admin(session)) {
                return Err(denied());
            }
            let mut args = json!({
                "room": room, "policy_version": prior.version,
                "session_key": b.key, "session_version": b.record.version
            });
            let mutation = if let Command::DeleteMessage { id, revision } = action {
                args["id"] = json!(id);
                args["revision"] = json!(revision);
                "room_delete_moderated"
            } else {
                "room_wipe_moderated"
            };
            let applied: bool = db.mutate(mutation, &args).await.map_err(unavailable)?;
            if !applied {
                return Err(conflict());
            }
            json!({"ok":true})
        }
        Command::Register { setup, label } => {
            if !encoded(&label, 1024) {
                return Err(invalid());
            }
            let creating = policy.is_none();
            if creating {
                if setup.as_deref().and_then(message_owner).as_deref() != Some(&room) {
                    return Err(denied());
                }
            } else if !policy
                .as_ref()
                .and_then(|p| p.member(id))
                .is_some_and(|p| p.role == Role::Nominated)
            {
                return Err(denied());
            }
            let exclude = policy.as_ref().map(|p| {
                p.people
                    .iter()
                    .filter_map(|p| p.key.as_ref().map(|k| k.cred_id().clone()))
                    .collect()
            });
            let name = format!("Room admin {}", &id.to_string()[..8]);
            let (options, state) = gate
                .auth
                .start_passkey_registration(id, &name, &name, exclude)
                .map_err(auth_error)?;
            db.replace(
                &ck,
                &Ceremony::Register {
                    state,
                    creating,
                    label,
                },
                expiry(180),
            )
            .await
            .map_err(unavailable)?;
            json!({"options":options.public_key})
        }
        Command::Login => {
            let p = policy.as_ref().ok_or_else(denied)?;
            let keys = p
                .people
                .iter()
                .filter(|p| p.role == Role::Admin)
                .filter_map(|p| p.key.clone())
                .collect::<Vec<_>>();
            let (options, state) = gate
                .auth
                .start_passkey_authentication(&keys)
                .map_err(auth_error)?;
            db.replace(&ck, &Ceremony::Login(state), expiry(180))
                .await
                .map_err(unavailable)?;
            json!({"options":options.public_key})
        }
        Command::Registered { .. } | Command::Authenticated { .. } => {
            let challenge = db
                .get(&ck)
                .await
                .map_err(unavailable)?
                .ok_or_else(|| auth_error(()))?;
            if challenge.expires.unwrap_or_default() <= (unix_seconds() * 1000) as f64 {
                return Err(auth_error(()));
            }
            let ceremony: Ceremony = challenge.decode().map_err(unavailable)?;
            let (member, elevation) = match (cmd, ceremony) {
                (
                    Command::Registered { credential },
                    Ceremony::Register {
                        state,
                        creating,
                        label,
                    },
                ) => {
                    if creating != policy.is_none() {
                        return Err(conflict());
                    }
                    let passkey = gate
                        .auth
                        .finish_passkey_registration(&credential, &state)
                        .map_err(auth_error)?;
                    let credential_key = format!(
                        "room-credential:{}",
                        URL_SAFE_NO_PAD.encode(ring::digest::digest(
                            &ring::digest::SHA256,
                            passkey.cred_id().as_ref()
                        ))
                    );
                    writes.push(Write::put(&credential_key, None, &id, None).map_err(unavailable)?);
                    let p = policy.get_or_insert_with(|| Policy {
                        title: None,
                        people: vec![],
                        code: None,
                        revision: None,
                        epoch: Uuid::new_v4(),
                        legacy_video: false,
                    });
                    if creating {
                        p.people.push(Person {
                            id,
                            admission: Some(Uuid::new_v4()),
                            label,
                            role: Role::Nominated,
                            agreed: None,
                            key: None,
                            elevation: None,
                        });
                    }
                    let person = p
                        .people
                        .iter_mut()
                        .find(|p| p.id == id && p.role == Role::Nominated)
                        .ok_or_else(denied)?;
                    let elevation = Uuid::new_v4();
                    person.role = Role::Admin;
                    person.key = Some(passkey);
                    person.elevation = Some(elevation);
                    (id, elevation)
                }
                (Command::Authenticated { credential }, Ceremony::Login(state)) => {
                    let auth = gate
                        .auth
                        .finish_passkey_authentication(&credential, &state)
                        .map_err(auth_error)?;
                    let p = policy.as_mut().ok_or_else(denied)?;
                    let person = p
                        .people
                        .iter_mut()
                        .find(|p| {
                            p.role == Role::Admin
                                && p.key
                                    .as_ref()
                                    .is_some_and(|k| k.cred_id() == auth.cred_id())
                        })
                        .ok_or_else(denied)?;
                    person.key.as_mut().unwrap().update_credential(&auth);
                    (person.id, person.elevation.ok_or_else(denied)?)
                }
                _ => return Err(auth_error(())),
            };
            let (write, new_cookie) = new_session(&room, member, Some(elevation), secure)?;
            writes.extend([
                write,
                Write::delete(&ck, &challenge),
                Write::delete(&b.key, &b.record),
            ]);
            cookie = Some(new_cookie);
            writes.push(
                Write::put(&pk, prior.as_ref(), policy.as_ref().unwrap(), None)
                    .map_err(unavailable)?,
            );
            json!({"ok":true})
        }
        other => {
            let p = policy.as_mut().ok_or_else(denied)?;
            match other {
                Command::SetLabel { label } => {
                    if !p.admitted(session) {
                        return Err(denied());
                    }
                    if !encoded(&label, 1024) {
                        return Err(invalid());
                    }
                    p.people
                        .iter_mut()
                        .find(|person| person.id == id)
                        .ok_or_else(denied)?
                        .label = label;
                }
                Command::Request { label, accepted } => {
                    if !encoded(&label, 1024) || (p.code.is_some() && p.revision != accepted) {
                        return Err(conflict());
                    }
                    if let Some(person) = p.people.iter_mut().find(|p| p.id == id) {
                        if person.role != Role::Waiting {
                            return Err(conflict());
                        }
                        person.label = label;
                        person.agreed = accepted;
                    } else {
                        p.people.push(Person {
                            id,
                            admission: Some(Uuid::new_v4()),
                            label,
                            role: Role::Waiting,
                            agreed: accepted,
                            key: None,
                            elevation: None,
                        });
                    }
                }
                Command::SetTitle { previous, data } => {
                    if !p.admin(session) {
                        return Err(denied());
                    }
                    if p.title != previous {
                        return Err(conflict());
                    }
                    if !encoded(&data, 2048) {
                        return Err(invalid());
                    }
                    p.title = Some(data);
                }
                Command::SetCode { data, revision } => {
                    if !p.admin(session) {
                        return Err(denied());
                    }
                    if revision != p.revision {
                        return Err(conflict());
                    }
                    if data.as_ref().is_some_and(|s| !encoded(s, 32_000)) {
                        return Err(invalid());
                    }
                    p.code = data;
                    p.revision = Some(Uuid::new_v4());
                }
                Command::Decide {
                    action,
                    person,
                    revision,
                } => {
                    if !p.admin(session) {
                        return Err(denied());
                    }
                    let i = p
                        .people
                        .iter()
                        .position(|u| u.id == person)
                        .ok_or_else(conflict)?;
                    let role = p.people[i].role;
                    if role == Role::Admin && p.admins() == 1 {
                        return Err(error(
                            StatusCode::CONFLICT,
                            "The room needs at least one active admin.",
                        ));
                    }
                    match (action.as_str(), role) {
                        ("approve", Role::Waiting)
                            if p.agrees(&p.people[i]) && revision == p.revision =>
                        {
                            p.people[i].role = Role::Member
                        }
                        ("promote", Role::Member) => p.people[i].role = Role::Nominated,
                        ("demote", Role::Admin | Role::Nominated) => {
                            p.people[i].role = Role::Member;
                            p.people[i].elevation = None;
                            p.people[i].key = None;
                        }
                        ("kick", _) => {
                            p.people.remove(i);
                        }
                        _ => return Err(conflict()),
                    }
                    if action == "kick" && role != Role::Waiting {
                        // Only a previously admitted member could know the current media key.
                        p.legacy_video = false;
                        let ek = epoch_key(&room);
                        let previous = db.get(&ek).await.map_err(unavailable)?;
                        p.epoch = Uuid::new_v4();
                        writes.push(
                            Write::put(&ek, previous.as_ref(), &p.epoch, None)
                                .map_err(unavailable)?,
                        );
                    }
                }
                _ => return Err(invalid()),
            }
            writes.push(Write::put(&pk, prior.as_ref(), p, None).map_err(unavailable)?);
            p.state(session)
        }
    };
    if !writes.is_empty() {
        commit(db, writes).await?
    }
    Ok(reply(response, cookie))
}
async fn commit(db: &Store, writes: Vec<Write>) -> Answer<()> {
    if db.commit(writes).await.map_err(unavailable)? {
        Ok(())
    } else {
        Err(conflict())
    }
}
fn reply(value: Value, cookie: Option<String>) -> Response {
    let mut response = Json(value).into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    if let Some(cookie) = cookie {
        response
            .headers_mut()
            .insert(header::SET_COOKIE, cookie.parse().unwrap());
    }
    response
}

pub(super) struct Grant {
    room: String,
    session: Session,
    admission: Uuid,
    continuous: bool,
    version: String,
    members: BTreeMap<Uuid, Uuid>,
    epoch: Uuid,
    legacy_video: bool,
}

impl Grant {
    fn new(
        room: String,
        session: Session,
        continuous: bool,
        policy: &Policy,
        version: String,
    ) -> Option<Self> {
        if !policy.admitted(&session) {
            return None;
        }
        let admission = policy.member(session.id)?.admission.unwrap_or(session.id);
        Some(Self {
            room,
            session,
            continuous,
            admission,
            version,
            members: Self::members(policy),
            epoch: policy.epoch,
            legacy_video: policy.legacy_video,
        })
    }

    fn members(policy: &Policy) -> BTreeMap<Uuid, Uuid> {
        policy
            .people
            .iter()
            .filter(|p| p.role != Role::Waiting)
            .map(|p| (p.admission.unwrap_or(p.id), p.id))
            .collect()
    }

    pub fn member(&self) -> Uuid {
        self.session.id
    }
    pub fn admission(&self) -> Uuid {
        self.admission
    }
    pub fn signal_member(&self, admission: Uuid) -> Option<Uuid> {
        self.members.get(&admission).copied()
    }

    // Modern clients keep their relay connection and rotate its E2EE key.
    // Legacy clients only understand a fresh, isolated relay room.
    pub fn relay_epoch(&self) -> Uuid {
        if self.legacy_video || !self.continuous {
            self.epoch
        } else {
            Uuid::nil()
        }
    }
    pub fn media(&self) -> Option<Value> {
        self.continuous
            .then(|| json!({"epoch":self.epoch, "legacy":self.legacy_video}))
    }
    pub fn watch_key(&self) -> String {
        policy_key(&self.room)
    }

    fn still_admitted(&self, policy: &Policy) -> bool {
        policy.admitted(&self.session)
            && policy
                .member(self.member())
                .is_some_and(|p| p.admission.unwrap_or(p.id) == self.admission)
            && (self.continuous || self.epoch == policy.epoch)
    }

    pub async fn refresh(
        &mut self,
        db: &Store,
        socket: &mut WebSocket,
    ) -> Result<bool, flower_client::FlowerError> {
        if self.session.until <= unix_seconds() {
            return Ok(false);
        }
        let Some(record) = db.get(&self.watch_key()).await? else {
            return Ok(false);
        };
        if record.version == self.version {
            return Ok(true);
        }
        let policy: Policy = record.decode()?;
        if !self.still_admitted(&policy) {
            return Ok(false);
        }
        let members = Self::members(&policy);
        let removed: Vec<_> = self
            .members
            .iter()
            .filter(|(key, _)| !members.contains_key(key))
            .map(|(_, id)| *id)
            .collect();
        let media_changed = self.epoch != policy.epoch || self.legacy_video != policy.legacy_video;
        self.members = members;
        self.epoch = policy.epoch;
        self.legacy_video = policy.legacy_video;
        self.version = record.version;
        if self.continuous && (media_changed || !removed.is_empty()) {
            return Ok(send_json(
                socket,
                json!({"removedMembers":removed, "mediaAccess":self.media()}),
            )
            .await);
        }
        Ok(true)
    }
}

#[derive(Deserialize, Default)]
struct SocketOptions {
    #[serde(default)]
    continuity: bool,
}

async fn socket(
    State(svc): State<RoomService>,
    Path(room): Path<String>,
    axum::extract::Query(options): axum::extract::Query<SocketOptions>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Answer<Response> {
    svc.gate.check(&room, &headers)?;
    let b = browser(&svc.db, &room, &headers)
        .await?
        .ok_or_else(denied)?;
    let key = policy_key(&room);
    let record = svc
        .db
        .get(&key)
        .await
        .map_err(unavailable)?
        .ok_or_else(denied)?;
    let mut policy: Policy = record.decode().map_err(unavailable)?;
    if !policy.admitted(&b.session) {
        return Err(denied());
    }
    if !options.continuity && !policy.legacy_video && svc.broker.is_some() {
        policy.legacy_video = true;
        commit(
            &svc.db,
            vec![Write::put(&key, Some(&record), &policy, None).map_err(unavailable)?],
        )
        .await?;
    }
    let grant = Grant::new(
        room.clone(),
        b.session,
        options.continuity,
        &policy,
        record.version,
    )
    .ok_or_else(denied)?;
    Ok(upgrade(svc, format!("mod/{room}"), ws, Some(grant)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn admission_requires_current_consent_and_admin_session() {
        let Ok(endpoint) = std::env::var("FLOWER_TEST_ENDPOINT") else {
            return;
        };
        let db = Store::new(
            &endpoint,
            std::env::var("FLOWER_TEST_DATABASE").unwrap_or_else(|_| "cc-me-test".into()),
            std::env::var("FLOWER_CC_ME_TOKEN").ok(),
        )
        .unwrap();
        let service = RoomService {
            db: db.clone(),
            sockets: Arc::new(Semaphore::new(2)),
            turn_key: None,
            broker: None,
            gate: Gate::new(),
        };
        let room = URL_SAFE_NO_PAD.encode(ring::digest::digest(
            &ring::digest::SHA256,
            Uuid::new_v4().as_bytes(),
        ));
        let admin = Uuid::new_v4();
        let guest = Uuid::new_v4();
        let elevation = Uuid::new_v4();
        let mut policy = Policy {
            title: None,
            people: vec![Person {
                id: admin,
                admission: None,
                label: "encrypted".into(),
                role: Role::Admin,
                agreed: None,
                key: None,
                elevation: Some(elevation),
            }],
            code: Some("encrypted rules".into()),
            revision: Some(Uuid::new_v4()),
            epoch: Uuid::new_v4(),
            legacy_video: false,
        };
        // The next applicant should be admitted even with 512 existing records.
        policy.people.extend((1..512).map(|_| Person {
            id: Uuid::new_v4(),
            admission: Some(Uuid::new_v4()),
            label: "encrypted".into(),
            role: Role::Member,
            agreed: policy.revision,
            key: None,
            elevation: None,
        }));
        let (a, ac) = new_session(&room, admin, Some(elevation), true).unwrap();
        let (b, bc) = new_session(&room, guest, None, true).unwrap();
        commit(
            &db,
            vec![
                a,
                b,
                Write::put(&policy_key(&room), None, &policy, None).unwrap(),
            ],
        )
        .await
        .unwrap();
        let call = |cookie: &str, cmd: Command| {
            let mut h = HeaderMap::new();
            h.insert(
                header::ORIGIN,
                service
                    .gate
                    .origin
                    .origin()
                    .ascii_serialization()
                    .parse()
                    .unwrap(),
            );
            h.insert(
                header::HOST,
                service.gate.origin.authority().parse().unwrap(),
            );
            h.insert(
                header::COOKIE,
                cookie.split(';').next().unwrap().parse().unwrap(),
            );
            access(State(service.clone()), Path(room.clone()), h, Ok(Json(cmd)))
        };
        let set_title = || Command::SetTitle {
            previous: None,
            data: "e".repeat(64),
        };
        assert_eq!(
            call(&bc, set_title()).await.unwrap_err().0,
            StatusCode::FORBIDDEN
        );
        call(&ac, set_title()).await.unwrap();
        assert_eq!(
            call(&ac, set_title()).await.unwrap_err().0,
            StatusCode::CONFLICT
        );
        let titled: Policy = db
            .get(&policy_key(&room))
            .await
            .unwrap()
            .unwrap()
            .decode()
            .unwrap();
        assert_eq!(titled.title, Some("e".repeat(64)));
        assert_eq!(titled.revision, policy.revision);
        let label = "A".repeat(60);
        assert_eq!(
            call(
                &bc,
                Command::Request {
                    label: label.clone(),
                    accepted: None
                }
            )
            .await
            .unwrap_err()
            .0,
            StatusCode::CONFLICT
        );
        call(
            &bc,
            Command::Request {
                label: label.clone(),
                accepted: policy.revision,
            },
        )
        .await
        .unwrap();
        assert_eq!(
            call(
                &bc,
                Command::Decide {
                    action: "approve".into(),
                    person: guest,
                    revision: policy.revision
                }
            )
            .await
            .unwrap_err()
            .0,
            StatusCode::FORBIDDEN
        );
        call(
            &ac,
            Command::SetCode {
                data: Some("B".repeat(60)),
                revision: policy.revision,
            },
        )
        .await
        .unwrap();
        assert_eq!(
            call(
                &ac,
                Command::Decide {
                    action: "approve".into(),
                    person: guest,
                    revision: policy.revision
                }
            )
            .await
            .unwrap_err()
            .0,
            StatusCode::CONFLICT
        );
        let revised: Policy = db
            .get(&policy_key(&room))
            .await
            .unwrap()
            .unwrap()
            .decode()
            .unwrap();
        call(
            &bc,
            Command::Request {
                label: label.clone(),
                accepted: revised.revision,
            },
        )
        .await
        .unwrap();
        call(
            &ac,
            Command::Decide {
                action: "approve".into(),
                person: guest,
                revision: revised.revision,
            },
        )
        .await
        .unwrap();
        // A member can read the chat but cannot clear it. A wipe must use a
        // current admin session and publish the same history update as an open room.
        let chat = format!("mod/{room}");
        db.mutate::<()>(
            "room_write",
            &json!({"room":chat,"kind":"message","data":"ciphertext"}),
        )
        .await
        .unwrap();
        assert_eq!(
            call(&bc, Command::Wipe).await.unwrap_err().0,
            StatusCode::FORBIDDEN
        );
        assert!(
            db.mutate::<()>(
                "room_write",
                &json!({"room":chat,"kind":"wipe","data":null})
            )
            .await
            .is_err()
        );
        let history_args = json!({"room":chat,"before":null});
        let history = || db.query::<History>("room_history", &history_args);
        let first = history().await.unwrap().messages[0].index.unwrap();
        db.mutate::<()>(
            "room_write",
            &json!({"room":chat,"kind":"message","data":"second ciphertext"}),
        )
        .await
        .unwrap();
        let delete = |revision| Command::DeleteMessage {
            id: first,
            revision,
        };
        assert_eq!(
            call(&bc, delete(0)).await.unwrap_err().0,
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            call(&ac, delete(1)).await.unwrap_err().0,
            StatusCode::CONFLICT
        );
        assert_eq!(history().await.unwrap().messages.len(), 2);
        call(&ac, delete(0)).await.unwrap();
        let remaining = history().await.unwrap().messages;
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].data, "second ciphertext");
        assert_eq!(
            call(&ac, delete(0)).await.unwrap_err().0,
            StatusCode::CONFLICT
        );
        call(&ac, Command::Wipe).await.unwrap();
        assert!(history().await.unwrap().messages.is_empty());

        let latest = db.get(&policy_key(&room)).await.unwrap().unwrap();
        let session = Session {
            id: guest,
            elevation: None,
            until: unix_seconds() + 120,
        };
        let grant = Grant::new(
            room.clone(),
            session,
            true,
            &latest.decode().unwrap(),
            latest.version,
        )
        .unwrap();
        call(
            &ac,
            Command::Decide {
                action: "kick".into(),
                person: guest,
                revision: revised.revision,
            },
        )
        .await
        .unwrap();
        let kicked: Policy = db
            .get(&policy_key(&room))
            .await
            .unwrap()
            .unwrap()
            .decode()
            .unwrap();
        assert!(!grant.still_admitted(&kicked));
        assert_ne!(kicked.epoch, grant.epoch);
        call(
            &bc,
            Command::Request {
                label: label.clone(),
                accepted: revised.revision,
            },
        )
        .await
        .unwrap();
        call(
            &ac,
            Command::Decide {
                action: "approve".into(),
                person: guest,
                revision: revised.revision,
            },
        )
        .await
        .unwrap();
        let readmitted: Policy = db
            .get(&policy_key(&room))
            .await
            .unwrap()
            .unwrap()
            .decode()
            .unwrap();
        assert!(readmitted.admitted(&grant.session));
        assert!(!grant.still_admitted(&readmitted));
        assert_eq!(
            call(
                &ac,
                Command::Decide {
                    action: "demote".into(),
                    person: admin,
                    revision: revised.revision
                }
            )
            .await
            .unwrap_err()
            .0,
            StatusCode::CONFLICT
        );
    }
}
