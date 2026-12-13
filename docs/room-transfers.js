import { claim, makeRecord, savedDownloads } from "./partials.js";
import { fileId, prefixProof, receiveFile } from "./rtc.js";

const $ = id => document.getElementById(id);
const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
function bytes(size) {
  const unit = Math.min(units.length - 1, Math.floor(Math.log2(Math.max(1, size)) / 10));
  return `${Number((size / 1024 ** unit).toFixed(unit ? 1 : 0))} ${units[unit]}`;
}

export class Transfers {
  constructor(rtc, roomId) {
    this.rtc = rtc;
    this.roomId = roomId;
    this.jobs = new Map();
    this.filter = "shared";
    this.searches = new Map();
    this.search = "";
    this.limit = 80;
    this.rows = new Map();
    this.active = null;
    this.closed = false;
    this.restoring = true;
    this.restore();
  }

  async restore(attempt = 0) {
    let reserved = false;
    try {
      for (const record of await savedDownloads(this.roomId)) {
        if (this.closed || this.jobs.has(record.file.id)) continue;
        const partial = await claim(record, true);
        if (!partial) { reserved = true; continue; }
        if (this.closed || this.jobs.has(record.file.id)) { partial.release(); continue; }
        const entry = this.entry(partial);
        try {
          if (partial.record.finished) {
            await partial.open();
            entry.url = await partial.completed();
            entry.state = "done";
          } else if (partial.record.paused || !await partial.ensurePermission(false)) {
            entry.state = "paused";
          }
        } catch (error) {
          entry.error = error.message;
          entry.state = "paused";
        }
        if (this.closed && entry.url) URL.revokeObjectURL(entry.url);
      }
    } catch (error) {
      if (!this.closed) $("file-status").textContent = "Saved downloads could not be restored. " + error.message;
    } finally {
      this.restoring = false;
      if (reserved && !this.closed && attempt < 2) {
        this.restoreTimer = setTimeout(() => this.restore(attempt + 1), 1200);
      }
      this.refresh();
    }
  }

  entry(partial) {
    const { file, offset } = partial.record;
    const entry = { key: file.id, file, partial, written: offset, state: "waiting", rate: 0 };
    this.jobs.set(file.id, entry);
    return entry;
  }

  async share(entries, skipped = () => 0) {
    let count = 0, failed = 0, batch = [];
    const publish = async () => {
      const changed = [];
      const results = await Promise.allSettled(batch.map(async ({ file, path }) => {
        const id = await fileId(file, path);
        return { file, offer: { id, path, name: file.name, size: file.size } };
      }));
      if (this.closed) return;
      for (const result of results) {
        if (result.status !== "fulfilled") { failed++; continue; }
        const shared = result.value;
        this.rtc.files.set(shared.offer.id, shared);
        changed.push(shared.offer.id);
      }
      count += changed.length;
      if (changed.length) this.rtc.filesChanged(changed);
      $("file-status").textContent = `Adding files… ${count.toLocaleString()}`;
      batch = [];
    };
    try {
      for await (const { file, path } of entries) {
        if (this.closed) return;
        batch.push({ file, path });
        if (batch.length === 12) await publish();
      }
      if (batch.length) await publish();
    } catch { failed++; }
    if (this.closed) return;
    failed += skipped();
    $("file-status").textContent = failed ? `Shared ${count} files. ${failed} items could not be read.` : count ? "" : "No files in that selection.";
  }

  source(key) {
    return Array.from(this.rtc.peers.values()).find(peer => peer.ready && peer.files.has(key));
  }

  async request(key, file) {
    if (this.restoring || this.jobs.has(key)) return;
    const choosing = { key, file, state: "choosing" };
    this.jobs.set(key, choosing);
    let partial;
    try {
      let handle;
      if (typeof window.showSaveFilePicker === "function") {
        try {
          const suggestedName = file.name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").slice(0, 180) || "download";
          handle = await window.showSaveFilePicker({ suggestedName });
        } catch (error) { if (error.name !== "SecurityError") throw error; }
      }
      const record = makeRecord(this.roomId, file, handle);
      partial = await claim(record);
      if (!partial) throw new Error("This download is open in another tab.");
      if (this.closed) { partial.release(); return; }
      await partial.checkpoint();
      const entry = this.entry(partial);
      if (partial.record.finished) {
        await partial.open();
        entry.url = await partial.completed();
        entry.state = "done";
      } else {
        entry.state = await partial.ensurePermission(false) ? "queued" : "paused";
      }
      if (this.closed) return;
      this.showDownload(key);
      this.refresh();
    } catch (error) {
      partial?.release();
      this.jobs.delete(key);
      if (!this.closed) {
        if (error.name !== "AbortError") $("file-status").textContent = error.message;
        this.render();
      }
    }
  }

  refresh() {
    if (this.closed) return;
    this.render();
    queueMicrotask(() => this.next());
  }

  async next() {
    if (this.closed || this.active) return;
    const job = Array.from(this.jobs.values()).find(item => ["queued", "waiting"].includes(item.state) &&
      (item.retryAt || 0) <= Date.now() && this.source(item.key));
    if (!job) return;
    this.active = job;
    const peer = this.source(job.key);
    const partial = job.partial;
    job.controller = new AbortController();
    job.state = job.written ? "checking" : "active";
    job.error = "";
    this.render();
    try {
      const file = await partial.open();
      const offset = partial.offset;
      const proof = await prefixProof(file, offset, () => job.controller.signal.aborted || !peer.ready);
      if (!peer.ready) throw Object.assign(new Error("Waiting for sender."), { retryable: true });
      let lastTime = performance.now(), lastBytes = offset;
      job.state = "active";
      this.render();
      await receiveFile(peer, job.file, partial, written => {
        job.written = written;
        const now = performance.now();
        if (now - lastTime < 200 && written < job.file.size) return;
        job.rate = (written - lastBytes) * 1000 / Math.max(1, now - lastTime);
        lastTime = now; lastBytes = written;
        if (!this.closed) this.render();
      }, job.controller.signal, { offset, proof, session: partial.record.session });
      job.url = await partial.completed();
      job.state = "done";
    } catch (error) {
      const reason = job.controller.signal.reason;
      if (reason === "cancel") {
        try {
          await partial.discard();
          this.jobs.delete(job.key);
        } catch (diskError) {
          job.state = "paused";
          job.error = diskError.message;
        }
      } else if (partial.record.finished) {
        job.url = await partial.completed();
        job.state = "done";
      } else {
        const retry = !reason && (error.retryable || !peer.ready);
        job.state = retry || reason === "leave" ? "waiting" : "paused";
        job.error = reason ? "" : error.name === "QuotaExceededError" ? "Disk space exhausted." : error.message;
        partial.record.paused = job.state === "paused";
        try { await partial.checkpoint(); }
        catch (diskError) { job.state = "paused"; job.error = diskError.message; }
        job.written = partial.record.offset;
        job.retryAt = Date.now() + 1500;
        if (!this.closed && retry) setTimeout(() => this.next(), 1600);
      }
    } finally {
      this.active = null;
      if (this.closed) {
        if (job.url) URL.revokeObjectURL(job.url);
        partial.release();
      } else this.refresh();
    }
  }

  async pause(job) {
    if (job === this.active) { job.controller.abort("pause"); return; }
    job.state = "paused";
    job.partial.record.paused = true;
    await job.partial.checkpoint();
    this.refresh();
  }

  async resume(job) {
    if (!await job.partial.ensurePermission(true)) {
      job.error = "Grant file access to resume.";
    } else {
      job.partial.record.paused = false;
      await job.partial.checkpoint();
      job.error = ""; job.retryAt = 0; job.state = "waiting";
    }
    this.refresh();
  }

  async remove(job) {
    if (job === this.active) { job.controller.abort("cancel"); return; }
    if (job.url) URL.revokeObjectURL(job.url);
    await job.partial.discard();
    this.jobs.delete(job.key);
    this.refresh();
  }

  close() {
    this.closed = true;
    clearTimeout(this.restoreTimer);
    this.active?.controller.abort("leave");
    for (const job of this.jobs.values()) {
      if (job === this.active) continue;
      if (job.url) URL.revokeObjectURL(job.url);
      job.partial?.release();
    }
  }

  show(view) {
    this.searches.set(this.filter, this.search);
    this.filter = view;
    this.search = this.searches.get(view) || "";
    $("file-search").value = this.search;
    this.limit = 80;
    this.render();
    $("shared-files").scrollTop = 0;
  }

  showDownload(key) {
    this.searches.delete("downloads");
    this.show("downloads");
    if (!this.rows.has(key)) {
      this.limit = this.jobs.size;
      this.render();
    }
    $("file-filters").querySelector('[data-filter="downloads"]').focus();
    this.rows.get(key)?.scrollIntoView({ block: "nearest" });
  }

  sharedFiles() {
    const items = new Map();
    for (const [id, shared] of this.rtc.files) {
      const key = "shared/" + id;
      items.set(key, { key, file: shared.offer, state: "sharing" });
    }
    for (const peer of this.rtc.peers.values()) {
      if (!peer.ready) continue;
      for (const file of peer.files.values()) {
        const key = "shared/" + file.id;
        if (items.has(key)) continue;
        items.set(key, { key, file, peer, state: this.jobs.has(file.id) ? "requested" : "available" });
      }
    }
    return items;
  }

  render() {
    if (this.closed) return;
    const shared = this.filter === "shared";
    const sharedFiles = this.sharedFiles();
    const items = shared ? sharedFiles : this.filter === "downloads" ? this.jobs : this.rtc.uploads;
    const label = shared ? "files" : this.filter;
    const priority = { active: 0, checking: 0, uploading: 0, queued: 1, waiting: 1, paused: 1, choosing: 1, done: 2, uploaded: 2, "upload-paused": 2, "upload-waiting": 2, "upload-cancelled": 2, available: 3, requested: 3, sharing: 4 };
    const terms = this.search.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const matches = Array.from(items.values()).filter(item => {
      const text = [item.file.path || item.file.name, item.recipient, item.peer?.nickname].join(" ").toLowerCase();
      return terms.every(term => text.includes(term));
    });
    matches.sort((a, b) => priority[a.state] - priority[b.state]);
    const visible = matches.slice(0, this.limit);
    $("file-count").textContent = shared && terms.length ? `${matches.length} / ${sharedFiles.size}` : sharedFiles.size;
    for (const [id, count] of [["download-count", this.jobs.size], ["upload-count", this.rtc.uploads.size]]) {
      $(id).textContent = count;
      $(id).hidden = count === 0;
    }
    $("dropzone").hidden = !shared;
    document.querySelector(".file-note").hidden = !shared;
    $("file-search").placeholder = `Search ${label}…`;
    $("file-search").setAttribute("aria-label", `Search ${label}`);
    $("more-files").hidden = matches.length <= visible.length;
    $("more-files").textContent = `Show more (${visible.length} of ${matches.length})`;
    const list = $("shared-files");
    list.setAttribute("aria-label", { shared: "Shared files", downloads: "Downloads", uploads: "Uploads" }[this.filter]);
    const keys = new Set(visible.map(item => item.key));
    for (const [key, row] of this.rows) {
      if (!keys.has(key)) { row.remove(); this.rows.delete(key); }
    }
    visible.forEach((item, index) => {
      let row = this.rows.get(item.key);
      if (!row) {
        row = document.createElement("li");
        row.className = "file-row";
        row.innerHTML = '<span class="file-kind" aria-hidden="true"></span><div><strong class="file-name"></strong><span class="file-detail"></span></div><div class="file-action"></div><progress aria-label="Download progress" hidden></progress>';
        this.rows.set(item.key, row);
      }
      const { file, state, peer } = item;
      const ext = file.name.includes(".") ? file.name.split(".").pop().slice(0, 5) : "";
      row.querySelector(".file-kind").textContent = ext.toUpperCase() || "FILE";
      const displayName = file.path || file.name;
      row.querySelector(".file-name").textContent = displayName;
      const total = bytes(file.size);
      const percent = file.size ? Math.floor(100 * (item.written || 0) / file.size) : 0;
      const stats = `${percent}% · ${bytes(item.written || 0)} / ${total}`;
      const speed = item.rate ? ` · ${bytes(item.rate)}/s` : "";
      const info = {
        sharing: "Sharing", available: peer?.nickname || "Available", requested: peer?.nickname || "Available", done: item.url ? "Ready to save" : "Saved",
        queued: "Queued", choosing: "Choosing location", checking: "Verifying saved data",
        paused: item.error || "Paused", waiting: item.error === "Sender is busy." ? "Waiting for sender to finish" : "Waiting for sender",
        uploading: `Sending to ${item.recipient}`, uploaded: `Delivered to ${item.recipient}`,
        "upload-waiting": `Interrupted · ${item.recipient}`, "upload-paused": `Paused · ${item.recipient}`,
        "upload-cancelled": `Cancelled · ${item.recipient}`,
      };
      const running = state === "active" || state === "uploading";
      const amount = running || (item.written && item.written < file.size) ? stats : total;
      row.querySelector(".file-detail").textContent = (state === "active" ? "Receiving" : info[state]) + " · " + amount + (running ? speed : "");
      if (row.dataset.state !== state) {
        row.dataset.state = state;
        const actions = row.querySelector(".file-action");
        actions.replaceChildren();
        const button = (label, title, click) => {
          const control = document.createElement("button");
          control.type = "button"; control.className = "button"; control.textContent = label;
          control.setAttribute("aria-label", `${title} ${displayName}`); control.title = title;
          control.onclick = async () => {
            try { await click(); }
            catch (error) { if (!this.closed) $("file-status").textContent = error.message; }
          };
          actions.append(control);
        };
        if (state === "sharing") button("Stop", "Stop sharing", () => { this.rtc.files.delete(file.id); this.rtc.filesChanged([file.id]); });
        if (state === "available") button("Download", "Download", () => this.request(file.id, file));
        if (state === "requested") button("View", "View download", () => this.showDownload(file.id));
        if (["active", "checking", "queued", "waiting"].includes(state)) button("Pause", "Pause download", () => this.pause(item));
        if (state === "paused") button("Resume", "Resume download", () => this.resume(item));
        if (["active", "checking", "queued", "paused", "waiting"].includes(state)) button("×", "Cancel download", () => this.remove(item));
        if (state.startsWith("upload") && !item.channel) button("×", "Clear upload", () => { this.rtc.uploads.delete(item.key); this.render(); });
        if (state === "done" && item.url) {
          const save = document.createElement("a");
          save.className = "button"; save.textContent = "Save"; save.href = item.url; save.download = file.name;
          save.setAttribute("aria-label", `Save ${displayName}`); actions.append(save);
        }
        if (state === "done") button("×", "Clear download", () => this.remove(item));
      }
      const progress = row.querySelector("progress");
      progress.hidden = !running;
      progress.setAttribute("aria-label", state === "uploading" ? "Upload progress" : "Download progress");
      if (!progress.hidden) { progress.max = file.size || 1; progress.value = item.written; }
      if (list.children[index] !== row) list.insertBefore(row, list.children[index] || null);
    });
    $("no-files").hidden = visible.length !== 0;
    $("no-files").textContent = terms.length ? `No matching ${label}.` : shared ? "No files shared yet." : `No ${label} yet.`;
    for (const button of $("file-filters").querySelectorAll("button")) button.setAttribute("aria-pressed", button.dataset.filter === this.filter);
  }
}
