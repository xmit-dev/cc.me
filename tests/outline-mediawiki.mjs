import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";

const url = process.env.OUTLINE_TEST_URL;

async function download(page, selector, title) {
  const [file] = await Promise.all([page.waitForEvent("download"), page.click(selector)]);
  assert.equal(file.suggestedFilename(), title + ".wiki");
  return readFile(await file.path(), "utf8");
}

test("MediaWiki exports the full tree and the selected historical version on a read-only link", {
  skip: !url, timeout: 60_000,
}, async t => {
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname));
  const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE || "playwright-core");
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 320, height: 720 } });
  page.setDefaultTimeout(7500);
  await page.goto(url);
  await page.fill("#title", "Earlier");
  await page.keyboard.press("Enter");
  await page.fill("#tree textarea", "**Plan** and *review*\n[Schedule](https://example.com/)");
  await page.keyboard.press("Enter");
  await page.fill("#tree textarea", "[x] Send ~~draft~~ notes");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Escape");
  await page.fill("#title", "Current");
  await page.waitForSelector('#status[data-state="saved"]');
  await page.click("#share");
  const link = await page.inputValue("#view-link");
  await page.goto(link + "&q=missing");
  await page.waitForSelector("#mode");
  await page.waitForSelector("#tree .branch[hidden]", { state: "attached" });
  await page.click('[popovertarget="options"]');
  const body = "\n\n* '''Plan''' and ''review''<br />[https://example.com/ Schedule]\n** ☑ Send <del>draft</del> notes\n";
  assert.equal(await download(page, "#download-wiki", "Current"), "== Current ==" + body);

  await page.click("#history-button");
  await page.click("#earlier");
  assert.equal(await page.innerText("#snapshot h3"), "Earlier");
  assert.equal(await download(page, "#download-version-wiki", "Earlier"), "== Earlier ==" + body);
  assert.ok(await page.locator("#history").evaluate(el => el.scrollWidth <= el.clientWidth));

  const wiki = await page.evaluate(async () => {
    const { mediaWiki } = await import("/outline/mediawiki.js");
    const notes = [
      "{{template}} [[Category:Example]] ~~~~ <ref>text</ref> [unsafe](javascript:alert(1))",
      "`</nowiki>`\n\n```js\na < b\n</pre>\n```",
      "4. Four\n5. Five", "- [ ] One\n- [x] Two",
      "| A | B |\n|---|---|\n| 1 | 2 |",
      "![Alt](https://example.com/image.jpg) [test](https://example.com/]{{target}})",
      ":wave: `:wave:` <https://example.com/:wave:>",
    ];
    return mediaWiki("{{Title}}", notes.map(text => ({ meta: { text }, children: [] })));
  });
  assert.doesNotMatch(wiki, /\{\{|\[\[|~~~~|<ref>|javascript:/i);
  assert.match(wiki, /<code><nowiki>&lt;\/nowiki&gt;<\/nowiki><\/code>/);
  assert.match(wiki, /<pre class="language-js">a &lt; b&#10;&lt;\/pre&gt;<\/pre>/);
  assert.match(wiki, /<ol start="4"><li>Four<\/li><li>Five<\/li><\/ol>/);
  assert.match(wiki, /<li>☐ One<\/li><li>☑ Two<\/li>/);
  assert.match(wiki, /<table class="wikitable"><tr><th>A<\/th>/);
  assert.match(wiki, /\[https:\/\/example\.com\/image\.jpg Alt\]/);
  assert.match(wiki, /%5d%7b%7btarget%7d%7d test\]/i);
  assert.ok(wiki.includes("👋 <code><nowiki>:wave:</nowiki></code> [https://example.com/:wave: https://example.com/:wave:]"));

  const exported = await page.evaluate(async () => {
    const { outlineMarkdown } = await import("/outline/markdown.js");
    const { mediaWiki } = await import("/outline/mediawiki.js");
    const node = (text, plain = false, ...children) => ({ meta: { text, plain }, children });
    const mixed = [
      node("Before"),
      node("## Heading", true),
      node("Intro **text**", true, node("Child", true, node("Nested", true))),
      node("Next", false, node("[x] Done", true)),
      node("- First\n- Second", true),
      node("- [ ] Explicit", true),
      node("[] Shorthand", true),
      node("#project", true),
      node("Last"),
    ];
    const list = [node("One\nTwo", false, node("[] Task", true)), node("End", "true")];
    return {
      markdown: outlineMarkdown(mixed), wiki: mediaWiki("Title", mixed),
      list: outlineMarkdown(list), bullets: mediaWiki("Title", list),
    };
  });
  assert.equal(exported.markdown, [
    "- Before", "## Heading", "Intro **text**", "- Child\n  - Nested\n- Next\n  - [x] Done",
    "- First\n- Second", "- [ ] Explicit", "[] Shorthand", "#project", "- Last",
  ].join("\n\n"));
  assert.equal(exported.wiki, [
    "== Title ==", "* Before", "<h2>Heading</h2>", "Intro '''text'''", "* Child\n** Nested\n* Next\n** ☑ Done",
    "<ul><li>First</li><li>Second</li></ul>", "<ul><li>☐ Explicit</li></ul>", "☐ Shorthand", "&#35;project", "* Last\n",
  ].join("\n\n"));
  assert.equal(exported.list, "- One\n  Two\n  - [ ] Task\n- End");
  assert.equal(exported.bullets, "== Title ==\n\n* One<br />Two\n** ☐ Task\n* End\n");
});
