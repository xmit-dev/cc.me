// Run against a local, broker-enabled Rooms instance. Uses Chromium's synthetic media device.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import test from "node:test";

async function videoFixture() {
  const url = new URL(process.env.ROOMS_VIDEO_TEST_URL);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname), "Use a local Rooms test gateway");
  url.hash = randomUUID();
  const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE || "playwright-core");
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE,
    args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
      "--autoplay-policy=no-user-gesture-required", "--disable-renderer-backgrounding",
      "--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows"],
  });
  return { url, browser };
}

test("one encrypted video upload serves multiple viewers and a wrong media key cannot decode it", {
  skip: !process.env.ROOMS_VIDEO_TEST_URL,
  timeout: 100_000,
}, async () => {
  const { url, browser } = await videoFixture();
  async function join(wrongKey = false) {
    const context = await browser.newContext({ permissions: ["microphone", "camera"] });
    await context.addInitScript(wrong => {
      const Native = RTCPeerConnection;
      window.testConnections = [];
      window.RTCPeerConnection = class extends Native {
        constructor(...args) { super(...args); window.testConnections.push(this); }
      };
      if (wrong) {
        const digest = crypto.subtle.digest.bind(crypto.subtle);
        crypto.subtle.digest = async (algorithm, input) => {
          const result = await digest(algorithm, input);
          if (new TextDecoder().decode(input).startsWith("cc.me rooms v1 video forwarding")) {
            new Uint8Array(result)[0] ^= 1;
          }
          return result;
        };
      }
    }, wrongKey);
    const page = await context.newPage();
    await page.goto(url.href);
    await page.locator("#join-voice").click();
    return page;
  }
  async function stats(type) {
    const rows = [];
    for (const pc of window.testConnections) {
      if (pc.connectionState !== "connected") continue;
      for (const row of (await pc.getStats()).values()) {
        if (row.type === type && row.kind === "video") rows.push(row);
      }
    }
    return rows;
  }
  try {
    const sender = await join();
    await sender.locator("#video-quality").selectOption("360");
    await sender.locator("#toggle-camera").click();
    const dimensions = page => page.locator("#camera-grid video").evaluate(v => [v.videoWidth, v.videoHeight]);
    await sender.waitForFunction(() => document.querySelector("#camera-grid video")?.videoWidth > 0);
    const preview = await dimensions(sender);
    assert.ok(preview[0] <= 640 && preview[1] <= 360);
    assert.ok(await sender.locator("#camera-grid video").evaluate(video =>
      window.testConnections.some(pc => pc.getReceivers().some(receiver =>
        receiver.track === video.srcObject.getVideoTracks()[0]))));
    for (let i = 0; i < 2; i++) {
      const viewer = await join();
      await viewer.waitForFunction(() => document.querySelector("#camera-grid video")?.videoWidth > 0);
      assert.deepEqual(await dimensions(viewer), preview);
    }
    const wrong = await join(true);
    // Wait for actual inbound encrypted RTP before checking that decoding failed.
    const deadline = Date.now() + 35_000;
    let incoming;
    do {
      incoming = await wrong.evaluate(stats, "inbound-rtp");
      if (incoming.some(r => r.packetsReceived > 30)) break;
      await new Promise(resolve => setTimeout(resolve, 150));
    } while (Date.now() < deadline);
    assert.ok(incoming.some(r => r.packetsReceived > 30));
    assert.ok(incoming.every(r => !r.framesDecoded));
    assert.equal(await wrong.locator("#video-stage video").evaluateAll(videos => videos.some(v => v.videoWidth > 0)), false);
    assert.equal((await sender.evaluate(stats, "outbound-rtp")).filter(r => r.framesEncoded > 0).length, 1);
  } finally {
    await browser.close();
  }
});

test("stopping a screen share and reconnecting signaling preserves the call", {
  skip: !process.env.ROOMS_VIDEO_TEST_URL,
  timeout: 100_000,
}, async () => {
  const { url, browser } = await videoFixture();
  try {
    const callers = [];
    for (let i = 0; i < 2; i++) {
      const context = await browser.newContext({ permissions: ["microphone", "camera"] });
      await context.addInitScript(() => {
        const Native = WebSocket;
        window.WebSocket = class extends Native {
          constructor(...args) {
            super(...args);
            if (new URL(this.url).pathname.startsWith("/rooms/ws/")) window.roomSocket = this;
          }
        };
        navigator.mediaDevices.getDisplayMedia = () => navigator.mediaDevices.getUserMedia({ video: true });
      });
      const page = await context.newPage();
      await page.goto(url.href);
      await page.locator("#join-voice").click();
      callers.push(page);
    }
    const [presenter, viewer] = callers;
    await presenter.locator("#mute-voice").click();
    await viewer.locator("#deafen-voice").click();
    await presenter.locator("#toggle-camera").click();
    await presenter.locator("#share-screen").click();
    await viewer.waitForFunction(() => document.querySelector("#stage-screen video")?.videoWidth > 0);
    await presenter.locator("#share-screen").click();
    await viewer.locator("#stage-screen video").waitFor({ state: "detached" });
    await Promise.all(callers.map(page => page.evaluate(() => {
      window.oldSocket = window.roomSocket;
      window.roomSocket.close();
    })));
    for (const page of callers) {
      await page.waitForFunction(() => window.roomSocket !== window.oldSocket &&
        window.roomSocket.readyState === WebSocket.OPEN && document.querySelector("#voice-audio audio"));
      assert.ok(await page.locator("#join-voice").isHidden());
    }
    await viewer.waitForFunction(() => document.querySelector("#camera-grid video")?.videoWidth > 0);
    assert.equal(await presenter.locator("#mute-voice").getAttribute("aria-pressed"), "true");
    assert.equal(await viewer.locator("#deafen-voice").getAttribute("aria-pressed"), "true");
  } finally {
    await browser.close();
  }
});

test("room dividers can move one pixel, reopen one pixel from an edge, and restore after reload", {
  skip: !process.env.ROOMS_VIDEO_TEST_URL,
}, async () => {
  const { url, browser } = await videoFixture();
  try {
    const page = await browser.newPage({ viewport: { width: 1250, height: 790 } });
    await page.goto(url.href);
    const divider = page.locator("#pane-divider");
    const chat = page.locator("#chat-panel");
    for (const [width, axis, forward] of [[1250, "width", "ArrowRight"], [640, "height", "ArrowDown"]]) {
      await page.setViewportSize({ width, height: 790 });
      await page.locator(axis === "width" ? "#pane-divider[aria-orientation=vertical]" : "#pane-divider[aria-orientation=horizontal]").waitFor();
      const size = async () => Math.round((await chat.boundingBox())[axis]);
      await divider.press("Home");
      await divider.press(forward);
      assert.equal(await size(), 1);
      await divider.press("Shift+" + forward);
      assert.equal(await size(), 11);
      const rect = await divider.boundingBox();
      const x = Math.round(rect.x + rect.width / 3), y = Math.round(rect.y + rect.height / 3);
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + (axis === "width" ? 126 : 0), y + (axis === "height" ? 126 : 0));
      await page.mouse.up();
      assert.equal(await size(), 137);
      await page.reload();
      await divider.waitFor();
      assert.equal(await size(), 137);
    }
  } finally {
    await browser.close();
  }
});

test("Call view fills the browser window and fullscreen can be toggled without leaving the call", {
  skip: !process.env.ROOMS_VIDEO_TEST_URL,
}, async () => {
  const { url, browser } = await videoFixture();
  try {
    const page = await browser.newPage({ permissions: ["microphone"] });
    await page.goto(url.href);
    await page.locator("#join-voice").click();
    await page.locator("#call-view").click();
    const dialog = page.locator("#call-dialog");
    assert.ok(await dialog.isVisible());
    assert.ok(await dialog.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return !document.fullscreenElement && rect.width === innerWidth && rect.height === innerHeight;
    }));
    await page.getByRole("button", { name: "Enter fullscreen" }).click();
    await page.waitForFunction(() => document.fullscreenElement?.id === "call-surface");
    await page.locator("#deafen-voice").click();
    await page.getByRole("button", { name: "Exit fullscreen" }).click();
    await page.waitForFunction(() => !document.fullscreenElement);
    assert.ok(await dialog.isVisible());
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await page.locator("#call #deafen-voice").getAttribute("aria-pressed"), "true");
    assert.ok(await page.locator("#join-voice").isHidden());
  } finally {
    await browser.close();
  }
});
