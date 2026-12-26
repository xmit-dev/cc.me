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
        // Discard obsolete collection-start metadata when configuring an existing database.
        Settings::delete(ctx, &"room-activity-start-day".to_owned())?;
        Settings::delete(ctx, &"room-activity-start-hour".to_owned())?;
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
        activity_hour: Option<u32>,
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
    const HOUR_MS: u64 = 3_600_000;
    const ACTIVITY_HOURS: u32 = 48;

    #[derive(Default, FlowerType)]
    pub struct ActivityDay {
        pub day: u32,
        pub active_rooms: u64,
        pub messages: u64,
        pub events: u64,
    }

    #[derive(Default, FlowerType)]
    pub struct ActivityHour {
        pub hour: u32,
        pub active_rooms: u64,
        pub messages: u64,
        pub events: u64,
    }

    #[derive(FlowerType)]
    pub struct ActivityWindow {
        pub hour: u32,
        pub hours: Vec<ActivityHour>,
        pub today: u32,
        pub days: Vec<ActivityDay>,
    }

    // Bounded rings contain site-wide totals. Empty buckets read as zero.
    #[collection(name = "room_activity_days", key = u32, value = ActivityDay)]
    pub struct ActivityDays;

    #[collection(name = "room_activity_hours", key = u32, value = ActivityHour)]
    pub struct ActivityHours;

    fn utc_day(milliseconds: f64) -> u32 {
        (milliseconds as u64 / DAY_MS) as u32
    }

    #[query(http)]
    pub fn room_activity(ctx: &mut QueryCtx<'_, '_>) -> Result<ActivityWindow> {
        let now = ctx.clock()?;
        let today = utc_day(now);
        let hour = (now as u64 / HOUR_MS) as u32;
        let mut days = Vec::with_capacity(ACTIVITY_DAYS as usize);
        for day in today.saturating_sub(ACTIVITY_DAYS - 1)..=today {
            days.push(
                ActivityDays::get(ctx, &(day % ACTIVITY_DAYS))?
                    .filter(|row| row.day == day)
                    .unwrap_or(ActivityDay {
                        day,
                        ..Default::default()
                    }),
            );
        }
        let mut hours = Vec::with_capacity(ACTIVITY_HOURS as usize);
        for h in hour.saturating_sub(ACTIVITY_HOURS - 1)..=hour {
            hours.push(
                ActivityHours::get(ctx, &(h % ACTIVITY_HOURS))?
                    .filter(|row| row.hour == h)
                    .unwrap_or(ActivityHour {
                        hour: h,
                        ..Default::default()
                    }),
            );
        }
        Ok(ActivityWindow {
            today,
            days,
            hour,
            hours,
        })
    }

    fn count_room_event(
        ctx: &mut MutationCtx<'_, '_>,
        room: &str,
        meta: &mut Room,
        posted: bool,
    ) -> Result<()> {
        let now = ctx.clock()?;
        let day = utc_day(now);
        let hour = (now as u64 / HOUR_MS) as u32;
        let hour_slot = hour % ACTIVITY_HOURS;
        let mut hourly = ActivityHours::get(ctx, &hour_slot)?
            .filter(|row| row.hour == hour)
            .unwrap_or(ActivityHour {
                hour,
                ..Default::default()
            });
        if meta.activity_hour != Some(hour) {
            hourly.active_rooms += 1;
            meta.activity_hour = Some(hour);
        }
        hourly.events += 1;
        hourly.messages += u64::from(posted);
        ActivityHours::set(ctx, &hour_slot, &hourly)?;
        let slot = day % ACTIVITY_DAYS;
        let mut counts = ActivityDays::get(ctx, &slot)?
            .filter(|row| row.day == day)
            .unwrap_or(ActivityDay {
                day,
                ..Default::default()
            });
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
            meta.activity_hour = None;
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
        if !current_admin_session(ctx, &room, &policy_version, &session_key, &session_version)? {
            return Ok(false);
        }
        write_room(ctx, format!("mod/{room}"), "wipe", None, None, None)?;
        Ok(true)
    }

    fn current_admin_session(
        ctx: &mut MutationCtx<'_, '_>,
        room: &str,
        policy_version: &str,
        session_key: &str,
        session_version: &str,
    ) -> Result<bool> {
        let now = ctx.clock()?;
        Ok(session_key.starts_with(&format!("room-session:{room}:"))
            && Records::get(ctx, &format!("room-policy:{room}"))?
                .is_some_and(|p| p.version == policy_version)
            && Records::get(ctx, &session_key.to_owned())?.is_some_and(|s| {
                s.version == session_version && s.expires.is_some_and(|expiry| expiry > now)
            }))
    }

    #[mutation(http)]
    pub fn room_delete_moderated(
        ctx: &mut MutationCtx<'_, '_>,
        room: String,
        policy_version: String,
        session_key: String,
        session_version: String,
        id: u32,
        revision: u32,
    ) -> Result<bool> {
        if !current_admin_session(ctx, &room, &policy_version, &session_key, &session_version)? {
            return Ok(false);
        }
        revise_message(ctx, format!("mod/{room}"), id, revision, None, None)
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
        revise_message(ctx, room, id, revision, Some(&owner), data)
    }

    fn revise_message(
        ctx: &mut MutationCtx<'_, '_>,
        room: String,
        id: u32,
        revision: u32,
        owner: Option<&str>,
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
        if message.revision != revision
            || owner.is_some_and(|author| message.owner.as_deref() != Some(author))
        {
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

    // Outlines hold end-to-end encrypted Loro updates. Flower sees a derived
    // identifier, sealed text and the digest of the editing token. An editor
    // occasionally folds the oldest changes into a sealed snapshot.
    const OUTLINE_CHUNK: usize = 512 * 1024;
    const OUTLINE_PARTS: usize = 48;
    const OUTLINE_CAPACITY: u64 = 32 * 1024 * 1024;
    const OUTLINE_PAGE: usize = 256;
    // Readers who started from an older snapshot get this long to finish.
    const OUTLINE_GRACE: Duration = Duration::from_secs(120);

    #[derive(FlowerType)]
    pub struct Outline {
        // SHA-256 of the editing token, set by the first change.
        editor: String,
        // Number of the next change. Changes below `folded` are in the snapshot.
        next: u32,
        folded: u32,
        purged: u32,
        // Characters ever appended, and how many of those the snapshot covers.
        appended: u64,
        covered: u64,
        snapshot: Option<String>,
        snapshot_parts: u32,
        snapshot_size: u64,
    }

    #[derive(FlowerType)]
    pub struct OutlineChange {
        data: String,
        // Value of `Outline::appended` once this change was stored.
        end: u64,
    }

    // A snapshot being uploaded, or the one its outline uses.
    #[derive(FlowerType)]
    pub struct OutlineFold {
        outline: String,
        parts: u32,
        size: u64,
    }

    #[derive(FlowerType)]
    pub enum OutlineOutcome {
        Stored,
        Denied,
        Full,
        Stale,
    }

    #[derive(FlowerType)]
    pub struct OutlineState {
        pub folded: u32,
        pub snapshot: Option<String>,
        pub parts: u32,
    }

    #[derive(FlowerType)]
    pub struct OutlineChanges {
        pub changes: Vec<String>,
        pub next: u32,
        pub more: bool,
        // The requested changes are gone. Start over from the snapshot.
        pub reset: bool,
    }

    #[collection(name = "outlines", key = String, value = Outline)]
    pub struct Outlines;

    #[collection(name = "outline_changes", key = (String, u32), value = OutlineChange)]
    pub struct OutlineLog;

    #[collection(name = "outline_folds", key = String, value = OutlineFold)]
    pub struct OutlineFolds;

    #[collection(name = "outline_parts", key = (String, u32), value = String)]
    pub struct OutlineParts;

    #[query(http)]
    pub fn outline_state(ctx: &mut QueryCtx<'_, '_>, id: String) -> Result<Option<OutlineState>> {
        Ok(Outlines::get(ctx, &id)?.map(|outline| OutlineState {
            folded: outline.folded,
            snapshot: outline.snapshot,
            parts: outline.snapshot_parts,
        }))
    }

    #[query(http)]
    pub fn outline_cursor(ctx: &mut QueryCtx<'_, '_>, id: String) -> Result<u32> {
        Ok(Outlines::get(ctx, &id)?.map_or(0, |outline| outline.next))
    }

    #[query(http)]
    pub fn outline_part(
        ctx: &mut QueryCtx<'_, '_>,
        fold: String,
        part: u32,
    ) -> Result<Option<String>> {
        OutlineParts::get(ctx, &(fold, part))
    }

    #[query(http)]
    pub fn outline_changes(
        ctx: &mut QueryCtx<'_, '_>,
        id: String,
        after: u32,
    ) -> Result<OutlineChanges> {
        let (folded, end) =
            Outlines::get(ctx, &id)?.map_or((0, 0), |outline| (outline.folded, outline.next));
        let mut page = OutlineChanges {
            changes: Vec::new(),
            next: after,
            more: false,
            reset: after < folded || after > end,
        };
        let mut size = 0;
        while !page.reset && page.next < end {
            if page.changes.len() == OUTLINE_PAGE || size >= OUTLINE_CHUNK {
                page.more = true;
                break;
            }
            match OutlineLog::get(ctx, &(id.clone(), page.next))? {
                Some(change) => {
                    size += change.data.len();
                    page.changes.push(change.data);
                    page.next += 1;
                }
                None => page.reset = true,
            }
        }
        Ok(page)
    }

    #[mutation(http)]
    pub fn outline_push(
        ctx: &mut MutationCtx<'_, '_>,
        id: String,
        editor: String,
        data: String,
    ) -> Result<OutlineOutcome> {
        if id.len() != 43 || editor.len() != 43 || data.is_empty() || data.len() > OUTLINE_CHUNK {
            return Err(fail("invalid_outline_change", "Invalid outline change"));
        }
        let mut outline = Outlines::get(ctx, &id)?.unwrap_or_else(|| Outline {
            editor: editor.clone(),
            next: 0,
            folded: 0,
            purged: 0,
            appended: 0,
            covered: 0,
            snapshot: None,
            snapshot_parts: 0,
            snapshot_size: 0,
        });
        if outline.editor != editor {
            return Ok(OutlineOutcome::Denied);
        }
        let stored = outline.snapshot_size + outline.appended - outline.covered;
        if stored + data.len() as u64 > OUTLINE_CAPACITY {
            return Ok(OutlineOutcome::Full);
        }
        let index = outline.next;
        outline.next = index
            .checked_add(1)
            .ok_or_else(|| fail("outline_full", "Outline sequence exhausted"))?;
        outline.appended += data.len() as u64;
        let change = OutlineChange {
            data,
            end: outline.appended,
        };
        OutlineLog::set(ctx, &(id.clone(), index), &change)?;
        Outlines::set(ctx, &id, &outline)?;
        Ok(OutlineOutcome::Stored)
    }

    // Snapshots can exceed one request, so editors upload them in parts before
    // outline_fold switches the outline over.
    #[mutation(http)]
    pub fn outline_stage(
        ctx: &mut MutationCtx<'_, '_>,
        id: String,
        editor: String,
        fold: String,
        part: u32,
        data: String,
    ) -> Result<OutlineOutcome> {
        if fold.len() != 36 || data.is_empty() || data.len() > OUTLINE_CHUNK {
            return Err(fail(
                "invalid_outline_part",
                "Invalid outline snapshot part",
            ));
        }
        let Some(outline) = Outlines::get(ctx, &id)? else {
            return Ok(OutlineOutcome::Stale);
        };
        if outline.editor != editor {
            return Ok(OutlineOutcome::Denied);
        }
        let mut staged = OutlineFolds::get(ctx, &fold)?.unwrap_or_else(|| OutlineFold {
            outline: id.clone(),
            parts: 0,
            size: 0,
        });
        if staged.outline != id || staged.parts != part || outline.snapshot.as_ref() == Some(&fold)
        {
            return Ok(OutlineOutcome::Stale);
        }
        if part as usize >= OUTLINE_PARTS {
            return Ok(OutlineOutcome::Full);
        }
        staged.parts += 1;
        staged.size += data.len() as u64;
        OutlineParts::set(ctx, &(fold.clone(), part), &data)?;
        OutlineFolds::set(ctx, &fold, &staged)?;
        discard_outline_fold(ctx, fold, OUTLINE_GRACE)?;
        Ok(OutlineOutcome::Stored)
    }

    // The snapshot must contain every change numbered below `through`.
    #[mutation(http)]
    pub fn outline_fold(
        ctx: &mut MutationCtx<'_, '_>,
        id: String,
        editor: String,
        fold: String,
        parts: u32,
        through: u32,
    ) -> Result<OutlineOutcome> {
        let Some(mut outline) = Outlines::get(ctx, &id)? else {
            return Ok(OutlineOutcome::Stale);
        };
        if outline.editor != editor {
            return Ok(OutlineOutcome::Denied);
        }
        if through <= outline.folded || through > outline.next {
            return Ok(OutlineOutcome::Stale);
        }
        let Some(staged) = OutlineFolds::get(ctx, &fold)?
            .filter(|staged| staged.outline == id && staged.parts == parts)
        else {
            return Ok(OutlineOutcome::Stale);
        };
        let Some(last) = OutlineLog::get(ctx, &(id.clone(), through - 1))? else {
            return Ok(OutlineOutcome::Stale);
        };
        if let Some(previous) = outline.snapshot.replace(fold) {
            discard_outline_fold(ctx, previous, OUTLINE_GRACE)?;
        }
        outline.snapshot_parts = staged.parts;
        outline.snapshot_size = staged.size;
        outline.folded = through;
        outline.covered = last.end;
        Outlines::set(ctx, &id, &outline)?;
        purge_outline_after(ctx, id, OUTLINE_GRACE)?;
        Ok(OutlineOutcome::Stored)
    }

    fn purge_outline_after(
        ctx: &mut MutationCtx<'_, '_>,
        id: String,
        delay: Duration,
    ) -> Result<()> {
        Timers::after(
            ctx,
            &format!("outline-purge-{id}"),
            delay,
            &PURGE_OUTLINE,
            &PurgeOutlineArgs { id },
        )?;
        Ok(())
    }

    #[mutation]
    fn purge_outline(ctx: &mut MutationCtx<'_, '_>, id: String) -> Result<()> {
        let Some(mut outline) = Outlines::get(ctx, &id)? else {
            return Ok(());
        };
        let end = outline.purged.saturating_add(32).min(outline.folded);
        for index in outline.purged..end {
            OutlineLog::delete(ctx, &(id.clone(), index))?;
        }
        outline.purged = end;
        Outlines::set(ctx, &id, &outline)?;
        if outline.purged < outline.folded {
            purge_outline_after(ctx, id, Duration::from_millis(20))?;
        }
        Ok(())
    }

    fn discard_outline_fold(
        ctx: &mut MutationCtx<'_, '_>,
        fold: String,
        delay: Duration,
    ) -> Result<()> {
        Timers::after(
            ctx,
            &format!("outline-fold-{fold}"),
            delay,
            &DISCARD_OUTLINE,
            &DiscardOutlineArgs { fold },
        )?;
        Ok(())
    }

    // Removes replaced snapshots and abandoned uploads, last part first.
    #[mutation]
    fn discard_outline(ctx: &mut MutationCtx<'_, '_>, fold: String) -> Result<()> {
        let Some(mut staged) = OutlineFolds::get(ctx, &fold)? else {
            return Ok(());
        };
        if Outlines::get(ctx, &staged.outline)?
            .is_some_and(|outline| outline.snapshot.as_ref() == Some(&fold))
        {
            return Ok(());
        }
        let keep = staged.parts.saturating_sub(16);
        for part in keep..staged.parts {
            OutlineParts::delete(ctx, &(fold.clone(), part))?;
        }
        if keep == 0 {
            return OutlineFolds::delete(ctx, &fold);
        }
        staged.parts = keep;
        OutlineFolds::set(ctx, &fold, &staged)?;
        discard_outline_fold(ctx, fold, Duration::from_millis(20))
    }
}

flower_sdk::export!(storage::APP);
