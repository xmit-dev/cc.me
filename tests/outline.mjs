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
    "![external](https://example.com/image.jpg)", "[fragment](#edit=bad)",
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
