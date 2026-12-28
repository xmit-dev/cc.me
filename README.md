# cc.me

Small Axum service for OAuth callbacks and encrypted webhook inboxes:

- `GET /?at=<url>&code=...&state=...` redirects to `at`, appending every query
  parameter except `at`.
- `POST /c` creates or returns the short OAuth callback alias for a target.
- `POST /i/<ed25519-public-key>` captures a webhook request, encrypts it for
  that public key, and stores it for later handling.
- `POST /i/<key-a>.<key-b>` fans out one encrypted copy per recipient.
- `/i/<key>/webmention`, `/websub`, `/slack`, `/pingback`, `/meta`,
  `/cloudevents`, and `/discord/<app-public-key>` add small protocol handling
  before storing deliveries in the same inbox.
- `GET /i/<key>` looks ahead without removing deliveries.
- `POST /i/<key>/claim` reserves deliveries for handling.
- `POST /i/<key>/ack` removes handled deliveries in batches.
- `POST /i/<key>/release` makes claimed deliveries ready again.

The inbox URL contains an Ed25519 public key. Deliveries are encrypted with the
X25519 key derived from it. `GET`, `claim`, `ack`, and `release` must include a
valid `x-cc-me-timestamp` and `x-cc-me-signature` header signed by the
corresponding Ed25519 private key.

Requests are only stored when captured method, path, query, headers, and body
fit within 64 KiB. GET and claim responses return only as many items as fit
within 1 MiB. If an inbox is full, new captures are rejected and existing
deliveries are not removed.

## Outliner

Open `/outline` or choose **New outline** to start with a blank title and no
nodes. Enter a title and press Enter to write the first node. Each node renders
GitHub-flavored Markdown, including tables, fenced code, links and task lists.
Click a node to edit its source. Shift+Enter inserts a line break and Escape
returns to the preview. Use ↑ and ↓ to move between visible nodes in preview
and Enter to resume editing. Images written as `![alt](url)` load automatically
in the preview and history. External hosts see the image request and viewer’s
IP address. The browser sends no referrer.

Use a language after the opening fence (such as `js`, `python` or `rust`)
to highlight code in previews and history. Unlabeled and unsupported code
blocks stay plain. While editing a code block, Tab and Shift+Tab indent and
outdent the current line or selected lines by two spaces.

Type `[]` at the start of a line to insert `[ ] `, or type `[x] ` for a
completed task. Click the checkbox in the preview to toggle it for everyone.
Standard GFM task lists work too.

Start typing an emoji name like `:smi` in a node. Use ↑ and ↓ to choose,
then Tab or Enter to complete `:smile:`. Previews, history and MediaWiki
downloads show 😄. Editing and Markdown downloads keep the shortcode.
Wrap a shortcode in backticks or escape the first colon to show it literally.

Enter splits a node. Tab and Shift+Tab indent and outdent. Press Shift+Tab
on a top-level bullet or choose **Remove bullet** from its menu to make a
level 0 paragraph. Enter continues with another paragraph. Tab or **Add
bullet** restores a first-level bullet. Paragraphs support Markdown and
can have children, which start a list at level 1. Use the **⋯** at the
right edge of a paragraph to open its menu or drag it.

Outdenting a nested node preserves line order by nesting following siblings
under it. Delete or Backspace removes a blank node and promotes its children.
Drag a bullet with a finger or mouse to move the whole branch. Drop near the
top or bottom of a row to put it before or after that row, or in the middle to
nest it. On a touch screen, hold near the top or bottom of the outline to
scroll while dragging. Tap or click the bullet for more controls.
Alt+↑/↓ moves branches and Alt+←/→ folds and unfolds them. On Apple devices
use Control+Shift in place of Alt so Option+Arrow remains available for text
navigation.

Ctrl-click (⌘-click on Apple devices) to select or deselect a branch.
Shift-click selects a range of rows. From a node preview, Shift+↑/↓ extends
the range and Ctrl+A (⌘+A) selects all nodes. On touch screens, tap a bullet,
choose **Select branch**, then tap other bullets to change the selection.
Escape clears it. The selection includes folded children and excludes nodes
hidden by a search.

Choose **Copy** or use Ctrl+C (⌘+C), even on a read-only link. In an editable
outline, Ctrl+X (⌘+X) cuts the selection. Delete or Backspace removes it.
Unselected children move up to fill the gap. Paste with Ctrl+V (⌘+V) to
insert independent copies after the target node or selection. Pasting into
an empty leaf fills it first. Each cut, deletion or paste takes one undo
step. Other apps receive Markdown with paragraphs and nested lists.

Search filters paths. Terms can match different nodes along the path from a
root to a result. Type `@` or `#` in search or a node for tag suggestions,
or click a tag in the preview to toggle its filter. The optional `&q=` field
in the URL fragment includes the filter when sharing either link. Clearing it
reveals the entire outline. No filter or tag index is sent to the server.

Use **More options** to download the whole outline as Markdown or MediaWiki
wikitext (`.wiki`), including folded and filtered nodes. **Version history**
previews earlier revisions locally and offers both downloads for the selected
version. MediaWiki exports use nested bullets, check marks for tasks and links
for external images. Downloads are unencrypted and omit contributor IDs.
Older clients may have grouped several edits into a single undated revision.

**Share** offers a read-only link and an edit link. Keep the edit link to
return later. Signing in cannot recover a lost link. Both links grant access to
the full Loro snapshot, including edit history. A read-only viewer can follow
live changes and copy the read-only link. Only editors can sign changes.

Open **Participants** to see current editors, past contributors, their full
IDs and connection status. Compare IDs when names match. Read-only viewers
appear as an anonymous count. Each contributor gets a color on their first
edit in this outline, starting at hues 0°, 180°, 90°, 270°, 45°, 225°, 135°
and 315°. Live cursors use the same colors as the faint highlights on the
title and node text. **Version history** shows who made each change, including
moves and deletions. Changes without verified authorship show **Unverified
author**. Unverified text stays uncolored.

Guests keep a separate signing key for each outline in browser storage.
Clearing site data loses that identity. In an editable outline, choose
**Set name** and **Save name** to share a guest name just for this outline.
Anyone with a link can see it. Select your name to change it or save a blank
name to return to the default label.

The same menu lets you create a passkey or sign in across devices. Signing in
links this browser’s earlier guest edits to your account. Select your account
to change your optional display name or sign out. Subsequent guest edits get
a fresh identity. cc.me stores your account and name. People with links can
recognize your account ID and name across outlines you contribute to.

The fragment after `#edit=` contains two independent random 32-byte values,
an Ed25519 signing seed and a secretbox key, encoded together as unpadded
base64url. The `#view=` fragment replaces the signing seed with its public key.
The public key identifies the same document from either link. The signing seed
and encryption key stay in the browser.

Browsers verify separate Ed25519 signatures on edit batches and cursor
updates. Guest IDs are public keys. Guest names are signed with the guest
key for that outline and saved in its encrypted snapshot. For signed-in
editors, browsers trust cc.me to certify each tab’s public key, account ID
and display name. Linking guest edits requires signatures from both keys.
Names are self-selected.
Anyone with the edit link can still change or delete shared content.

The WebSocket relay uses a separate Flower record that expires after 20
seconds without updates. Cursor positions are encrypted and never enter
version history or the activity counters. If cursors disconnect, the browser
keeps syncing edits independently. This uses the existing Flower record and
watch APIs and needs no storage module migration.

Loro tracks the ordered tree, a text container for each node and one for the
title. The browser encrypts snapshots with TweetNaCl secretbox and signs the
document ID, previous version and ciphertext. The gateway verifies writes and
uses the existing Flower record and watch APIs. A version conflict causes the
client to import the newer snapshot and retry with the merged document.
The limit is 1 MiB per base64url-encoded encrypted snapshot, including history.
Unsaved edits retry after disconnects. The tab keeps an encrypted pending
snapshot in session storage when available. Wait for **Saved** before closing.

The public `GET /outline/activity` feeds the homepage Stats charts with 48
hourly and 30 daily UTC buckets. Flower counts each outline once per hour and
day in which it was created or updated. New outlines count initial saves,
including empty outlines. Updates count subsequent successful saves, which
can include several edits. Reads and rejected writes don’t increment counters.
The per-outline record of the last active hour expires at the next UTC day
boundary. Select **End-to-end encrypted** in the editor for privacy details.
The Flower storage module must provide the existing `outline_save` mutation
and `outline_activity` query.

The browser assets are served locally. `docs/outline/loro-1.21.3` contains the
license and `web/loro_wasm_bg.wasm` from `loro-crdt@1.21.3`, plus its web entry
point bundled with `esbuild@0.28.2`. To reproduce the JS with both installed,
run `esbuild node_modules/loro-crdt/web/index.js --bundle --format=esm --minify
--outfile=docs/outline/loro-1.21.3/loro.js`. Change the versioned directory and
URLs when updating these cached files. The Inter font is
`files/inter-latin-wght-normal.woff2` from `@fontsource-variable/inter@6.0.0`.
Markdown uses the same marked and DOMPurify bundle as Rooms. The bundled
highlight.js common languages and BSD license come from `highlight.js@11.11.1`.
Rebuild with `esbuild node_modules/highlight.js/es/common.js --bundle
--format=esm --minify --supported:template-literal=false
--outfile=docs/outline/highlight-11.11.1/common.js`.

For local passkeys, start the gateway with
`OUTLINE_PASSKEY_ORIGIN=http://localhost:3000` (default `https://cc.me`).
Open that exact origin. With Flower running and Playwright Core and Chromium
installed, run the browser tests against the local gateway.

```sh
OUTLINE_TEST_URL=http://localhost:3000/outline \
OUTLINE_PASSKEY_TEST_URL=http://localhost:3000/outline \
node --test tests/outline*.mjs
```

`PLAYWRIGHT_CORE` and
`CHROMIUM_EXECUTABLE` can override their paths. Set `FLOWER_TEST_ENDPOINT` and
`FLOWER_TEST_DATABASE` to a configured test database for the storage tests in
`cargo test --locked`.

## Rooms

Open `/rooms` to create a room. Share its invite with the browser share sheet,
copy the link, or have someone scan the QR code. Drop files or an entire folder
into Files, or open **+ Share** and choose **Files…** or **Folder…**. The room lists
each file with its relative path, including files in nested folders. Keep the
sharing tab open while others download. Type in the Files panel to search
the full list by filename or path. Press `/` to focus search and Escape to clear it.

**Shared files** lists each offer once. Choose **Download all** or check individual
files and choose **Download selected**. Shift-click a checkbox to select a range.
Search first to narrow the list, then choose **Download matches**. Bulk downloads
include results beyond **Show more** and skip your own shares and files you
already requested. Changing the search clears the selection.

**Downloads** shows your queue. If the browser offers a folder picker, choose
one folder for the batch. Rooms keeps nested folders together and numbers
conflicting names. Individual downloads still offer a file picker when available.
Otherwise, files go into temporary browser storage. Once they’re ready, choose
**Save all as ZIP**, select a subset to save together, or use **Save** on one file.
Rooms builds the ZIP locally and leaves the original files available.

**Uploads** shows transfers to other people and who received each file.
The transfer manager streams downloads to disk. Available disk space and browser
storage quota determine the size that fits. The sender sees bytes acknowledged by the
recipient, transfer speed, pauses, and delivery. Downloads resume after a
disconnect when the file is offered again. The browser saves checkpoints
locally for reloads and verifies the saved prefix before appending. Clear a
completed browser-storage download after saving it to reclaim its disk space.

**Text chat** and **Files** sit side by side at widths of 900 CSS pixels and
above, and stack on smaller screens. Drag the divider between them to resize
or drag it to either edge to collapse a panel. When a camera or display is
visible, drag the divider below the feeds to give video more or less space.
Focus a divider and use the arrow keys to adjust it by one pixel, or hold
Shift for ten. Home and End collapse a panel. Enter or a double-click resets
the split. The browser remembers the wide and stacked splits
independently, as well as the video height. Select **End-to-end encrypted** to see the room’s privacy details.

Text chat shows timestamps, nicknames, and a live participant list. Type
`@` to choose a nickname, or type a nickname prefix and press Tab. Arrow keys
select a match, Enter or Tab inserts it, and Escape dismisses the suggestions. Hover or focus
your message to edit or delete it. On touchscreens the controls are visible.
Press ↑ in an empty composer to edit your most recent message. Enter saves,
Shift+Enter inserts a line break, and Escape cancels. Changes sync to everyone
in the room. Each browser profile keeps its own room-specific author key.
Clearing site data loses edit access. Messages sent before author keys were
introduced remain readable.

Drag the divider beside message authors to resize the nickname column. It starts
at 12 characters. Double-click the divider to reset it.

Type emoji shortcodes such as `:wave:` or `:+1:` in a message or edit.
Start with `:wa` to see suggestions. Use ↑ and ↓ to choose, then Tab or
Enter to complete. Sent messages show the emoji and editing reveals the
original Markdown. Code spans and code blocks keep shortcodes literal.

Use the smile button on a message or video to browse emoji by category or
search by name, glyph, or shortcode such as `:+1:`. The picker remembers your
last 16 distinct reactions in this browser. Click a reaction count to add or remove yours.
Emoji and nicknames are encrypted with the room key and saved with the message.
Chat follows new messages at the bottom. Scroll up to read earlier posts,
then use **Latest messages** to return.

**Join call** enables the voice controls. Mute switches off your microphone and
deafen silences incoming audio. Rooms requests echo cancellation by default to
reduce speaker audio picked up by your microphone. In supported browsers, use
**Echo cancellation** in the microphone dropdown to change it across rooms.
This setting leaves shared computer audio unchanged.

**Hide video** pauses incoming cameras and shared screens. **Show video**
resumes them. Click the camera icon to toggle your webcam. The default is
360p (640 × 360). Use the dropdown arrow to choose 360p, 720p, or 1080p.
The browser remembers your choice across rooms. **Share screen** opens the browser’s
source picker, where you can include audio for supported sources. For sound alone,
choose **Share computer audio only…** in the microphone dropdown.
In audio-only mode, Rooms discards the captured video before publishing.
Microphone mute is independent of computer audio. Sharing
ends when you stop it in Rooms, stop capture in the browser, or leave the
call. A signaling reconnect automatically restores the call for admitted
participants, preserving microphone, camera, and deafen settings. Reloading the same
room tab also rejoins the call with its previous microphone, camera, deafen and
incoming-video settings. Screen sharing requires a new selection after reload.
**Leave call** clears the tab’s remembered call. The video relay
retries transient failures with increasing delays up to 30 seconds. **Retry video**
starts an immediate attempt.
**Call view** fills the browser window. The expand button in the top right enters
fullscreen. Use it again to return to the window, or close Call view to return
to the room and stay on the call. Move the pointer, tap, or use Tab to reach
the call controls and switch between speaker and gallery layouts.
Shared screens have their own resizable pane. Choose the presenter from the
screen dropdown when several people share. The choice follows you between
the room and Call view, even when the speaker changes. Click a participant to
pin them in place with the others alongside. Click again to unpin, or choose
another participant to switch. The pin is local to your browser. Hover or focus a video to react, including your own. On touchscreens, tap once
to reveal the controls. Reactions travel from the bottom to the top of the feed;
reduced-motion mode shows them in place.
Reactions appear briefly on that feed for people watching the call and travel
over WebRTC.

In moderated rooms, members have a room-specific ID alongside their roster
name and in the lobby and member lists. Hover or focus a message author to
see the ID on messages posted since this feature was introduced. Admins can
click a participant in the roster to confirm a kick. Nicknames can change
without changing which membership the kick targets. Admins can also delete
any message using its trash button and the inline confirmation.

In an open room, the room ID is the only access secret. It appears after `#` in
the invite link. Anyone who knows or guesses it can join and read saved chat.
The browser derives a separate server identifier and encryption keys from the
room ID. Flower stores encrypted text history and relays short-lived
encrypted WebRTC signaling. Browsers exchange file lists, file contents, live nicknames,
voice activity, audio, and video over WebRTC. Rooms have no fixed participant
limit. Each browser connects to every other participant, so a 20-person room
uses 190 peer connections across the group. Browser resources, bandwidth,
signaling throughput and gateway capacity limit practical room size.
ICE uses cluster STUN and falls back to authenticated TURN over
UDP or TCP at `turn.xmit.dev:3478`. Set `TURN_SECRET` to the cluster coturn
signing secret to issue short-lived credentials. A local preview can use an
expiring `TURN_USERNAME` and `TURN_CREDENTIAL` pair.

### Homepage activity

The homepage shows 48 hourly and 30 daily buckets for active rooms, room events,
and text posts. All homepage charts show the largest bucket in each window.
Point at the chart or use the arrow keys to inspect individual buckets. Empty
buckets count as zero. Flower updates the totals in the same transaction as
the event. A room counts once per active hour and once per active day, including
signaling from a tab that is open but quiet. Messages count when posted.
Edits, deletions, reaction changes, signaling, and history clears also count
as events. Direct file transfers, media, and typing stay outside these counts.
The deduplication marker expires at the UTC day boundary. The public
`GET /rooms/activity` response contains hourly and daily counts.

### Encrypted video relay

With `ROOMS_VIDEO_API_KEY` and `ROOMS_VIDEO_API_SECRET` configured, the gateway
issues two-minute LiveKit join tickets for camera, display and computer audio on the admitted room socket.
Expose the SFU’s `/rtc` signaling endpoint on the same origin. Each video source
publishes one VP8 encoding, with simulcast and backup codecs disabled. Microphone audio
and file transfers continue over peer connections. Use the SFU for large calls.
With 20 cameras on, each browser uploads one camera stream and receives up to
19. Without the SFU, direct WebRTC also requires up to 19 camera uploads per browser.

The browser derives a dedicated 256-bit media key from the invite fragment and
uses LiveKit’s encoded-frame encryption before publishing. The SFU receives
opaque room and participant IDs, track types, routing information and traffic
timing. Nicknames and media keys stay with the browsers. Clients subscribe
only to encrypted publications from connected room peers. The camera preview
shows the local camera stream directly, without an extra WebRTC connection
or video encoding. A browser without encoded
transforms can still join voice and text chat. If relay setup fails, retry
video from the call toolbar. A kick changes the moderated SFU room namespace
and closes the current calls. Remaining members can rejoin with fresh tickets.

The browser SDK and encryption worker in `docs/livekit` are the published
`dist/livekit-client.esm.mjs` and `dist/livekit-client.e2ee.worker.js` from
`livekit-client@2.26.3`, served locally with the package license.

### Testing Rooms

To test batch downloads with Playwright Core and Chromium, point
`ROOMS_DOWNLOAD_TEST_URL` at a local `/rooms` page and run
`node --test tests/room-downloads.mjs`.

For a local encrypted-video regression run, point `ROOMS_VIDEO_TEST_URL` at
a broker-enabled local `/rooms` page and run `node --test tests/room-video.mjs`
with Playwright Core and Chromium installed. `PLAYWRIGHT_CORE` can select the
package path and `CHROMIUM_EXECUTABLE` can select the browser binary.

Set `ROOMS_VIDEO_TEST_PARTICIPANTS=20` to include a 20-person call. This CPU-intensive
test starts up to ten isolated browser contexts per Chromium process, joins
everyone at once and turns on all microphones and cameras. It checks for
signaling reconnects, one camera upload per browser and continued audio packet
reception and video decoding from all 19 peers over a 20-second interval.
The local run uses synthetic media and does not exercise TURN or WAN conditions.

### Moderated rooms

Anyone in an open room can wipe its text history. In a moderated room, only a signed-in admin can wipe it.

The pencil beside the room heading sets a shared, end-to-end encrypted room
name. Renaming a room keeps the same room ID and invite link. Anyone in an open
room can edit its name. In moderated rooms, admins can edit it and people in
the lobby can see it. Clearing the name restores the default label.

Choose **Create a moderated room** to register the first admin passkey. Share
the invite after registration. Guests choose a nickname and request admission.
Under **Manage**, an admin can admit or decline guests, kick members, invite
members to become admins, demote admins, and set or clear a code of conduct.
A promoted member accepts their invitation by registering a passkey. At least
one enrolled admin must remain.

Admin sign-in establishes a room-scoped, HttpOnly session for seven days.
Admitted members return directly after a disconnect or reload while their
seven-day room cookie is valid. A kick revokes admission. New lobby requests
highlight the lobby count and trigger a brief notice and a chime for admins.
The chime can be muted in room access; browsers may require an interaction
with the tab before playing sound. Lobby requests
carry the version of the code the applicant accepted. Changes require waiting
applicants to accept again. Flower stores the encrypted code and nicknames,
passkey public credentials, roles, and acceptance versions under a derived
room identifier. The gateway checks admission before sending history or
signaling. Kicking a member renews peer connections throughout the room.

The passkey origin defaults to `https://cc.me`. For local development use
`ROOMS_PASSKEY_ORIGIN=http://localhost:3000` and open that same origin.

## Run

Install the Flower CLI with `cargo install --locked cargo-flower --version 0.0.20261227`
and make the `wasm32-unknown-unknown` Rust target available. Run
`process-compose up` to start a local Flower node, deploy the storage module,
and serve cc.me at `http://127.0.0.1:3000`. Local Flower data and credentials
live under `.flower/dev`.

To run the packaged service binary directly:

```sh
nix run github:xmit-co/cc.me
```

## Configuration

| Variable                  |                              Default | Meaning                                                 |
| ------------------------- | -----------------------------------: | ------------------------------------------------------- |
| `BIND_ADDR`               |                     `127.0.0.1:3000` | HTTP bind address                                       |
| `FLOWER_ENDPOINT`         |             `http://127.0.0.1:18420` | Flower API endpoint                                     |
| `FLOWER_DATABASE`         |                              `cc-me` | Flower database for cc.me                               |
| `FLOWER_CC_ME_TOKEN`      |                              _empty_ | cc.me service credential for Flower                     |
| `ROOMS_MAX_SOCKETS`       |                            `1000000` | Concurrent Rooms WebSockets across all rooms per gateway |
| `INBOX_MAX_REQUESTS`      |                                `100` | Stored encrypted requests per public key                |
| `INBOX_DEFAULT_GET_LIMIT` |                                  `1` | Default GET/claim batch size when a limit is omitted    |
| `INBOX_MAX_GET_LIMIT`     |                               `1000` | Cap for requested batch sizes                           |
| `INBOX_LONG_POLL_SECONDS` |                                 `25` | Long-poll wait used by `?p` and `claim({ poll: true })` |
| `SHOT_CHROME_BIN`         |                           `chromium` | Chromium binary managed for `/shot` screenshots         |
| `SHOT_CHROME_ARGS`        |                              _empty_ | Extra whitespace-separated Chromium flags               |
| `SHOT_POW_LEVEL`          |                                 `22` | Proof-of-work level required by `/shot`                 |
| `SHOT_TS_WINDOW_SECONDS`  |                                `300` | Accepted `ts` skew in `/shot` documents                 |
| `SHOT_NAV_TIMEOUT_SECONDS`|                                 `10` | Page-load timeout per screenshot                        |
| `SHOT_CACHE_SECONDS`      |                               `3600` | Screenshot cache lifetime                               |
| `SHOT_CHROME_MAX_RENDERS` |                                 `64` | Renders before the managed Chrome is recycled           |

### Deploy Flower storage

```sh
cargo flower build --locked -p cc-me-storage
cargo flower deploy --db "$FLOWER_DATABASE" --module storage \
  --wasm .flower/cc-me-storage.wasm --manifest .flower/cc-me-storage.manifest.json
```

Generate the service credential with `openssl rand -hex 32` and set it as
`FLOWER_CC_ME_TOKEN` for the HTTP service and mail handler. Call Flower's
`POST /v1/mutate` with the operator bearer token to configure the storage
module. Hash the service credential without a trailing newline.

```json
{
  "db": "cc-me",
  "module": "storage",
  "name": "configure",
  "principal": { "subject": "cc-me-admin" },
  "args": { "token_hash": "<hex SHA-256 digest>" }
}
```

### Import an existing cc.me database

Deploy and configure an unused Flower database before taking the old HTTP and
mail writers offline. Use the previously deployed PostgreSQL connection URL
as `DATABASE_URL` and set the three Flower connection variables above. Run
`bin/migrate-postgres` with Python and `psql` available. It reads a single
PostgreSQL snapshot and imports callbacks, mail accounts, inboxes, active
secrets and leases, and the published stats windows. The same snapshot can be
retried against the same destination before starting the Flower-backed services.
Favicon and screenshot caches refill from requests. OffRecord histories stay in
their existing database.

Chrome's memory is bounded in layers: renderers are limited to one per
concurrent render with a capped V8 heap, the browser is respawned every
`SHOT_CHROME_MAX_RENDERS` renders, and deployments should add a hard ceiling
around the service (e.g. systemd `MemoryMax=2G`, `MemorySwapMax=0`) — under
cgroup OOM the kernel kills the fattest process, a Chrome renderer, and the
service respawns the browser on the next request.

`GET /pow` documents a JWT-shaped proof-of-work token format with an in-browser
solver and verifier; reference CPU (Node) and GPU (Metal, OpenCL) solvers live
in `pow/`. `GET /shot` renders screenshots in a managed headless Chrome —
disposable incognito-style contexts, up to 2048×2048 with Chrome-side
downscaling, cached for an hour — gated by proof-of-work tokens; the
required level and other expectations are served at `GET /shot/config`.

Static docs live in `docs/`. The Go client is the module at the repository root
(`go install cc.me@latest` for the CLI, `import "cc.me/ccme"` for the library;
the server answers the `go-import` handshake on `?go-get=1`). The other clients
live under `client/`: the JavaScript package in `client/js/`, plus ports in
`client/python/`, `client/rust/`, and `client/ruby/`.

The client CLI can forward or inspect inbox deliveries:

```sh
npx cc-me http://example.local:8080/webhook
npx cc-me inspect
```

By [xmit dev team](https://xmit.dev/). We respect privacy: HTTP deliveries are
encrypted for your key and we don't inspect your emails.
