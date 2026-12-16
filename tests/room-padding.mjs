import assert from "node:assert/strict";
import test from "node:test";
import { decrypt, encrypt } from "../docs/room-rtc.js";

test("room ciphertext is padded by UTF-8 bytes and remains readable", async () => {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const first = ["title", "Small"];
  const second = ["title", "Été " + "🌿".repeat(55)];
  const large = ["title", "🌿".repeat(65)];
  const [sealedFirst, sealedSecond, sealedLarge, unpadded] = await Promise.all([
    encrypt(key, first, 2048), encrypt(key, second, 2048), encrypt(key, large, 2048), encrypt(key, first),
  ]);
  assert.equal(Buffer.from(sealedFirst, "base64url").length, 256 + 28);
  assert.equal(sealedSecond.length, sealedFirst.length);
  assert.equal(Buffer.from(sealedLarge, "base64url").length, 512 + 28);
  assert.ok(unpadded.length < sealedFirst.length);
  assert.deepEqual(await Promise.all([sealedFirst, sealedSecond, sealedLarge, unpadded].map(data => decrypt(key, data))),
    [first, second, large, first]);
});

test("the last bucket respects each room ciphertext limit", async () => {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  for (const [limit, length] of [[1024, 737], [2048, 1505], [32_000, 23_969], [40_000, 29_969]]) {
    const text = "a".repeat(length);
    const sealed = await encrypt(key, text, limit);
    assert.equal(sealed.length, limit);
    assert.equal(await decrypt(key, sealed), text);
  }
});
