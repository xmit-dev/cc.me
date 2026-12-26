// An edit key contains a signing seed and an independent encryption key.
// A view key replaces that seed with its public key, the only part sent to cc.me.
const encoder = new TextEncoder();
const base = location.origin + "/outline";

export function encode(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function decode(value) {
  return Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
}

function keys(fragment) {
  const match = /^#(edit|view)=([\w-]{86})$/.exec(fragment);
  const key = match && decode(match[2]);
  if (!key || encode(key) !== match[2]) throw new Error("This outline link is incomplete or invalid.");
  const pair = match[1] === "edit" ? nacl.sign.keyPair.fromSeed(key.subarray(0, 32)) : null;
  if (pair) key.set(pair.publicKey);
  const id = encode(key.subarray(0, 32));
  return {
    id, endpoint: "/outline/data/" + id, secret: key.subarray(32), signer: pair?.secretKey,
    edit: pair ? base + fragment : null, view: base + "#view=" + encode(key),
  };
}

export function seal(bytes, secret) {
  const nonce = nacl.randomBytes(nacl.secretbox.nonceLength);
  const ciphertext = nacl.secretbox(bytes, nonce, secret);
  const data = new Uint8Array(nonce.length + ciphertext.length);
  data.set(nonce);
  data.set(ciphertext, nonce.length);
  return data;
}

export function unseal(bytes, secret) {
  const n = nacl.secretbox.nonceLength;
  const snapshot = nacl.secretbox.open(bytes.subarray(n), bytes.subarray(0, n), secret);
  if (!snapshot) throw new Error("Unable to decrypt this outline. Check the full link.");
  return snapshot;
}

export class Sync {
  access = location.hash ? keys(location.hash.split("&", 1)[0]) : null;
  version = "";
  dirty = false;
  busy = false;
  retry = 1000;

  constructor(doc, merge, status) {
    this.doc = doc;
    this.merge = merge;
    this.status = status;
    window.addEventListener("online", () => {
      this.check();
    });
    window.addEventListener("offline", () => {
      this.cancelWatch?.();
      this.status(this.dirty || this.writing ? "unsaved" : "offline");
    });
    window.addEventListener("pagehide", () => {
      if (this.dirty || this.writing) this.draft(this.snapshot());
    });
    window.addEventListener("beforeunload", event => {
      if (this.dirty || this.writing) {
        event.preventDefault();
        event.returnValue = true;
      }
    });
  }

  get editable() { return !this.access || !!this.access.signer; }

  async open() {
    if (!this.access) return;
    let pending;
    if (this.editable) {
      try { pending = sessionStorage.getItem("outline:" + this.access.id); } catch { /* Optional. */ }
    }
    if (pending) {
      // A reload can interrupt even the create request. Try create-only and
      // resolve a conflict by merging the server snapshot as usual.
      this.doc.import(unseal(decode(pending), this.access.secret));
      this.changed();
      return;
    }
    const response = await fetch(this.access.endpoint, { signal: AbortSignal.timeout(15000) });
    if (response.status === 404) throw new Error("Outline not found. Check the link or ask the editor to finish saving.");
    if (!response.ok) throw new Error("Couldn’t load the outline. Please try again.");
    const { data, version } = await response.json();
    this.doc.import(unseal(decode(data), this.access.secret));
    this.version = version;
    this.status("saved");
  }

  // A silent socket failure might be a lost network or just the relay.
  // Check storage now instead of waiting for a long poll to time out.
  check() {
    if (!navigator.onLine || !(this.version || this.dirty) || this.probing) return;
    this.probing = true;
    this.cancelWatch?.();
    this.schedule(0);
  }

  changed({ immediate = false } = {}) {
    if (!this.editable) return;
    const creating = !this.access;
    if (creating) {
      this.access = keys("#edit=" + encode(nacl.randomBytes(64)));
      history.replaceState(null, "", this.access.edit);
    }
    const queued = this.dirty;
    this.dirty = true;
    this.immediate ||= creating || immediate;
    this.status(navigator.onLine && this.retry === 1000 ? "saving" : "unsaved");
    // Interrupt only a long poll. Finish a write (or conflict resolution)
    // before exporting any newer edits made while it was in flight.
    this.cancelWatch?.();
    // Keep a bounded delay during continuous typing.
    if (this.immediate || !queued || !this.timer) this.schedule(this.immediate ? 0 : 350);
  }

  schedule(delay) {
    if (!this.access || this.busy) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.sync(), delay);
  }

  snapshot() {
    this.beforeSnapshot?.();
    return encode(seal(this.doc.export({ mode: "snapshot" }), this.access.secret));
  }

  draft(data) {
    const key = "outline:" + this.access.id;
    try {
      if (data) sessionStorage.setItem(key, data);
      else sessionStorage.removeItem(key);
    } catch { /* The unload warning also protects unsaved changes. */ }
  }

  async push() {
    const { id, signer, endpoint } = this.access;
    const version = this.version;
    const data = this.snapshot();
    this.draft(data);
    const message = encoder.encode(`cc.me/outline/v1\n${id}\n${version}\n${data}`);
    const signature = encode(nacl.sign.detached(message, signer));
    const response = await fetch(endpoint, {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ version, data, signature }), signal: AbortSignal.timeout(15000),
    });
    if (response.status === 409) {
      this.dirty = true;
      return this.pull(false);
    }
    if (response.status === 413) throw new RangeError();
    if (!response.ok) throw new Error("Save failed");
    this.version = (await response.json()).version;
    if (!this.dirty) this.draft(null);
  }

  async read(watchSignal) {
    const query = watchSignal ? "?since=" + encodeURIComponent(this.version) : "";
    const response = await fetch(this.access.endpoint + query, {
      // Allow tabs sharing a browser cache to long-poll independently.
      cache: "no-store",
      signal: watchSignal ?? AbortSignal.timeout(8000),
    });
    if (response.status === 204) return null;
    if (!response.ok) throw new Error("Sync failed");
    return response.json();
  }

  async watch() {
    // WebKit can leave a fetch using AbortSignal.any pending until the server
    // responds. Use the controller directly and unblock writes independently
    // of when fetch settles. A superseded response must never reach merge().
    const controller = new AbortController();
    const cancelled = new Promise(resolve => {
      this.cancelWatch = () => {
        resolve(undefined);
        controller.abort();
      };
    });
    const timeout = setTimeout(() => controller.abort(), 30000);
    try {
      return await Promise.race([this.read(controller.signal), cancelled]);
    } finally {
      clearTimeout(timeout);
      this.cancelWatch = null;
    }
  }

  async pull(wait) {
    const record = wait ? await this.watch() : await this.read();
    if (record === undefined) return false;
    if (!record || record.version === this.version) return true;
    const { data, version } = record;
    this.merge(unseal(decode(data), this.access.secret));
    this.version = version;
    return true;
  }

  async sync() {
    this.timer = null;
    this.busy = true;
    this.writing = this.dirty;
    const watch = !this.probing && this.retry === 1000;
    this.probing = false;
    let delay = 0;
    let confirmed = true;
    try {
      if (this.writing) {
        this.dirty = false;
        this.immediate = false;
        await this.push();
      } else confirmed = await this.pull(watch);
      this.retry = 1000;
      if (confirmed && navigator.onLine) this.status(this.dirty ? "saving" : "saved");
    } catch (error) {
      if (this.writing) this.dirty = true;
      if (error instanceof RangeError) {
        this.status("large");
        return;
      }
      this.status(this.dirty ? "unsaved" : "offline");
      delay = this.retry;
      this.retry = Math.min(15000, this.retry * 2);
    } finally {
      this.writing = this.busy = false;
    }
    this.schedule(delay || (this.dirty && !this.immediate ? 300 : 0));
  }
}
