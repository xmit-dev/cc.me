import assert from "node:assert/strict";
import { test } from "node:test";
import { crc32 } from "node:zlib";
import { zipFiles } from "../docs/room-zip.js";

test("ZIP stores nested UTF-8 paths, multiple blocks and empty files", async () => {
  const data = Buffer.alloc(1024 * 1024 + 3, 0xab);
  const entries = [
    { path: "Été/🌿.bin", file: new File([data], "internal-key") },
    { path: "empty", file: new Blob() },
  ];
  const progress = [];
  const zip = await zipFiles(entries, bytes => progress.push(bytes));
  assert.equal(zip.type, "application/zip");
  assert.deepEqual(progress, [1024 * 1024, data.length]);
  const bytes = Buffer.from(await zip.arrayBuffer());
  const end = bytes.length - 22;
  assert.equal(bytes.readUInt32LE(end), 0x06054b50);
  assert.equal(bytes.readUInt16LE(end + 10), 2);
  let local = 0, central = bytes.readUInt32LE(end + 16);
  assert.equal(bytes.readUInt32LE(end + 12), end - central);
  for (const { path, file } of entries) {
    const expected = Buffer.from(await file.arrayBuffer());
    const length = Buffer.byteLength(path);
    assert.equal(bytes.readUInt32LE(central), 0x02014b50);
    assert.equal(bytes.readUInt16LE(central + 8), 0x0800);
    assert.equal(bytes.readUInt16LE(central + 10), 0);
    assert.equal(bytes.readUInt32LE(central + 16), crc32(expected));
    assert.equal(bytes.readUInt32LE(central + 20), file.size);
    assert.equal(bytes.readUInt32LE(central + 24), file.size);
    assert.equal(bytes.readUInt16LE(central + 28), length);
    assert.equal(bytes.readUInt32LE(central + 42), local);
    assert.equal(bytes.toString("utf8", central + 46, central + 46 + length), path);
    assert.equal(bytes.readUInt32LE(local), 0x04034b50);
    assert.deepEqual(bytes.subarray(local + 4, local + 30), bytes.subarray(central + 6, central + 32));
    assert.equal(bytes.toString("utf8", local + 30, local + 30 + length), path);
    local += 30 + length;
    assert.deepEqual(bytes.subarray(local, local + file.size), expected);
    local += file.size;
    central += 46 + length;
  }
  assert.equal(local, bytes.readUInt32LE(end + 16));
  assert.equal(central, end);
});

test("ZIP rejects oversized UTF-8 names before reading file data", async () => {
  const path = "é".repeat(32768);
  await assert.rejects(zipFiles([{ path, file: new Blob(["data"]) }], () => assert.fail()), /path is too long/);
});

test("ZIP64 records the entry count when it exceeds 16 bits", async () => {
  const file = new Blob();
  const entries = Array.from({ length: 65536 }, (_, i) => ({ path: String(i), file }));
  const zip = await zipFiles(entries);
  const end = Buffer.from(await zip.slice(-98).arrayBuffer());
  assert.equal(end.readUInt32LE(0), 0x06064b50);
  assert.equal(end.readBigUInt64LE(32), 65536n);
  assert.equal(end.readUInt32LE(56), 0x07064b50);
  assert.equal(end.readBigUInt64LE(64), BigInt(zip.size - 98));
  assert.equal(end.readUInt32LE(76), 0x06054b50);
  assert.equal(end.readUInt16LE(86), 65535);
});
