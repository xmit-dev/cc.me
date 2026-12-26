import { encode, decode } from "./sync.js";

const bytes = value => new TextEncoder().encode(JSON.stringify(value));
const sign = (pair, value) => encode(nacl.sign.detached(bytes(value), pair.secretKey));
function verify(key, value, signature) {
  try {
    return nacl.sign.detached.verify(bytes(value), decode(signature), decode(key));
  } catch { return false; }
}

export const identityChange = "Updated contributors";

export function validName(name) {
  return typeof name === "string" && name === name.trim() && [...name].length <= 40 && !/\p{Cc}/u.test(name);
}

// Guest keys never leave this browser. The service certifies a fresh signing
// key per signed-in tab, independently of the shared document signing key.
function guestPair(storage) {
  try {
    const seed = localStorage.getItem(storage);
    if (seed) return nacl.sign.keyPair.fromSeed(decode(seed));
  } catch { /* Storage may be disabled. */ }
  const seed = nacl.randomBytes(32);
  try { localStorage.setItem(storage, encode(seed)); } catch { /* Tab only. */ }
  return nacl.sign.keyPair.fromSeed(seed);
}

export class Identity {
  certified = new Map();
  replay = new Map();
  sequence = 0;
  verified = new Map();

  constructor(doc, sync) {
    this.doc = doc;
    this.sync = sync;
    this.outline = sync.access.id;
    this.storage = "outline:guest:" + this.outline;
    this.proofs = doc.getMap("proofs");
    this.certificates = doc.getMap("certificates");
    this.guestNames = doc.getMap("guestNames");
    this.claims = doc.getMap("claims");
    this.peer = doc.peerIdStr;
    this.reset();
  }

  reset() {
    this.start = this.end();
    this.moves = [];
    this.pending = null;
  }

  end() {
    const version = this.doc.version();
    const end = version.get(this.peer) || 0;
    version.free();
    return end;
  }

  certificate(account) {
    if (!account || !this.issuer) return false;
    const { id, name, revision, key, signature } = account;
    const tuple = ["cc.me/outline/account/v1", id, name, revision, key];
    return this.verifyProfile(this.issuer, tuple, signature);
  }

  verifyProfile(key, tuple, signature) {
    const cached = this.certified.get(signature);
    if (cached) return cached === JSON.stringify(tuple);
    if (!verify(key, tuple, signature)) return false;
    this.certified.set(signature, JSON.stringify(tuple));
    return true;
  }

  get name() {
    return this.account?.name ?? this.profiles.get(this.id)?.name ?? "";
  }

  // Guest names belong to this outline. Only the guest can sign a name for
  // their key, even though all editors can write the shared map.
  guestProfile(key, name) {
    return ["cc.me/outline/guest-name/v1", this.outline, key, name];
  }

  renameGuest(name) {
    if (!this.sync.editable || this.account || !validName(name) || name === this.name) return;
    this.flush();
    if (name) this.guestNames.set(this.key, [name, sign(this.pair, this.guestProfile(this.key, name))]);
    else this.guestNames.delete(this.key);
    this.commit();
    this.refresh();
    this.sync.changed({ immediate: true });
  }

  // The guest and the new account must both authorize the reassignment.
  binding(guest, account) {
    return ["cc.me/outline/claim/v1", this.outline, guest, account.id, account.key];
  }

  identify(account, issuer, pair) {
    this.flush();
    this.issuer = issuer;
    if (account && (!this.certificate(account) || account.key !== encode(pair.publicKey))) return;
    this.account = account;
    const guest = this.guest || (this.sync.editable ? guestPair(this.storage) : nacl.sign.keyPair());
    const key = encode(guest.publicKey);
    this.guest = account ? null : guest;
    this.pair = account ? pair : guest;
    this.key = encode(this.pair.publicKey);
    this.id = account?.id || this.key;
    this.refresh();
    if (!this.sync.editable || !account) return;
    if (this.people.has(key)) {
      const binding = this.binding(key, account);
      this.claims.set(key, [account.key, sign(guest, binding), sign(pair, binding)]);
      this.certificates.set(account.key, account);
    } else if (this.people.has(account.id) && this.profiles.get(account.id)?.revision < account.revision) {
      this.certificates.set(account.key, account);
    }
    try { localStorage.removeItem(this.storage); } catch { /* Optional. */ }
    if (this.doc.getPendingTxnLength()) {
      this.commit();
      this.refresh();
      this.sync.changed({ immediate: true });
    }
  }

  signPresence(value) {
    const message = ["cc.me/outline/cursor/v1", this.outline, this.id, Date.now(), ++this.sequence, value];
    return bytes([this.account || this.key, message[3], this.sequence, value, sign(this.pair, message)]);
  }

  verifyPresence(data) {
    const [profile, time, seq, value, signature] = JSON.parse(new TextDecoder().decode(data));
    if (!Number.isSafeInteger(time) || Math.abs(Date.now() - time) > 60000 || !Number.isSafeInteger(seq)) return;
    const guest = typeof profile === "string";
    if (!guest && !this.certificate(profile)) return;
    const key = guest ? profile : profile.key;
    const id = guest ? key : profile.id;
    const message = ["cc.me/outline/cursor/v1", this.outline, id, time, seq, value];
    if (!verify(key, message, signature)) return;
    const nonce = key + ":" + value.session;
    if (this.replay.get(nonce) >= seq) return;
    this.replay.set(nonce, seq);
    return { id, name: guest ? "" : profile.name, value };
  }

  commit() {
    this.doc.setChangeMergeInterval(-1);
    this.doc.commit({ origin: "contributors", message: identityChange });
    this.reset();
  }

  // Sign one operation range per snapshot, including the actual insertions,
  // deletions, container IDs and dependencies. A peer number alone is not proof.
  statement(span, id, moves, changes) {
    return ["cc.me/outline/edits/v1", this.outline, id, span.peer, span.counter, span.length, moves, changes];
  }

  contributed() {
    if (this.end() <= this.start) return;
    if (!this.pending) {
      const lamport = this.doc.getChangeAt({ peer: this.peer, counter: this.start }).lamport;
      this.pending = { peer: this.peer, counter: this.start, id: this.id, lamport, moves: this.moves };
      this.ranges.set(this.peer, [...(this.ranges.get(this.peer) || []), this.pending]);
      this.palette();
    }
  }

  flush() {
    if (!this.pending) return;
    const span = this.pending;
    span.length = this.end() - span.counter;
    const changes = this.doc.exportJsonInIdSpan(span);
    const signature = sign(this.pair, this.statement(span, this.id, this.moves, changes));
    const address = span.counter + "@" + this.peer;
    const proof = [span.length, this.key, this.id, this.moves, signature];
    this.proofs.set(address, proof);
    if (this.account && !this.certificates.get(this.key)) this.certificates.set(this.key, this.account);
    this.verified.set(address + JSON.stringify(proof), span);
    this.commit();
  }

  // Verify long histories with the browser's native Ed25519 implementation
  // before showing the outline. Imports usually add just one new signature.
  async preload() {
    if (!crypto.subtle || !this.proofs.size) return;
    const keys = new Map();
    try {
      for (const { cache, span, key, signature } of this.batches()) {
        if (!keys.has(key)) {
          keys.set(key, await crypto.subtle.importKey("raw", decode(key), "Ed25519", false, ["verify"]));
        }
        const changes = this.doc.exportJsonInIdSpan(span);
        const payload = bytes(this.statement(span, span.id, span.moves, changes));
        if (changes.length && await crypto.subtle.verify("Ed25519", keys.get(key), decode(signature), payload)) {
          span.lamport = changes[0].lamport;
          this.verified.set(cache, span);
        }
      }
    } catch { /* Older browsers use TweetNaCl during refresh. */ }
  }

  *batches() {
    const version = this.doc.version();
    try {
      for (const [address, proof] of Object.entries(this.proofs.toJSON())) {
        if (!Array.isArray(proof) || !/^\d+@\d{1,20}$/.test(address)) continue;
        const [length, key, id, moves, signature] = proof;
        if (typeof key !== "string" || typeof id !== "string" || typeof signature !== "string") continue;
        const [start, peer] = address.split("@");
        const counter = Number(start);
        if (!Number.isSafeInteger(length) || length < 1 || !Array.isArray(moves)
            || BigInt(peer) >= 2n ** 64n || counter + length > (version.get(peer) || 0)) continue;
        let last = counter;
        if (!moves.every(move => {
          if (!Array.isArray(move)) return false;
          const [to, source, first, n] = move;
          if (typeof source !== "string" || ![to, first, n].every(Number.isSafeInteger)
              || to < last || n < 1 || first < 0 || to + n > counter + length) return false;
          last = to + n;
          return true;
        })) continue;
        const span = { peer, counter, length, moves, id };
        yield { span, key, signature, cache: address + JSON.stringify(proof) };
      }
    } finally {
      version.free();
    }
  }

  refresh() {
    this.profiles = new Map();
    for (const [key, profile] of Object.entries(this.guestNames.toJSON())) {
      if (!Array.isArray(profile) || !/^[\w-]{43}$/.test(key)) continue;
      const [name, signature] = profile;
      if (validName(name) && this.verifyProfile(key, this.guestProfile(key, name), signature)) {
        this.profiles.set(key, { name });
      }
    }
    const keys = new Map();
    for (const account of Object.values(this.certificates.toJSON())) {
      if (!this.certificate(account)) continue;
      keys.set(account.key, account);
      if ((this.profiles.get(account.id)?.revision || 0) < account.revision) this.profiles.set(account.id, account);
    }
    this.aliases = new Map();
    for (const [guest, claim] of Object.entries(this.claims.toJSON())) {
      if (!Array.isArray(claim)) continue;
      const [key, a, b] = claim;
      const account = keys.get(key);
      if (!account) continue;
      const binding = this.binding(guest, account);
      if (verify(guest, binding, a) && verify(key, binding, b)) this.aliases.set(guest, account.id);
    }

    this.ranges = new Map();
    for (const { span, key, signature, cache } of this.batches()) {
      const { peer, id, moves } = span;
      if (key !== id && keys.get(key)?.id !== id) continue;
      const cached = this.verified.get(cache);
      if (!cached) {
        const changes = this.doc.exportJsonInIdSpan(span);
        if (!changes.length || !verify(key, this.statement(span, id, moves, changes), signature)) continue;
        span.lamport = changes[0].lamport;
        this.verified.set(cache, span);
      }
      if (!this.ranges.has(peer)) this.ranges.set(peer, []);
      this.ranges.get(peer).push(cached || span);
    }
    for (const spans of this.ranges.values()) spans.sort((a, b) => a.counter - b.counter);
    this.palette();
  }

  range(peer, counter) {
    return this.ranges.get(peer)?.findLast(s => s.counter <= counter &&
      (s === this.pending || counter < s.counter + s.length));
  }
}
