extern crate alloc;

#[flower_sdk::application]
mod storage {
    use std::time::Duration;

    use flower_sdk::auth::{Access, AuthRequest, Authentication, Authorization, Principal};
    use flower_sdk::crypto::{hex_decode, hex_encode};
    use flower_sdk::prelude::*;
    use flower_sdk::timer::Timers;
    use flower_sdk::{ReadCtx, Value};
    use subtle::ConstantTimeEq;

    #[derive(FlowerType)]
    pub struct Record {
        pub version: String,
        pub data: Value,
        pub expires: Option<f64>,
    }

    #[derive(FlowerType)]
    pub struct Write {
        pub key: String,
        pub expected: Option<String>,
        pub value: Option<Record>,
    }

    #[collection(name = "records", key = String, value = Record)]
    pub struct Records;

    #[collection(name = "settings", key = String, value = String)]
    pub struct Settings;

    fn authenticate(
        ctx: &mut QueryCtx<'_, '_>,
        credentials: &Value,
        request: &AuthRequest,
    ) -> Result<Option<Principal>> {
        if let Some(principal) = &request.principal {
            return Ok(Some(principal.clone()));
        }
        let Some(Value::String(token)) = credentials.as_object().and_then(|c| c.get("bearer"))
        else {
            return Ok(None);
        };
        if token.len() != 64 {
            return Ok(None);
        }
        let Some(configured) = Settings::get(ctx, &"service-token".to_owned())? else {
            return Ok(None);
        };
        let expected = hex_decode(&configured)?;
        let actual = ctx.crypto().sha256(token.as_bytes())?;
        if bool::from(actual.as_slice().ct_eq(&expected)) {
            return Principal::new("cc-me-service".to_owned(), None, None).map(Some);
        }
        Ok(None)
    }

    fn is_admin(_: &mut QueryCtx<'_, '_>, caller: Option<&Principal>, _: &Value) -> Result<bool> {
        Ok(caller.is_some_and(|p| p.subject == "cc-me-admin"))
    }

    #[component]
    static AUTH: Authorization = Authorization {
        authenticate: Authentication::Callback(authenticate),
        default: Access::Authenticated,
        sessions: Access::Authenticated,
        methods: &[],
    };

    #[mutation(http, access = is_admin)]
    pub fn configure(ctx: &mut MutationCtx<'_, '_>, token_hash: String) -> Result<()> {
        if hex_decode(&token_hash)?.len() != 32 {
            return Err(fail("invalid_token_hash", "Expected a hex SHA-256 digest"));
        }
        let today = utc_day(ctx.clock()?);
        start_room_activity(ctx, today)?;
        Settings::set(ctx, &"service-token".to_owned(), &token_hash)
    }

    #[query(http)]
    pub fn read(ctx: &mut QueryCtx<'_, '_>, keys: Vec<String>) -> Result<Vec<Option<Record>>> {
        keys.iter().map(|key| Records::get(ctx, key)).collect()
    }

    // A watch on a version avoids copying an entire inbox or lease pool to tell
    // another cc.me process that its wait condition might have changed.
    #[query(http)]
    pub fn version(ctx: &mut QueryCtx<'_, '_>, key: String) -> Result<Option<String>> {
        Ok(Records::get(ctx, &key)?.map(|record| record.version))
    }

    #[mutation(http)]
    pub fn commit(ctx: &mut MutationCtx<'_, '_>, writes: Vec<Write>) -> Result<bool> {
        for write in &writes {
            let version = Records::get(ctx, &write.key)?.map(|record| record.version);
            if version != write.expected {
                return Ok(false);
            }
        }
        for write in writes {
            match write.value {
                Some(value) => {
                    if let Some(expires) = value.expires {
                        let digest = ctx.crypto().sha256(write.key.as_bytes())?;
                        let timer = format!("record-{}", hex_encode(&digest));
                        Timers::at(
                            ctx,
                            &timer,
                            expires as u64,
                            &EXPIRE,
                            &ExpireArgs {
                                key: write.key.clone(),
                                version: value.version.clone(),
                            },
                        )?;
                    }
                    Records::set(ctx, &write.key, &value)?;
                }
                None => Records::delete(ctx, &write.key)?,
            }
        }
        Ok(true)
    }

    #[mutation]
    fn expire(ctx: &mut MutationCtx<'_, '_>, key: String, version: String) -> Result<()> {
        if Records::get(ctx, &key)?.is_some_and(|record| record.version == version) {
            Records::delete(ctx, &key)?;
        }
        Ok(())
    }

    const ROOM_PAGE: u32 = 32;
    const ROOM_RELAY_WINDOW: u32 = 96;

    #[derive(Default, FlowerType)]
    pub struct Room {
        first: u32,
        next: u32,
        event: u32,
        purged: u32,
        #[flower(default)]
        activity_day: Option<u32>,
        #[flower(default)]
        title: Option<String>,
    }

    #[derive(FlowerType)]
    pub struct Reaction {
        pub owner: String,
        pub data: String,
    }

    #[derive(FlowerType)]
    pub struct RoomMessage {
        #[flower(default)]
        pub member: Option<String>,
        #[flower(default)]
        pub index: Option<u32>,
        #[flower(default)]
        pub owner: Option<String>,
        #[flower(default)]
        pub revision: u32,
        #[flower(default)]
        pub reactions: Vec<Reaction>,
        pub timestamp: f64,
        pub data: String,
    }

    #[derive(Default, FlowerType)]
    pub struct RoomEvent {
        #[flower(default)]
        pub member: Option<String>,
        pub index: u32,
        pub signal: Option<String>,
        pub message: Option<RoomMessage>,
        #[flower(default)]
        pub posted: Option<u32>,
        #[flower(default)]
        pub changed: Option<u32>,
        pub wiped: bool,
        #[flower(default)]
        pub title: Option<String>,
    }

    #[derive(FlowerType)]
    pub struct History {
        pub title: Option<String>,
        pub messages: Vec<RoomMessage>,
        pub before: Option<u32>,
        pub cursor: u32,
    }

    #[derive(FlowerType)]
    pub struct Events {
        pub events: Vec<RoomEvent>,
        pub cursor: u32,
        pub reset: bool,
    }

    #[collection(name = "rooms", key = String, value = Room)]
    pub struct Rooms;

    #[collection(name = "chat_messages", key = (String, u32), value = RoomMessage)]
    pub struct ChatMessages;

    #[collection(name = "room_events", key = (String, u32), value = RoomEvent)]
    pub struct RoomEvents;

    const ACTIVITY_DAYS: u32 = 30;
    const DAY_MS: u64 = 86_400_000;
    const ACTIVITY_START: &str = "room-activity-start-day";

    #[derive(Default, FlowerType)]
    pub struct ActivityDay {
        pub day: u32,
        pub active_rooms: u64,
        pub messages: u64,
        pub events: u64,
    }

    #[derive(FlowerType)]
    pub struct ActivityWindow {
        pub today: u32,
        pub since: Option<u32>,
        pub days: Vec<ActivityDay>,
    }

    // A bounded ring contains site-wide totals only. Empty, observed days are
    // returned as zero. Dates before collection began are omitted.
    #[collection(name = "room_activity_days", key = u32, value = ActivityDay)]
    pub struct ActivityDays;

    fn utc_day(milliseconds: f64) -> u32 {
        (milliseconds as u64 / DAY_MS) as u32
    }

    fn start_room_activity(ctx: &mut MutationCtx<'_, '_>, day: u32) -> Result<()> {
        let key = ACTIVITY_START.to_owned();
        if Settings::get(ctx, &key)?.is_none() {
            Settings::set(ctx, &key, &day.to_string())?;
        }
        Ok(())
    }

    #[query(http)]
    pub fn room_activity(ctx: &mut QueryCtx<'_, '_>) -> Result<ActivityWindow> {
        let today = utc_day(ctx.clock()?);
        let since = Settings::get(ctx, &ACTIVITY_START.to_owned())?
            .map(|value| {
                value
                    .parse::<u32>()
                    .map_err(|_| fail("invalid_day", "Invalid collection start"))
            })
            .transpose()?;
        let mut days = Vec::new();
        if let Some(since) = since {
            for day in since.max(today.saturating_sub(ACTIVITY_DAYS - 1))..=today {
                let counts = ActivityDays::get(ctx, &(day % ACTIVITY_DAYS))?
                    .filter(|counts| counts.day == day)
                    .unwrap_or(ActivityDay {
                        day,
                        ..Default::default()
                    });
                days.push(counts);
            }
        }
        Ok(ActivityWindow { today, since, days })
    }

    fn count_room_event(
        ctx: &mut MutationCtx<'_, '_>,
        room: &str,
        meta: &mut Room,
        posted: bool,
    ) -> Result<()> {
        let day = utc_day(ctx.clock()?);
        let slot = day % ACTIVITY_DAYS;
        let mut counts = match ActivityDays::get(ctx, &slot)? {
            Some(counts) if counts.day == day => counts,
            _ => {
                start_room_activity(ctx, day)?;
                ActivityDay {
                    day,
                    ..Default::default()
                }
            }
        };
        if meta.activity_day != Some(day) {
            counts.active_rooms += 1;
            meta.activity_day = Some(day);
            Timers::at(
                ctx,
                &format!("activity-{room}"),
                (u64::from(day) + 1) * DAY_MS,
                &FORGET_ACTIVITY_DAY,
                &ForgetActivityDayArgs {
                    room: room.to_owned(),
                    day,
                },
            )?;
        }
        counts.events += 1;
        counts.messages += u64::from(posted);
        ActivityDays::set(ctx, &slot, &counts)
    }

    // The deduplication marker only needs to live until the next UTC day.
    #[mutation]
    fn forget_activity_day(ctx: &mut MutationCtx<'_, '_>, room: String, day: u32) -> Result<()> {
        if let Some(mut meta) = Rooms::get(ctx, &room)?
            && meta.activity_day == Some(day)
        {
            meta.activity_day = None;
            Rooms::set(ctx, &room, &meta)?;
        }
        Ok(())
    }

    #[query(http)]
    pub fn room_history(
        ctx: &mut QueryCtx<'_, '_>,
        room: String,
        before: Option<u32>,
    ) -> Result<History> {
        let meta = Rooms::get(ctx, &room)?.unwrap_or_default();
        let end = before.unwrap_or(meta.next).clamp(meta.first, meta.next);
        let floor = end.saturating_sub(4 * ROOM_PAGE).max(meta.first);
        let mut start = end;
        let mut messages = Vec::new();
        while start > floor && messages.len() < ROOM_PAGE as usize {
            start -= 1;
            if let Some(mut message) = ChatMessages::get(ctx, &(room.clone(), start))? {
                message.index = Some(start);
                messages.push(message);
            }
        }
        messages.reverse();
        Ok(History {
            title: meta.title,
            messages,
            before: (start > meta.first).then_some(start),
            cursor: meta.event,
        })
    }

    #[query(http)]
    pub fn room_cursor(ctx: &mut QueryCtx<'_, '_>, room: String) -> Result<u32> {
        Ok(Rooms::get(ctx, &room)?.map_or(0, |meta| meta.event))
    }

    #[query(http)]
    pub fn room_events(ctx: &mut QueryCtx<'_, '_>, room: String, after: u32) -> Result<Events> {
        let meta = Rooms::get(ctx, &room)?.unwrap_or_default();
        let cursor = meta.event;
        let mut events = Vec::new();
        if after > cursor || cursor - after > ROOM_RELAY_WINDOW {
            return Ok(Events {
                events,
                cursor,
                reset: true,
            });
        }
        for index in after..cursor {
            if let Some(mut event) =
                RoomEvents::get(ctx, &(room.clone(), index % ROOM_RELAY_WINDOW))?
            {
                if event.index == index {
                    if let Some(id) = event.posted.or(event.changed) {
                        if id < meta.first {
                            continue;
                        }
                        event.message = ChatMessages::get(ctx, &(room.clone(), id))?;
                        if event.posted.is_some() && event.message.is_none() {
                            continue;
                        }
                    }
                    events.push(event);
                }
            }
        }
        Ok(Events {
            events,
            cursor,
            reset: false,
        })
    }

    #[mutation(http)]
    pub fn room_write(
        ctx: &mut MutationCtx<'_, '_>,
        room: String,
        kind: String,
        data: Option<String>,
    ) -> Result<()> {
        if kind == "wipe" && room.starts_with("mod/") {
            return Err(fail(
                "admin_required",
                "An admin session is required to clear this room",
            ));
        }
        write_room(ctx, room, kind.as_str(), data, None, None)
    }

    // The gateway verified the admin against these exact records. Check both
    // versions in the deletion transaction so demotion or expiry wins the race.
    #[mutation(http)]
    pub fn room_wipe_moderated(
        ctx: &mut MutationCtx<'_, '_>,
        room: String,
        policy_version: String,
        session_key: String,
        session_version: String,
    ) -> Result<bool> {
        let now = ctx.clock()?;
        if !session_key.starts_with(&format!("room-session:{room}:"))
            || !Records::get(ctx, &format!("room-policy:{room}"))?
                .is_some_and(|p| p.version == policy_version)
            || !Records::get(ctx, &session_key)?.is_some_and(|s| {
                s.version == session_version && s.expires.is_some_and(|expiry| expiry > now)
            })
        {
            return Ok(false);
        }
        write_room(ctx, format!("mod/{room}"), "wipe", None, None, None)?;
        Ok(true)
    }

    #[mutation(http)]
    pub fn room_post(
        ctx: &mut MutationCtx<'_, '_>,
        room: String,
        data: String,
        owner: String,
    ) -> Result<()> {
        if owner.len() != 43 {
            return Err(fail("invalid_owner", "Invalid message owner"));
        }
        write_room(ctx, room, "message", Some(data), Some(owner), None)
    }

    // Only the Rooms gateway holds the storage credential. It takes member from
    // the admitted WebSocket session, independently of the encrypted payload.
    #[mutation(http)]
    pub fn room_member_write(
        ctx: &mut MutationCtx<'_, '_>,
        room: String,
        kind: String,
        data: String,
        owner: Option<String>,
        member: String,
    ) -> Result<()> {
        if !room.starts_with("mod/")
            || member.len() != 36
            || !matches!(kind.as_str(), "message" | "signal")
            || owner.as_ref().is_some_and(|v| v.len() != 43)
        {
            return Err(fail("invalid_room_frame", "Invalid moderated room frame"));
        }
        write_room(ctx, room, &kind, Some(data), owner, Some(member))
    }

    fn write_room(
        ctx: &mut MutationCtx<'_, '_>,
        room: String,
        kind: &str,
        data: Option<String>,
        owner: Option<String>,
        member: Option<String>,
    ) -> Result<()> {
        let mut meta = Rooms::get(ctx, &room)?.unwrap_or_default();
        let mut event = RoomEvent {
            member: None,
            index: meta.event,
            posted: None,
            changed: None,
            signal: None,
            message: None,
            wiped: false,
            title: None,
        };
        match kind {
            "signal" if data.as_ref().is_some_and(|data| data.len() <= 24_000) => {
                event.member = member;
                event.signal = data
            }
            "message" if data.as_ref().is_some_and(|data| data.len() <= 40_000) => {
                let message = RoomMessage {
                    member,
                    index: Some(meta.next),
                    revision: 0,
                    reactions: Vec::new(),
                    owner,
                    timestamp: ctx.clock()?,
                    data: data.unwrap(),
                };
                ChatMessages::set(ctx, &(room.clone(), meta.next), &message)?;
                event.posted = Some(meta.next);
                meta.next = advance(meta.next)?;
            }
            "wipe" if data.is_none() => {
                meta.first = meta.next;
                event.wiped = true;
                if meta.purged < meta.first {
                    Timers::after(
                        ctx,
                        &format!("purge-{room}"),
                        Duration::from_millis(20),
                        &PURGE_CHAT,
                        &PurgeChatArgs { room: room.clone() },
                    )?;
                }
            }
            _ => return Err(fail("invalid_room_frame", "Invalid room frame")),
        }
        publish(ctx, room, meta, event)
    }

    #[mutation(http)]
    pub fn room_set_title(
        ctx: &mut MutationCtx<'_, '_>,
        room: String,
        previous: Option<String>,
        data: String,
    ) -> Result<bool> {
        let mut meta = Rooms::get(ctx, &room)?.unwrap_or_default();
        if room.starts_with("mod/") || data.len() > 2048 || meta.title != previous {
            return Ok(false);
        }
        meta.title = Some(data.clone());
        let event = RoomEvent {
            index: meta.event,
            title: Some(data),
            ..RoomEvent::default()
        };
        publish(ctx, room, meta, event)?;
        Ok(true)
    }

    // The gateway derives owner from a private editing token supplied over TLS.
    // The revision check and update run in the same Flower transaction.
    #[mutation(http)]
    pub fn room_revise(
        ctx: &mut MutationCtx<'_, '_>,
        room: String,
        id: u32,
        revision: u32,
        owner: String,
        data: Option<String>,
    ) -> Result<bool> {
        let meta = Rooms::get(ctx, &room)?.unwrap_or_default();
        if id < meta.first || id >= meta.next {
            return Ok(false);
        }
        let key = (room.clone(), id);
        let Some(mut message) = ChatMessages::get(ctx, &key)? else {
            return Ok(false);
        };
        if message.revision != revision || message.owner.as_deref() != Some(&owner) {
            return Ok(false);
        }
        if let Some(data) = data {
            if data.len() > 40_000 {
                return Ok(false);
            }
            message.data = data;
            message.revision = advance(revision)?;
            ChatMessages::set(ctx, &key, &message)?;
        } else {
            ChatMessages::delete(ctx, &key)?;
        }
        publish_change(ctx, room, meta, id)
    }

    #[mutation(http)]
    pub fn room_react(
        ctx: &mut MutationCtx<'_, '_>,
        room: String,
        id: u32,
        owner: String,
        data: Option<String>,
    ) -> Result<bool> {
        let meta = Rooms::get(ctx, &room)?.unwrap_or_default();
        if id < meta.first || id >= meta.next || owner.len() != 43 {
            return Ok(false);
        }
        let key = (room.clone(), id);
        let Some(mut message) = ChatMessages::get(ctx, &key)? else {
            return Ok(false);
        };
        let previous = message.reactions.iter().position(|r| r.owner == owner);
        match (previous, data) {
            (None, Some(data)) if data.len() <= 1024 && message.reactions.len() < 64 => {
                message.reactions.push(Reaction { owner, data });
            }
            (Some(index), None) => {
                message.reactions.remove(index);
            }
            (Some(_), Some(_)) | (None, None) => return Ok(true),
            _ => return Ok(false),
        }
        message.index = Some(id);
        ChatMessages::set(ctx, &key, &message)?;
        publish_change(ctx, room, meta, id)
    }

    fn publish_change(
        ctx: &mut MutationCtx<'_, '_>,
        room: String,
        meta: Room,
        id: u32,
    ) -> Result<bool> {
        let event = RoomEvent {
            member: None,
            index: meta.event,
            signal: None,
            message: None,
            posted: None,
            changed: Some(id),
            wiped: false,
            title: None,
        };
        publish(ctx, room, meta, event)?;
        Ok(true)
    }

    fn publish(
        ctx: &mut MutationCtx<'_, '_>,
        room: String,
        mut meta: Room,
        event: RoomEvent,
    ) -> Result<()> {
        let index = event.index;
        count_room_event(ctx, &room, &mut meta, event.posted.is_some())?;
        meta.event = advance(meta.event)?;
        Rooms::set(ctx, &room, &meta)?;
        let slot = index % ROOM_RELAY_WINDOW;
        RoomEvents::set(ctx, &(room.clone(), slot), &event)?;
        Timers::after(
            ctx,
            &format!("relay-{room}-{slot}"),
            Duration::from_secs(45),
            &EXPIRE_EVENT,
            &ExpireEventArgs { room, index },
        )?;
        Ok(())
    }

    fn advance(counter: u32) -> Result<u32> {
        counter
            .checked_add(1)
            .ok_or_else(|| fail("room_full", "Room sequence exhausted"))
    }

    #[mutation]
    fn expire_event(ctx: &mut MutationCtx<'_, '_>, room: String, index: u32) -> Result<()> {
        let key = (room, index % ROOM_RELAY_WINDOW);
        if RoomEvents::get(ctx, &key)?.is_some_and(|event| event.index == index) {
            RoomEvents::delete(ctx, &key)?;
        }
        Ok(())
    }

    #[mutation]
    fn purge_chat(ctx: &mut MutationCtx<'_, '_>, room: String) -> Result<()> {
        let Some(mut meta) = Rooms::get(ctx, &room)? else {
            return Ok(());
        };
        let end = meta.purged.saturating_add(16).min(meta.first);
        for index in meta.purged..end {
            ChatMessages::delete(ctx, &(room.clone(), index))?;
        }
        meta.purged = end;
        Rooms::set(ctx, &room, &meta)?;
        if meta.purged < meta.first {
            Timers::after(
                ctx,
                &format!("purge-{room}"),
                Duration::from_millis(20),
                &PURGE_CHAT,
                &PurgeChatArgs { room },
            )?;
        }
        Ok(())
    }
}

flower_sdk::export!(storage::APP);
