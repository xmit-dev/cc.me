import { Cursor } from "./loro-1.21.3/loro.js";
import { identify } from "./contributors.js";
import { decode, encode, seal, unseal } from "./sync.js";

const timeout = 14_000;

function caretOffset(input) {
  return input.selectionDirection === "backward" ? input.selectionStart : input.selectionEnd;
}

export function editorCaret(input) {
  return caretRect(input.previousElementSibling, caretOffset(input));
}

// The editor mirror contains the full source. In a preview, place a caret in
// hidden Markdown syntax at the nearest visible edge without changing the DOM.
function caretRect(root, offset) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const mirror = root.classList.contains("mirror");
  let next = 0, nearest = Infinity, node, index;
  for (let part = walker.nextNode(); part; part = walker.nextNode()) {
    const start = mirror ? next : part.sourceOffset;
    if (start == null) continue;
    next = part.sourceEnd ?? start + part.length;
    const pos = Math.max(start, Math.min(offset, next));
    const distance = Math.abs(pos - offset);
    if (distance > nearest) break;
    nearest = distance;
    node = part;
    index = pos - start;
    if (part.sourceEnd != null) index = index < next - pos ? 0 : part.length;
    if (offset < next) break;
  }
  if (node) {
    const range = document.createRange();
    range.setStart(node, index);
    range.collapse(true);
    const rect = range.getBoundingClientRect();
    if (rect.height) return rect;
  }
  // An empty preview has only a CSS placeholder.
  const rect = root.getBoundingClientRect();
  const style = getComputedStyle(root);
  return {
    left: rect.left + parseFloat(style.paddingLeft),
    top: rect.top + parseFloat(style.paddingTop),
    height: parseFloat(style.lineHeight),
  };
}

// A cursor can arrive before the save containing its anchor. Resolve it
// again on each document change, using the supplied offset in the meantime.
function resolve(doc, source, caret) {
  const cursor = caret.cursor && Cursor.decode(decode(caret.cursor));
  try {
    if (cursor && cursor.containerId() === source.id) {
      const pos = doc.getCursorPos(cursor);
      if (pos) return pos.offset;
    }
    return Math.min(caret.offset, source.length);
  } finally {
    if (cursor) cursor.free();
  }
}

export function setupPresence({ doc, access, contributors, rows, title, editor, text, heading, active, connection }) {
  const peers = new Map();
  const session = doc.peerIdStr;
  const url = new URL("/outline/presence/" + access.id, location.href);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  let socket, ready, suspended, retry = 500, reconnect, watchdog, lastBeat;
  let frame, pending, lastValue, lastSent = 0;

  function place({ id, caret, element }) {
    if (!caret) return element.remove();
    const person = contributors.person(id);
    const headingCaret = caret.id === "title";
    const host = headingCaret ? title.parentElement : rows.get(caret.id)?.firstElementChild;
    if (!person || !host?.getClientRects().length) return element.remove();
    const root = headingCaret ? title.previousElementSibling
      : caret.id === active() ? editor.previousElementSibling : host.querySelector(".content");
    const source = headingCaret ? heading : text(caret.id);
    const offset = resolve(doc, source, caret);
    const rect = caretRect(root, offset);
    const origin = host.getBoundingClientRect();
    if (rect.left < origin.left || rect.left > origin.right) return element.remove();
    if (headingCaret && (rect.bottom <= origin.top || rect.top >= origin.bottom)) return element.remove();
    element.className = "remote-cursor";
    element.ariaHidden = "true";
    element.dataset.label = person.label;
    element.dataset.offset = offset;
    element.classList.toggle("end", rect.left > innerWidth / 2);
    identify(element, person);
    element.style.left = rect.left - origin.left + "px";
    element.style.top = rect.top - origin.top + "px";
    element.style.height = rect.height + "px";
    if (element.parentElement !== host) host.append(element);
  }

  function draw() {
    if (frame || !peers.size) return;
    frame = requestAnimationFrame(() => {
      frame = null;
      for (const peer of peers.values()) {
        try { place(peer); } catch { peer.element.remove(); }
      }
    });
  }

  function localCaret() {
    const input = document.activeElement;
    if (document.hidden || !document.hasFocus()) return null;
    const id = input === title ? "title" : input === editor ? active() : null;
    if (!id) return null;
    const offset = caretOffset(input);
    const cursor = (input === title ? heading : text(id)).getCursor(offset);
    const data = cursor && encode(cursor.encode());
    cursor?.free();
    return { id, offset, cursor: data };
  }

  function send(force = false, left = false) {
    if (!ready || !access.signer || socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 8192) return;
    const caret = left ? null : localCaret();
    const value = JSON.stringify([contributors.id, contributors.account?.name, caret]);
    if (!force && value === lastValue) return;
    const signed = contributors.signPresence({ session, caret, left: left || undefined });
    const data = seal(signed, access.secret);
    if (data.length > 1024) return;
    socket.send(data);
    lastSent = performance.now();
    lastValue = value;
  }

  function update() {
    draw();
    if (!ready || !access.signer || pending) return;
    pending = setTimeout(() => {
      pending = null;
      send();
    }, Math.max(0, lastSent + 75 - performance.now()));
  }

  function roster() {
    contributors.online([...peers.values()].map(({ id, name }) => ({ id, name })));
  }

  function receive(data) {
    // A joining socket asks everyone to refresh. Coalesce bursts of joins.
    if (!data.byteLength) {
      lastValue = null;
      return update();
    }
    if (data.byteLength > 1024) return;
    const peer = contributors.verifyPresence(unseal(new Uint8Array(data), access.secret));
    if (!peer) return;
    const { id, name, value } = peer;
    const { session: other, caret, left } = value;
    if (typeof other !== "string" || !/^\d{1,20}$/.test(other) || other === session) return;
    const prior = peers.get(other);
    if (left) {
      if (prior?.id === id) {
        prior.element.remove();
        peers.delete(other);
        roster();
      }
      return;
    }
    if (caret && (typeof caret.id !== "string" || !Number.isSafeInteger(caret.offset) || caret.offset < 0 ||
        (caret.cursor != null && typeof caret.cursor !== "string"))) return;
    const element = prior?.element || document.createElement("span");
    peers.set(other, { id, name, caret, element, seen: Date.now() });
    if (prior?.id !== id || prior?.name !== name) roster();
    draw();
  }

  setInterval(() => {
    const size = peers.size;
    for (const [key, peer] of peers) {
      if (Date.now() - peer.seen < 15_000) continue;
      peer.element.remove();
      peers.delete(key);
    }
    if (peers.size !== size) roster();
    send(true);
  }, 5000);

  function disconnect() {
    clearTimeout(watchdog);
    clearTimeout(reconnect);
    ready = false;
    const old = socket;
    socket = null;
    old?.close();
    connection(false);
    for (const peer of peers.values()) peer.element.remove();
    peers.clear();
    roster();
    if (!suspended && navigator.onLine) {
      reconnect = setTimeout(connect, retry);
      retry = Math.min(15_000, retry * 2);
    }
  }

  // Only the relay's own challenge and five-second heartbeats prove liveness.
  // Time out a stalled handshake as well as an established half-open socket.
  function heartbeat() {
    lastBeat = Date.now();
    clearTimeout(watchdog);
    watchdog = setTimeout(disconnect, timeout);
  }

  function connect() {
    clearTimeout(reconnect);
    if (suspended || socket) return;
    if (!navigator.onLine) return connection(false);
    try { socket = new WebSocket(url); } catch { return disconnect(); }
    const ws = socket;
    heartbeat();
    ws.binaryType = "arraybuffer";
    ws.onerror = ws.onclose = () => { if (ws === socket) disconnect(); };
    ws.onmessage = ({ data }) => {
      if (ws !== socket) return;
      try {
        if (typeof data !== "string") return ready && receive(data);
        if (ready && data.startsWith("{")) {
          const counts = JSON.parse(data);
          if (!Number.isSafeInteger(counts.connections) || counts.connections < 1) return;
          heartbeat();
          return contributors.counts(counts);
        }
        if (ready || !/^[0-9a-f-]{36}$/.test(data)) return;
        if (access.signer) {
          const message = new TextEncoder().encode(`cc.me/outline/presence/v1\n${access.id}\n${data}`);
          ws.send(encode(nacl.sign.detached(message, access.signer)));
        }
        ready = true;
        retry = 500;
        heartbeat();
        connection(true);
        send(true);
      } catch {
        // A malformed presence frame must not interrupt document editing.
      }
    };
  }

  window.addEventListener("offline", disconnect);
  window.addEventListener("online", () => { disconnect(); connect(); });
  window.addEventListener("pagehide", () => {
    suspended = true;
    send(true, true);
    disconnect();
  });
  window.addEventListener("pageshow", () => { suspended = false; connect(); });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && (!socket || Date.now() - lastBeat >= timeout)) {
      disconnect();
      connect();
    } else send(true);
    draw();
  });
  for (const event of ["selectionchange", "focusin", "focusout"]) document.addEventListener(event, update);
  for (const event of ["focus", "blur"]) window.addEventListener(event, update);
  for (const event of ["resize", "hashchange"]) window.addEventListener(event, draw);
  document.addEventListener("input", draw);
  document.addEventListener("scroll", draw, true);
  document.addEventListener("load", draw, true);
  document.fonts.ready.then(draw);
  connect();
  return { update };
}
