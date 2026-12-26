// Limits enforced by the gateway, in base64url characters.
const CHUNK = 512 * 1024;
const PARTS = 48;
const FOLD_AFTER = 96;
const FOLD_SIZE = 2 * 1024 * 1024;
const REPLY_TIMEOUT = 15_000;
const SLOWEST_UPLOAD = 10; // characters per millisecond
const FLUSH_DELAY = 200;

/**
 * Keeps a Loro document in step with Flower. Local edits leave as signed,
 * encrypted updates. Until Flower confirms them they also stay in localStorage,
 * so closing the tab while offline does not lose them.
 */
export class OutlineSync {
  cursor = 0;
  folded = 0;
  received = 0;
  confirmed = 0;
  ready = false;
  loaded = false;
  intact = true;
  closed = false;
  problem = null;
  stored = 0;
  replies = new Map();
  sent = new Set();
  parts = [];
  inbox = Promise.resolve();
  retryDelay = 500;
  foldAfter = FOLD_AFTER + Math.floor(Math.random() * 32);

  constructor(keys, doc, events) {
    Object.assign(this, { keys, doc, events });
    this.peer = doc.peerIdStr;
    this.prefix = `cc.me outline unsaved ${keys.id} `;
    this.wake = () => { if (document.visibilityState === "visible") this.probe(); };
    addEventListener("online", this.wake);
    document.addEventListener("visibilitychange", this.wake);
    this.connect();
  }

  get status() {
    if (this.problem) return this.problem;
    if (!this.ready) return this.loaded ? "offline" : "loading";
    return this.pending ? "saving" : "saved";
  }

  get edits() { return this.doc.oplogVersion().toJSON().get(this.peer) ?? 0; }
  get pending() { return this.edits > this.confirmed; }

  report() { if (!this.closed) this.events.status(this.status); }

  connect() {
    if (this.closed) return;
    clearTimeout(this.retry);
    const url = new URL(`/outlines/ws/${this.keys.id}?after=${this.cursor}`, location.href);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const socket = this.socket = new WebSocket(url);
    // Handle messages one at a time: opening a change is asynchronous.
    socket.onmessage = event => {
      this.inbox = this.inbox.then(() => this.socket === socket && this.receive(JSON.parse(event.data)))
        .catch(error => { console.warn("Could not read an outline message", error); this.drop(socket); });
    };
    socket.onclose = () => this.drop(socket);
  }

  drop(socket) {
    if (this.socket !== socket) return;
    this.socket = null;
    this.ready = false;
    this.parts = [];
    socket.onclose = null;
    socket.close();
    for (const reply of [...this.replies.values()]) reply(null);
    if (this.closed) return;
    this.retry = setTimeout(() => this.connect(), this.retryDelay * (0.75 + Math.random() / 2));
    this.retryDelay = Math.min(this.retryDelay * 2, 30_000);
    this.report();
  }

  async probe() {
    if (this.closed) return;
    if (!this.socket) { this.retryDelay = 500; return this.connect(); }
    if (this.ready) await this.request({ type: "ping" });
  }

  async receive(message) {
    if (message.reply) return this.replies.get(message.reply)?.(message.outcome);
    if (message.snapshot) {
      if (message.part === 0) this.parts = [];
      this.parts.push(message.snapshot);
      if (this.parts.length < message.parts) return;
      const data = this.parts.join("");
      this.parts = [];
      await this.apply([data]);
      this.cursor = this.folded = message.next;
      this.received = 0;
    } else if (message.changes) {
      await this.apply(message.changes);
      this.cursor = message.next;
    } else if ("ready" in message) {
      this.cursor = message.ready;
      this.ready = this.loaded = true;
      this.retryDelay = 500;
      await this.adopt();
      this.events.loaded(this.cursor > 0);
      this.report();
      this.flush();
    }
  }

  async apply(sealed) {
    const updates = [];
    for (const data of sealed) {
      this.received += data.length;
      if (this.sent.delete(data)) continue;
      try { updates.push(await this.keys.open(data)); }
      catch (error) { this.intact = false; console.warn("Skipped an unreadable outline change", error); }
    }
    if (!updates.length || this.closed) return;
    try {
      if (this.doc.importBatch(updates).pending) this.intact = false;
    } catch {
      // One malformed update fails its whole batch. Keep the others.
      this.intact = false;
      for (const update of updates) {
        try { this.doc.import(update); } catch (error) { console.warn("Skipped a malformed outline change", error); }
      }
    }
  }

  request(message) {
    const request = crypto.randomUUID();
    const socket = this.socket;
    return new Promise(resolve => {
      const patience = REPLY_TIMEOUT + (message.data?.length ?? 0) / SLOWEST_UPLOAD;
      const timer = setTimeout(() => { finish(null); this.drop(socket); }, patience);
      const finish = outcome => {
        clearTimeout(timer);
        this.replies.delete(request);
        resolve(outcome);
      };
      this.replies.set(request, finish);
      socket.send(JSON.stringify({ ...message, request, token: this.keys.token ?? undefined }));
    });
  }

  // Call after committing local edits.
  changed() {
    this.report();
    this.keep();
    this.timer ??= setTimeout(() => { this.timer = null; this.flush(); }, FLUSH_DELAY);
  }

  // Store edits right away, whatever the connection is busy with.
  async keep() {
    if (!this.keys.token) return;
    if (this.keeping) { this.keepAgain = true; return; }
    this.keeping = true;
    try {
      do {
        this.keepAgain = false;
        const end = this.edits;
        const updates = await this.sealed(this.confirmed, end);
        if (end > this.confirmed) this.store(updates.map(update => update.data), end);
      } while (this.keepAgain && this.pending);
    } catch (error) {
      console.warn("Could not keep unsaved edits in this browser", error);
    } finally {
      this.keeping = false;
    }
  }

  async flush() {
    if (!this.keys.token || this.closed) return;
    if (this.flushing) { this.again = true; return; }
    this.flushing = true;
    try {
      do {
        this.again = false;
        const end = this.edits;
        if (end <= this.confirmed) break;
        const updates = await this.sealed(this.confirmed, end);
        for (const { data, through } of updates) {
          if (!this.ready || this.problem) return;
          this.sent.add(data);
          const outcome = await this.request({ type: "push", data });
          if (outcome === "Stored") { this.confirmed = through; continue; }
          this.sent.delete(data);
          if (outcome) this.problem = outcome === "Full" ? "full" : "denied";
          return;
        }
        if (!this.pending) this.store(null);
      } while (this.again || this.pending);
      await this.fold();
    } catch (error) {
      console.warn("Could not save the outline", error);
    } finally {
      this.flushing = false;
      this.report();
      if (this.again && this.ready && !this.problem) this.flush();
    }
  }

  // This session's edits from one counter to another, split to fit the gateway.
  async sealed(start, end) {
    if (end <= start) return [];
    const bytes = this.doc.export({ mode: "updates-in-range", spans: [{ id: { peer: this.peer, counter: start }, len: end - start }] });
    const data = await this.keys.seal(bytes);
    if (data.length <= CHUNK || end - start === 1) return [{ data, through: end }];
    const middle = start + Math.floor((end - start) / 2);
    return [...await this.sealed(start, middle), ...await this.sealed(middle, end)];
  }

  store(sealed, through = 0) {
    try {
      if (sealed) localStorage.setItem(this.prefix + this.peer, JSON.stringify(sealed));
      else localStorage.removeItem(this.prefix + this.peer);
      this.stored = through;
    } catch { this.stored = 0; }
  }

  // Whether closing the page now would lose edits.
  get unsafe() { return Boolean(this.keys.token) && this.pending && this.stored < this.edits; }

  // Send edits an earlier session kept in this browser. Sending twice is harmless.
  async adopt() {
    if (!this.keys.token || this.adopted) return;
    this.adopted = true;
    let entries = [];
    try {
      entries = Object.keys(localStorage)
        .filter(name => name.startsWith(this.prefix) && name !== this.prefix + this.peer)
        .map(name => [name, localStorage.getItem(name)]);
    } catch { return; }
    for (const [name, value] of entries) {
      let sealed;
      try { sealed = JSON.parse(value); } catch { continue; }
      await this.apply(sealed);
      // Replies arrive through the inbox this runs in, so do not wait here.
      this.resend(name, value, sealed);
    }
  }

  async resend(name, value, sealed) {
    for (const data of sealed) {
      while (!this.ready) {
        if (this.closed) return;
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
      let outcome;
      do {
        if (this.closed) return;
        outcome = this.ready ? await this.request({ type: "push", data }) : null;
        if (!outcome) await new Promise(resolve => setTimeout(resolve, 1000));
      } while (!outcome);
      if (outcome !== "Stored") return;
    }
    if (localStorage.getItem(name) === value) localStorage.removeItem(name);
  }

  // Replace a long run of changes with one snapshot, so the outline opens fast.
  async fold() {
    const through = this.cursor;
    if (!this.ready || !this.intact || this.pending) return;
    if (through - this.folded < this.foldAfter && this.received < FOLD_SIZE) return;
    const data = await this.keys.seal(this.doc.export({ mode: "snapshot" }));
    const parts = Math.ceil(data.length / CHUNK);
    this.folded = through;
    this.received = 0;
    if (parts > PARTS) return;
    const fold = crypto.randomUUID();
    for (let part = 0; part < parts; part++) {
      if (!this.ready) return;
      const slice = data.slice(part * CHUNK, (part + 1) * CHUNK);
      if (await this.request({ type: "stage", fold, part, data: slice }) !== "Stored") return;
    }
    if (this.ready) await this.request({ type: "fold", fold, parts, through });
  }

  close() {
    this.closed = true;
    clearTimeout(this.retry);
    clearTimeout(this.timer);
    removeEventListener("online", this.wake);
    document.removeEventListener("visibilitychange", this.wake);
    if (this.socket) this.drop(this.socket);
  }
}
