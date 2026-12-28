import assert from "node:assert/strict";
import { test } from "node:test";
import { receiveFile } from "../docs/room-rtc.js";
import { Partial } from "../docs/room-partials.js";
import { droppedFiles, pickedFiles } from "../docs/room-folders.js";

const blockSize = 1024 * 1024;
const chunk = new ArrayBuffer(16 * 1024);

test("a queued folder download leaves new content at its reserved path alone", async () => {
  const handle = { getFile: async () => new File(["other content"], "notes.txt") };
  const partial = new Partial({ handle, savedPath: "notes.txt", offset: 0 });
  await assert.rejects(partial.open(), /destination changed/);
});

test("resumed disk writes send a file key and transferable bytes to the worker", async t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "Worker");
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "Worker", original);
    else delete globalThis.Worker;
  });
  const messages = [];
  globalThis.Worker = class {
    postMessage(message, transfer) {
      if (message.block) assert.deepEqual(transfer, [message.block]);
      messages.push(structuredClone(message, { transfer }));
      this.onmessage({ data: { ok: true } });
    }
    terminate() {}
  };
  const offset = 12 * blockSize;
  const bytes = Uint8Array.of(0, 17, 255);
  const partial = new Partial({ key: "room.file", file: { size: offset + bytes.length }, offset });
  // Methods on this stand-in also make attempts to clone the handle throw.
  partial.handle = { getFile() {} };
  await partial.write(new Blob([bytes]));
  assert.deepEqual(messages[0], { open: "room.file", directory: "cc-me-room-downloads", offset });
  assert(messages[1].block instanceof ArrayBuffer);
  assert.deepEqual(new Uint8Array(messages[1].block), bytes);
  assert.equal(partial.offset, offset + bytes.length);
});

function download(size, write) {
  const acknowledgments = [];
  const channel = { send: value => acknowledgments.push(value), close() {} };
  const peer = { pc: { createDataChannel: () => channel } };
  const controller = new AbortController();
  const progress = [];
  const finished = receiveFile(peer, { id: "sample", size }, { write }, n => progress.push(n), controller.signal);
  return {
    data: data => channel.onmessage({ data }),
    cancel: () => controller.abort(),
    acknowledgments, progress, finished,
  };
}

test("large downloads acknowledge disk writes before reporting progress", async () => {
  let commit;
  let started;
  const writing = new Promise(resolve => { started = resolve; });
  const transfer = download(20 * 1024 ** 3, block => {
    assert.equal(block.size, blockSize);
    started();
    return new Promise(resolve => { commit = resolve; });
  });
  for (let i = 0; i < blockSize / chunk.byteLength; i++) transfer.data(chunk);
  await writing;
  assert.deepEqual(transfer.acknowledgments, []);
  assert.deepEqual(transfer.progress, []);
  commit();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(transfer.acknowledgments, [`ack:${blockSize}`]);
  assert.deepEqual(transfer.progress, [blockSize]);
  transfer.cancel();
  await assert.rejects(transfer.finished, /paused/i);
});

test("the last partial block reaches disk before the transfer completes", async () => {
  const expected = Uint8Array.of(0, 1, 63, 128, 255);
  const blocks = [];
  const transfer = download(expected.length, async block => { blocks.push(new Uint8Array(await block.arrayBuffer())); });
  transfer.data(expected.buffer);
  transfer.data("done");
  await transfer.finished;
  assert.deepEqual(blocks, [expected]);
  assert.deepEqual(transfer.progress, [expected.length]);
});

test("disk failures propagate and zero-byte files complete without a write", async () => {
  const failed = download(chunk.byteLength, async () => { throw new Error("Disk full"); });
  failed.data(chunk);
  failed.data("done");
  await assert.rejects(failed.finished, /Disk full/);
  assert.deepEqual(failed.acknowledgments, []);
  const empty = download(0, () => assert.fail("Unexpected write"));
  empty.data("done");
  await empty.finished;
});

test("resumption requests and acknowledgments use absolute offsets above 4 GiB", async () => {
  const offset = 6 * 1024 ** 3;
  const sent = [], progress = [];
  const channel = { readyState: "open", send: data => sent.push(data), close() {} };
  const peer = { pc: { createDataChannel: () => channel } };
  const session = crypto.randomUUID();
  let commit;
  const saved = new Promise(resolve => { commit = resolve; });
  const transfer = receiveFile(peer, { id: "test", size: offset + chunk.byteLength },
    { write: async () => {}, finish: () => saved }, n => progress.push(n), new AbortController().signal,
    { offset, proof: "known-prefix", session });
  channel.onopen();
  assert.equal(sent[0], `get:${session}:${offset}:known-prefix`);
  channel.onmessage({ data: chunk });
  channel.onmessage({ data: "done" });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(progress, [offset + chunk.byteLength]);
  assert.equal(sent.at(-1), `ack:${offset + chunk.byteLength}`);
  commit();
  await transfer;
  assert.equal(sent.at(-1), "complete");
});

test("resuming checks bytes between the samples used for offer discovery", async () => {
  const { fileId, prefixProof } = await import("../docs/room-rtc.js");
  const bytes = new Uint8Array(4 * blockSize);
  const original = new File([bytes], "session.bin");
  bytes[300_000] = 17;
  const changed = new File([bytes], "session.bin");
  assert.equal(await fileId(original), await fileId(changed));
  assert.notEqual(await prefixProof(original, blockSize), await prefixProof(changed, blockSize));
});

test("directory drops read every batch and continue past unreadable files", async () => {
  const file = new File(["notes"], "notes.txt");
  const readable = { name: file.name, isFile: true, file: resolve => resolve(file) };
  const unreadable = { name: "missing", isFile: true, file: (_, reject) => reject(new Error("Missing")) };
  function directory(name, ...batches) {
    return { name, createReader: () => {
      const entries = batches.values();
      return { readEntries: resolve => resolve(entries.next().value || []) };
    } };
  }
  const root = directory("Sessions", [directory("drafts", [readable])], [unreadable, directory("final", [readable])]);
  let skipped = 0;
  const item = { kind: "file", getAsFileSystemHandle: async () => null, webkitGetAsEntry: () => root, getAsFile: () => null };
  const paths = [];
  for await (const entry of droppedFiles({ items: [item] }, () => skipped++)) paths.push(entry.path);
  assert.deepEqual(paths, ["Sessions/drafts/notes.txt", "Sessions/final/notes.txt"]);
  assert.equal(skipped, 1);
  const { fileId } = await import("../docs/room-rtc.js");
  assert.notEqual(await fileId(file, paths[0]), await fileId(file, paths[1]));
  assert.equal(await fileId(file), await fileId(file, file.name));
});

test("folder and plain file pickers retain the relative path when available", () => {
  const loose = { name: "notes.txt" }, nested = { name: "notes.txt", webkitRelativePath: "session/drafts/notes.txt" };
  assert.deepEqual([...pickedFiles([loose, nested])], [
    { file: loose, path: "notes.txt" }, { file: nested, path: "session/drafts/notes.txt" },
  ]);
});
