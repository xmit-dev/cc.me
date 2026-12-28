// Run against a local Rooms gateway with Playwright Core and Chromium.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const local = process.env.ROOMS_DOWNLOAD_TEST_URL;
const options = { skip: !local, timeout: 60_000 };

async function room(t) {
  const url = new URL(local);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
  url.hash = randomUUID();
  const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE || "playwright-core");
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
  const errors = [];
  t.after(async () => { await browser.close(); assert.deepEqual(errors, []); });
  const sender = await browser.newPage(), receiver = await browser.newPage();
  for (const page of [sender, receiver]) page.on("pageerror", error => errors.push(error.message));
  await Promise.all([sender.goto(url.href), receiver.goto(url.href)]);
  return { sender, receiver };
}

const inputFile = (name, data) => ({ name, buffer: Buffer.from(data), mimeType: "text/plain" });

test("one folder picker queues all matching offers across pages and skips local and requested files", options, async t => {
  const { sender, receiver } = await room(t);
  await receiver.evaluate(() => {
    window.pickers = [];
    window.showDirectoryPicker = async ({ mode }) => {
      pickers.push(mode);
      if (pickers.length === 1) throw new DOMException("Cancelled", "AbortError");
      return (await navigator.storage.getDirectory()).getDirectoryHandle("picked", { create: true });
    };
    window.showSaveFilePicker = async () => { throw new Error("Unexpected individual picker"); };
  });
  const files = Array.from({ length: 81 }, (_, i) => inputFile(`notes-${i}.txt`, String(i)));
  await receiver.setInputFiles("#share-files", inputFile("notes-local.txt", "mine"));
  await sender.setInputFiles("#share-files", [...files, inputFile("other.txt", "skip")]);
  await receiver.locator("#file-count", { hasText: "83" }).waitFor();
  await receiver.fill("#file-search", "notes");
  assert.equal(await receiver.locator(".file-row").count(), 80);
  const all = receiver.getByRole("checkbox", { name: "Select all available files" });
  const first = receiver.locator(".file-select input").first();
  await first.check();
  await receiver.locator(".file-select input").nth(7).click({ modifiers: ["Shift"] });
  assert.match(await receiver.textContent("#selection-size"), /^8 selected/);
  await all.check();
  assert.match(await receiver.textContent("#selection-size"), /^81 selected/);
  await first.uncheck();
  assert.equal(await all.evaluate(box => box.indeterminate), true);
  assert.match(await receiver.textContent("#selection-size"), /^80 selected/);
  await receiver.click("#batch-action");
  assert.equal(await receiver.locator("#download-count").isVisible(), false);
  assert.equal(await first.isChecked(), false);
  await all.check();
  await receiver.click("#batch-action");
  await receiver.locator('[data-filter=downloads][aria-pressed=true]').waitFor();
  assert.equal(await receiver.textContent("#download-count"), "81");
  await receiver.click("#more-files");
  await receiver.locator('[data-state=done]').nth(80).waitFor();
  assert.deepEqual(await receiver.evaluate(() => window.pickers), ["readwrite", "readwrite"]);
  const contents = await receiver.evaluate(async () => {
    const folder = await (await navigator.storage.getDirectory()).getDirectoryHandle("picked");
    const result = {};
    for await (const [name, handle] of folder) result[name] = await (await handle.getFile()).text();
    return result;
  });
  assert.deepEqual(contents, Object.fromEntries(files.map(({ name, buffer }) => [name, buffer.toString()])));
  await receiver.click("[data-filter=shared]");
  assert.equal(await receiver.isVisible("#file-batch"), false);
  assert.equal(await receiver.textContent("#file-status"), "");
});

test("single downloads keep their picker and one failed destination does not block the rest", options, async t => {
  const { sender, receiver } = await room(t);
  await receiver.evaluate(() => {
    window.showSaveFilePicker = async ({ suggestedName }) =>
      (await navigator.storage.getDirectory()).getFileHandle(suggestedName, { create: true });
    window.showDirectoryPicker = async () => ({
      async getFileHandle(name, options) {
        if (name === "blocked.txt") throw new DOMException("Denied", "NotAllowedError");
        return (await navigator.storage.getDirectory()).getFileHandle(name, options);
      },
    });
  });
  await sender.setInputFiles("#share-files", ["single", "blocked", "next", "skip"].map(name => inputFile(name + ".txt", name)));
  await receiver.locator("[data-state=available]").nth(3).waitFor();
  await receiver.getByRole("button", { name: "Download single.txt" }).click();
  await receiver.locator("[data-state=done]").waitFor();
  await receiver.click("[data-filter=shared]");
  assert.match(await receiver.textContent("#selection-size"), /^3 files/);
  await receiver.getByRole("checkbox", { name: "Select blocked.txt" }).check();
  await receiver.getByRole("checkbox", { name: "Select next.txt" }).check();
  await receiver.getByRole("button", { name: "Download selected" }).click();
  await receiver.locator("[data-state=done]").nth(1).waitFor();
  assert.match(await receiver.textContent("#file-status"), /blocked.txt.*Denied/);
  assert.equal(await receiver.textContent("#download-count"), "2");
  assert.deepEqual(await receiver.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    return Promise.all(["single.txt", "next.txt"].map(async name => (await (await root.getFileHandle(name)).getFile()).text()));
  }), ["single", "next"]);
});

test("browser storage saves a subset and the full folder as a single ZIP after reload", options, async t => {
  const { sender, receiver } = await room(t);
  const dir = await mkdtemp(join(tmpdir(), "room-files-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "Album", "extra"), { recursive: true });
  const files = { "Album/photo.txt": "original", "Album/extra/photo.txt": "copy", "Album/empty.txt": "" };
  for (const [path, content] of Object.entries(files)) await writeFile(join(dir, path), content);
  await receiver.evaluate(() => {
    window.showDirectoryPicker = undefined;
    window.showSaveFilePicker = async () => { throw new Error("Unexpected individual picker"); };
  });
  await sender.setInputFiles("#share-folder", join(dir, "Album"));
  await receiver.locator("[data-state=available]").nth(2).waitFor();
  await receiver.getByRole("button", { name: "Download all", exact: true }).click();
  await receiver.locator("[data-state=done] a").nth(2).waitFor();
  await receiver.reload();
  await receiver.click("[data-filter=downloads]");
  await receiver.locator("[data-state=done] a").nth(2).waitFor();

  async function save(label, expected) {
    const download = receiver.waitForEvent("download");
    await receiver.getByRole("button", { name: label }).click();
    const zip = await readFile(await (await download).path());
    assert.equal(zip.readUInt16LE(zip.length - 12), Object.keys(expected).length);
    for (const [path, content] of Object.entries(expected)) {
      const start = zip.indexOf(path);
      assert.ok(start > 0);
      assert.equal(zip.subarray(start + path.length, start + path.length + content.length).toString(), content);
    }
  }

  await receiver.getByRole("checkbox", { name: "Select Album/extra/photo.txt" }).check();
  await receiver.getByRole("checkbox", { name: "Select Album/empty.txt" }).check();
  await save("Save selected as ZIP", { "Album/extra/photo.txt": "copy", "Album/empty.txt": "" });
  await receiver.fill("#file-search", "photo");
  await save("Save matches as ZIP", { "Album/photo.txt": "original", "Album/extra/photo.txt": "copy" });
  await receiver.fill("#file-search", "");
  await save("Save all as ZIP", files);
  assert.equal(await receiver.textContent("#file-status"), "");
});
