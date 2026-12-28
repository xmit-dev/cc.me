// Run against a local cc.me with Flower. Each test creates a fresh outline.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const url = process.env.OUTLINE_TEST_URL;
const options = { skip: !url, timeout: 60_000 };
const content = "#tree .content";
const editor = "#tree textarea";

async function fixture(t) {
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname));
  const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE || "playwright-core");
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
  const errors = [];
  t.after(async () => {
    await browser.close();
    assert.deepEqual(errors, []);
  });
  async function open(link, overrides) {
    const page = await browser.newPage(overrides);
    page.setDefaultTimeout(7500);
    page.on("pageerror", e => errors.push(e.message));
    await page.goto(link);
    await page.waitForSelector("#loading", { state: "hidden" });
    assert.equal(await page.locator("#error").isVisible(), false, await page.locator("#error").innerText());
    return page;
  }
  return open;
}

const saved = page => page.waitForSelector('#status[data-state="saved"]');
async function links(page) {
  await page.click("#share");
  await saved(page);
  const edit = await page.inputValue("#edit-link");
  const view = await page.inputValue("#view-link");
  await page.keyboard.press("Escape");
  assert.equal(page.url(), edit);
  assert.match(new URL(view).hash, /^#view=/);
  assert.match(new URL(edit).hash, /^#edit=/);
  for (const link of [view, edit]) assert.equal(link.split("#")[0], url);
  return { edit, view };
}

test("edit, nest, move, fold, undo and reload the outline", options, async t => {
  const open = await fixture(t);
  const page = await open(url);
  await saved(page);
  assert.equal(await page.inputValue("#title"), "");
  assert.equal(await page.locator(content).count(), 0);
  const first = page.url();
  await page.click("#new");
  await saved(page);
  assert.notEqual(page.url(), first);
  assert.equal(await page.inputValue("#title"), "");
  assert.equal(await page.locator(content).count(), 0);
  await page.fill("#title", "Trip 🦊");
  const press = key => page.keyboard.press(key);
  await press("Enter");
  await page.fill(editor, "Packing");
  await press("Enter");
  await page.fill(editor, "First");
  await press("Tab");
  await press("Enter");
  await page.fill(editor, "Second");
  await press("Alt+ArrowUp");
  await press("Escape");
  const children = page.locator("#tree > li > ul .content");
  assert.deepEqual(await children.allInnerTexts(), ["Second", "First"]);
  await page.click("#fold-all");
  assert.equal(await children.first().isVisible(), false);
  await page.click("#fold-all");
  await children.last().click();
  await press("Shift+Tab");
  await press("Escape");
  assert.deepEqual(await children.allInnerTexts(), ["Second"]);
  await page.click('[data-action="undo"]');
  assert.equal(await children.count(), 2);
  await page.click('[data-action="redo"]');
  assert.equal(await children.count(), 1);
  await page.locator(".bullet").first().click();
  await page.click('[data-action="child"]');
  await page.fill(editor, "Third");
  await press("Escape");
  await saved(page);
  await page.reload();
  await page.waitForSelector(content);
  assert.equal(await page.inputValue("#title"), "Trip 🦊");
  assert.deepEqual(await children.allInnerTexts(), ["Second", "Third"]);
  await page.click("#fold-all");
  await page.click("#find");
  await page.fill("#query", "third");
  await page.waitForSelector(".found");
  assert.equal(await page.locator(".found .content").innerText(), "Third");
  await page.click("#dismiss");
  await page.locator(".found").waitFor({ state: "detached" });
});

test("GFM, safe previews and independent view and edit links", options, async t => {
  const open = await fixture(t);
  const page = await open(url + "?new");
  const requests = [];
  page.on("request", r => requests.push([r.url(), r.postData()]));
  await page.fill("#title", "Private notes");
  await page.keyboard.press("Enter");
  await page.fill(editor, [
    "**Strong** ~~gone~~ https://example.com", "",
    "|a|b|", "|---|---|", "|1|2|", "",
    "```js", "a < b", "```", "",
    "- [ ] Todo", "- [x] Done", "",
    "<script>throw new Error('test')</script>", "[invalid](javascript:alert(1))",
    "[fragment](#edit=bad)",
  ].join("\n"));
  await page.keyboard.press("Escape");
  const { edit, view } = await links(page);
  const secret = Buffer.from(edit.split("=")[1], "base64url");
  const viewerKey = Buffer.from(view.split("=")[1], "base64url");
  assert.notDeepEqual(viewerKey.subarray(0, 32), secret.subarray(0, 32));
  assert.deepEqual(viewerKey.subarray(32), secret.subarray(32));
  const publicId = viewerKey.subarray(0, 32).toString("base64url");
  assert.ok(requests.some(([, body]) => body));
  for (const [request, body] of requests) {
    const target = new URL(request);
    assert.equal(target.origin, new URL(url).origin);
    assert.equal(target.pathname, "/outline/data/" + publicId);
    for (const key of [secret.subarray(0, 32), secret.subarray(32)]) {
      assert.ok(!(request + body).includes(key.toString("base64url")));
    }
    if (body) {
      assert.deepEqual(Object.keys(JSON.parse(body)).sort(), ["data", "signature", "version"]);
      assert.doesNotMatch(body, /Private notes|Strong|external/);
    }
  }
  const viewer = await open(view, { viewport: { width: 375, height: 812 } });
  await viewer.click("#privacy");
  assert.ok(await viewer.locator("#privacy-details").isVisible());
  await viewer.keyboard.press("Escape");
  assert.equal(await viewer.inputValue("#title"), "Private notes");
  assert.ok(await viewer.locator("#title").evaluate(input => input.readOnly));
  for (const selector of ["strong", "del", "table", "pre code", 'a[href="https://example.com"]']) {
    assert.equal(await viewer.locator(content + " " + selector).count(), 1, selector);
  }
  assert.equal(await viewer.locator('#tree :is(script,img,a[href^="javascript:"],a[href^="#"])').count(), 0);
  assert.equal(await viewer.locator("#tree input:disabled").count(), 2);
  assert.equal(await viewer.locator("#editing, #add").evaluateAll(els => els.every(el => el.hidden)), true);
  await viewer.locator(content).click();
  assert.equal(await viewer.locator(editor).count(), 0);
  await viewer.click("#share");
  assert.equal(await viewer.inputValue("#view-link"), view);
  assert.equal(await viewer.inputValue("#edit-link"), "");
  assert.equal(await viewer.locator("#writer").isVisible(), false);
  await viewer.keyboard.press("Escape");
  await page.getByRole("checkbox", { name: "Todo" }).check();
  await viewer.waitForSelector("#tree input[data-task='0']:checked");
  assert.ok(await viewer.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const bad = await open(edit);
  await bad.goto(view);
  await bad.waitForSelector("#mode");
  assert.ok(await bad.locator("#add").isHidden());
});

test("concurrent offline changes merge into the live outline, including the same node", options, async t => {
  const open = await fixture(t);
  const a = await open(url + "?new");
  await a.click("#add");
  await a.fill(editor, "middle");
  const { edit, view } = await links(a);
  const b = await open(edit);
  const reader = await open(view);
  await b.context().setOffline(true);
  await b.click(content);
  await b.keyboard.press("Home");
  await b.keyboard.insertText("left ");
  await b.waitForSelector('#status[data-state="unsaved"]');
  await a.click(content);
  await a.keyboard.press("End");
  await a.keyboard.insertText(" right");
  await a.keyboard.press("Enter");
  await a.fill(editor, "another node");
  await saved(a);
  await b.context().setOffline(false);
  await reader.getByText("left middle right", { exact: true }).waitFor();
  await saved(b);
  assert.equal(await b.inputValue(editor), "left middle right");
  assert.equal(await b.locator(editor).evaluate(input => input.selectionStart), 5);
  await a.reload();
  await a.waitForSelector(content);
  assert.deepEqual(await a.locator(content).allInnerTexts(), ["left middle right", "another node"]);
});

test("remote edits preserve a phone's reading position and focused editor", options, async t => {
  const open = await fixture(t);
  const phone = await open(url, { viewport: { width: 360, height: 640 }, hasTouch: true, isMobile: true });
  for (const line of ["Start", "Middle", "A long note\n".repeat(80)]) {
    await phone.tap("#add");
    await phone.fill(editor, line);
  }
  const other = await open((await links(phone)).edit);
  await other.locator(content).nth(1).click();
  await phone.locator(content).first().tap();
  const position = () => phone.locator(editor + ":focus").evaluate(input => ({
    top: input.getBoundingClientRect().top, caret: input.selectionStart, scroll: scrollY,
  }));
  // Scroll away from the focused node without closing the editor.
  await phone.evaluate(() => window.scrollTo(0, 800));
  const reading = await position();
  assert.ok(reading.top < 0);
  await other.fill(editor, "Changed");
  await phone.getByText("Changed", { exact: true }).waitFor();
  assert.deepEqual(await position(), reading);

  // A tall editor near the end of the document must stay put during
  // measurement, even when the browser doesn't anchor scroll positions.
  await phone.locator(content).last().tap();
  await phone.locator(editor).evaluate(input => {
    document.documentElement.style.overflowAnchor = "none";
    input.setSelectionRange(420, 420);
    window.scrollTo(0, 800);
  });
  const writing = await position();
  assert.equal(writing.scroll, 800);
  await other.fill(editor, "Changed again\n" + "More text\n".repeat(8));
  await phone.locator(content).nth(1).filter({ hasText: "Changed again" }).waitFor();
  const after = await position();
  assert.equal(after.caret, writing.caret);
  assert.ok(Math.abs(after.top - writing.top) < 1);
  assert.ok(after.scroll > writing.scroll);

  // An insertion earlier in the very same note should leave the visible
  // caret on the same line of the screen.
  await other.locator(content).last().click();
  await other.press(editor, "Control+Home");
  const prefix = "A new line!\n".repeat(16);
  await other.keyboard.insertText(prefix);
  await phone.waitForFunction(() => document.querySelector("#tree textarea").value.startsWith("A new line!"));
  const note = await position();
  const lineHeight = await phone.locator(editor).evaluate(el => parseFloat(getComputedStyle(el).lineHeight));
  assert.equal(note.caret, writing.caret + prefix.length);
  assert.ok(Math.abs(note.top + 16 * lineHeight - writing.top) < 1);
  assert.equal((await phone.locator("header").boundingBox()).y, 0);
});

test("move a branch by its bullet, delete it and restore its children", options, async t => {
  const page = await (await fixture(t))(url);
  await page.click("#add");
  for (const line of ["Parent", "Child", "Another"]) {
    await page.fill(editor, line);
    if (line === "Child") await page.keyboard.press("Tab");
    if (line !== "Another") await page.keyboard.press("Enter");
  }
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Escape");
  const roots = page.locator("#tree > li");
  assert.equal(await roots.count(), 2);
  await roots.first().locator(".bullet").first().dragTo(roots.last().locator(".row"));
  assert.equal(await roots.count(), 1);
  assert.deepEqual(await page.locator(content).allInnerTexts(), ["Another", "Parent", "Child"]);
  await page.locator(".bullet").nth(1).click();
  await page.click('[data-action="delete"]');
  assert.equal(await page.locator(content).count(), 1);
  await page.keyboard.press("Control+z");
  await page.keyboard.press("Escape");
  assert.deepEqual(await page.locator(content).allInnerTexts(), ["Another", "Parent", "Child"]);
  await saved(page);
});

test("drag a branch by touch to reorder or nest it, and tap for actions", options, async t => {
  const page = await (await fixture(t))(url, { viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true });
  await page.tap("#add");
  await page.fill(editor, "Parent");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await page.fill(editor, "Child");
  await page.tap("#add");
  await page.fill(editor, "Another");
  await page.keyboard.press("Escape");

  const roots = page.locator("#tree > li > .row > .content");
  const bullet = page.locator(".row", { hasText: "Parent" }).locator(".bullet");
  const target = page.locator(".row", { hasText: "Another" });
  const cdp = await page.context().newCDPSession(page);
  const touch = (type, ...touchPoints) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints });
  async function drag(zone, end = "touchEnd") {
    const handle = await bullet.boundingBox(), row = await target.boundingBox();
    const x = handle.x + handle.width / 2, y = handle.y + handle.height / 2;
    const toX = row.x + row.width / 2, toY = row.y + row.height * (zone === "below" ? .9 : .5);
    await touch("touchStart", { x, y });
    for (const step of [.25, .5, .75, 1]) {
      await touch("touchMove", { x: x + (toX - x) * step, y: y + (toY - y) * step });
    }
    await page.locator(`.row[data-drop="${zone}"]`, { hasText: "Another" }).waitFor();
    await touch(end);
    assert.equal(await page.locator(".dragging, [data-drop], #actions:popover-open, #tree textarea").count(), 0);
  }

  await drag("below", "touchCancel");
  assert.deepEqual(await roots.allInnerTexts(), ["Parent", "Another"]);
  await drag("below");
  assert.deepEqual(await roots.allInnerTexts(), ["Another", "Parent"]);
  await drag("inside");
  assert.deepEqual(await roots.allInnerTexts(), ["Another"]);
  assert.deepEqual(await page.locator("#tree ul ul .content").allInnerTexts(), ["Child"]);
  await page.tap('[data-action="undo"]');
  assert.deepEqual(await roots.allInnerTexts(), ["Another", "Parent"]);
  await bullet.tap();
  assert.ok(await page.isVisible("#actions"));
});

test("copy separate branches in outline order and paste over a blank node in one undo step", options, async t => {
  const page = await (await fixture(t))(url, { permissions: ["clipboard-read"] });
  const press = key => page.keyboard.press(key);
  const roots = page.locator("#tree > li > .row > .content");
  // The list inside the first node and its child look identical in plain Markdown.
  const source = "**Trip**\n- [ ] Hotel";
  await page.click("#add");
  await page.fill(editor, source);
  await press("Enter");
  await press("Tab");
  await page.fill(editor, "[x] Flight");
  await page.click("#add");
  await page.fill(editor, "Skip");
  await press("Enter");
  await page.fill(editor, "Tickets");
  await press("Escape");
  await page.click("#fold-all");
  const toggle = { modifiers: ["Control"] };
  await roots.last().click(toggle);
  await roots.nth(1).click(toggle);
  await roots.nth(1).click(toggle);
  await page.locator(".bullet").first().click(toggle);
  assert.equal(await page.locator(".row.selected:visible").count(), 2);
  assert.equal(await page.innerText("#selected-count"), "3 selected");
  await press("Control+c");
  assert.equal(await page.evaluate(async () => (await navigator.clipboard.readText()).trimEnd()),
    "- **Trip**\n  - [ ] Hotel\n  - [x] Flight\n- Tickets");

  await page.click("#add");
  await press("Control+v");
  await press("Escape");
  assert.equal(await roots.count(), 5);
  assert.equal(await page.locator(content).count(), 7);
  await press("Control+z");
  assert.equal(await roots.count(), 4);
  assert.equal(await roots.last().innerText(), "");
  await press("Control+y");
  await saved(page);
  await page.reload();
  await roots.nth(4).waitFor();
  assert.equal(await roots.last().innerText(), "Tickets");
  assert.ok(await page.locator("#tree > li:nth-child(4) > ul input").isChecked());
  await roots.nth(3).click();
  assert.equal(await page.inputValue(editor), source);
});

test("Escape then arrows navigate visible previews below the sticky header and search bar", options, async t => {
  const page = await (await fixture(t))(url, { viewport: { width: 960, height: 600 } });
  const press = key => page.keyboard.press(key);
  const focus = () => page.locator("#tree .content:focus").innerText();
  await page.fill("#title", "Roadmap");
  await press("Enter");
  await page.locator(editor).evaluate(input => {
    const clipboardData = new DataTransfer();
    const items = Array.from({ length: 32 }, (_, i) => ({ meta: { text: "Task " + i }, children: [] }));
    items[0].children.push({ meta: { text: "Hidden child" }, children: [] });
    items[2].meta.text = "Note";
    clipboardData.setData("application/x-cc-me-outline+json", JSON.stringify(items));
    input.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
  });
  await page.click("#fold-all");
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.locator(content).first().click();
  await press("Escape");
  await press("ArrowUp");
  assert.equal(await focus(), "Task 0");
  await press("ArrowDown");
  assert.equal(await focus(), "Task 1");
  assert.equal(await page.evaluate(() => scrollY), 0);
  await press("Shift+ArrowDown");
  assert.deepEqual(await page.locator(".selected .content").allInnerTexts(), ["Task 1", "Note"]);
  await press("Escape");
  await press("ArrowUp");
  await press("Enter");
  assert.equal(await page.inputValue(editor), "Task 1");
  await press("Escape");
  for (let i = 0; i < 13; i++) await press("ArrowDown");
  assert.equal(await focus(), "Task 14");
  assert.ok(await page.evaluate(() => scrollY > 0));
  const visible = async bar => {
    const rect = selector => page.locator(selector).boundingBox();
    const nav = await rect("header"), title = await rect("#title"), tools = await rect(".toolbar");
    const bottom = await rect(bar), row = await rect("#tree .content:focus");
    assert.equal(nav.y, 0);
    assert.ok(title.y >= nav.height && tools.y >= title.y + title.height);
    assert.ok(row.y >= bottom.y + bottom.height - 1 && row.y + row.height <= page.viewportSize().height + 1);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  };
  await visible(".toolbar");
  await page.setViewportSize({ width: 360, height: 560 });
  await page.fill("#title", "A long title that wraps all the way across several lines on a phone");
  await page.click("#find");
  await page.fill("#query", "Task");
  await page.locator(content).first().click();
  await press("Escape");
  await press("ArrowDown");
  await press("ArrowDown");
  assert.equal(await focus(), "Task 3");
  for (let i = 0; i < 32; i++) await press("ArrowDown");
  assert.equal(await focus(), "Task 31");
  await visible("#search-bar");
  for (let i = 0; i < 12; i++) await press("ArrowUp");
  assert.equal(await focus(), "Task 19");
  await visible("#search-bar");
});

test("extend and clear a keyboard selection, and copy a range from a read-only outline", options, async t => {
  const open = await fixture(t);
  const page = await open(url);
  const press = key => page.keyboard.press(key);
  await page.click("#add");
  await page.fill(editor, "Here");
  await press("Enter");
  await page.fill(editor, "Parent");
  await press("Enter");
  await press("Tab");
  await page.fill(editor, "Child");
  await press("Escape");
  const selected = page.locator(".row.selected .content");
  await press("Shift+ArrowUp");
  await press("Shift+ArrowUp");
  assert.deepEqual(await selected.allInnerTexts(), ["Here", "Parent", "Child"]);
  await press("Shift+ArrowDown");
  assert.deepEqual(await selected.allInnerTexts(), ["Parent", "Child"]);
  await press("Escape");
  assert.equal(await selected.count(), 0);
  await page.locator(content).first().click({ modifiers: ["Shift"] });
  assert.deepEqual(await selected.allInnerTexts(), ["Here", "Parent"]);
  await press("Control+a");
  assert.equal(await selected.count(), 3);
  await press("Escape");

  await page.click("#add");
  await page.fill(editor, "After");
  const reader = await open((await links(page)).view);
  await reader.locator(content).nth(1).click({ modifiers: ["Control"] });
  await reader.locator(content).nth(2).click({ modifiers: ["Shift"] });
  for (const key of ["Delete", "Backspace", "Control+x"]) await reader.keyboard.press(key);
  assert.equal(await reader.locator(".row.selected").count(), 2);
  await reader.keyboard.press("Control+c");
  await reader.keyboard.press("Control+v");
  assert.equal(await reader.locator(content).count(), 4);
  await page.bringToFront();
  await page.locator(content).first().click();
  await press("Control+v");
  await press("Escape");
  assert.deepEqual(await page.locator(content).allInnerTexts(), ["Here", "Parent", "Child", "Parent", "Child", "After"]);
  assert.equal(await page.locator("#tree > li").count(), 4);

  await page.locator(content).first().click();
  await press("Control+a");
  await press("Control+c");
  await press("End");
  await press("Control+v");
  assert.equal(await page.inputValue(editor), "HereHere");
  await press("Shift+ArrowLeft");
  await press("Control+x");
  assert.equal(await page.inputValue(editor), "HereHer");
  await press("Control+v");
  assert.equal(await page.inputValue(editor), "HereHere");
});

test("Delete and Backspace preserve children outside a partial or filtered selection", options, async t => {
  const page = await (await fixture(t))(url);
  const press = key => page.keyboard.press(key);
  const roots = page.locator("#tree > li > .row > .content");
  await page.click("#add");
  await page.fill(editor, "Before");
  await press("Enter");
  await page.fill(editor, "Parent");
  await press("Enter");
  await press("Tab");
  await page.fill(editor, "Child");
  await press("Enter");
  await press("Tab");
  await page.fill(editor, "Keep");
  await page.click("#add");
  await page.fill(editor, "After");
  await press("Escape");

  for (const key of ["Delete", "Backspace"]) {
    if (key === "Backspace") {
      await page.click("#find");
      await page.fill("#query", "Child");
    }
    await roots.nth(1).click({ modifiers: ["Control"] });
    if (key === "Delete") await page.locator(content).nth(2).click({ modifiers: ["Shift"] });
    assert.deepEqual(await page.locator(".row.selected .content").allInnerTexts(), ["Parent", "Child"]);
    await press(key);
    assert.equal(await page.locator(".row.selected").count(), 0);
    await press("Escape");
    assert.deepEqual(await roots.allInnerTexts(), ["Before", "Keep", "After"]);
    await press("Control+z");
    assert.deepEqual(await roots.allInnerTexts(), ["Before", "Parent", "After"]);
    assert.equal(await page.innerText("#tree > li > ul > li > ul .content"), "Keep");
  }
});

test("cut and paste separate branches with independent undo and redo steps", options, async t => {
  const page = await (await fixture(t))(url, { permissions: ["clipboard-read"] });
  const press = key => page.keyboard.press(key);
  const roots = page.locator("#tree > li > .row > .content");
  await page.click("#add");
  await page.fill(editor, "Parent");
  await press("Enter");
  await press("Tab");
  await page.fill(editor, "Child");
  await page.click("#add");
  await page.fill(editor, "Keep");
  await press("Enter");
  await page.fill(editor, "Last");
  await press("Escape");
  await roots.last().click({ modifiers: ["Control"] });
  await roots.first().click({ modifiers: ["Control"] });
  await press("Control+x");
  await press("Escape");
  assert.deepEqual(await page.locator(content).allInnerTexts(), ["Keep"]);
  assert.equal(await page.evaluate(async () => (await navigator.clipboard.readText()).trimEnd()),
    "- Parent\n  - Child\n- Last");
  await roots.first().click();
  await press("Control+v");
  assert.deepEqual(await roots.allInnerTexts(), ["Keep", "Parent", "Last"]);
  assert.equal(await page.innerText("#tree > li:nth-child(2) > ul .content"), "Child");
  await press("Control+z");
  assert.deepEqual(await page.locator(content).allInnerTexts(), ["Keep"]);
  await press("Control+z");
  assert.deepEqual(await page.locator(content).allInnerTexts(), ["Parent", "Child", "Keep", "Last"]);
  await press("Control+y");
  assert.deepEqual(await page.locator(content).allInnerTexts(), ["Keep"]);
  await press("Control+y");
  assert.deepEqual(await page.locator(content).allInnerTexts(), ["Keep", "Parent", "Child", "Last"]);
});

test("Cmd+X only removes nodes after a clipboard write and can paste into an empty outline", options, async t => {
  const page = await (await fixture(t))(url);
  const press = key => page.keyboard.press(key);
  await page.fill("#title", "Keep title");
  await press("Enter");
  await page.fill(editor, "Parent");
  await press("Enter");
  await press("Tab");
  await page.fill(editor, "Child");
  await press("Escape");
  await page.click("#fold-all");
  await page.locator(content).first().click({ modifiers: ["Meta"] });

  await page.evaluate(() => { document.execCommand = () => false; });
  await press("Meta+x");
  assert.equal(await page.locator(".row.selected").count(), 2);
  // WebKit can return false even when the copy handler ran successfully.
  await page.evaluate(() => {
    document.execCommand = command => {
      Document.prototype.execCommand.call(document, command);
      return false;
    };
  });
  await press("Meta+x");
  assert.equal(await page.locator(content).count(), 0);
  await press("Control+v");
  assert.deepEqual(await page.locator(content).allInnerTexts(), ["Parent", "Child"]);
  assert.equal(await page.locator("#tree > li").count(), 1);
  assert.equal(await page.inputValue("#title"), "Keep title");
  await press("Meta+z");
  assert.equal(await page.locator(content).count(), 0);
  await press("Meta+Shift+z");
  assert.equal(await page.locator(content).count(), 2);
});

test("tap bullets to copy filtered branches and paste beside the selection", options, async t => {
  const page = await (await fixture(t))(url, { viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true });
  await page.tap("#add");
  await page.fill(editor, "Packing");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await page.fill(editor, "Clothes");
  await page.keyboard.press("Enter");
  await page.fill(editor, "Tickets #train");
  await page.tap("#add");
  await page.fill(editor, "Route #train");
  await page.tap("#find");
  await page.fill("#query", "#train");
  const bullets = page.locator(".bullet:visible");
  await bullets.first().tap();
  await page.tap("#select-branch");
  await bullets.last().tap();
  assert.equal(await page.innerText("#selected-count"), "3 selected");
  await page.tap("#copy-nodes");
  assert.equal(await page.innerText("#copy-nodes"), "Copied");
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.keyboard.press("Control+v");
  assert.ok(await page.isHidden("#query"));
  assert.deepEqual(await page.locator(content).allInnerTexts(),
    ["Packing", "Clothes", "Tickets #train", "Route #train", "Packing", "Tickets #train", "Route #train"]);
  assert.equal(await page.locator("#tree > li").count(), 4);
});

test("larger text scales the header, editor and popovers together", options, async t => {
  const page = await (await fixture(t))(url, { viewport: { width: 1200, height: 700 } });
  await page.fill("#title", "Larger text");
  await page.keyboard.press("Enter");
  await page.fill(editor, "A line of text");
  const sizes = () => page.evaluate(() =>
    ["header", "#title", "#tree textarea", "#tree .mirror", "#find"].map(selector => {
      const style = getComputedStyle(document.querySelector(selector));
      return [parseFloat(style.fontSize), parseFloat(style.height), style.letterSpacing];
    }));
  await page.evaluate(() => document.fonts.ready);
  const normal = await sizes();
  await page.evaluate(() => {
    document.documentElement.style.fontSize = "125%";
    window.dispatchEvent(new Event("resize"));
  });
  const large = await sizes();
  for (const [i, [font, height, spacing]] of large.entries()) {
    assert.ok(font > normal[i][0] && height > normal[i][1]);
    assert.equal(spacing, "normal");
  }
  assert.deepEqual(large[2], large[3]);
  await page.click('[popovertarget="options"]');
  await page.waitForFunction(() => {
    const box = document.querySelector("#options").getBoundingClientRect();
    return box.width && box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight;
  });
});

test("mobile formatting and sharing an initially empty document", options, async t => {
  const open = await fixture(t);
  const page = await open(url, { viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true });
  const { view } = await links(page);
  const reader = await open(view);
  assert.equal(await reader.locator(content).count(), 0);
  await page.tap("#add");
  await page.fill(editor, "Outline");
  await page.locator(editor).selectText();
  await page.tap("#format-toggle");
  await page.tap('[data-action="bold"]');
  assert.equal(await page.inputValue(editor), "**Outline**");
  await page.keyboard.press("Escape");
  await reader.waitForSelector("#tree strong");
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.goto(url + "#view=incomplete");
  await page.waitForSelector("#error");
  assert.equal(await page.locator("#document").isVisible(), false);
});

test("checkbox shorthand, blank tasks and GFM lists keep their Markdown when toggled", options, async t => {
  const page = await (await fixture(t))(url);
  const press = key => page.keyboard.press(key);
  await page.click("#add");
  await page.keyboard.type("[]");
  assert.equal(await page.inputValue(editor), "[ ] ");
  await press("Enter");
  await page.keyboard.type("[] Pack");
  assert.equal(await page.inputValue(editor), "[ ] Pack");
  await press("Shift+Enter");
  await page.keyboard.type("[]Book");
  assert.equal(await page.inputValue(editor), "[ ] Pack\n[ ] Book");
  await page.click('[data-action="task"]');
  assert.equal(await page.inputValue(editor), "[ ] Pack\nBook");
  await page.click('[data-action="task"]');
  assert.equal(await page.inputValue(editor), "[ ] Pack\n[ ] Book");
  await press("Enter");
  await page.keyboard.type("[x](https://example.com)");
  await press("Enter");
  const pasted = "Inline [] text\n```\n[] code\n[ ] code\n```\n\n- [x] Legacy\n[] New";
  await page.fill(editor, pasted);
  await press("Escape");
  assert.equal(await page.locator("#tree a").innerText(), "x");
  assert.equal(await page.getByRole("checkbox").count(), 5);
  await page.getByRole("checkbox", { name: "Task 1" }).check();
  await page.getByRole("checkbox", { name: "Legacy" }).uncheck();
  await page.getByRole("checkbox", { name: "New" }).check();
  await page.locator(content).last().click();
  assert.equal(await page.inputValue(editor), pasted.replace("- [x]", "- [ ]").replace("[] New", "[x] New"));
  await page.locator(content).first().click();
  assert.equal(await page.inputValue(editor), "[x] ");
  await page.fill(editor, "Existing note");
  await press("Home");
  await page.keyboard.type("[]");
  assert.equal(await page.inputValue(editor), "[ ] Existing note");
  await saved(page);
});

test("checking and unchecking update a sibling view tab and a focused editor live", options, async t => {
  const open = await fixture(t);
  const a = await open(url);
  await a.click("#add");
  await a.fill(editor, "- [ ] Pack");
  await a.keyboard.press("Escape");
  const { edit, view } = await links(a);

  // The reader and the writer share Chromium's HTTP cache and poll the same URL.
  const [reader] = await Promise.all([
    a.context().waitForEvent("page"),
    a.evaluate(link => { window.open(link, "_blank", "noopener"); }, view),
  ]);
  reader.setDefaultTimeout(7500);
  await reader.waitForSelector("#tree input:disabled:not(:checked)");
  const focused = await open(edit);
  await focused.click(content);
  await focused.keyboard.press("End");

  for (const checked of [true, false]) {
    await a.getByRole("checkbox", { name: "Pack" }).setChecked(checked);
    await reader.waitForSelector("#tree input:disabled" + (checked ? ":checked" : ":not(:checked)"));
    const expected = checked ? "- [x] Pack" : "- [ ] Pack";
    await focused.waitForFunction(value => document.querySelector("#tree textarea:focus")?.value === value, expected);
    assert.equal(await focused.locator(editor).evaluate(input => input.selectionStart), expected.length);
  }
});

test("clicking an unfocused task saves even when a cancelled poll is still pending", options, async t => {
  const open = await fixture(t);
  const first = await open(url);
  await first.click("#add");
  await first.fill(editor, "[ ] Pack\n[ ] Book");
  await first.keyboard.press("Escape");
  const { edit, view } = await links(first);
  const sender = await open(edit);
  const reader = await open(view);

  // Simulate WebKit leaving a superseded long poll pending after abort().
  // Hold a real response so it can also arrive out of order after the PUT.
  await sender.addInitScript(() => {
    const request = window.fetch;
    window.fetch = async (input, options) => {
      if (!String(input).includes("?since=") || window.releasePoll) return request(input, options);
      const stale = await request(String(input).split("?")[0]);
      await new Promise(resolve => { window.releasePoll = resolve; });
      return stale;
    };
  });
  await sender.reload();
  await sender.waitForFunction(() => !!window.releasePoll);
  const task = page => page.getByRole("checkbox", { name: "Book" });
  assert.equal(await sender.locator(editor).count(), 0);
  await task(sender).click();
  await reader.getByRole("checkbox", { name: "Book", checked: true }).waitFor({ timeout: 2500 });
  await saved(sender);
  assert.equal(await sender.locator(editor).count(), 0);
  await sender.evaluate(() => window.releasePoll());
  const write = sender.waitForResponse(r => r.request().method() === "PUT");
  await task(sender).click();
  assert.equal((await write).status(), 200);
  for (const page of [reader, first]) {
    await page.getByRole("checkbox", { name: "Book", checked: false }).waitFor();
  }
});

test("concurrent offline checks and unchecks merge without rewriting typed markers", options, async t => {
  const open = await fixture(t);
  const a = await open(url);
  await a.click("#add");
  await a.fill(editor, "[ ] Pack\n- [x] Book\n- [xx] Literal\n- [  ] Spaces");
  await a.keyboard.press("Escape");
  const { edit, view } = await links(a);
  const b = await open(edit);
  const reader = await open(view);
  await Promise.all([a, b].map(async page => {
    await page.context().setOffline(true);
    await page.getByRole("checkbox", { name: "Pack" }).check();
    await page.getByRole("checkbox", { name: "Book" }).uncheck();
    await page.waitForSelector('#status[data-state="unsaved"]');
  }));

  // Force B to merge A's successful write with both local toggles.
  await a.context().setOffline(false);
  await saved(a);
  await reader.getByRole("checkbox", { name: "Pack", checked: true }).waitFor();
  await reader.getByRole("checkbox", { name: "Book", checked: false }).waitFor();
  await b.context().setOffline(false);
  await saved(b);
  // A fresh tab checks the merged server snapshot, not either optimistic view.
  const merged = await open(edit);
  assert.equal(await merged.getByRole("checkbox").count(), 2);
  await merged.click(content);
  assert.equal(await merged.inputValue(editor), "[x] Pack\n- [ ] Book\n- [xx] Literal\n- [  ] Spaces");
});

test("filter paths, step through matches and restore folds", options, async t => {
  const page = await (await fixture(t))(url);
  const press = key => page.keyboard.press(key);
  await page.click("#add");
  await page.fill(editor, "Launch #June");
  await press("Enter");
  await page.fill(editor, "Design");
  await press("Tab");
  await press("Enter");
  await page.fill(editor, "Draft @Sam");
  await press("Tab");
  await press("Enter");
  await page.fill(editor, "Ship @Sam");
  await press("Enter");
  await page.fill(editor, "Unrelated");
  await press("Escape");
  await page.click("#add");
  await page.fill(editor, "Other project @Sam");
  await press("Escape");
  await page.click("#fold-all");
  const visible = () => page.locator("#tree .content:visible").allInnerTexts();
  const folded = await visible();
  assert.deepEqual(folded, ["Launch #June", "Other project @Sam"]);
  await page.click("#find");
  await page.fill("#query", "#june design @sam");
  assert.deepEqual(await visible(), ["Launch #June", "Design", "Draft @Sam", "Ship @Sam"]);
  assert.equal(await page.innerText("#matches"), "Match 1 of 2");
  assert.equal(await page.innerText("#nodes"), "Showing 4 of 6 nodes");
  await press("Enter");
  assert.equal(await page.innerText(".found .content"), "Ship @Sam");
  await page.click("#prev");
  assert.equal(await page.innerText(".found .content"), "Draft @Sam");
  await page.fill("#query", "design other");
  assert.deepEqual(await visible(), []);
  assert.equal(await page.innerText("#matches"), "No results");
  assert.equal(await page.innerText("#nodes"), "Showing 0 of 6 nodes");
  await page.fill("#query", "");
  assert.deepEqual(await visible(), folded);
  await page.fill("#query", "ship");
  assert.equal(await page.innerText("#matches"), "1 match");
  assert.equal(await page.innerText("#nodes"), "Showing 3 of 6 nodes");
  await press("Escape");
  assert.equal(await page.innerText("#nodes"), "6 nodes");
  assert.deepEqual(await visible(), folded);
});

test("complete tags in Markdown and in read-only search", options, async t => {
  const open = await fixture(t);
  const page = await open(url);
  await page.click("#add");
  await page.fill(editor, "@Ada @Alex #Café ada@example.org @ADA");
  await page.keyboard.press("Enter");
  await page.fill(editor, "Follow up @");
  const choices = page.getByRole("option");
  assert.deepEqual(await choices.allTextContents(), ["@Ada", "@Alex"]);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Tab");
  assert.equal(await page.inputValue(editor), "Follow up @Alex ");
  await page.keyboard.insertText("#ca");
  await choices.first().click();
  assert.equal(await page.inputValue(editor), "Follow up @Alex #Café ");
  await page.keyboard.press("Escape");
  const { view } = await links(page);
  const viewer = await open(view);
  await viewer.click("#find");
  await viewer.fill("#query", "follow #");
  await viewer.getByRole("option", { name: "#Café" }).waitFor();
  await viewer.keyboard.press("Enter");
  assert.equal(await viewer.inputValue("#query"), "follow #Café ");
  assert.equal(await viewer.innerText("#matches"), "1 match");
  await viewer.keyboard.insertText("@");
  await viewer.keyboard.press("Escape");
  assert.equal(await viewer.getByRole("listbox").count(), 0);
  assert.ok(await viewer.isVisible("#query"));
});

test("only the active row is highlighted and outdent preserves order and caret", options, async t => {
  const page = await (await fixture(t))(url, { colorScheme: "dark" });
  const press = key => page.keyboard.press(key);
  const highlights = () => page.locator("#tree .row").evaluateAll(rows => rows.flatMap((row, i) =>
    getComputedStyle(row).backgroundColor === "rgba(0, 0, 0, 0)" ? [] : [i]));
  await page.click("#add");
  await page.fill(editor, "Parent");
  await press("Enter");
  await press("Tab");
  await page.fill(editor, "Middle");
  await press("Enter");
  await page.fill(editor, "Last");
  assert.deepEqual(await highlights(), [2]);
  await press("ArrowUp");
  await page.locator(editor).evaluate(el => el.setSelectionRange(1, 4, "backward"));
  const y = (await page.locator(editor).boundingBox()).y;
  await press("Shift+Tab");
  assert.deepEqual(await page.locator(editor + ":focus").evaluate(el =>
    [el.value, el.selectionStart, el.selectionEnd, el.selectionDirection]), ["Middle", 1, 4, "backward"]);
  assert.ok(Math.abs((await page.locator(editor).boundingBox()).y - y) < 12);
  assert.deepEqual(await highlights(), [1]);
  await press("Escape");
  assert.deepEqual(await page.locator(content).allInnerTexts(), ["Parent", "Middle", "Last"]);
  assert.equal(await page.locator("#tree > li").count(), 2);
  assert.deepEqual(await highlights(), []);
  await press("Control+z");
  assert.equal(await page.locator("#tree > li").count(), 1);
});

test("Tab and Shift+Tab keep the current line and caret across editing and preview", options, async t => {
  const page = await (await fixture(t))(url);
  const press = key => page.keyboard.press(key);
  await page.click("#add");
  await page.fill(editor, "Parent");
  await press("Enter");
  await page.fill(editor, "Current");
  await page.locator(editor).evaluate(el => el.setSelectionRange(3, 3));
  // Exercise the non-atomic DOM move used in older browsers, too.
  await page.evaluate(() => { Element.prototype.moveBefore = undefined; });
  for (const preview of [true, false]) {
    for (const key of ["Tab", "Shift+Tab"]) {
      if (preview) await press("Escape");
      await press(key);
      assert.equal(await page.locator("#tree > li").count(), key === "Tab" ? 1 : 2);
      assert.deepEqual(await page.locator(editor).evaluate(el =>
        [el === document.activeElement, el.value, el.selectionStart]), [true, "Current", 3]);
    }
  }
});

test("Tab and Shift+Tab edit code lines without moving the node", options, async t => {
  const page = await (await fixture(t))(url);
  const press = key => page.keyboard.press(key);
  const field = page.locator(editor + ":focus");
  const state = () => field.evaluate(el => [el.value, el.selectionStart, el.selectionEnd, el.selectionDirection]);
  await page.click("#add");
  await page.fill(editor, "Parent");
  await press("Enter");
  const before = "Intro\n```js\n";
  const after = "three\n```\nAfter";
  const source = before + "one\n  two\n" + after;
  await page.fill(editor, source);
  await field.evaluate((el, i) => el.setSelectionRange(i, i), before.length + 1);
  await press("Tab");
  assert.deepEqual((await state()).slice(0, 3), [before + "  one\n  two\n" + after, before.length + 3, before.length + 3]);
  await press("Shift+Tab");
  await press("Shift+Tab");
  assert.deepEqual((await state()).slice(0, 3), [source, before.length + 1, before.length + 1]);
  assert.equal(await page.locator("#tree > li:not(.plain)").count(), 2);

  // The selection stops at column zero, so the third line stays put.
  const start = before.length + 2, end = source.indexOf("three");
  await field.evaluate((el, [a, b]) => el.setSelectionRange(a, b, "backward"), [start, end]);
  await press("Tab");
  const indented = before + "  one\n    two\n" + after;
  assert.deepEqual(await state(), [indented, start + 2, end + 4, "backward"]);
  await press("Shift+Tab");
  assert.deepEqual(await state(), [source, start, end, "backward"]);
  await press("Control+z");
  assert.equal(await field.inputValue(), indented);
  await press("Escape");
  assert.equal(await page.textContent("#tree pre code"), "  one\n    two\nthree\n");
  await press("Tab");
  assert.equal(await page.locator("#tree > li").count(), 1);
  assert.equal(await field.inputValue(), indented);
});

test("code indentation works in unfinished fences and leaves surrounding Markdown alone", options, async t => {
  const page = await (await fixture(t))(url);
  const press = key => page.keyboard.press(key);
  await page.click("#add");
  await page.fill(editor, "Parent #project");
  await press("Enter");
  await page.fill(editor, "~~~~\n~~~\n#pr");
  await press("Tab");
  assert.equal(await page.inputValue(editor), "~~~~\n~~~\n  #pr");
  await page.fill(editor, "~~~\n\tone\n two\n~~~\nAfter");
  await page.locator(editor).evaluate(el => el.setSelectionRange(4, el.value.lastIndexOf("~~~")));
  await press("Shift+Tab");
  assert.equal(await page.inputValue(editor), "~~~\none\ntwo\n~~~\nAfter");
  await press("Control+End");
  await press("Tab");
  assert.equal(await page.locator("#tree > li").count(), 1);
  assert.equal(await page.inputValue(editor), "~~~\none\ntwo\n~~~\nAfter");
});

test("code indentation preserves Markdown prefixes and works on blank lines", options, async t => {
  const page = await (await fixture(t))(url);
  await page.click("#add");
  for (const [prefix, line, suffix] of [
    ["```\n", "", "\n```"],
    ["    ", "example", ""],
    ["> - ```\n>   ", "example", "\n>   ```"],
    ["- ~~~\n\t", "example", "\n  ~~~"],
  ]) {
    await page.fill(editor, prefix + line + suffix);
    await page.locator(editor).evaluate((el, i) => el.setSelectionRange(i, i), prefix.length);
    await page.keyboard.press("Tab");
    assert.equal(await page.inputValue(editor), prefix + "  " + line + suffix);
    await page.keyboard.press("Shift+Tab");
    assert.equal(await page.inputValue(editor), prefix + line + suffix);
  }
});

test("level zero keeps the node, caret, author and paragraph breaks across views and history", options, async t => {
  const open = await fixture(t);
  const page = await open(url, { permissions: ["clipboard-read"] });
  const reader = await open((await links(page)).view);
  const press = key => page.keyboard.press(key);
  const plain = "#tree > li.plain";
  await page.click("#add");
  await page.fill(editor, "Opening text");
  const before = await reader.waitForSelector("#tree mark");
  const author = await before.getAttribute("data-author");
  const id = await page.getAttribute("#tree > li", "data-id");
  await page.locator(editor).evaluate(el => el.setSelectionRange(3, 7, "backward"));
  const left = (await page.locator(editor).boundingBox()).x;
  await press("Shift+Tab");
  assert.ok((await page.locator(editor).boundingBox()).x < left - 30);
  assert.deepEqual(await page.locator(editor + ":focus").evaluate(el =>
    [el.selectionStart, el.selectionEnd, el.selectionDirection]), [3, 7, "backward"]);
  await reader.waitForSelector(plain);
  assert.equal(await reader.getAttribute(plain, "data-id"), id);
  assert.equal(await reader.getAttribute(plain + " mark", "data-author"), author);
  await press("Tab");
  assert.equal(await page.locator(plain).count(), 0);
  await press("Control+z");
  assert.equal(await page.locator(plain).count(), 1);
  await press("End");
  await press("Enter");
  await page.fill(editor, "Next paragraph");
  await press("Enter");
  await page.fill(editor, "List item");
  assert.equal(await page.locator(plain).count(), 3);
  await press("Tab");
  await press("Escape");
  await saved(page);
  await page.reload();
  await page.waitForSelector(plain);
  assert.equal(await page.locator(plain).count(), 2);
  await page.locator(content).last().focus();
  await press("Control+a");
  await press("Control+c");
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "Opening text\n\nNext paragraph\n\n- List item");
  await page.click("#add");
  await press("Control+v");
  assert.equal(await page.locator(plain).count(), 4);
  assert.equal(await page.locator("#tree > li").count(), 6);
  await page.click("#history-button");
  assert.equal(await page.locator("#snapshot > ul > .plain").count(), 4);
  await page.click("#earlier");
  assert.equal(await page.locator("#snapshot > ul > .plain").count(), 2);
});

test("paragraph menu actions, children and folding work on a narrow screen", options, async t => {
  const page = await (await fixture(t))(url, { viewport: { width: 360, height: 720 }, hasTouch: true });
  await page.click("#add");
  await page.fill(editor, "Paragraph");
  await page.keyboard.press("Escape");
  const handle = page.locator(".bullet").first();
  await handle.tap();
  await page.getByRole("button", { name: "Remove bullet" }).tap();
  await page.keyboard.press("Escape");
  await handle.tap();
  await page.getByRole("button", { name: "Add child" }).tap();
  await page.fill(editor, "First item");
  await page.keyboard.press("Escape");
  const child = page.locator("#tree > .plain > ul > .branch");
  assert.ok(await child.isVisible());
  await page.click("#fold-all");
  assert.equal(await child.isVisible(), false);
  await page.click("#fold-all");
  await child.locator(".content").click();
  await page.click('#editing [data-action="outdent"]');
  assert.equal(await page.locator("#tree > .plain").count(), 2);
  await page.keyboard.press("Escape");
  await handle.tap();
  await page.getByRole("button", { name: "Add bullet" }).tap();
  assert.equal(await page.locator("#tree > .plain").count(), 1);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
});

test("a remote indent opens the folded path and keeps the editor focused", options, async t => {
  const open = await fixture(t);
  const a = await open(url);
  await a.click("#add");
  await a.fill(editor, "Parent");
  await a.keyboard.press("Enter");
  await a.fill(editor, "Child");
  await a.keyboard.press("Tab");
  await a.click("#add");
  await a.fill(editor, "Current");
  const { edit } = await links(a);
  const b = await open(edit);
  await a.click("#fold-all");
  await a.locator(content).last().click();
  await a.locator(editor).evaluate(el => el.setSelectionRange(3, 3));
  await b.locator(content).last().click();
  await b.keyboard.press("Tab");
  await a.waitForFunction(() => document.querySelectorAll("#tree > li").length === 1);
  assert.ok(await a.isVisible(editor + ":focus"));
  await a.keyboard.press("Shift+Tab");
  assert.equal(await a.locator("#tree > li").count(), 2);
  assert.equal(await a.inputValue(editor + ":focus"), "Current");
  assert.equal(await a.locator(editor).evaluate(el => el.selectionStart), 3);
});

test("Delete and Backspace erase blank nodes without losing children", options, async t => {
  const page = await (await fixture(t))(url);
  const press = key => page.keyboard.press(key);
  await page.click("#add");
  await press("Backspace");
  assert.equal(await page.locator(content).count(), 0);
  await press("Enter");
  await press("Enter");
  await page.fill(editor, "Keep");
  await press("Tab");
  await press("ArrowUp");
  await press("Delete");
  assert.equal(await page.locator("#tree > li").count(), 1);
  assert.equal(await page.inputValue(editor), "Keep");
  assert.equal(await page.locator(editor).evaluate(el => el.selectionStart), 0);
  await press("End");
  await press("Enter");
  await press("ArrowUp");
  await press("Delete");
  assert.equal(await page.inputValue(editor), "Keep");
  assert.equal(await page.locator(content).count(), 1);
  await press("Enter");
  await press("Backspace");
  assert.equal(await page.inputValue(editor), "Keep");
  assert.equal(await page.locator(content).count(), 1);
  await press("Shift+Enter");
  await press("Delete");
  assert.equal(await page.inputValue(editor), "Keep");
  await page.fill(editor, "\nKeep");
  await press("Control+Home");
  await press("Backspace");
  assert.equal(await page.inputValue(editor), "Keep");
});

test("Apple Option+Arrow stays native and Control+Shift+Arrow acts on branches", options, async t => {
  const page = await (await fixture(t))(url);
  await saved(page);
  await page.addInitScript(() => Object.defineProperty(navigator, "platform", { value: "MacIntel" }));
  await page.reload();
  await page.click("#add");
  await page.fill(editor, "First");
  await page.keyboard.press("Enter");
  await page.fill(editor, "Next item");
  for (const key of ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]) {
    for (const shiftKey of [true, false]) {
      const native = await page.locator(editor).evaluate((el, init) =>
        el.dispatchEvent(new KeyboardEvent("keydown", { ...init, altKey: true, cancelable: true, bubbles: true })),
        { key, shiftKey });
      assert.ok(native);
    }
  }
  await page.keyboard.press("Control+Shift+ArrowUp");
  await page.keyboard.press("Escape");
  assert.deepEqual(await page.locator(content).allInnerTexts(), ["Next item", "First"]);
  await page.locator("footer .help").click();
  assert.match(await page.locator(".branch-keys").first().innerText(), /Ctrl Shift/);
});

test("read-only history preserves deleted Markdown and stays separate from live edits", options, async t => {
  const open = await fixture(t);
  const writer = await open(url);
  await writer.click("#history-button");
  assert.equal(await writer.innerText("#when"), "No edits yet");
  await writer.keyboard.press("Escape");
  await writer.fill("#title", "Earlier title");
  await writer.keyboard.press("Enter");
  await writer.fill(editor, "[ ] **Old task**");
  await writer.keyboard.press("Escape");
  await writer.locator(".bullet").click();
  await writer.click('[data-action="delete"]');
  const { view } = await links(writer);
  const reader = await open(view, { viewport: { width: 360, height: 720 } });
  await reader.click("#history-button");
  assert.equal(await reader.innerText("#change"), "Deleted branch");
  assert.equal(await reader.locator("#snapshot .content").count(), 0);
  await reader.click("#earlier");
  assert.equal(await reader.innerText("#snapshot strong"), "Old task");
  assert.equal(await reader.locator("#snapshot input:disabled").count(), 1);
  const [file] = await Promise.all([reader.waitForEvent("download"), reader.click("#download-version")]);
  const { readFile } = await import("node:fs/promises");
  assert.equal(await readFile(await file.path(), "utf8"), "# Earlier title\n\n- [ ] **Old task**\n");
  await writer.fill("#title", "Current title");
  await saved(writer);
  await reader.waitForFunction(() => document.getElementById("title").value === "Current title");
  assert.equal(await reader.innerText("#snapshot h3"), "Earlier title");
  await reader.focus("#version");
  await reader.keyboard.press("Home");
  assert.equal(await reader.innerText("#snapshot h3"), "Untitled outline");
  await reader.keyboard.press("Escape");
  await reader.click("#history-button");
  assert.equal(await reader.innerText("#snapshot h3"), "Current title");
  await reader.keyboard.press("Escape");
  assert.equal(await reader.locator(content).count(), 0);
});

test("tag links toggle path filters, support Back and share filtered read-only views", options, async t => {
  const open = await fixture(t);
  const page = await open(url);
  const press = key => page.keyboard.press(key);
  await page.click("#add");
  await page.fill(editor, "Trip #Snow");
  await press("Enter");
  await press("Tab");
  await page.fill(editor, "Pack @Zoë");
  await press("Enter");
  await page.fill(editor, "Book @Ali");
  await press("Escape");
  await page.click("#add");
  await page.fill(editor, "Skip #Snowman `@code` [#link](https://example.com) a@example.org");
  await press("Escape");
  const tags = page.locator("#tree .tag");
  assert.deepEqual(await tags.allTextContents(), ["#Snow", "@Zoë", "@Ali", "#Snowman"]);
  const visible = p => p.locator("#tree .content:visible").allInnerTexts();
  const base = page.url();
  await tags.first().click();
  await page.waitForSelector("#tree .tag.active");
  assert.deepEqual(await visible(page), ["Trip #Snow"]);
  await page.goBack();
  await page.waitForSelector("#query", { state: "hidden" });
  assert.equal((await visible(page)).length, 4);
  await tags.nth(1).click();
  await page.waitForSelector("#tree .tag.active");
  assert.deepEqual(await visible(page), ["Trip #Snow", "Pack @Zoë"]);
  await tags.first().click();
  await page.waitForFunction(() => document.querySelectorAll(".tag.active").length === 2);
  const { view, edit } = await links(page);
  assert.ok(edit.startsWith(base + "&q="));
  assert.equal(new URLSearchParams(new URL(view).hash.slice(1)).get("q"), "@Zoë #Snow");
  const reader = await open(view);
  assert.deepEqual(await visible(reader), ["Trip #Snow", "Pack @Zoë"]);
  await reader.locator(".tag.active").first().click();
  await reader.waitForFunction(() => document.querySelectorAll(".tag.active").length === 1);
  await reader.locator(".tag.active").click();
  await reader.waitForSelector("#query", { state: "hidden" });
  assert.equal((await visible(reader)).length, 4);
  assert.ok(!reader.url().includes("&q="));
  assert.ok(await reader.isVisible("#mode"));
});

test("HTTPS images embed automatically for authors, editors and readers without a referrer", options, async t => {
  const open = await fixture(t);
  const author = await open(url);
  const { edit, view } = await links(author);
  const reader = await open(view);
  const writer = await open(edit);
  const src = "https://images.example.test/sky.gif?size=640&fit=contain";
  const alt = 'Blue "sky" & clouds';
  const requests = [];
  for (const [role, tab] of Object.entries({ author, reader, writer })) {
    await tab.route("https://images.example.test/**", async route => {
      const request = route.request();
      requests.push([role, request.url(), request.resourceType(), (await request.allHeaders()).referer]);
      await route.fulfill({
        contentType: "image/gif",
        body: Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64"),
      });
    });
  }
  async function checkImage(tab) {
    await tab.waitForFunction(() => document.querySelector("#tree .content img")?.naturalWidth === 1);
    assert.equal(await tab.locator("#tree .content img").getAttribute("alt"), alt);
  }
  await author.click("#add");
  await author.fill(editor, `Caption\n\n![${alt}](${src})`);
  await author.keyboard.press("Escape");
  await checkImage(author);
  await saved(author);

  // Exercise both opening a saved outline and receiving a new image live.
  await Promise.all([checkImage(reader), checkImage(writer)]);
  await reader.reload();
  await checkImage(reader);
  assert.deepEqual(new Set(requests.map(([role]) => role)), new Set(["author", "reader", "writer"]));
  for (const [, requestUrl, type, referrer] of requests) {
    assert.equal(requestUrl, src);
    assert.equal(type, "image");
    assert.equal(referrer, undefined);
  }
  assert.equal(await reader.locator(editor).count(), 0);
});

test("missing and unsupported Markdown image destinations stay inert", options, async t => {
  const page = await (await fixture(t))(url);
  await page.click("#add");
  await page.fill(editor, [
    "![Missing]()", "![Fragment](#edit=bad)", "![Script](javascript:alert())",
    "![Not an image](data:text/html;base64,SGVsbG8=)",
  ].join("\n"));
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#tree .content :is(img,button,a,script)").count(), 0);
  assert.match(await page.innerText(content), /Missing/);
});

test("emoji completion keeps Markdown source and previews preserve code, URLs and author offsets", options, async t => {
  const page = await (await fixture(t))(url);
  await page.click("#add");
  await page.fill(editor, "```\n:smi");
  await page.keyboard.press("Tab");
  assert.equal(await page.inputValue(editor), "```\n  :smi");
  await page.fill(editor, ":heart:");
  await page.keyboard.press("Home");
  await page.keyboard.type(":smi");
  await page.getByRole("option", { name: "😄 :smile:" }).click();
  assert.equal(await page.inputValue(editor), ":smile::heart:");

  const href = "https://example.com/:heart:";
  const source = [
    ":smile: **:heart:** :+1: after :no_such_emoji: `:wave:` [link](" + href + ")",
    "", "```", ":smile:", "```",
  ].join("\n");
  await page.fill(editor, source);
  await page.keyboard.press("Escape");
  async function check(root) {
    assert.equal(await page.textContent(root + " p"), "😄 ❤️ 👍 after :no_such_emoji: :wave: link");
    assert.equal(await page.getAttribute(root + " a", "href"), href);
    assert.equal(await page.textContent(root + " pre code"), ":smile:\n");
    const after = page.locator(root + " mark[data-author]").filter({ hasText: "after" });
    assert.equal(await after.evaluate(mark => mark.firstChild.sourceOffset + mark.textContent.indexOf("after")),
      source.indexOf("after"));
  }
  await check(content);
  await page.click("#history-button");
  await check("#snapshot .content");
  await page.keyboard.press("Escape");
  await page.click(content + " strong");
  assert.equal(await page.inputValue(editor), source);
});

test("only labeled code fences are highlighted in the live outline and history", options, async t => {
  const page = await (await fixture(t))(url);
  const source = 'const tag = "<img onerror=alert(1)> #code";';
  const lines = ["js", "", "unknown-syntax"].map(lang => "```" + lang + "\n" + source + "\n```");
  await page.click("#add");
  await page.fill(editor, lines.join("\n\n"));
  await page.keyboard.press("Escape");
  async function check(root) {
    const blocks = page.locator(root + " pre > code");
    assert.equal(await blocks.count(), 3);
    assert.deepEqual(await blocks.allTextContents(), lines.map(() => source + "\n"));
    assert.equal(await blocks.first().locator(".hljs-keyword").innerText(), "const");
    assert.ok(await blocks.first().locator(".hljs-string").count());
    assert.equal(await blocks.nth(1).locator("span").count(), 0);
    assert.equal(await blocks.nth(2).locator("span").count(), 0);
    assert.equal(await page.locator(root + " pre :is(img, a, script)").count(), 0);
  }
  await check("#tree");
  await page.click("#history-button");
  await check("#snapshot");
  await page.keyboard.press("Escape");
  await page.locator(content).click();
  assert.equal(await page.inputValue(editor), lines.join("\n\n"));
});

test("a guest can set and clear a name for one outline without changing authorship", options, async t => {
  const open = await fixture(t);
  const guest = await open(url);
  const { edit, view } = await links(guest);
  const reader = await open(view);
  const accountOps = [];
  guest.on("request", request => {
    if (new URL(request.url()).pathname === "/outline/account") accountOps.push(request.postDataJSON().op);
  });
  assert.equal(await guest.innerText("#account"), "Set name");
  await guest.click("#account");
  await guest.fill("#name", "Mina");
  await guest.press("#name", "Enter");
  await guest.locator("#account").filter({ hasText: "Mina" }).waitFor();
  await reader.locator("#contributors .participant").filter({ hasText: "Mina" }).waitFor({ state: "attached" });
  assert.equal(await guest.locator("#contributors [data-author]").count(), 0);
  await guest.click("#add");
  await guest.fill(editor, "Packing");
  await saved(guest);
  await reader.waitForSelector('#tree mark[title^="Mina ·"]');
  await reader.waitForSelector('.remote-cursor[data-label="Mina"]');
  const author = () => reader.locator("#tree mark").evaluate(mark =>
    [mark.dataset.author, mark.style.getPropertyValue("--hue")]);
  const original = await author();
  assert.equal(original[1], "0");
  await reader.click("#participants");
  assert.equal(await reader.innerText("#contributors .participant"), "Mina");
  assert.match(await reader.innerText("#contributors small"), /^Guest/);
  assert.equal(await reader.innerText("#contributors code"), original[0]);
  await reader.keyboard.press("Escape");

  await guest.click("#new");
  await saved(guest);
  assert.equal(await guest.innerText("#account"), "Set name");
  await guest.goto(edit);
  await guest.locator("#account").filter({ hasText: "Mina" }).waitFor();
  await guest.click("#account");
  assert.equal(await guest.inputValue("#name"), "Mina");
  await guest.fill("#name", "");
  await guest.click("#rename");
  await reader.waitForSelector('#tree mark[title^="Contributor 1 ·"]');
  assert.deepEqual(await author(), original);
  assert.equal(await guest.innerText("#account"), "Set name");
  assert.ok(accountOps.every(op => op === "state"));
});

test("only edits earn colors, and verified authors follow text across tabs, splits and joins", options, async t => {
  const open = await fixture(t);
  const a = await open(url);
  const { edit, view } = await links(a);
  const reader = await open(view);
  const b = await open(edit);
  const writers = "#contributors [data-author]";
  const authors = page => page.locator(writers).evaluateAll(els =>
    els.map(el => [el.dataset.author, Number(el.style.getPropertyValue("--hue"))]));
  const marks = () => reader.locator("#tree .content mark").evaluateAll(els =>
    els.map(el => [el.textContent, el.dataset.author]));
  assert.deepEqual(await authors(a), []);
  await b.fill("#title", "From B");
  await b.keyboard.press("Enter");
  await b.fill(editor, "Blue 🐧 train");
  await b.keyboard.press("Escape");
  await saved(b);
  await reader.waitForSelector("#tree mark");
  const [[first, hue]] = await authors(reader);
  assert.equal(hue, 0);
  assert.equal(await reader.getAttribute("h1 mark", "data-author"), first);
  await a.click(content);
  await a.keyboard.press("Home");
  await a.keyboard.insertText("Fast ");
  await reader.getByText("Fast Blue 🐧 train", { exact: true }).waitFor();
  const [, [second, opposite]] = await authors(reader);
  assert.notEqual(first, second);
  assert.equal(opposite, 180);
  assert.deepEqual(await marks(), [["Fast ", second], ["Blue 🐧 train", first]]);
  await reader.waitForSelector('.remote-cursor[data-offset="5"]');
  await a.keyboard.press("ArrowRight");
  await reader.waitForSelector('.remote-cursor[data-offset="6"]');
  await a.keyboard.press("ArrowLeft");
  await a.keyboard.press("Enter");
  await reader.locator(content).nth(1).waitFor();
  assert.deepEqual(await marks(), [["Fast ", second], ["Blue 🐧 train", first]]);
  await a.keyboard.press("Backspace");
  await reader.locator(content).nth(1).waitFor({ state: "detached" });
  assert.deepEqual(await marks(), [["Fast ", second], ["Blue 🐧 train", first]]);
  await a.keyboard.press("Escape");
  await reader.locator(".remote-cursor").waitFor({ state: "detached" });
  await saved(a);
  await a.reload();
  await a.waitForSelector(content);
  await a.click("#add");
  await a.fill(editor, "Still here");
  await saved(a);
  await reader.getByText("Still here", { exact: true }).waitFor();
  assert.deepEqual(await authors(reader), [[first, 0], [second, 180]]);
  assert.deepEqual((await marks()).at(-1), ["Still here", second]);

  // At every step the next hue maximizes its minimum distance to the rest.
  const hues = await a.evaluate(async () => {
    const { hue } = await import("/outline/contributors.js");
    return Array.from({ length: 32 }, (_, i) => hue(i));
  });
  assert.deepEqual(hues.slice(0, 4), [0, 180, 90, 270]);
  for (let i = 1; i < hues.length; i++) {
    const circle = [...hues.slice(0, i).sort((a, b) => a - b), 360];
    const gap = Math.max(...circle.slice(1).map((h, j) => h - circle[j]));
    assert.equal(Math.min(...circle.map(h => Math.abs(h - hues[i]))), gap / 2);
  }
});

test("a lost connection clears presence and pending edits save after reconnect", options, async t => {
  const open = await fixture(t);
  const a = await open(url);
  await a.fill("#title", "Online");
  const b = await open((await links(a)).edit);
  await b.waitForSelector('#connection[data-state="online"]');
  await a.focus("#title");
  await b.waitForSelector("h1 .remote-cursor");
  await b.context().setOffline(true);
  await b.waitForSelector('#connection[data-state="offline"]');
  assert.equal(await b.locator(".remote-cursor").count(), 0);
  await b.fill("#title", "Back online");
  await b.waitForSelector('#status[data-state="unsaved"]');
  await b.context().setOffline(false);
  await b.waitForSelector('#connection[data-state="online"]');
  await saved(b);
  await a.waitForFunction(() => document.querySelector("#title").value === "Back online");
  await a.waitForSelector("h1 .remote-cursor");
});

test("authorship requires an intact signature scoped to this outline and these edits", options, async t => {
  const page = await (await fixture(t))(url);
  const result = await page.evaluate(async () => {
    const { LoroDoc } = await import("/outline/loro-1.21.3/loro.js");
    const { Contributors } = await import("/outline/contributors.js");
    const make = (doc, id) => {
      const contributors = new Contributors(doc, { access: { id }, editable: true, changed() {} });
      contributors.identify(null);
      return contributors;
    };
    const doc = new LoroDoc();
    const author = make(doc, "test-one");
    doc.getText("title").insert(0, "Original");
    doc.commit();
    author.contributed();
    author.renameGuest("Mina");
    const original = doc.export({ mode: "snapshot" });
    const check = (id, tamper) => {
      const copy = LoroDoc.fromSnapshot(original);
      if (tamper) {
        const proofs = copy.getMap("proofs");
        const [address, proof] = Object.entries(proofs.toJSON())[0];
        proof[4] = "invalid";
        proofs.set(address, proof);
        copy.commit();
      }
      return make(copy, id).people.has(author.id);
    };
    const update = author.signPresence({ session: "1", caret: null });
    const recipient = make(LoroDoc.fromSnapshot(original), "test-one");
    const names = recipient.doc.getMap("guestNames");
    const label = recipient.person(author.id).label;
    names.set(author.id, ["Changed", names.get(author.id)[1]]);
    recipient.refresh();
    return [check("test-one"), check("test-two"), check("test-one", true),
      recipient.verifyPresence(update)?.id === author.id, !!recipient.verifyPresence(update),
      label, recipient.person(author.id).label];
  });
  assert.deepEqual(result, [true, false, false, true, false, "Mina", "Contributor 1"]);
});

test("a silent cursor relay times out independently of healthy saves", options, async t => {
  const page = await (await fixture(t))(url);
  await saved(page);
  await page.clock.install();
  await page.routeWebSocket("**/outline/presence/*", ws => {
    const server = ws.connectToServer();
    // Simulate a TCP connection which neither closes nor delivers heartbeats.
    server.onMessage(data => {
      if (typeof data === "string" && !data.startsWith("{")) ws.send(data);
    });
  });
  await page.reload();
  await page.waitForSelector('#connection[data-state="online"]');
  await page.clock.fastForward(14500);
  await page.waitForSelector('#connection[data-state="limited"]');
  await page.fill("#title", "Still saving");
  await saved(page);
  await page.waitForSelector('#connection[data-state="online"]');
});

test("formatting and undo preserve another contributor's words", options, async t => {
  const open = await fixture(t);
  const a = await open(url);
  await a.click("#add");
  await a.fill(editor, "Original");
  const { edit, view } = await links(a);
  const reader = await open(view);
  const b = await open(edit);
  const original = await reader.getAttribute("#tree mark", "data-author");
  await b.click(content);
  await b.keyboard.press("Control+a");
  await b.keyboard.press("Control+b");
  await saved(b);
  await reader.waitForSelector("#tree strong mark");
  assert.equal(await reader.getAttribute("#tree strong mark", "data-author"), original);
  await b.keyboard.press("Escape");
  await b.click(content);
  await b.keyboard.press("Control+a");
  await b.keyboard.insertText("Replacement");
  await saved(b);
  await reader.getByText("Replacement", { exact: true }).waitFor();
  await b.keyboard.press("Control+z");
  await saved(b);
  await reader.waitForSelector("#tree strong mark");
  assert.equal(await reader.getAttribute("#tree strong mark", "data-author"), original);
});

test("history credits each edit to its author, including a deletion by another editor", options, async t => {
  const open = await fixture(t);
  const a = await open(url);
  await a.click("#add");
  await a.fill(editor, "Original");
  await a.click("#account");
  await a.fill("#name", "Mina");
  await a.click("#rename");
  const { edit, view } = await links(a);
  const b = await open(edit);
  const original = await b.getAttribute("#tree mark", "data-author");
  await b.click(".bullet");
  await b.click('[data-action="delete"]');
  await saved(b);

  const reader = await open(view);
  await reader.click("#history-button");
  const author = reader.locator("#change-author [data-author]");
  assert.equal(await reader.innerText("#change"), "Deleted branch");
  assert.equal(await author.innerText(), "Contributor 2");
  assert.notEqual(await author.getAttribute("data-author"), original);
  await reader.click("#earlier");
  assert.equal(await reader.innerText("#change"), "Edited node");
  assert.equal(await author.innerText(), "Mina");
  assert.equal(await author.getAttribute("data-author"), original);
  assert.match(await reader.getAttribute("#version", "aria-valuetext"), /Mina/);
  await reader.press("#version", "Home");
  assert.equal(await reader.innerText("#change"), "Blank outline");
  assert.ok(await reader.isHidden("#change-author"));
});
