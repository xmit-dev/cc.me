import assert from "node:assert/strict";
import { test } from "node:test";
import { downloadDestination } from "../docs/room-folders.js";

test("ZIP entries preserve nesting and disambiguate names in a shared namespace", async () => {
  const destination = downloadDestination(null);
  const paths = [];
  for (const path of ["A/résumé.txt", "A/RÉSUMÉ.txt", "A/résumé.txt", "B/résumé.txt", "A",
    "album", "album/photo.png", "album/photo.png", "track?.wav", "track*.wav", "track_ (1).wav"]) {
    const entry = await destination({ path, name: path.split("/").pop() });
    assert.equal(entry.handle, undefined);
    paths.push(entry.path);
  }
  assert.deepEqual(paths, ["A/résumé.txt", "A/RÉSUMÉ (1).txt", "A/résumé (2).txt", "B/résumé.txt", "A (1)",
    "album", "album (1)/photo.png", "album (1)/photo (1).png", "track_.wav", "track_ (1).wav", "track_ (1) (1).wav"]);
});

test("untrusted offers produce bounded relative paths", async () => {
  const destination = downloadDestination(null);
  const output = async path => (await destination({ path, name: path.split("/").pop() })).path;
  assert.equal(await output("../outside/test.txt"), "test.txt");
  assert.equal(await output("C:\\folder\\test.txt"), "test (1).txt");
  assert.equal(await output("/absolute/file"), "file");
  assert.equal(await output("a/".repeat(300) + "b"), "b");
  assert.equal(await output("AUX/CON.txt"), "_AUX/_CON.txt");
  assert.equal(await output("f\0?\u202e.txt. "), "f___.txt");
  assert.equal(await output(".."), "download");
  const long = "🍎".repeat(100) + ".txt";
  await output(long);
  const result = await output(long);
  assert.match(result, /^🍎+ \(1\)\.txt$/u);
  assert.ok(Buffer.byteLength(result) <= 255);
});

function directory() {
  const entries = new Map();
  function get(name, kind, { create = false } = {}) {
    if (!entries.has(name) && create) entries.set(name, kind === "file" ? { kind, name } : directory());
    const entry = entries.get(name);
    if (!entry) throw new DOMException("Missing", "NotFoundError");
    if (entry.kind !== kind) throw new DOMException("Wrong kind", "TypeMismatchError");
    return entry;
  }
  return {
    kind: "directory",
    getFileHandle: async (name, options) => get(name, "file", options),
    getDirectoryHandle: async (name, options) => get(name, "directory", options),
  };
}

test("a folder batch leaves existing entries intact and groups renamed siblings", async () => {
  const root = directory();
  const existing = await root.getFileHandle("report.txt", { create: true });
  const photos = await root.getDirectoryHandle("photos", { create: true });
  await root.getFileHandle("photos (1)", { create: true });
  const destination = downloadDestination(root);
  const report = await destination({ name: "report.txt" });
  assert.equal(report.path, "report (1).txt");
  assert.notEqual(report.handle, existing);
  for (const name of ["a.jpg", "b.jpg"]) {
    const file = await destination({ name, path: "photos/" + name });
    assert.equal(file.path, "photos (2)/" + name);
    assert.equal(file.handle, await (await root.getDirectoryHandle("photos (2)")).getFileHandle(name));
    await assert.rejects(photos.getFileHandle(name), { name: "NotFoundError" });
  }
});

test("disk permission errors do not trigger creation or retries", async () => {
  const destination = downloadDestination({
    async getFileHandle(name, options) {
      assert.equal(options?.create, undefined);
      throw new DOMException("Denied", "NotAllowedError");
    },
  });
  await assert.rejects(destination({ name: "report.txt" }), { name: "NotAllowedError" });
});
