// An edit link holds a private Ed25519 seed. The read-only link holds the
// matching public key, which anyone can compute from the seed and nobody can
// reverse. Everything readers need derives from the public key: the identifier
// Flower stores the outline under, the encryption key, and the check that a
// change was signed by someone with the edit link.
const encoder = new TextEncoder();
const PKCS8_ED25519 = Uint8Array.of(48, 46, 2, 1, 0, 48, 5, 6, 3, 43, 101, 112, 4, 34, 4, 32);
const LINK = /^#?(edit|read)=([A-Za-z0-9_-]{43})(?:&item=(\d+@\d+))?$/;
const BLOCK = 256;
const HEADER = 64 + 4;

export function base64url(bytes) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function fromBase64url(text) {
  return Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
}

export function parseLink(hash) {
  const match = LINK.exec(hash);
  return match && { mode: match[1], key: match[2], item: match[3] || null };
}

export const newEditKey = () => base64url(crypto.getRandomValues(new Uint8Array(32)));

function join(...parts) {
  const result = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) { result.set(part, offset); offset += part.length; }
  return result;
}

const sha256 = async bytes => new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
const derive = (purpose, secret) => sha256(join(encoder.encode(`cc.me outlines v1 ${purpose}`), secret));

export async function openKeys({ mode, key }) {
  const secret = fromBase64url(key);
  let signer = null;
  let readKey = key;
  if (mode === "edit") {
    signer = await crypto.subtle.importKey("pkcs8", join(PKCS8_ED25519, secret), "Ed25519", true, ["sign"]);
    readKey = (await crypto.subtle.exportKey("jwk", signer)).x;
  }
  const publicKey = fromBase64url(readKey);
  const [verifier, id, content, token] = await Promise.all([
    crypto.subtle.importKey("raw", publicKey, "Ed25519", false, ["verify"]),
    derive("identifier", publicKey),
    derive("content", publicKey).then(raw => crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"])),
    signer && derive("editor", secret),
  ]);
  return new Keys({ id: base64url(id), editKey: signer ? key : null, readKey, token: token && base64url(token), signer, verifier, content, binding: id });
}

class Keys {
  constructor(fields) { Object.assign(this, fields); }

  // Signing the digest keeps the cost of large snapshots in native hashing.
  async statement(bytes) {
    return join(encoder.encode("cc.me outlines v1 change"), this.binding, await sha256(bytes));
  }

  // Padding hides how many characters each change added.
  async seal(bytes) {
    const plain = new Uint8Array(Math.ceil((HEADER + bytes.length) / BLOCK) * BLOCK);
    plain.set(new Uint8Array(await crypto.subtle.sign("Ed25519", this.signer, await this.statement(bytes))));
    new DataView(plain.buffer).setUint32(64, bytes.length);
    plain.set(bytes, HEADER);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, this.content, plain);
    return base64url(join(iv, new Uint8Array(sealed)));
  }

  async open(data) {
    const sealed = fromBase64url(data);
    const plain = new Uint8Array(await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: sealed.subarray(0, 12) }, this.content, sealed.subarray(12),
    ));
    const length = new DataView(plain.buffer).getUint32(64);
    if (HEADER + length > plain.length) throw new Error("Truncated change");
    const bytes = plain.slice(HEADER, HEADER + length);
    if (!await crypto.subtle.verify("Ed25519", this.verifier, plain.subarray(0, 64), await this.statement(bytes))) {
      throw new Error("This change was not signed with the edit link");
    }
    return bytes;
  }
}
