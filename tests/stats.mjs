import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

test("every homepage chart shows the largest bucket and can inspect individual values", {
  skip: !process.env.CC_ME_TEST_URL,
}, async () => {
  const url = new URL("/", process.env.CC_ME_TEST_URL);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
  const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE || "playwright-core");
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
  try {
    const page = await browser.newPage();
    const rooms = ["active_rooms", "messages", "events"];
    const outlines = ["active_outlines", "new_outlines", "outline_updates"];
    const services = ["redirects", "inboxes", "inboxed_messages", "aliases", "forwarded", "secrets", "favicons", "fonts", "shots"];
    const metrics = [...rooms, ...outlines, ...services];
    const count = (metric, i, n) => {
      if (metric === "shots") return 0;
      if (i === 1) return (metrics.indexOf(metric) + 1) * n;
      return i === 0 ? 3 : 0;
    };
    const series = (keys, n) => Array.from({ length: n }, (_, i) =>
      Object.fromEntries(keys.map(key => [key, count(key, i, n)])));
    let roomRequests = 0;
    await page.route("**/rooms/activity", route => {
      roomRequests++;
      if (roomRequests === 1) return route.fulfill({ status: 503 });
      return route.fulfill({ json: { hours: series(rooms, 48), days: series(rooms, 30) } });
    });
    let outlineRequests = 0;
    await page.route("**/outline/activity", route => {
      outlineRequests++;
      if (outlineRequests === 1) return route.fulfill({ status: 503 });
      return route.fulfill({ json: { hours: series(outlines, 48), days: series(outlines, 30) } });
    });
    let serviceRequests = 0;
    await page.route("**/stats", route => {
      serviceRequests++;
      return route.fulfill({ json: { hourly: series(services, 48), daily: series(services, 30) } });
    });
    await page.goto(url.href);
    await page.locator("#stats summary").click();
    await page.locator("#h-redirects[tabindex]").waitFor();
    const retryOutlines = page.getByRole("button", { name: "Retry outline stats" });
    await retryOutlines.waitFor();
    await page.getByRole("button", { name: "Retry room stats" }).click();
    await page.locator("#h-active_rooms[tabindex]").waitFor();
    assert.equal(outlineRequests, 1);
    await retryOutlines.click();
    await page.locator("#h-active_outlines[tabindex]").waitFor();
    assert.equal(await page.locator(".charts canvas").count(), 30);
    for (const metric of metrics) {
      for (const [prefix, n] of [["h", 48], ["d", 30]]) {
        const chart = page.locator("#" + prefix + "-" + metric);
        const peak = ", peak " + count(metric, 1, n);
        assert.ok((await chart.getAttribute("aria-label")).endsWith(peak), prefix + "-" + metric);
        await chart.press("Home");
        assert.ok((await chart.getAttribute("aria-label")).endsWith(", " + count(metric, 0, n)));
        await chart.evaluate(canvas => canvas.blur());
        assert.ok((await chart.getAttribute("aria-label")).endsWith(peak));
      }
    }
    const events = page.locator("#d-events");
    await events.hover({ position: { x: 0, y: 8 } });
    assert.ok((await events.getAttribute("aria-label")).endsWith(", 3"));
    await page.locator("#stats summary").hover();
    assert.ok((await events.getAttribute("aria-label")).endsWith(", peak 90"));
    assert.equal(roomRequests, 2);
    assert.equal(outlineRequests, 2);
    assert.equal(serviceRequests, 1);
  } finally {
    await browser.close();
  }
});
