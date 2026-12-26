// Run against a local Outlines gateway with a Flower that nothing else depends on.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, before, describe, test } from "node:test";

const base = process.env.OUTLINES_TEST_URL;

describe("outlines in a browser", { skip: !base, concurrency: 4, timeout: 90_000 }, () => {
  let browser;
  before(async () => {
    assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(base).hostname), "Use a local gateway");
    const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE || "playwright-core");
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
  });
  after(() => browser?.close());

  async function open(url, options = {}, context) {
    context ??= await browser.newContext({ viewport: { width: 1000, height: 800 }, ...options });
    context.setDefaultTimeout(10_000);
    const page = await context.newPage();
    page.problems = [];
    page.on("pageerror", error => page.problems.push(error.stack));
    page.on("console", message => message.type() === "error" && !message.text().includes("ERR_INTERNET_DISCONNECTED") && page.problems.push(message.text()));
    await page.goto(new URL(url, base).href);
    await page.waitForSelector("#outline:not([hidden])");
    return page;
  }

  const fresh = options => open("/outlines?new", options);

  async function links(page) {
    await page.click("#share");
    const found = { read: await page.inputValue("#read-link"), edit: await page.inputValue("#edit-link") };
    await page.keyboard.press("Escape");
    return found;
  }

  // The outline as indented lines, showing source where someone is editing.
  const lines = page => page.evaluate(() => [...document.querySelectorAll("#items li.item")].map(item => {
    let depth = 0;
    for (let at = item.parentElement.closest("li.item"); at; at = at.parentElement.closest("li.item")) depth++;
    const box = item.querySelector(".box");
    const task = box.hidden ? "" : box.checked ? "[x] " : "[ ] ";
    return "  ".repeat(depth) + task + item.querySelector(".text").textContent.trim();
  }));

  async function shows(page, expected, message) {
    const until = Date.now() + 10_000;
    let actual;
    do {
      actual = await lines(page);
      if (JSON.stringify(actual) === JSON.stringify(expected)) return;
      await page.waitForTimeout(40);
    } while (Date.now() < until);
    assert.deepEqual(actual, expected, message);
  }

  const status = (page, state) => page.waitForSelector(`#status[data-state=${state}]`);

  async function type(page, ...keys) {
    for (const key of keys) {
      if (key.startsWith("<")) await page.keyboard.press(key.slice(1, -1));
      else await page.keyboard.type(key);
    }
  }

  const caret = page => page.evaluate(() => {
    const el = document.activeElement;
    const range = getSelection().getRangeAt(0).cloneRange();
    const length = range.toString().length;
    range.setStart(el, 0);
    return [el.textContent, range.toString().length - length, range.toString().length];
  });

  const calm = (...pages) => { for (const page of pages) assert.deepEqual(page.problems, []); };

  test("editing with the keyboard, and undoing every step", async () => {
    const page = await fresh();
    await type(page, "Plan", "<Enter>", "one", "<Enter>", "two", "<Enter>", "<Tab>", "three", "<Enter>", "<Enter>", "four");
    await shows(page, ["one", "two", "  three", "four"]);
    await type(page, "<Alt+ArrowUp>");
    await shows(page, ["one", "four", "two", "  three"]);
    await type(page, "<Tab>", "<Alt+ArrowDown>");
    await shows(page, ["one", "two", "  four", "  three"]);
    await type(page, "<Shift+Tab>");
    await shows(page, ["one", "two", "  three", "four"]);
    assert.deepEqual(await caret(page), ["four", 4, 4]);
    await type(page, "<ArrowLeft>", "<ArrowLeft>", "<Enter>");
    await shows(page, ["one", "two", "  three", "fo", "ur"]);
    assert.deepEqual(await caret(page), ["ur", 0, 0]);
    await type(page, "<Backspace>");
    await shows(page, ["one", "two", "  three", "four"]);
    assert.deepEqual(await caret(page), ["four", 2, 2]);
    await type(page, "<Home>", "<Enter>");
    await shows(page, ["one", "two", "  three", "", "four"]);
    await type(page, "<ArrowUp>", "<Delete>");
    await shows(page, ["one", "two", "  three", "four"]);
    await type(page, "[x] ");
    await shows(page, ["one", "two", "  three", "[x] four"]);
    await type(page, "<Control+Enter>", "<End>", "<Enter>", "[ ] five");
    await shows(page, ["one", "two", "  three", "four", "[ ] five"]);
    await type(page, "<Control+Shift+Backspace>");
    await shows(page, ["one", "two", "  three", "four"]);
    for (let i = 0; i < 60 && await page.isEnabled("#undo"); i++) await type(page, "<Control+z>");
    await shows(page, [""]);
    assert.equal(await page.textContent("#head"), "");
    for (let i = 0; i < 60 && await page.isEnabled("#redo"); i++) await type(page, "<Control+Shift+z>");
    await shows(page, ["one", "two", "  three", "four"]);
    assert.equal(await page.textContent("#head"), "Plan");
    await status(page, "saved");
    calm(page);
  });

  test("an editor and a reader follow each other's outline live", async () => {
    const first = await fresh();
    await type(first, "Shared", "<Enter>", "alpha", "<Enter>", "beta");
    const { read, edit } = await links(first);
    const second = await open(edit);
    const reader = await open(read);
    for (const page of [second, reader]) await shows(page, ["alpha", "beta"]);
    assert.equal(await reader.textContent("#head"), "Shared");

    // Both write in the same item. Each caret stays beside its own words.
    await first.click("text=beta");
    await type(first, "<Home>");
    await second.click("text=beta");
    await type(second, "<End>");
    await Promise.all([first.keyboard.type("start ", { delay: 25 }), second.keyboard.type(" finish", { delay: 25 })]);
    for (const page of [first, second, reader]) await shows(page, ["alpha", "start beta finish"]);
    assert.deepEqual(await caret(first), ["start beta finish", 6, 6]);
    assert.deepEqual(await caret(second), ["start beta finish", 17, 17]);
    // Undo only takes back a person's own changes, in smaller steps while others write.
    for (let i = 0; i < 9 && (await lines(second))[1].includes("beta "); i++) await type(second, "<Control+z>");
    for (const page of [first, reader]) await shows(page, ["alpha", "start beta"]);

    // Someone moves the item another person is typing in.
    await type(first, "<Alt+ArrowUp>");
    await shows(second, ["start beta", "alpha"]);
    await type(second, "!");
    for (const page of [first, reader]) await shows(page, ["start beta!", "alpha"]);

    assert.equal(await reader.textContent("#status-text"), "Read-only");
    assert.equal(await reader.isVisible("#edit-card"), false);
    assert.equal(await reader.isVisible("#add"), false);
    await reader.click("text=alpha");
    await type(reader, "<Tab>", "nope", "<Enter>", "<Backspace>");
    assert.equal(await reader.locator("[contenteditable]").count(), 0);
    await shows(reader, ["start beta!", "alpha"]);
    await reader.click("#share");
    assert.equal(await reader.inputValue("#edit-link"), "");
    assert.equal(await reader.inputValue("#read-link"), read);
    calm(first, second, reader);
  });

  test("the server and network only see ciphertext, and a read-only link cannot write", async () => {
    const context = await browser.newContext();
    const frames = [];
    const urls = [];
    context.on("page", page => {
      page.on("request", request => urls.push(request.url()));
      page.on("websocket", socket => {
        urls.push(socket.url());
        for (const event of ["framesent", "framereceived"]) socket.on(event, ({ payload }) => frames.push(String(payload)));
      });
    });
    const page = await open("/outlines?new", {}, context);
    await type(page, "Zanzibar", "<Enter>", "xylophone");
    await status(page, "saved");
    const { read, edit } = await links(page);
    const [readKey, editKey] = [read, edit].map(link => link.split("=")[1]);
    assert.ok(frames.some(frame => frame.includes('"push"')));
    for (const secret of ["Zanzibar", "xylophone", readKey, editKey]) {
      for (const seen of [...frames, ...urls]) {
        assert.ok(!seen.replace(/#.*/, "").includes(secret), `${secret} left the browser`);
        for (const [data] of seen.matchAll(/[\w-]{60,}/g)) assert.ok(!Buffer.from(data, "base64url").includes(secret));
      }
    }

    // A reader who bypasses the interface has no editing token.
    const reader = await open(read);
    const id = urls.find(url => url.includes("/ws/")).match(/ws\/([\w-]+)/)[1];
    const outcome = await reader.evaluate(id => new Promise(resolve => {
      const socket = new WebSocket(`/outlines/ws/${id}?after=0`);
      socket.onmessage = ({ data }) => {
        const message = JSON.parse(data);
        if ("ready" in message) socket.send(JSON.stringify({ type: "push", request: crypto.randomUUID(), token: "A".repeat(43), data: "A".repeat(600) }));
        if (message.reply) resolve(message.outcome);
      };
      socket.onclose = () => resolve("closed");
    }), id);
    assert.equal(outcome, "Denied");
    calm(page, reader);
  });

  test("edits made offline survive closing the tab and merge later", async () => {
    const context = await browser.newContext();
    const page = await open("/outlines?new", {}, context);
    await type(page, "Offline", "<Enter>", "online");
    await status(page, "saved");
    const { edit } = await links(page);
    const other = await open(edit);
    await page.click("text=online");
    // Playwright's offline mode keeps open sockets, so cut this one as well.
    await context.setOffline(true);
    await page.evaluate(() => {
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function () { WebSocket.prototype.send = send; this.close(); };
    });
    await type(page, "<End>", "<Enter>", "from the plane");
    await status(page, "offline");
    await other.click("text=online");
    await type(other, "<Home>", "still ");
    await page.waitForTimeout(500);
    await page.close();
    await shows(other, ["still online"]);
    await context.setOffline(false);
    const back = await open(edit, {}, context);
    for (const at of [back, other]) await shows(at, ["still online", "from the plane"]);
    await status(back, "saved");
    await back.waitForFunction(() => !Object.keys(localStorage).some(name => name.startsWith("cc.me outline unsaved")));
    calm(back, other);
  });

  test("closing the tab right after typing keeps the last words", async () => {
    const context = await browser.newContext();
    const page = await open("/outlines?new", {}, context);
    const { edit } = await links(page);
    await page.click("#items .text");
    await type(page, "some words and the very last ones");
    await page.waitForTimeout(30);
    await page.close();
    const back = await open(edit, {}, context);
    await shows(back, ["some words and the very last ones"]);
    calm(back);
  });

  test("a long history folds into a snapshot that opens intact", async () => {
    const page = await fresh();
    const frames = [];
    const { edit } = await links(page);
    await page.click("#items .text");
    await page.evaluate(async () => {
      const { OutlineSync } = await import("/outlines/sync.js");
      const flush = OutlineSync.prototype.changed;
      OutlineSync.prototype.changed = function () { this.foldAfter = 20; flush.call(this); };
    });
    for (let i = 0; i < 30; i++) {
      await type(page, `item ${i}`, "<Enter>");
      await status(page, "saved");
    }
    const expected = [...Array.from({ length: 30 }, (_, i) => `item ${i}`), ""];
    await page.waitForTimeout(500);
    const context = await browser.newContext();
    context.on("page", opened => opened.on("websocket", socket => socket.on("framereceived", ({ payload }) => frames.push(JSON.parse(payload)))));
    const later = await open(edit, {}, context);
    await shows(later, expected);
    assert.ok(frames[0].snapshot, "opens from a snapshot");
    assert.ok(frames.filter(frame => frame.changes).flatMap(frame => frame.changes).length < 25);
    await later.click("text=item 29");
    await type(later, "<End>", " after");
    expected[29] += " after";
    await shows(page, expected);
    calm(page, later);
  });

  test("Markdown renders, cannot run scripts, and opens for editing where clicked", async () => {
    const page = await fresh();
    await type(page, "Markdown", "<Enter>");
    await page.evaluate(() => {
      const data = new DataTransfer();
      data.setData("text/plain", [
        "- # Heading", "- some **bold** and `code`", "- | a | b |", "  |---|--:|", "  | 1 | 2 |",
        "- [ ] task", "  - [x] ~~done~~", "- ```js", "  - not a list", "  ```",
        "- <img src=x onerror=alert(1)><script>window.hacked = true</script>[x](javascript:alert(1))",
        "- ![pixel](https://tracker.example/p.png)",
      ].join("\n"));
      document.activeElement.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    });
    await page.evaluate(() => document.activeElement.blur());
    const html = selector => page.locator(selector).count();
    assert.equal(await html(".text h1"), 1);
    assert.equal(await html(".text strong"), 1);
    assert.equal(await html(".text table td"), 2);
    assert.equal(await html(".text pre code"), 1);
    assert.equal(await html(".box:not([hidden])"), 2);
    assert.equal(await html(".text :is(script, img, [onerror], [href^=javascript])"), 0);
    assert.equal(await page.evaluate(() => window.hacked), undefined);
    assert.equal(await html('.text a[href="https://tracker.example/p.png"]'), 1);
    // Clicking after "bo" in bold text places the caret inside its source.
    const at = await page.evaluate(() => {
      const range = document.createRange();
      range.setStart(document.querySelector(".text strong").firstChild, 2);
      const box = range.getBoundingClientRect();
      return [box.left, box.top + box.height / 2];
    });
    await page.mouse.click(...at);
    assert.deepEqual(await caret(page), ["some **bold** and `code`", 9, 9]);
    await page.locator(".box:not([hidden])").first().click();
    await page.waitForFunction(() => document.querySelector(".box:not([hidden])").checked);
    assert.deepEqual(await caret(page), ["some **bold** and `code`", 9, 9], "checking a box keeps the caret");
    calm(page);
  });

  test("selecting, moving, copying, zooming, collapsing and searching items", async () => {
    const page = await fresh({ permissions: ["clipboard-read", "clipboard-write"] });
    await type(page, "Tree", "<Enter>", "a", "<Enter>", "<Tab>", "b", "<Enter>", "c", "<Enter>", "<Shift+Tab>", "d", "<Enter>", "e");
    await type(page, "<Escape>", "<Shift+ArrowUp>");
    assert.equal(await page.locator(".row.selected").count(), 2);
    await type(page, "<Tab>");
    await shows(page, ["a", "  b", "  c", "  d", "  e"]);
    await type(page, "<Alt+ArrowUp>");
    await shows(page, ["a", "  b", "  d", "  e", "  c"]);
    await type(page, "<Control+c>");
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "- d\n- e\n");
    await type(page, "<Control+x>");
    await shows(page, ["a", "  b", "  c"]);
    await type(page, "<Control+v>");
    await shows(page, ["a", "  b", "  c", "  d", "  e"]);
    await type(page, "<Control+z>", "<Control+z>");
    await shows(page, ["a", "  b", "  d", "  e", "  c"]);

    // Drag c out to the top level, after a.
    const from = await page.locator("li.item .bullet").nth(4).boundingBox();
    await page.mouse.move(from.x + 13, from.y + 13);
    await page.mouse.down();
    await page.mouse.move(from.x + 5, from.y + 30, { steps: 5 });
    await page.mouse.move(from.x - 20, from.y + 40, { steps: 5 });
    await page.mouse.up();
    await shows(page, ["a", "  b", "  d", "  e", "c"]);

    await page.locator("li.item .row").first().hover();
    await page.locator(".toggle").first().click();
    await shows(page, ["a", "c"]);
    await page.fill("#search", "d");
    await shows(page, ["a", "  d"]);
    await type(page, "<Escape>");
    await shows(page, ["a", "c"]);
    await page.locator("li.item .bullet").first().click();
    await shows(page, ["b", "d", "e"]);
    assert.equal(await page.textContent("#head"), "a");
    assert.match(page.url(), /&item=/);
    await page.reload();
    await shows(page, ["b", "d", "e"]);
    await page.click("#add");
    await type(page, "f");
    await page.goBack();
    await shows(page, ["a", "c"]);
    assert.equal(await page.textContent("#head"), "Tree");
    calm(page);
  });
});
