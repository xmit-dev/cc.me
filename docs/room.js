import { droppedFiles, pickedFiles } from "./folders.js";
import { workspacePanels, nicknameCompletion } from "./workspace.js";
import { VideoBroker } from "./broker.js";
import { RoomMedia } from "./media.js";
import { RoomTitle } from "./title.js";
import { RoomAccess } from "./access.js";
import { closeReactions } from "./reactions.js";
import { Transfers } from "./transfers.js";
import { encode } from "./vendor.js";
import { RoomChat, roomSeed } from "./chat.js";
import { RoomConnections, base64url } from "./rtc.js";

const $ = id => document.getElementById(id);
const smallScreen = matchMedia("(max-width: 47.5em)");
const nicknameList = new Intl.ListFormat("en", { type: "conjunction" });
let unread = 0;
let room;
let access;
let roomTitleEditor;
let creatingModerated;
let opening = 0;
history.scrollRestoration = "manual";

const callStorageKey = "cc.me active call";
let lastCallRecord;
function rememberCall(call) {
  const record = call ? JSON.stringify(call) : null;
  if (record === lastCallRecord) return;
  try {
    if (record) sessionStorage.setItem(callStorageKey, record);
    else sessionStorage.removeItem(callStorageKey);
    lastCallRecord = record;
  } catch { /* Calls also work when tab storage is unavailable. */ }
}

function status(id, text) {
  if ($(id).textContent !== text) $(id).textContent = text;
}

async function roomMaterial(seed, label) {
  const purpose = new TextEncoder().encode(`cc.me rooms v1 ${label}`);
  const input = new Uint8Array(purpose.length + seed.length);
  input.set(purpose);
  input.set(seed, purpose.length);
  return new Uint8Array(await crypto.subtle.digest("SHA-256", input));
}

function drawInvite(url) {
  const canvas = $("room-qr");
  try {
    const { data } = encode(url, { border: 4, ecc: "M" });
    const scale = 5;
    canvas.width = canvas.height = data.length * scale;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = "#000";
    data.forEach((row, y) => row.forEach((dark, x) => {
      if (dark) ctx.fillRect(x * scale, y * scale, scale, scale);
    }));
    canvas.hidden = false;
  } catch {
    canvas.hidden = true;
  }
}

function leave() {
  if (!room) return;
  $("share-picker").open = false;
  const current = room;
  closeReactions();
  completion.close();
  $("privacy-details").hidePopover();
  room = null;
  current.transfers.close();
  current.media.leave();
  current.media.render();
  current.rtc.disconnect();
  current.chat.disconnect();
  $("room-toolbar").hidden = true;
  $("invite-dialog").close();
}

function scrollChat(force = false) {
  const log = $("chat-log");
  if (!room || !log.clientHeight) return;
  // WebKit can deliver scroll events after socket updates. Observe an upward
  // scroll before those updates get a chance to pin the reader again.
  if (force !== true && log.scrollTop < (room.lastChatTop ?? 0) - 2 &&
      log.scrollHeight - log.clientHeight - log.scrollTop > 12) room.followChat = false;
  if (room.followChat) {
    log.scrollTop = log.scrollHeight;
    room.lastChatTop = log.scrollTop;
  }
  $("chat-latest").hidden = room.followChat || log.scrollHeight <= log.clientHeight;
}

function jumpToLatest() {
  if (room) room.followChat = true;
  scrollChat(true);
}

$("chat-log").onscroll = () => {
  const log = $("chat-log");
  if (!room || !log.clientHeight) return;
  if (log.scrollHeight - log.clientHeight - log.scrollTop < 12) room.followChat = true;
  else if (log.scrollTop < (room.lastChatTop ?? 0)) room.followChat = false;
  room.lastChatTop = log.scrollTop;
  $("chat-latest").hidden = room.followChat;
};
$("chat-latest").onclick = () => { jumpToLatest(); $("chat-message").focus({ preventScroll: true }); };
new ResizeObserver(scrollChat).observe($("chat-log"));
$("chat-log").addEventListener("load", scrollChat, true);

const panels = workspacePanels(() => {
  if (!room) return;
  if (panels.visible("chat")) { unread = 0; scrollChat(); }
  $("unread").textContent = unread || "";
  $("unread").hidden = !unread;
});
const completion = nicknameCompletion($("chat-message"), $("nick-options"), () =>
  Array.from(room?.rtc.peers.values() || []).filter(peer => peer.ready && peer.nickname).map(peer => peer.nickname)
);

async function roomTitle(fragment, seed) {
  if (/^[A-Za-z0-9_-]{43}$/.test(fragment)) {
    const bytes = await roomMaterial(seed, "display label");
    return "Room " + Array.from(bytes.subarray(0, 3), b => b.toString(16).padStart(2, "0")).join("").toUpperCase();
  }
  try { return decodeURIComponent(fragment); } catch { return fragment; }
}

async function openRoom() {
  const generation = ++opening;
  let resume;
  if (generation === 1 && performance.getEntriesByType("navigation")[0]?.type === "reload") {
    try { resume = JSON.parse(sessionStorage.getItem(callStorageKey)); } catch {}
  }
  if (!resume) rememberCall(null);
  const fragment = location.hash.slice(1);
  roomTitleEditor?.close();
  roomTitleEditor = null;
  access?.close();
  access = null;
  leave();
  $("room").hidden = true;
  $("room-entry").hidden = Boolean(fragment);
  $("room-error").hidden = true;
  if (!fragment) return;
  try {
    const moderated = fragment.startsWith("mod/");
    const secret = moderated ? fragment.slice(4) : fragment;
    const seed = await roomSeed(secret);
    const setup = moderated ? await roomMaterial(seed, "moderated room setup") : null;
    const roomId = moderated ? base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", setup))) : base64url(await roomMaterial(seed, "room identifier"));
    const title = await roomTitle(secret, seed);
    const purposes = moderated ? ["moderated signaling", "moderated chat", "moderated room title", "moderation"] : ["signaling", "chat", "room title"];
    const [signalKey, chatKey, titleKey, accessKey] = await Promise.all(purposes.map(async purpose =>
      crypto.subtle.importKey("raw", await roomMaterial(seed, purpose), "AES-GCM", false, ["encrypt", "decrypt"]),
    ));
    const videoKey = await roomMaterial(seed, moderated ? "moderated video forwarding" : "video forwarding");
    if (opening !== generation) return;
    if (resume?.roomId !== roomId) { resume = null; rememberCall(null); }
    const generated = /^[A-Za-z0-9_-]{43}$/.test(secret);
    const titles = roomTitleEditor = new RoomTitle(titleKey, title, !generated, (previous, data) => {
      if (moderated) return access.post("set_title", { previous, data });
      return room.chat.mutate({ type: "set_title", previous, data }, "The room name changed. Reopen the editor to edit the current name.");
    });
    function mount() {
      if (opening !== generation || room) return;
      const files = new Map();
      const membership = access;
      const chat = new RoomChat(roomId, chatKey, {
        path: moderated ? `/rooms/access/${roomId}/socket?continuity=true` : undefined,
        changed: renderChat,
        title: data => { if (!moderated) return titles.receive(data); },
        nickname: () => rtc.nickname,
        ice: servers => rtc.setIceServers(servers),
        signal: (data, member) => rtc.receive(data, member),
        access: async (removed, media) => {
          await rtc.removeMembers(removed);
          await rtc.videoBroker.setAccess(media);
        },
        deleteMessage: moderated ? (id, revision) => membership.post("delete_message", {id, revision}) : null,
        messages: async (records, mode) => {
          const log = $("chat-log");
          await chat.render(records, log, mode, () => room?.chat === chat);
          if (room?.chat !== chat) return;
          const empty = !log.childElementCount && !chat.before;
          $("chat-empty").hidden = !empty;
          updateWipeButton();
          if (mode === "replace") room.followChat = true;
          if (mode !== "prepend") scrollChat(mode === "replace");
          if (!panels.visible("chat")) {
            if (mode === "replace") unread = 0;
            if (mode === "append") unread += records.length;
            $("unread").hidden = !unread;
            $("unread").textContent = unread || "";
          }
        },
      });
      const rtc = new RoomConnections(signalKey, files, data => chat.signal(data), renderRtc);
      chat.setModerator(access?.state?.admin);
      rtc.videoBroker = new VideoBroker(rtc, preview => chat.mutate({ type: "video_ticket", preview }, "Video unavailable."), videoKey);
      rtc.nickname = $("chat-nickname").value.trim() || "Guest";
      const media = new RoomMedia(rtc, access, members => chat.refreshAuthorCodes(members),
        settings => rememberCall({ roomId, ...settings }));
      room = { rtc, chat, resume, followChat: true, media, transfers: new Transfers(rtc, roomId) };
      resume = null;
      $("room-privacy").textContent = moderated
        ? "The invite contains the room ID. Admission requires admin approval."
        : "Your browser derives the encryption keys from the room ID. Anyone who knows or guesses it can join.";
      $("invite-privacy").textContent = moderated
        ? "This invite contains the room ID. An admin must approve new members."
        : "The link and QR code contain the room ID. Anyone with the ID can join and read saved chat.";
      $("room-toolbar").hidden = false;
      $("shared-files").replaceChildren();
      $("chat-empty").hidden = false;
      $("chat-wipe").hidden = true;
      $("chat-latest").hidden = true;
      status("chat-error", "");
      $("dropzone").classList.remove("dragging");
      unread = 0;
      panels.restore();
      $("room").hidden = false;
      $("room-link").value = new URL(`/rooms${location.hash}`, location.origin).href;
      $("chat-log").replaceChildren();
      $("chat-message").value = "";
      $("share-files").value = $("share-folder").value = $("file-search").value = "";
      status("file-status", "");
      status("invite-status", "");

      renderRtc();
      chat.connect();
    }
    if (moderated) {
      let requested = creatingModerated === fragment;
      try {
        if (requested) sessionStorage.setItem("cc.me pending setup", roomId);
        else requested = sessionStorage.getItem("cc.me pending setup") === roomId;
      } catch {}
      creatingModerated = null;
      access = new RoomAccess(roomId, accessKey, requested ? base64url(setup) : null, title, mount, () => {
        leave();
        $("room").hidden = true;
        $("access-dialog").close();
        $("chat-log").replaceChildren();
        $("shared-files").replaceChildren();
        $("chat-message").value = "";
      }, async state => {
        if (titles.closed) return;
        if (!state.admitted) { resume = null; rememberCall(null); }
        titles.setEditable(Boolean(state.admin && state.admitted));
        updateWipeButton();
        room?.chat.setModerator(state.admin);
        room?.media.render();
        await titles.receive(state.title ?? null);
      });
    } else mount();
  } catch {
    if (opening !== generation) return;
    leave();
    $("room").hidden = true;
    $("room-entry").hidden = false;
    $("room-error").hidden = false;
    status("room-error", "Could not open this room. Rooms need a secure browser connection.");
  }
}

function renderReconnect() {
  if (!room) return;
  $("reconnect-room").hidden = Boolean(room.chat.socket &&
    !Array.from(room.rtc.peers.values()).some(peer => peer.failed));
}

function renderRtc() {
  if (!room) return;
  room.rtc.broker?.subscribe();
  const peers = Array.from(room.rtc.peers.values());
  const connected = peers.filter(peer => peer.ready);
  const failed = peers.filter(peer => peer.failed).length;
  const inCall = connected.filter(peer => peer.voice).length + Number(room.rtc.inCall);
  let roomStatus = (!room.chat.ready && room.chat.status) || room.rtc.status || `${connected.length + 1} online`;
  if (inCall && room.rtc.id) roomStatus += ` · ${inCall} in call`;
  if (peers.length > connected.length + failed) roomStatus += " · Connecting to others…";
  if (failed) roomStatus += ` · Could not connect to ${failed === 1 ? "one participant" : `${failed} participants`}.`;
  status("room-status", roomStatus);
  const typing = connected.filter(peer => peer.typing).map(peer => peer.nickname || "Guest");
  status("chat-status", typing.length
    ? `${nicknameList.format(typing)} ${typing.length === 1 ? "is" : "are"} typing…` : "");
  renderReconnect();
  $("presence-dot").classList.toggle("online", room.chat.ready && Boolean(room.rtc.id));
  completion.refresh();
  room.media.render();
  room.transfers.refresh();
}

function updateWipeButton() {
  $("chat-wipe").hidden = !room || !$("chat-empty").hidden || (access && !access.state?.admin);
}

function renderChat() {
  if (!room) return;
  const { chat, rtc } = room;
  if (!access) roomTitleEditor?.setEditable(chat.ready);
  if (chat.ready && !rtc.id) {
    rtc.broker = chat.videoBroker ? rtc.videoBroker : null;
    rtc.connect();
    if (rtc.inCall) rtc.broker?.join();
    else if (room.resume) {
      const settings = room.resume;
      room.resume = null;
      room.media.join(settings);
    }
  }
  if (!chat.ready && rtc.id) {
    // Drop the old peer identities and relay grants. Keep local call choices
    // and capture until we reconnect, leave the room, or lose admission.
    rtc.broker?.leave();
    rtc.disconnect();
  }
  if (!chat.ready) renderRtc();
  $("chat-older").hidden = !chat.before;
  $("chat-older").disabled = chat.loading;
  $("chat-send").disabled = !chat.ready || !$("chat-message").value.trim();
  $("chat-wipe").disabled = !chat.ready;
  scrollChat();
  renderReconnect();
}

$("create-moderated").onclick = () => {
  if (location.hostname === "127.0.0.1" || location.hostname === "[::1]") {
    const url = new URL("/rooms?create=moderated", location.href);
    url.hostname = "localhost";
    location.assign(url);
    return;
  }
  creatingModerated = "mod/" + base64url(crypto.getRandomValues(new Uint8Array(32)));
  location.hash = creatingModerated;
};
$("create-room").onclick = () => {
  location.hash = base64url(crypto.getRandomValues(new Uint8Array(32)));
};
$("join-room").onsubmit = event => {
  event.preventDefault();
  const roomId = $("join-room-id").value.trim();
  if (roomId) location.hash = `#${roomId}`;
};
$("share-room").hidden = !navigator.share;
$("share-room").onclick = async () => {
  const url = $("room-link").value;
  try {
    await navigator.share({ title: "Join my cc.me room", url });
  } catch (error) {
    if (error.name !== "AbortError") status("invite-status", "Copy the invite link to share this room.");
  }
};
$("copy-room").onclick = async () => {
  const link = $("room-link");
  try {
    await navigator.clipboard.writeText(link.value);
    status("invite-status", "Invite link copied.");
  } catch {
    link.focus();
    link.select();
    status("invite-status", "Copy the selected link to invite someone.");
  }
};
$("reconnect-room").onclick = () => {
  if (room.chat.ready) room.rtc.connect();
  else if (!room.chat.socket) room.chat.connect();
};
$("invite-room").onclick = () => {
  drawInvite($("room-link").value);
  $("invite-dialog").showModal();
};
$("close-invite").onclick = () => $("invite-dialog").close();
$("invite-dialog").onclick = event => {
  if (event.target !== $("invite-dialog")) return;
  const bounds = $("invite-dialog").getBoundingClientRect();
  if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) $("invite-dialog").close();
};

const picker = $("share-picker");
const shareButton = picker.querySelector("summary");
$("choose-folder").hidden = !("webkitdirectory" in $("share-folder"));
function chooseShareInput(input) {
  picker.open = false;
  shareButton.focus();
  input.click();
}
$("choose-files").onclick = () => chooseShareInput($("share-files"));
$("choose-folder").onclick = () => chooseShareInput($("share-folder"));
if ($("choose-folder").hidden) {
  shareButton.onclick = event => { event.preventDefault(); chooseShareInput($("share-files")); };
}
picker.onkeydown = event => {
  if (event.key === "Escape" && picker.open) {
    event.preventDefault();
    picker.open = false;
    shareButton.focus();
  } else if (["ArrowDown", "ArrowUp"].includes(event.key) && !$("choose-folder").hidden) {
    event.preventDefault();
    picker.open = true;
    const next = event.target === shareButton
      ? (event.key === "ArrowDown" ? $("choose-files") : $("choose-folder"))
      : (event.target === $("choose-files") ? $("choose-folder") : $("choose-files"));
    next.focus();
  }
};
function dismissSharePicker(event) {
  if (picker.open && !picker.contains(event.target)) picker.open = false;
}
document.addEventListener("pointerdown", dismissSharePicker);
document.addEventListener("focusin", event => {
  // WebKit may focus the surrounding Files panel while clicking a menu item.
  if (!event.target.contains(picker)) dismissSharePicker(event);
});
$("share-files").onchange = $("share-folder").onchange = event => {
  const files = Array.from(event.target.files);
  event.target.value = "";
  room.transfers.share(pickedFiles(files));
};
$("file-search").oninput = event => {
  room.transfers.clearSelection();
  room.transfers.search = event.target.value;
  room.transfers.limit = 80;
  room.transfers.render();
  $("shared-files").scrollTop = 0;
};
$("file-search").onkeydown = event => {
  if (event.key !== "Escape") return;
  event.preventDefault();
  if (event.target.value) { event.target.value = ""; event.target.dispatchEvent(new Event("input")); }
  else $("files-panel").focus();
};
$("more-files").onclick = () => { room.transfers.limit += 80; room.transfers.render(); };
$("select-files").onchange = event => room.transfers.selectAll(event.target.checked);
$("batch-action").onclick = () => room.transfers.runAction();
document.addEventListener("keydown", event => {
  if (!room || document.querySelector("dialog[open]") || event.defaultPrevented || event.isComposing ||
      event.ctrlKey || event.altKey || event.metaKey || event.target.closest("input, textarea, select, [contenteditable=true]")) return;
  const inFiles = event.target.closest("#files-panel") ||
    (event.target === document.body && $("files-panel").matches(":hover")) ||
    (smallScreen.matches && panels.visible("files") && !panels.visible("chat"));
  if (event.key !== "/" && (!inFiles || event.key.length !== 1 || !event.key.trim())) return;
  event.preventDefault();
  panels.open("files");
  const search = $("file-search");
  search.focus();
  if (event.key === "/") search.select();
  else { search.value += event.key; search.dispatchEvent(new Event("input")); }
});
const zone = $("dropzone");
$("files-panel").ondragover = event => {
  if (!event.dataTransfer.types.includes("Files")) return;
  event.preventDefault();
  zone.classList.add("dragging");
};
$("files-panel").ondragleave = event => { if (!$("files-panel").contains(event.relatedTarget)) zone.classList.remove("dragging"); };
$("files-panel").ondrop = event => {
  event.preventDefault();
  zone.classList.remove("dragging");
  if (room.transfers.filter !== "shared") room.transfers.show("shared");
  let unreadable = 0;
  room.transfers.share(droppedFiles(event.dataTransfer, () => unreadable++), () => unreadable);
};
$("file-filters").onclick = event => {
  const filter = event.target.closest("[data-filter]")?.dataset.filter;
  if (filter) room.transfers.show(filter);
};
$("join-voice").onclick = () => room.media.join();
$("mute-voice").onclick = () => room.media.mute();
$("deafen-voice").onclick = () => room.media.deafen();
$("hide-video").onclick = () => room.media.toggleIncomingVideo();
$("toggle-camera").onclick = () => room.media.camera();
$("video-quality").onchange = event => room.media.setQuality(event.target.value);
$("leave-voice").onclick = () => { room.media.leave(); rememberCall(null); };
$("play-voice").onclick = () => room.media.play();
try {
  $("chat-nickname").value = localStorage.getItem("cc.me room nickname") || "";
} catch {
  // Chat works without browser storage.
}
$("chat-nickname").value ||= `Guest-${base64url(crypto.getRandomValues(new Uint8Array(3)))}`;
function updateNickname() {
  const input = $("chat-nickname");
  input.value = input.value.trim() || room.rtc.nickname;
  if (access?.state?.admitted && input.value !== room.rtc.nickname) {
    const current = access;
    current.run(async () => current.post("set_label", { label: await current.label() }));
  }
  room.rtc.nickname = input.value;
  room.rtc.update();
  try { localStorage.setItem("cc.me room nickname", input.value); } catch {}
}
$("chat-nickname").onchange = updateNickname;
$("chat-form").onsubmit = async event => {
  event.preventDefault();
  const message = $("chat-message");
  const nickname = $("chat-nickname").value.trim();
  const current = room;
  const text = message.value;
  if (!nickname || !text.trim() || current.sendingChat) return;
  current.sendingChat = true;
  try {
    if (!await current.chat.send(nickname, text) || room !== current) return;
    status("chat-error", "");
    jumpToLatest();
  } catch {
    if (room === current) status("chat-error", "Could not send this message.");
    return;
  } finally {
    current.sendingChat = false;
  }
  if (message.value === text) {
    message.value = "";
    $("chat-send").disabled = true;
    current.rtc.setTyping(false);
  }
  message.focus();
  try {
    localStorage.setItem("cc.me room nickname", nickname);
  } catch {
    // The message has already been sent.
  }
};
$("chat-message").oninput = event => {
  const hasText = Boolean(event.target.value.trim());
  $("chat-send").disabled = !room?.chat.ready || !hasText;
  room?.rtc.setTyping(hasText);
};
$("chat-message").onblur = () => room?.rtc.setTyping(false);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) room?.rtc.setTyping(false);
});
$("chat-message").onkeydown = event => {
  if (completion.key(event)) return;
  if (event.key === "ArrowUp" && !event.target.value && !event.isComposing && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
    const latest = Array.from($("chat-log").querySelectorAll(".edit-message")).at(-1);
    if (latest) { event.preventDefault(); latest.click(); }
    return;
  }
  if (event.key === "Enter" && !event.isComposing && !event.shiftKey) {
    event.preventDefault();
    $("chat-form").requestSubmit();
  }
};
$("chat-older").onclick = () => room.chat.older();
$("chat-wipe").onclick = async () => {
  if (!room || (access && !access.state?.admin) || !confirm("Wipe this room’s saved chat history for everyone?")) return;
  if (!access) return room.chat.wipe();
  const current = access;
  try {
    await current.post("wipe");
  } catch (error) {
    if (access === current) status("chat-error", error.message);
  }
};
addEventListener("hashchange", openRoom);
addEventListener("pagehide", () => {
  opening++;
  roomTitleEditor?.close(); roomTitleEditor = null;
  access?.close(); access = null;
  leave();
});
addEventListener("pageshow", event => {
  if (event.persisted) openRoom();
});
const create = new URLSearchParams(location.search).get("create");
if ((location.hostname === "127.0.0.1" || location.hostname === "[::1]") &&
    (location.hash.startsWith("#mod/") || create === "moderated")) {
  const url = new URL(location.href);
  url.hostname = "localhost";
  location.replace(url);
} else {
  if (!location.hash && create !== null) {
    let fragment = base64url(crypto.getRandomValues(new Uint8Array(32)));
    if (create === "moderated") fragment = creatingModerated = "mod/" + fragment;
    history.replaceState(null, "", `/rooms#${fragment}`);
  }
  openRoom();
}
