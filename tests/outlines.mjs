// Outline logic that runs without a browser or a server.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import test from "node:test";
import { openKeys, newEditKey, parseLink } from "../docs/outline-keys.js";
import { difference, formatItems, parseItems } from "../docs/outline-text.js";

// The gateway serves these modules under shorter names.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "../rooms/vendor.js") return next("./room-vendor.js", context);
    if (specifier === "./text.js") return next("./outline-text.js", context);
    if (specifier.startsWith("./loro-1.21.3/")) return next(specifier.replace("loro-1.21.3", "loro"), context);
    return next(specifier, context);
  },
});
const loro = await import("../docs/loro/index.js");
await loro.default({ module_or_path: await readFile(new URL("../docs/loro/loro_wasm_bg.wasm", import.meta.url)) });
const { continues, highlight, plain, sourceOffset } = await import("../docs/outline-markdown.js");
const { Outline, descendants } = await import("../docs/outline-model.js");

function random(seed) {
  return limit => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >>> 8) % limit; };
}

const shape = items => items.map(item => ({ id: item.id, text: item.text, task: item.task, children: shape(item.children) }));

function reference(outline) {
  const visit = nodes => nodes.map(node => ({
    id: node.id, text: node.meta.text, task: node.meta.task ?? null, children: visit(node.children),
  }));
  return visit(outline.tree.toJSON());
}

test("links carry a private edit key or a public read key", async () => {
  const key = newEditKey();
  const editor = await openKeys(parseLink(`#edit=${key}`));
  const reader = await openKeys(parseLink(`#read=${editor.readKey}`));
  assert.equal(editor.id, reader.id);
  assert.notEqual(editor.readKey, key);
  assert.equal(reader.editKey, null);
  assert.equal(reader.token, null);
  assert.equal(new Set([editor.id, editor.token, editor.readKey, key]).size, 4);

  const update = new TextEncoder().encode("a Loro update");
  const sealed = await editor.seal(update);
  assert.deepEqual(await reader.open(sealed), update);
  assert.equal(sealed.length, (await editor.seal(new Uint8Array(150))).length);
  await assert.rejects(reader.seal(update));

  const stranger = await openKeys(parseLink(`#edit=${newEditKey()}`));
  await assert.rejects(stranger.open(sealed));
  // A reader knows the encryption key. Reusing it cannot forge an editor's signature.
  const forger = Object.assign(Object.create(Object.getPrototypeOf(stranger)), reader, { signer: stranger.signer });
  await assert.rejects(reader.open(await forger.seal(update)), /not signed/);
});

test("links are parsed strictly", () => {
  const key = "A".repeat(43);
  assert.deepEqual(parseLink(`#read=${key}`), { mode: "read", key, item: null });
  assert.deepEqual(parseLink(`#edit=${key}&item=12@345`), { mode: "edit", key, item: "12@345" });
  for (const bad of ["", "#", `#${key}`, `#edit=${key}x`, `#write=${key}`, `#edit=${key}&item=x`]) assert.equal(parseLink(bad), null);
});

test("source highlighting follows GitHub-flavored Markdown", () => {
  const kinds = text => highlight(text).map(run => [run.text, run.kinds.join(" ")]);
  assert.deepEqual(kinds("a **b *c*** d"), [["a ", ""], ["**", "bold mark"], ["b ", "bold"], ["*", "bold italic mark"], ["c", "bold italic"], ["*", "bold italic mark"], ["**", "bold mark"], [" d", ""]]);
  assert.deepEqual(kinds("snake_case_name"), [["snake_case_name", ""]]);
  assert.deepEqual(kinds("`**x**` ~~y~~"), [["`**x**`", "code"], [" ", ""], ["~~", "strike mark"], ["y", "strike"], ["~~", "strike mark"]]);
  assert.deepEqual(kinds("## Plan"), [["## ", "heading mark"], ["Plan", "heading"]]);
  assert.equal(plain("## **Plan** for [the site](https://cc.me) & `x`"), "Plan for the site & x");
  assert.equal(plain("| a | b |\n|---|---|\n| 1 | 2 |"), "a b 1 2");
  const next = random(7);
  const pieces = ["*", "**", "_", "`", "~~", "[a](", "https://x.y/", ")", "# ", "- ", "> ", "| a | b |\n|--|--|\n", "```", "<b>", "&amp;", " ", "    ", "\t", "b", "🌿", "1. ", "[ ] ", "\n"];
  for (let i = 0; i < 5000; i++) {
    const text = Array.from({ length: next(24) }, () => pieces[next(pieces.length)]).join("");
    assert.equal(highlight(text).map(run => run.text).join(""), text);
  }
});

test("a click in rendered text finds its source", () => {
  const source = "See **the [plan](https://cc.me/x)** now";
  const rendered = "See the plan now";
  const at = word => sourceOffset(source, rendered, rendered.indexOf(word) + word.length);
  assert.equal(at("See"), 3);
  assert.equal(at("the"), 9);
  assert.equal(at("plan"), 15);
  assert.equal(at("now"), source.length);
  assert.equal(sourceOffset(source, rendered, 0), 0);
});

test("Enter continues open code blocks and tables", () => {
  assert.equal(continues("```js", 5), true);
  assert.equal(continues("```js\nx\n```", 7), true);
  assert.equal(continues("```js\nx\n```", 11), false);
  assert.equal(continues("| a | b |", 9), true);
  assert.equal(continues("| a |\n", 6), false);
  assert.equal(continues("plain", 5), false);
});

test("a difference turns one text into the other", () => {
  assert.deepEqual(difference("aaa", "aaaa", 1), { index: 0, remove: 0, insert: "a" });
  assert.deepEqual(difference("aaa", "aaaa", 4), { index: 3, remove: 0, insert: "a" });
  const next = random(11);
  const make = () => Array.from({ length: next(8) }, () => ["a", "b", "🌿", "🌱"][next(4)]).join("");
  for (let i = 0; i < 5000; i++) {
    const [before, after] = [make(), make()];
    const { index, remove, insert } = difference(before, after, next(after.length + 1));
    assert.equal(before.slice(0, index) + insert + before.slice(index + remove), after);
    assert.ok(insert.isWellFormed());
  }
});

test("pasted Markdown becomes items and survives a round trip", () => {
  const item = (text, children = [], task = null) => ({ text, task, children });
  const items = parseItems("Plan\n\t- [x] one\n\t\t* deep\n\t2. [ ] two\n\nNext");
  assert.deepEqual(items, [item("Plan", [item("one", [item("deep")], "done"), item("two", [], "open")]), item("Next")]);
  assert.deepEqual(parseItems(formatItems(items)), items);

  const code = "```js\n- not a list\n\n  indented\n```";
  const table = "| a | b |\n|---|---|\n| 1 | 2 |";
  assert.deepEqual(parseItems(`# Top\n${code}\n## Sub\n- x\n  more\n\n  later\n- y\n# Other\n${table}\n> quoted\n> twice`), [
    item("# Top", [item(code), item("## Sub", [item("x\nmore\n\nlater"), item("y")])]),
    item("# Other", [item(table), item("> quoted\n> twice")]),
  ]);
  const blocks = [item(code, [item(table)]), item("a\n\nb", [item("> q\n> r", [], "open")])];
  assert.deepEqual(parseItems(formatItems(blocks)), blocks);
});

test("the mirror follows concurrent edits, undo and redo", () => {
  const next = random(3);
  const peers = [new Outline(), new Outline(), new Outline()];
  const synchronize = () => {
    for (const from of peers) for (const to of peers) if (from !== to) to.doc.import(from.doc.export({ mode: "update", from: to.doc.oplogVersion() }));
  };
  let rebuilt = 0;
  for (const peer of peers) {
    const mirror = peer.mirror;
    peer.mirror = function () { rebuilt++; mirror.call(this); };
  }
  for (let round = 0; round < 400; round++) {
    for (const peer of peers) for (let step = next(4); step > 0; step--) {
      const ids = [null, ...peer.items.keys()];
      const item = peer.get(ids[next(ids.length)]);
      const action = next(10);
      if (action < 4 || item.id === null) peer.edit(() => peer.create(item.id, next(item.children.length + 1), "n" + round));
      else if (action < 6) {
        const target = peer.get(ids[next(ids.length)]);
        if ([item, ...descendants(item)].includes(target)) continue;
        peer.edit(() => peer.move(item.id, target.id, next(target.children.length + (item.parent !== target ? 1 : 0))));
      } else if (action === 6) peer.edit(() => peer.remove(item.id));
      else if (action === 7) peer.edit(() => { peer.setText(item.id, item.text + "!"); peer.setTask(item.id, [null, "open", "done"][next(3)]); });
      else if (action === 8) peer.undo();
      else peer.redo();
      assert.deepEqual(shape(peer.root.children), reference(peer));
    }
    if (next(3) === 0) synchronize();
    for (const peer of peers) assert.deepEqual(shape(peer.root.children), reference(peer));
  }
  synchronize();
  for (const peer of peers) {
    assert.deepEqual(shape(peer.root.children), shape(peers[0].root.children));
    assert.equal(peer.items.size, [...descendants(peer.root)].length);
  }
  console.log(`# ${peers[0].items.size} items, rebuilt the mirror ${rebuilt} times`);
});
