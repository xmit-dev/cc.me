// Room-scoped metadata is local to this browser. File bytes stay in the chosen
// destination or in the origin-private filesystem.
let dbPromise;
function database() {
  if (!dbPromise) dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open("cc.me room downloads", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("partials", { keyPath: "key" }).createIndex("room", "room");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }).catch(error => { dbPromise = null; throw error; });
  return dbPromise;
}
async function transaction(mode, action) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("partials", mode);
    const request = action(tx.objectStore("partials"));
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = tx.onerror = () => reject(tx.error || request.error);
  });
}
export const savedDownloads = room => transaction("readonly", store => store.index("room").getAll(room));
const persist = record => transaction("readwrite", store => store.put(record));
const forget = key => transaction("readwrite", store => store.delete(key));

const downloadDirectory = "cc-me-room-downloads";
async function diskDirectory() {
  try {
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle(downloadDirectory, { create: true });
  } catch {
    throw new Error("Temporary disk storage is unavailable. Try a regular browser window.");
  }
}

// A second tab can join the same room without touching a live writer.
export async function claim(record, restoring = false) {
  if (!navigator.locks) throw new Error("This browser cannot reserve a download destination.");
  return new Promise((resolve, reject) => {
    navigator.locks.request("cc.me partial " + record.key, { ifAvailable: true }, async lock => {
      if (!lock) { resolve(null); return; }
      const saved = await transaction("readonly", store => store.get(record.key));
      if (restoring && !saved) { resolve(null); return; }
      await new Promise(release => resolve(new Partial(saved || record, release)));
    }).catch(reject);
  });
}

export function makeRecord(room, file, handle) {
  return { key: room + "." + file.id, room, file, handle, session: crypto.randomUUID(), offset: 0, paused: false };
}

class DiskWriter {
  constructor() { this.worker = new Worker("/rooms/disk.js"); }
  call(message, transfer = []) {
    return new Promise((resolve, reject) => {
      this.worker.onerror = () => reject(new Error("Disk worker stopped."));
      this.worker.onmessage = ({ data }) => data.ok ? resolve() : reject(new DOMException(data.message, data.name));
      this.worker.postMessage(message, transfer);
    });
  }
  async write(block) {
    const bytes = await block.arrayBuffer();
    return this.call({ block: bytes }, [bytes]);
  }
  async close() { try { await this.call({ close: true }); } finally { this.worker.terminate(); } }
  abort() { this.worker.terminate(); return Promise.resolve(); }
}

export class Partial {
  constructor(record, release) {
    this.record = record;
    this.release = release;
    this.offset = record.offset;
  }

  async ensurePermission(prompt) {
    const handle = this.record.handle;
    if (!handle?.queryPermission || await handle.queryPermission({ mode: "readwrite" }) === "granted") return true;
    return prompt && await handle.requestPermission({ mode: "readwrite" }) === "granted";
  }

  async open() {
    const r = this.record;
    this.handle = r.handle || await (await diskDirectory()).getFileHandle(r.key, { create: true });
    const file = await this.handle.getFile();
    if (file.size < r.offset) throw new Error("The saved partial file was shortened. Discard it to start again.");
    // A folder batch reserves new files up front. Someone may write to one
    // before its turn in the queue, including while this tab is closed.
    if (r.savedPath && file.size > r.offset) throw new Error("The destination changed. Cancel and download again to keep both files.");
    this.offset = r.offset;
    this.nextCheckpoint = Math.max(8 * 1024 ** 2, 4 * this.offset);
    await persist(r);
    return file;
  }

  async write(block) {
    if (!this.writer) {
      if (!this.record.handle && !this.asyncOnly) {
        const disk = new DiskWriter();
        try {
          await disk.call({ open: this.record.key, directory: downloadDirectory, offset: this.offset });
          this.writer = disk;
          this.nextCheckpoint = this.offset + 8 * 1024 ** 2;
        } catch (error) {
          disk.worker.terminate();
          if (!["TypeError", "NotSupportedError"].includes(error.name)) throw error;
          this.asyncOnly = true;
        }
      }
      if (!this.writer) {
        this.writer = await this.handle.createWritable({ keepExistingData: this.offset > 0 });
        if (this.offset) {
          await this.writer.truncate(this.offset);
          await this.writer.seek(this.offset);
        }
      }
    }
    await this.writer.write(block);
    this.offset += block.size;
    // Geometric checkpoints bound the total prefix copying on filesystems
    // that implement keepExistingData by copying the whole destination.
    if (this.offset >= this.nextCheckpoint && this.offset < this.record.file.size) {
      const inPlace = this.writer instanceof DiskWriter;
      await this.checkpoint(inPlace);
      this.nextCheckpoint = inPlace ? this.offset + 8 * 1024 ** 2 : this.offset * 4;
    }
  }

  async checkpoint(keepOpen = false) {
    if (keepOpen && this.writer instanceof DiskWriter) {
      await this.writer.call({ flush: true });
      this.record.offset = this.offset;
    } else if (this.writer) {
      const writer = this.writer;
      this.writer = null;
      try { await writer.close(); }
      catch (error) { this.offset = this.record.offset; throw error; }
      this.record.offset = this.offset;
    }
    await persist(this.record);
  }

  async finish() {
    // An empty file must still replace the selected destination.
    if (!this.writer && this.record.file.size === 0) this.writer = await this.handle.createWritable();
    await this.checkpoint();
    this.record.finished = true;
    await persist(this.record);
  }

  async discard() {
    await this.writer?.abort().catch(() => {});
    this.writer = null;
    if (!this.record.handle) {
      const dir = await diskDirectory();
      await dir.removeEntry(this.record.key).catch(error => {
        if (error.name !== "NotFoundError") throw error;
      });
    }
    await forget(this.record.key);
    this.release();
  }

  async completed() {
    const r = this.record;
    // Transfer ownership of an OPFS result to the Save link. A new download
    // of the same offer must not collide with that result.
    const url = r.handle ? null : URL.createObjectURL(await this.handle.getFile());
    if (r.handle) await forget(r.key);
    return url;
  }
}
