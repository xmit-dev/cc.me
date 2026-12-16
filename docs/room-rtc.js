const CATALOG_BATCH = 32 * 1024;
const CHUNK_SIZE = 16 * 1024;
const BLOCK_SIZE = 1024 * 1024;
const WINDOW_SIZE = 4 * BLOCK_SIZE;
const TRANSFER_TIMEOUT = 30_000;

const FILE_ID = /^[0-9a-f-]{36}$/;
const PRESENCE_INTERVAL = 10_000;
const PRESENCE_TIMEOUT = 35_000;
const TYPING_REFRESH = 2000;
const TYPING_IDLE = 3500;
const TYPING_EXPIRY = 6000;
const MAX_PEERS = 7;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function base64url(bytes) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function encodeRoomJson(value, wireLimit) {
  const json = encoder.encode(JSON.stringify(value));
  if (wireLimit === undefined) return json;
  // The wire limit is in unpadded base64url characters, including the IV and GCM tag.
  const maxBytes = Math.floor(wireLimit * 3 / 4) - 12 - 16;
  const paddedSize = Math.min(Math.ceil(json.length / 256) * 256, maxBytes);
  if (paddedSize <= json.length) return json;
  // Older clients already accept trailing JSON whitespace.
  const padded = new Uint8Array(paddedSize).fill(0x20);
  padded.set(json);
  return padded;
}

export async function encrypt(key, value, wireLimit) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv }, key, encodeRoomJson(value, wireLimit),
  );
  const sealed = new Uint8Array(iv.length + ciphertext.byteLength);
  sealed.set(iv);
  sealed.set(new Uint8Array(ciphertext), iv.length);
  return base64url(sealed);
}

export async function decrypt(key, data) {
  const bytes = Uint8Array.from(atob(data.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: bytes.subarray(0, 12) }, key, bytes.subarray(12),
  );
  return JSON.parse(decoder.decode(plaintext));
}

export class RoomConnections {
  peers = new Map();
  uploads = new Map();
  status = "Connecting to room…";
  iceServers = [];
  inCall = false;
  stream = null;
  camera = null;
  display = null;
  shareAudio = null;
  receiveVideo = true;
  nickname = "";
  speaking = false;
  typing = false;
  id = null;
  instance = crypto.randomUUID();
  outgoing = Promise.resolve();
  incoming = Promise.resolve();

  constructor(key, files, transport, changed) {
    this.key = key;
    this.files = files;
    this.transport = transport;
    this.changed = changed;
  }

  newPeer(other, capabilities) {
    const peer = new Peer(this, other, capabilities);
    this.peers.set(other, peer);
    if (this.id < other) peer.offer().catch(() => peer.fail());
    return peer;
  }

  connect() {
    this.disconnect();
    const id = crypto.randomUUID();
    this.id = id;
    this.status = "";
    this.send({ type: "presence" });
    // Prepare the leave message so pagehide can send it without awaiting crypto.
    encrypt(this.key, { type: "leave", from: id }).then(message => {
      if (this.id === id) this.leaveMessage = message;
    }).catch(() => {});
    this.heartbeat = setInterval(() => {
      let changed = false;
      for (const [other, peer] of this.peers) {
        if (Date.now() - peer.lastSeen < PRESENCE_TIMEOUT) continue;
        peer.stop();
        this.peers.delete(other);
        changed = true;
      }
      if (changed) this.changed();
      this.send({ type: "presence" });
    }, PRESENCE_INTERVAL);
    this.changed();
  }

  disconnect() {
    if (this.leaveMessage) this.transport(this.leaveMessage);
    this.leaveMessage = null;
    this.id = null;
    this.status = "Connecting to room…";
    clearInterval(this.heartbeat);
    clearTimeout(this.typingTimer);
    this.typing = false;
    clearTimeout(this.catalogTimer);
    this.catalogTimer = null;
    for (const peer of this.peers.values()) peer.stop();
    this.peers.clear();
  }

  send(signal) {
    const id = this.id;
    this.outgoing = this.outgoing.then(async () => {
      if (!id || this.id !== id) return;
      const message = await encrypt(this.key, { ...signal, directDisplay: !this.broker, directShareAudio: !this.broker, batchIce: true, instance: this.instance, from: id });
      if (this.id === id) this.transport(message);
    }).catch(() => {});
  }

  receive(data, member) {
    const id = this.id;
    if (!id || typeof data !== "string" || data.length > 24_000) return;
    this.incoming = this.incoming.then(async () => {
      const signal = await decrypt(this.key, data);
      if (this.id !== id || typeof signal?.from !== "string" || !FILE_ID.test(signal.from) ||
          signal.from === id || (signal.to && signal.to !== id)) return;
      // Only the authenticated signaling envelope supplies membership.
      signal.member = member || null;
      const peer = this.peers.get(signal.from);
      if (peer && peer.member !== signal.member) return;
      if (signal.type === "leave") {
        if (!peer) return;
        peer.stop();
        this.peers.delete(signal.from);
        this.changed();
      } else if (signal.type === "presence") {
        // A lost socket cannot send its leave frame. Retire its previous peer as
        // soon as the same tab announces its replacement connection.
        if (!peer && typeof signal.instance === "string" && FILE_ID.test(signal.instance)) {
          for (const [previousId, previous] of this.peers) {
            if (previous.instance !== signal.instance || previous.member !== signal.member) continue;
            previous.stop();
            this.peers.delete(previousId);
          }
        }
        if (peer) {
          peer.lastSeen = Date.now();
          if (peer.failed && id < signal.from) {
            this.send({ type: "reset", to: signal.from });
            this.newPeer(signal.from, signal);
          } else if (peer.failed) {
            this.send({ type: "reset_request", to: signal.from });
          }
        } else if (this.peers.size < MAX_PEERS) {
          // A newly discovered peer needs our ID before it sees our offer.
          this.send({ type: "presence", to: signal.from });
          this.newPeer(signal.from, signal);
          this.changed();
        }
      } else if (signal.type === "reset" && peer && signal.from < id) {
        peer.stop();
        this.newPeer(signal.from, signal);
      } else if (signal.type === "reset_request" && peer && id < signal.from && Date.now() - peer.created > 5000) {
        peer.stop();
        this.send({ type: "reset", to: signal.from });
        this.newPeer(signal.from, signal);
      } else if (signal.type === "rtc" && peer) {
        peer.receiveSignal(signal);
      }
    }).catch(() => {});
  }

  async removeMembers(removed) {
    if (!removed.length) return;
    // Finish earlier authenticated signals before pruning their peer connections.
    await this.incoming;
    for (const [id, peer] of this.peers) {
      if (removed.includes(peer.member)) {
        peer.stop();
        this.peers.delete(id);
      }
    }
    this.changed();
  }

  filesChanged(keys) {
    for (const peer of this.peers.values()) if (peer.ready) peer.queueOffers(keys);
    this.catalogChanged();
  }

  catalogChanged() {
    if (this.catalogTimer) return;
    this.catalogTimer = setTimeout(() => {
      this.catalogTimer = null;
      this.changed();
    }, 50);
  }

  setIceServers(servers) {
    this.iceServers = servers;
    for (const peer of this.peers.values()) {
      if (!peer.stopped) peer.pc.setConfiguration({ ...peer.pc.getConfiguration(), iceServers: servers });
    }
  }

  setSpeaking(value) {
    if (this.speaking === value) return;
    this.speaking = value;
    for (const peer of this.peers.values()) {
      if (peer.ready) peer.catalog.send(JSON.stringify({ speaking: value }));
    }
    this.changed();
  }

  setTyping(active) {
    if (!this.id) return;
    clearTimeout(this.typingTimer);
    if (active) this.typingTimer = setTimeout(() => this.setTyping(false), TYPING_IDLE);
    const now = performance.now();
    if (this.typing === active && (!active || now - this.lastTypingUpdate < TYPING_REFRESH)) return;
    this.typing = active;
    this.lastTypingUpdate = now;
    for (const peer of this.peers.values()) {
      if (peer.ready) peer.catalog.send(JSON.stringify({ typing: active }));
    }
  }

  update() {
    this.broker?.update();
    for (const peer of this.peers.values()) {
      peer.publish();
      peer.updateMedia();
    }
    this.changed();
  }
}

class Peer {
  incoming = Promise.resolve();
  mediaUpdate = Promise.resolve();
  lastSeen = Date.now();
  created = Date.now();
  candidates = [];
  files = new Map();
  pendingOffers = new Set();
  voice = false;
  typing = false;
  failed = false;
  stopped = false;

  constructor(room, id, capabilities) {
    this.instance = capabilities.instance;
    this.directDisplay = capabilities.directDisplay === true && !room.broker;
    this.directShareAudio = capabilities.directShareAudio === true && !room.broker;
    this.directCamera = !room.broker || capabilities.directDisplay !== false;
    this.localCandidates = [];
    this.room = room;
    this.member = capabilities.member;
    this.id = id;
    this.pc = new RTCPeerConnection({ iceServers: room.iceServers, bundlePolicy: "max-bundle" });
    this.timer = setTimeout(() => this.fail(), TRANSFER_TIMEOUT);
    this.pc.onicecandidate = ({ candidate }) => {
      if (!candidate) return;
      if (capabilities.batchIce !== true) { this.sendSignal({ candidate: candidate.toJSON() }); return; }
      this.localCandidates.push(candidate.toJSON());
      if (!this.iceTimer) this.iceTimer = setTimeout(() => {
        this.iceTimer = null;
        while (this.localCandidates.length) this.sendSignal({ candidates: this.localCandidates.splice(0, 12) });
      }, 50);
    };
    this.pc.ondatachannel = ({ channel }) => {
      if (channel.label === "catalog" && !this.catalog) this.attachCatalog(channel);
      else if (channel.label.startsWith("file:")) this.serveFile(channel);
      else channel.close();
    };
    this.pc.ontrack = ({ track, transceiver }) => {
      if (track.kind === "audio") {
        const audio = this.pc.getTransceivers().filter(t => t.receiver.track.kind === "audio");
        this[audio.indexOf(transceiver) === 1 ? "remoteShareAudio" : "remoteAudio"] = new MediaStream([track]);
      }
      if (track.kind === "video") {
        track.enabled = this.room.receiveVideo;
        const cameras = this.pc.getTransceivers().filter(t => t.receiver.track.kind === "video");
        this[cameras.indexOf(transceiver) === 1 ? "remoteDisplay" : "remoteVideo"] = new MediaStream([track]);
      }
      this.room.changed();
    };
    this.pc.onconnectionstatechange = () => {
      if (this.pc.connectionState === "failed") this.fail();
      clearTimeout(this.disconnectTimer);
      if (this.pc.connectionState === "disconnected") {
        this.disconnectTimer = setTimeout(() => this.fail(), 10_000);
      }
    };
  }

  get ready() {
    return !this.stopped && this.catalog?.readyState === "open";
  }

  async offer() {
    this.audioSender = this.pc.addTransceiver("audio", { direction: "sendrecv" }).sender;
    if (this.directCamera) this.videoSender = this.pc.addTransceiver("video", { direction: "sendrecv" }).sender;
    if (this.directDisplay) this.displaySender = this.pc.addTransceiver("video", { direction: "sendrecv" }).sender;
    if (this.directShareAudio) this.shareAudioSender = this.pc.addTransceiver("audio", { direction: "sendrecv" }).sender;
    this.attachCatalog(this.pc.createDataChannel("catalog"));
    await this.pc.setLocalDescription(await this.pc.createOffer());
    this.sendSignal({ description: this.pc.localDescription });
  }

  sendSignal(signal) {
    if (!this.stopped) this.room.send({ type: "rtc", to: this.id, ...signal });
  }

  receiveSignal(signal) {
    this.incoming = this.incoming.then(async () => {
      if (this.stopped) return;
      if (signal.description) {
        await this.pc.setRemoteDescription(signal.description);
        for (const candidate of this.candidates) await this.pc.addIceCandidate(candidate);
        this.candidates = [];
        if (signal.description.type === "offer") {
          for (const transceiver of this.pc.getTransceivers()) {
            transceiver.direction = "sendrecv";
            if (transceiver.receiver.track.kind === "audio") {
              if (!this.audioSender) this.audioSender = transceiver.sender;
              else this.shareAudioSender = transceiver.sender;
            }
            if (transceiver.receiver.track.kind === "video") {
              if (!this.videoSender) this.videoSender = transceiver.sender;
              else this.displaySender = transceiver.sender;
            }
          }
          await this.pc.setLocalDescription(await this.pc.createAnswer());
          this.sendSignal({ description: this.pc.localDescription });
        }
      } else {
        const candidates = signal.candidate ? [signal.candidate] : signal.candidates;
        if (!Array.isArray(candidates) || candidates.length > 12) return;
        for (const candidate of candidates) {
          if (this.pc.remoteDescription) await this.pc.addIceCandidate(candidate);
          else if (this.candidates.length < 64) this.candidates.push(candidate);
        }
      }
    }).catch(() => this.fail());
  }

  attachCatalog(channel) {
    this.catalog = channel;
    const opened = () => {
      clearTimeout(this.timer);
      this.publish();
      if (this.room.typing) channel.send(JSON.stringify({ typing: true }));
      this.queueOffers(this.room.files.keys());
      this.room.changed();
    };
    channel.bufferedAmountLowThreshold = 64 * 1024;
    channel.onbufferedamountlow = () => this.sendOffers();
    channel.onopen = opened;
    channel.onclose = () => this.fail();
    channel.onmessage = ({ data }) => {
      if (typeof data !== "string" || data.length > 50_000) return;
      let update;
      try {
        update = JSON.parse(data);
      } catch {
        return;
      }
      if (update?.videoReaction) {
        const { target, emoji } = update.videoReaction;
        const now = performance.now();
        if (this.voice && this.room.inCall && typeof target === "string" && FILE_ID.test(target.replace(/^screen\//, "")) &&
            typeof emoji === "string" && emoji.length <= 32 && now >= (this.nextReaction || 0)) {
          this.nextReaction = now + 250;
          this.room.onVideoReaction?.(target, emoji, this.nickname || "Guest");
        }
        return;
      }
      if (typeof update?.typing === "boolean") {
        clearTimeout(this.typingTimer);
        if (update.typing) this.typingTimer = setTimeout(() => {
          this.typing = false;
          this.room.changed();
        }, TYPING_EXPIRY);
        if (this.typing !== update.typing) {
          this.typing = update.typing;
          this.room.changed();
        }
        return;
      }
      if (typeof update?.speaking === "boolean") this.speaking = update.speaking;
      if (Array.isArray(update?.offers)) {
        for (const file of update.offers) {
          if (!file || typeof file.id !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(file.id) ||
              typeof file.name !== "string" || !file.name.length || file.name.length > 512 ||
              typeof file.path !== "string" || !file.path.length || file.path.length > 8192 ||
              !Number.isSafeInteger(file.size) || file.size < 0) continue;
          this.files.set(file.id, file);
        }
        for (const id of Array.isArray(update.removed) ? update.removed : []) this.files.delete(id);
        this.room.catalogChanged();
        return;
      }
      if (typeof update?.voice === "boolean") {
        this.voice = update.voice;
        this.muted = update.muted === true;
        this.video = update.video === true;
        this.display = update.display === true;
        this.shareAudio = update.shareAudio === true;
        this.brokerId = typeof update.brokerId === "string" && FILE_ID.test(update.brokerId) ? update.brokerId : null;
        this.room.broker?.subscribe();
        this.receiveVideo = update.receiveVideo !== false;
        this.nickname = typeof update.nick === "string" ? update.nick.slice(0, 80) : "";
        this.updateMedia();
      }
      this.room.changed();
    };
    if (channel.readyState === "open") opened();
  }

  publish() {
    if (!this.ready) return;
    const { inCall, stream, camera, nickname, speaking } = this.room;
    this.catalog.send(JSON.stringify({
      voice: inCall, muted: !stream?.getAudioTracks()[0]?.enabled,
      video: Boolean(camera), display: Boolean(this.room.display), shareAudio: Boolean(this.room.shareAudio),
      brokerId: this.room.broker?.identity, receiveVideo: this.room.receiveVideo, nick: nickname, speaking,
    }));
  }

  queueOffers(keys) {
    for (const key of keys) this.pendingOffers.add(key);
    this.sendOffers();
  }

  sendOffers() {
    while (this.ready && this.pendingOffers.size && this.catalog.bufferedAmount < 256 * 1024) {
      const offers = [], removed = [];
      let size = 32;
      for (const key of this.pendingOffers) {
        const offer = this.room.files.get(key)?.offer;
        const entrySize = encoder.encode(JSON.stringify(offer || key)).length + 1;
        if (size > 32 && size + entrySize > CATALOG_BATCH) break;
        if (offer) offers.push(offer); else removed.push(key);
        size += entrySize;
        this.pendingOffers.delete(key);
      }
      try { this.catalog.send(JSON.stringify({ offers, removed })); }
      catch { this.fail(); return; }
    }
  }

  updateMedia() {
    this.mediaUpdate = this.mediaUpdate.then(async () => {
      if (this.stopped) return;
      const audio = this.voice ? this.room.stream?.getAudioTracks()[0] ?? null : null;
      const direct = !this.room.broker && this.voice && this.receiveVideo;
      const display = direct ? this.room.display?.getVideoTracks()[0] ?? null : null;
      const video = direct ? this.room.camera?.getVideoTracks()[0] ?? null : null;
      const shareAudio = this.voice && !this.room.broker ? this.room.shareAudio : null;
      const changes = [];
      if (this.audioSender && this.audioSender.track !== audio) changes.push(this.audioSender.replaceTrack(audio));
      if (this.videoSender && this.videoSender.track !== video) changes.push(this.videoSender.replaceTrack(video));
      if (this.displaySender && this.displaySender.track !== display) changes.push(this.displaySender.replaceTrack(display));
      if (this.shareAudioSender && this.shareAudioSender.track !== shareAudio) changes.push(this.shareAudioSender.replaceTrack(shareAudio));
      await Promise.all(changes);
    }).catch(() => this.fail());
  }

  serveFile(channel) {
    const fileId = channel.label.slice(5);
    let timer = setTimeout(() => channel.close(), TRANSFER_TIMEOUT);
    channel.onclose = () => clearTimeout(timer);
    channel.onmessage = async ({ data }) => {
      clearTimeout(timer);
      channel.onmessage = null;
      const match = typeof data === "string" && /^get:([0-9a-f-]{36}):(\d+):([A-Za-z0-9_-]{0,43})$/.exec(data);
      const shared = this.room.files.get(fileId);
      const file = shared?.file;
      const offset = match ? Number(match[2]) : NaN;
      if (!file || !Number.isSafeInteger(offset) || offset < 0 || offset > file.size || (offset && match[3].length !== 43)) {
        channel.send("unavailable"); return;
      }
      if (this.upload) { channel.send("busy"); return; }
      this.upload = channel;
      const key = fileId + "/" + match[1];
      const upload = { key, file: shared.offer, recipient: this.nickname || "Guest", written: offset, state: "uploading", rate: 0, channel };
      this.room.uploads.set(key, upload);
      for (const [oldKey, old] of this.room.uploads) {
        if (this.room.uploads.size <= 64) break;
        if (!old.channel) this.room.uploads.delete(oldKey);
      }
      this.room.changed();
      try {
        if (offset) {
          timer = setInterval(() => { if (channel.readyState === "open") channel.send("checking"); }, 4000);
          const proof = await prefixProof(file, offset, () => channel.readyState !== "open");
          clearInterval(timer);
          if (proof !== match[3]) { channel.send("mismatch"); throw new Error("Source changed"); }
        }
        await sendFile(channel, file, this.pc.sctp?.maxMessageSize, offset, upload, () => this.room.changed());
        upload.state = "uploaded";
      } catch {
        upload.state = upload.ended || "upload-waiting";
      } finally {
        clearInterval(timer);
        upload.channel = null;
        if (this.upload === channel) this.upload = null;
        channel.close();
        this.room.changed();
      }
    };
  }

  fail() {
    if (this.stopped) return;
    this.failed = true;
    this.stop();
    this.room.changed();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    clearTimeout(this.typingTimer);
    clearTimeout(this.disconnectTimer);
    clearTimeout(this.iceTimer);
    this.pc.close();
  }
}

// Sampling identifies a reselected offer quickly. Before resuming, both
// endpoints separately hash the entire saved prefix to verify it is identical.
export async function fileId(file, path = file.name) {
  const pieces = [JSON.stringify([path, file.size])];
  for (const start of [0, Math.floor(file.size / 2), Math.max(0, file.size - 65536)]) {
    pieces.push(file.slice(start, start + 65536));
  }
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", await new Blob(pieces).arrayBuffer())));
}

export async function prefixProof(file, length, stopped = () => false) {
  if (!length) return "";
  let hash = new Uint8Array(32);
  const step = 4 * BLOCK_SIZE;
  for (let start = 0; start < length; start += step) {
    if (stopped()) throw new Error("Verification interrupted.");
    const data = new Blob([hash, file.slice(start, Math.min(length, start + step))]);
    hash = new Uint8Array(await crypto.subtle.digest("SHA-256", await data.arrayBuffer()));
  }
  return base64url(hash);
}

async function sendFile(channel, file, maxMessageSize, offset, upload, changed) {
  const chunkSize = Math.min(CHUNK_SIZE, maxMessageSize || CHUNK_SIZE);
  let acknowledged = offset, sent = offset;
  let completed = false, wake = () => {};
  let sampleTime = performance.now(), sampleBytes = offset;
  channel.onmessage = ({ data }) => {
    if (data === "complete" && sent === file.size) completed = true;
    if (data === "pause" || data === "cancel") upload.ended = data === "pause" ? "upload-paused" : "upload-cancelled";
    if (typeof data === "string" && /^ack:[0-9]+$/.test(data)) {
      const n = Number(data.slice(4));
      if (n > acknowledged && n <= sent) {
        acknowledged = upload.written = n;
        const now = performance.now();
        if (now - sampleTime >= 200 || n === file.size) {
          upload.rate = (n - sampleBytes) * 1000 / Math.max(1, now - sampleTime);
          sampleTime = now; sampleBytes = n;
          changed();
        }
      }
    }
    wake();
  };
  channel.onclose = channel.onerror = () => wake();
  const wait = () => new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Transfer timed out.")), TRANSFER_TIMEOUT);
    wake = () => { clearTimeout(timeout); resolve(); };
  });
  const check = () => {
    if (channel.readyState !== "open" || upload.ended) throw new Error("Transfer interrupted.");
  };
  while (sent < file.size) {
    check();
    if (sent - acknowledged >= WINDOW_SIZE) { await wait(); continue; }
    const bytes = new Uint8Array(await file.slice(sent, sent + BLOCK_SIZE).arrayBuffer());
    if (!bytes.length) throw new Error("File could not be read.");
    for (let i = 0; i < bytes.length; i += chunkSize) {
      check();
      channel.send(bytes.subarray(i, i + chunkSize));
    }
    sent += bytes.length;
  }
  check();
  channel.send("done");
  while (!completed) { check(); await wait(); }
}

function interrupted(message) {
  const error = new Error(message);
  error.retryable = true;
  return error;
}

export function receiveFile(peer, file, writer, progress, signal, resume = {}) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new Error("Cancelled.")); return; }
    const channel = peer.pc.createDataChannel(`file:${file.id}`);
    channel.binaryType = "arraybuffer";
    let chunks = [], buffered = 0;
    let received = resume.offset || 0, written = received;
    let writes = Promise.resolve();
    let ended = false, finishing = false, timer;
    const finish = error => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      channel.onopen = channel.onclose = channel.onerror = channel.onmessage = null;
      channel.close();
      writes.then(() => error ? reject(error) : resolve(), reject);
    };
    const cancel = () => {
      if (channel.readyState === "open") channel.send(signal.reason === "cancel" ? "cancel" : "pause");
      finish(new Error("Paused."));
    };
    const resetTimer = () => {
      clearTimeout(timer);
      timer = setTimeout(() => finish(interrupted("Transfer timed out.")), TRANSFER_TIMEOUT);
    };
    const flush = () => {
      if (!buffered) return;
      const block = new Blob(chunks);
      chunks = []; buffered = 0;
      writes = writes.then(async () => {
        if (ended) return;
        await writer.write(block);
        written += block.size;
        progress(written);
        if (!ended) { channel.send(`ack:${written}`); resetTimer(); }
      });
      writes.catch(finish);
    };
    channel.onclose = channel.onerror = () => finish(interrupted("Connection interrupted."));
    channel.onopen = () => channel.send(`get:${resume.session || crypto.randomUUID()}:${received}:${resume.proof || ""}`);
    channel.onmessage = ({ data }) => {
      resetTimer();
      if (data === "checking") return;
      if (!finishing && data instanceof ArrayBuffer && data.byteLength > 0 && data.byteLength <= CHUNK_SIZE &&
          received + data.byteLength <= file.size && received + data.byteLength - written <= WINDOW_SIZE) {
        chunks.push(data); buffered += data.byteLength; received += data.byteLength;
        if (buffered >= BLOCK_SIZE) flush();
      } else if (!finishing && data === "done" && received === file.size) {
        finishing = true;
        flush();
        writes = writes.then(() => ended ? undefined : writer.finish?.());
        writes.then(() => { if (!ended) { channel.send("complete"); finish(); } }).catch(finish);
      } else if (data === "unavailable" || data === "busy") {
        finish(interrupted(data === "busy" ? "Sender is busy." : "Waiting for sender."));
      } else {
        finish(new Error(data === "mismatch" ? "Saved bytes differ from this source. Discard to start again." : "Incomplete transfer."));
      }
    };
    signal.addEventListener("abort", cancel, { once: true });
    resetTimer();
  });
}
