import { DOMPurify, marked } from "./vendor.js";
import { EmojiRenderer } from "./shortcodes.js";
import { chatCompletion } from "./workspace.js";
import * as wire from "./rtc.js";
import { emojiValue, reactionButton, rememberReaction } from "./reactions.js";
import { nicknameCodes } from "./access.js";
const encoder = new TextEncoder();
const decoder = new TextDecoder();
// A rolling deploy can serve this module alongside an older rtc.js.
const { base64url, encodeRoomJson = value => encoder.encode(JSON.stringify(value)) } = wire;

function decode64(value) {
  return Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
}

async function authorKey(roomId) {
  const name = "cc.me room author " + roomId;
  function load() {
    const fresh = crypto.getRandomValues(new Uint8Array(32));
    try {
      const stored = localStorage.getItem(name);
      if (stored) return decode64(stored);
      localStorage.setItem(name, base64url(fresh));
    } catch { /* Storage can be unavailable in an embedded or private room. */ }
    return fresh;
  }
  let bytes;
  try { bytes = navigator.locks ? await navigator.locks.request(name, load) : load(); }
  catch { bytes = load(); }
  return crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

export async function roomSeed(fragment) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(fragment), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({
    name: "PBKDF2", hash: "SHA-256", salt: encoder.encode("cc.me rooms v1"), iterations: 100_000,
  }, key, 256);
  return new Uint8Array(bits);
}

export class RoomChat {
  ready = false;
  before = null;
  loading = false;
  status = "Connecting to text chat…";
  retryDelay = 1000;
  pending = new Map();
  reactionGroups = new WeakMap();
  reacting = new Set();
  authorCodes = new Map();

  constructor(roomId, key, events) {
    const url = new URL(events.path || `/rooms/ws/${roomId}`, location.href);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    this.url = url;
    this.key = key;
    this.author = authorKey(roomId);
    this.events = events;
  }

  connect() {
    this.disconnect();
    this.status = "Connecting to room…";
    const socket = new WebSocket(this.url);
    this.socket = socket;
    this.events.changed();
    let incoming = Promise.resolve();
    socket.onmessage = ({ data }) => {
      incoming = incoming.then(async () => {
        if (this.socket !== socket) return;
        const message = JSON.parse(data);
        if (typeof message.videoBroker === "boolean") this.videoBroker = message.videoBroker;
        if (message.mediaAccess) {
          await this.events.access(message.removedMembers || [], message.mediaAccess);
          if (this.socket !== socket) return;
        }
        if (Array.isArray(message.iceServers)) this.events.ice(message.iceServers);
        if (Object.hasOwn(message, "title")) await this.events.title(message.title);
        if (Array.isArray(message.history)) {
          this.before = message.before;
          this.loading = false;
          this.status = "";
          this.retryDelay = 1000;
          await this.events.messages(message.history, message.older ? "prepend" : "replace");
          if (this.socket !== socket) return;
          this.ready = true;
        } else if (message.reply) {
          this.pending.get(message.reply)?.(message.applied);
        } else if (Number.isInteger(message.change)) {
          await this.events.messages([message.message ?? { index: message.change }], "change");
        } else if (message.message) {
          await this.events.messages([message.message], "append");
        } else if (typeof message.sig === "string") {
          this.events.signal(message.sig, message.member);
          // Peer negotiation doesn't change chat. Avoid a layout pass for every signal in a busy room.
          return;
        } else if (message.cl) {
          this.before = null;
          this.loading = false;
          await this.events.messages([], "replace");
        }
        if (this.socket === socket) this.events.changed();
      }).catch(() => {
        if (this.socket === socket) socket.close();
      });
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.disconnect();
      this.status = "Room connection interrupted. Reconnecting…";
      this.events.changed();
      this.retryTimer = setTimeout(() => this.connect(), this.retryDelay);
      this.retryDelay = Math.min(this.retryDelay * 2, 15_000);
    };
  }

  disconnect() {
    clearTimeout(this.retryTimer);
    for (const finish of this.pending.values()) finish(null);
    this.ready = false;
    this.before = null;
    this.loading = false;
    const socket = this.socket;
    this.socket = null;
    socket?.close();
  }

  async proof(nonce) {
    return new Uint8Array(await crypto.subtle.sign("HMAC", await this.author, encoder.encode(nonce)));
  }

  async seal(message, context = "", wireLimit = 40_000) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: encoder.encode(context) }, this.key, encodeRoomJson(message, wireLimit),
    );
    const sealed = new Uint8Array(iv.length + ciphertext.byteLength);
    sealed.set(iv);
    sealed.set(new Uint8Array(ciphertext), iv.length);
    const data = base64url(sealed);
    if (data.length > wireLimit) throw new Error("The message is too large.");
    return data;
  }

  async unseal(data, context = "") {
    const bytes = decode64(data);
    const raw = await crypto.subtle.decrypt({
      name: "AES-GCM", iv: bytes.subarray(0, 12), additionalData: encoder.encode(context),
    }, this.key, bytes.subarray(12));
    return JSON.parse(decoder.decode(raw));
  }

  async send(nickname, text) {
    const socket = this.socket;
    if (!this.ready || socket?.readyState !== WebSocket.OPEN) return false;
    const nonce = crypto.randomUUID();
    const [data, proof] = await Promise.all([this.seal([nickname, text, nonce]), this.proof(nonce)]);
    if (this.socket !== socket || socket.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify({ type: "message", data, proof: base64url(proof) }));
    return true;
  }

  mutate(frame, failure) {
    if (!this.ready || this.socket?.readyState !== WebSocket.OPEN) throw new Error("Reconnect to make changes.");
    const request = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const finish = applied => {
        this.pending.delete(request);
        clearTimeout(timer);
        if (applied) resolve(applied);
        else reject(new Error(applied === false ? failure : "Could not confirm this change. Check before retrying."));
      };
      const timer = setTimeout(() => finish(null), 12_000);
      this.pending.set(request, finish);
      try { this.socket.send(JSON.stringify({ ...frame, request })); }
      catch { finish(null); }
    });
  }

  async react(row, emoji) {
    const id = Number(row.dataset.messageId);
    const tag = `reaction/${id}/${emoji}`;
    if (this.reacting.has(tag)) return;
    this.reacting.add(tag);
    const error = document.getElementById("chat-error");
    error.textContent = "";
    try {
      const remove = this.reactionGroups.get(row)?.get(emoji)?.mine;
      const proof = await this.proof(tag);
      const owner = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", proof)));
      const data = remove ? null : await this.seal([emoji, this.events.nickname()], `reaction/${id}/${owner}`, 1024);
      if (!row.isConnected) return;
      await this.mutate({ type: "react", id, proof: base64url(proof), data }, "Could not update this reaction. The message was removed or its reactions are full.");
      if (!remove) rememberReaction(emoji);
    } catch (err) {
      if (row.isConnected) error.textContent = err.message;
    } finally { this.reacting.delete(tag); }
  }

  async readReactions(record) {
    const values = await Promise.all((record.reactions || []).map(async ({ owner, data }) => {
      try {
        const [value, name] = await this.unseal(data, `reaction/${record.index}/${owner}`);
        const emoji = emojiValue(value);
        if (emoji && typeof name === "string") return { owner, emoji, name: name.slice(0, 80) };
      } catch { /* Ignore an unreadable reaction without losing the message. */ }
    }));
    const groups = new Map();
    for (const value of values) {
      if (!value) continue;
      const { owner, emoji, name } = value;
      let group = groups.get(emoji);
      if (!group) {
        const proof = await this.proof(`reaction/${record.index}/${emoji}`);
        group = { names: [], mine: false, owner: base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", proof))) };
        groups.set(emoji, group);
      }
      group.names.push(name);
      if (owner === group.owner) group.mine = true;
    }
    return groups;
  }

  renderReactions(row, groups) {
    this.reactionGroups.set(row, groups);
    const bar = row.querySelector(".message-reactions");
    if (!bar) return;
    const active = bar.contains(document.activeElement) && document.activeElement.dataset.emoji;
    bar.replaceChildren();
    for (const [emoji, { names, mine }] of groups) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.dataset.emoji = emoji;
      chip.textContent = `${emoji} ${names.length}`;
      chip.title = names.join(", ");
      chip.setAttribute("aria-label", `${emoji}, ${names.length} ${names.length === 1 ? "reaction" : "reactions"} from ${chip.title}`);
      chip.setAttribute("aria-pressed", String(mine));
      chip.onclick = () => this.react(row, emoji);
      bar.append(chip);
    }
    if (active) (Array.from(bar.children).find(chip => chip.dataset.emoji === active) || row.querySelector(".add-reaction")).focus({ preventScroll: true });
  }

  signal(data) {
    if (this.ready && data.length <= 24_000 && this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify({ type: "signal", data }));
    }
  }

  older() {
    if (!this.ready || !this.before || this.loading || this.socket?.readyState !== WebSocket.OPEN) return;
    this.loading = true;
    this.socket.send(JSON.stringify({ type: "history", before: this.before }));
    this.events.changed();
  }

  wipe() {
    if (this.ready && this.socket?.readyState === WebSocket.OPEN) this.socket.send('{"type":"wipe"}');
  }

  setModerator(admin) {
    this.moderator = Boolean(admin);
    document.getElementById("chat-log").toggleAttribute("data-moderator", this.moderator);
    if (!this.moderator && this.editor?.moderation) this.editor.close();
  }

  openEditor(row, trigger, record, message, proof, deleting) {
    if (!proof && !(deleting && this.moderator)) return;
    this.editor?.close();
    const form = document.getElementById("message-editor-template").content.firstElementChild.cloneNode(true);
    const input = form.querySelector("textarea");
    const submit = form.querySelector('[type="submit"]');
    const cancel = form.querySelector(".cancel-edit");
    const error = form.querySelector(".edit-error");
    const editor = {
      form, row, trigger, moderation: !proof, pending: false, stale: false,
      close: (focus = false) => {
        form.remove();
        editor.row.classList.remove("editing", "confirming-delete");
        if (this.editor === editor) this.editor = null;
        if (focus) editor.trigger.focus();
      },
    };
    this.editor = editor;
    row.classList.add(deleting ? "confirming-delete" : "editing");
    row.querySelector(".message-cell").append(form);
    input.value = message[1];
    input.hidden = input.disabled = deleting;
    if (deleting) {
      form.setAttribute("aria-label", "Confirm message deletion");
      submit.textContent = "Delete";
      submit.classList.replace("primary", "destructive");
      // A second click at the trash icon's position should cancel.
      cancel.parentElement.append(cancel);
      cancel.focus();
    } else {
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    }
    function update() {
      submit.disabled = editor.pending || editor.stale || (!deleting && !input.value.trim());
    }
    input.oninput = update;
    const completion = chatCompletion(input, form.querySelector("#edit-options"));
    cancel.onclick = () => editor.close(true);
    form.onkeydown = event => {
      if (event.isComposing || editor.pending || completion.key(event)) return;
      if (event.key === "Escape") { event.preventDefault(); editor.close(true); }
      if (event.target === input && event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        if (!submit.disabled) form.requestSubmit();
      }
    };
    form.onsubmit = async event => {
      event.preventDefault();
      if (submit.disabled) return;
      if (!deleting && input.value === message[1]) { editor.close(true); return; }
      editor.pending = true;
      input.readOnly = cancel.disabled = true;
      update();
      try {
        if (editor.moderation) {
          await this.events.deleteMessage(record.index, record.revision);
        } else {
          const data = deleting ? null : await this.seal([message[0], input.value, message[2]]);
          await this.mutate({ type: "revise", id: record.index, revision: record.revision, proof, data }, "This message has changed or was deleted.");
        }
        if (form.isConnected) editor.close(form.contains(document.activeElement));
      } catch (err) {
        error.textContent = err.message;
      } finally {
        editor.pending = input.readOnly = cancel.disabled = false;
        update();
      }
    };
  }

  refreshAuthorCodes(online = this.onlineMembers) {
    this.onlineMembers = online;
    const authors = document.querySelectorAll("#chat-log .nick[data-member]");
    const people = Array.from(authors, el => [el.dataset.nickname, el.dataset.member]);
    this.authorCodes = nicknameCodes(people.concat(online || []));
    for (const author of authors) this.labelAuthor(author);
  }

  labelAuthor(author) {
    const { nickname, member } = author.dataset;
    const code = this.authorCodes.get(nickname)?.get(member);
    const title = code ? nickname + " · " + code : "";
    if (author.title === title) return;
    const name = author.firstElementChild;
    name.querySelector(".nick-member")?.remove();
    if (code) {
      const tag = document.createElement("small");
      tag.className = "nick-member";
      tag.textContent = " · " + code;
      name.append(tag);
      author.title = title;
      author.setAttribute("aria-label", title);
    } else {
      author.removeAttribute("title");
      author.removeAttribute("aria-label");
    }
  }

  makeRow(record, message, proof) {
    const row = document.createElement("li");
    row.className = "chat-line";
    if (Number.isInteger(record.index)) row.dataset.messageId = record.index;
    row.dataset.revision = record.revision;
    const time = document.createElement("time");
    const date = new Date(record.timestamp);
    if (!Number.isNaN(date.valueOf())) {
      time.dateTime = date.toISOString();
      time.title = date.toLocaleString();
      time.textContent = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
      row.dataset.day = date.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric", year: "numeric" });
    }
    const nickname = document.createElement("strong");
    nickname.className = "nick";
    nickname.tabIndex = 0;
    const name = document.createElement("bdi");
    name.textContent = message[0];
    nickname.append(name);
    if (record.member) {
      nickname.dataset.member = record.member;
      nickname.dataset.nickname = message[0];
      this.labelAuthor(nickname);
    }
    // Reveal clipped names over the row without changing its height.
    function revealName() {
      if (!nickname.title && name.scrollWidth <= name.clientWidth) return;
      nickname.classList.add("expanded");
      const log = nickname.closest("#chat-log").getBoundingClientRect();
      const anchor = nickname.getBoundingClientRect();
      const below = log.bottom - anchor.top;
      nickname.classList.toggle("above", name.offsetHeight > below && anchor.bottom - log.top > below);
    }
    nickname.onfocus = nickname.onpointerenter = revealName;
    nickname.onblur = nickname.onpointerleave = () => {
      if (!nickname.matches(":focus, :hover")) nickname.classList.remove("expanded");
    };
    const body = DOMPurify.sanitize(marked.parse(message[1], { breaks: true, renderer: new EmojiRenderer() }), {
      RETURN_DOM_FRAGMENT: true,
      ALLOWED_TAGS: ["p", "br", "strong", "em", "del", "blockquote", "ul", "ol", "li", "pre", "code", "a", "img", "hr", "h1", "h2", "h3", "h4", "h5", "h6", "table", "thead", "tbody", "tr", "th", "td"],
      ALLOWED_ATTR: ["href", "src", "alt", "title", "start"],
    });
    for (const link of body.querySelectorAll("a[href]")) {
      link.target = "_blank";
      link.rel = "noopener noreferrer";
    }
    for (const image of body.querySelectorAll("img")) {
      if (!image.getAttribute("src")?.startsWith("data:image/")) image.replaceWith(image.alt);
    }
    const content = document.createElement("div");
    content.className = "message-body";
    content.append(body);
    if (record.revision > 0) {
      const mark = document.createElement("span");
      mark.className = "edited-mark";
      mark.textContent = "(edited)";
      const last = content.lastElementChild;
      (last?.tagName === "P" ? last : content).append(mark);
    }
    const cell = document.createElement("div");
    cell.className = "message-cell";
    cell.append(content);
    if (Number.isInteger(record.index)) {
      const actions = document.getElementById("message-actions-template").content.firstElementChild.cloneNode(true);
      for (const button of actions.querySelectorAll("button")) {
        const deleting = button.classList.contains("delete-message");
        if (!proof && !(deleting && this.events.deleteMessage)) { button.remove(); continue; }
        if (!proof) button.classList.add("moderator-delete");
        button.onclick = () => this.openEditor(row, button, record, message, proof, deleting);
      }
      actions.prepend(reactionButton("React to message", emoji => this.react(row, emoji)));
      const reactions = document.createElement("div");
      reactions.className = "message-reactions";
      cell.append(actions, reactions);
    }
    row.append(time, nickname, cell);
    return row;
  }

  async render(records, list, mode, active) {
    const decoded = await Promise.all(records.map(async record => {
      if (!record.data) return { record };
      try {
        const message = await this.unseal(record.data);
        if (!Array.isArray(message) || typeof message[0] !== "string" || typeof message[1] !== "string") return null;
        let proof;
        if (record.owner && Number.isInteger(record.index) && typeof message[2] === "string" && message[2].length === 36) {
          const token = await this.proof(message[2]);
          const owner = new Uint8Array(await crypto.subtle.digest("SHA-256", token));
          if (record.owner === base64url(owner)) proof = base64url(token);
        }
        return { record, message, proof, reactions: await this.readReactions(record) };
      } catch { return null; }
    }));
    if (!active()) return;
    const entries = document.createDocumentFragment();
    let authorsChanged = mode === "replace" && Boolean(this.onlineMembers);
    let lastDay = mode === "append" ? list.lastElementChild?.dataset.day : null;
    if (mode === "replace") this.editor?.close();
    for (const entry of decoded) {
      if (!entry) continue;
      const { record, message, proof, reactions } = entry;
      const previous = mode === "change" && list.querySelector(`[data-message-id="${record.index}"]`);
      if (mode === "change" && !previous) continue;
      if (previous && message && previous.dataset.revision === String(record.revision)) {
        this.renderReactions(previous, reactions);
        continue;
      }
      const row = message && this.makeRow(record, message, proof);
      if (previous && previous.querySelector(".nick[data-member]")) authorsChanged = true;
      if (record.member && message && !this.authorCodes.get(message[0])?.has(record.member)) authorsChanged = true;
      if (row) this.renderReactions(row, reactions);
      if (mode === "change") {
        const editor = this.editor;
        const focused = previous.contains(document.activeElement);
        const divider = previous.previousElementSibling;
        if (!row) {
          if (editor?.row === previous) editor.close();
          previous.remove();
          if (divider?.classList.contains("day-divider") && !divider.nextElementSibling?.classList.contains("chat-line")) divider.remove();
          if (focused) document.getElementById("chat-message").focus();
        } else {
          previous.replaceWith(row);
          if (editor?.row === previous && !editor.pending && (proof || (editor.moderation && this.moderator))) {
            // Keep a draft open if a different tab edited the same message.
            row.classList.add(...Array.from(previous.classList).filter(name => name === "editing" || name === "confirming-delete"));
            editor.row = row;
            editor.trigger = row.querySelector(editor.trigger.classList.contains("delete-message") ? ".delete-message" : ".edit-message");
            row.querySelector(".message-cell").append(editor.form);
            editor.stale = true;
            editor.form.querySelector('[type="submit"]').disabled = true;
            editor.form.querySelector(".edit-error").textContent = previous.classList.contains("confirming-delete") ? "Message changed. Cancel and review it before deleting." : "This message was edited in another tab. Copy your draft before cancelling.";
            if (focused) editor.form.querySelector(editor.form.querySelector("textarea").disabled ? ".cancel-edit" : "textarea").focus();
          } else {
            if (editor?.row === previous) editor.close();
            if (focused) (row.querySelector(".edit-message") || document.getElementById("chat-message")).focus();
          }
        }
        continue;
      }
      if (!row) continue;
      if (row.dataset.day && lastDay !== row.dataset.day) {
        const divider = document.createElement("li");
        divider.className = "day-divider";
        divider.textContent = lastDay = row.dataset.day;
        entries.append(divider);
      }
      entries.append(row);
    }
    if (mode === "prepend") {
      const anchor = list.querySelector(".chat-line");
      const anchorTop = anchor?.getBoundingClientRect().top;
      if (entries.lastElementChild && entries.lastElementChild.dataset.day === list.firstElementChild?.textContent) list.firstElementChild.remove();
      list.prepend(entries);
      document.getElementById("chat-older").hidden = !this.before;
      if (anchor) list.scrollTop += anchor.getBoundingClientRect().top - anchorTop;
    } else if (mode === "replace") {
      list.replaceChildren(entries);
    } else {
      list.append(entries);
    }
    if (authorsChanged) this.refreshAuthorCodes();
  }
}
