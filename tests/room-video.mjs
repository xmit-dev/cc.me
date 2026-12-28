// Run against a local, broker-enabled Rooms instance. Uses Chromium's synthetic media device.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import test from "node:test";

function launchBrowser() {
  const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE || "playwright-core");
  return chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE,
    args: ["--use-fake-device-for-media-stream=device-count=3", "--use-fake-ui-for-media-stream",
      "--autoplay-policy=no-user-gesture-required", "--disable-renderer-backgrounding",
      "--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows",
      "--host-resolver-rules=MAP turn.xmit.dev ~NOTFOUND"],
  });
}

async function videoFixture() {
  const url = new URL(process.env.ROOMS_VIDEO_TEST_URL);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname), "Use a local Rooms test gateway");
  url.hash = randomUUID();
  return { url, browser: await launchBrowser() };
}

function trackConnections() {
  const Native = RTCPeerConnection;
  window.testConnections = [];
  window.RTCPeerConnection = class extends Native {
    constructor(...args) { super(...args); window.testConnections.push(this); }
  };
}

test("one encrypted video upload serves multiple viewers and a wrong media key cannot decode it", {
  skip: !process.env.ROOMS_VIDEO_TEST_URL,
  timeout: 100_000,
}, async () => {
  const { url, browser } = await videoFixture();
  const relayJoins = new Map();
  async function join(wrongKey = false) {
    const context = await browser.newContext({ permissions: ["microphone", "camera"] });
    await context.addInitScript(trackConnections);
    await context.addInitScript(wrong => {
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
    const joins = { tickets: 0, sockets: 0 };
    relayJoins.set(page, joins);
    page.on("websocket", socket => {
      const path = new URL(socket.url()).pathname;
      if (path === "/rtc" || path.startsWith("/rtc/")) joins.sockets++;
      if (path.startsWith("/rooms/ws/")) socket.on("framesent", ({ payload }) => {
        if (typeof payload === "string" && JSON.parse(payload).type === "video_ticket") joins.tickets++;
      });
    });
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
    await sender.getByRole("button", { name: "Camera and resolution" }).click();
    assert.ok(await sender.getByRole("radio", { name: "360p", exact: true }).isChecked());
    await sender.keyboard.press("Escape");
    await sender.locator("#toggle-camera").click();
    const dimensions = page => page.locator("#camera-grid video").evaluate(v => [v.videoWidth, v.videoHeight]);
    await sender.waitForFunction(() => document.querySelector("#camera-grid video")?.videoWidth > 0);
    const preview = await dimensions(sender);
    assert.ok(preview[0] <= 640 && preview[1] <= 360);
    for (let i = 0; i < 2; i++) {
      const viewer = await join();
      await viewer.waitForFunction(() => document.querySelector("#camera-grid video")?.videoWidth > 0);
      const [width, height] = await dimensions(viewer);
      assert.ok(width <= 640 && height <= 360);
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
    // The local preview needs no additional encoder.
    assert.equal((await sender.evaluate(stats, "outbound-rtp")).filter(r => r.framesEncoded > 0).length, 1);
    assert.deepEqual(relayJoins.get(sender), { tickets: 1, sockets: 1 });
  } finally {
    await browser.close();
  }
});

test("simultaneous callers exchange audio and encrypted 360p video without reconnecting", {
  skip: !process.env.ROOMS_VIDEO_TEST_URL || !process.env.ROOMS_VIDEO_TEST_PARTICIPANTS,
  timeout: 150_000,
}, async t => {
  const count = Number(process.env.ROOMS_VIDEO_TEST_PARTICIPANTS);
  assert.ok(Number.isSafeInteger(count) && count >= 2, "Use at least two participants");
  const { url, browser } = await videoFixture();
  t.after(() => browser.close());
  // One Chromium process only opened 16 simultaneous fake microphones in local runs.
  const browsers = [browser];
  while (browsers.length * 10 < count) {
    const next = await launchBrowser();
    t.after(() => next.close());
    browsers.push(next);
  }
  const pages = await Promise.all(Array.from({ length: count }, (_, i) =>
    browsers[i % browsers.length].newPage({ permissions: ["microphone", "camera"] })));
  const sockets = { room: 0, relay: 0 };
  const each = fn => Promise.all(pages.map(fn));
  await each(async page => {
    await page.addInitScript(trackConnections);
    page.on("websocket", socket => {
      const path = new URL(socket.url()).pathname;
      if (path.startsWith("/rooms/ws/")) sockets.room++;
      if (path === "/rtc" || path.startsWith("/rtc/")) sockets.relay++;
    });
    await page.goto(url.href);
    await page.locator("#join-voice").click();
    await page.locator('#mute-voice[aria-pressed="false"]').waitFor();
    await page.locator("#toggle-camera").click();
  });
  await each(page => page.waitForFunction(count => {
    const cameras = document.querySelectorAll("#camera-grid video");
    return document.getElementById("room-status").textContent === count + " online · " + count + " in call" &&
      cameras.length === count && [...cameras].every(v => v.videoWidth > 0 && v.videoWidth <= 640 && v.videoHeight <= 360);
  }, count, { timeout: 60_000 }));

  // A roster and attached media elements alone don't prove that RTP is flowing.
  const sample = () => each(page => page.evaluate(async () => {
    const audio = {}, video = {}, uploads = {};
    for (const [index, pc] of window.testConnections.entries()) {
      if (pc.connectionState !== "connected") continue;
      for (const row of (await pc.getStats()).values()) {
        const key = index + "/" + row.id;
        if (row.type === "inbound-rtp") {
          if (row.kind === "video") video[key] = row.framesDecoded;
          if (row.kind === "audio") audio[key] = row.packetsReceived;
        } else if (row.type === "outbound-rtp" && row.kind === "video") {
          uploads[key] = row.framesEncoded;
        }
      }
    }
    return { audio, video, uploads };
  }));
  const before = await sample();
  await new Promise(resolve => setTimeout(resolve, 20_000));
  const after = await sample();
  for (const [i, caller] of after.entries()) {
    for (const [kind, expected] of [["audio", count - 1], ["video", count - 1], ["uploads", 1]]) {
      const streams = Object.entries(caller[kind]);
      assert.equal(streams.length, expected, `caller ${i} ${kind} stream count`);
      for (const [id, value] of streams) {
        assert.ok(value > before[i][kind][id], `caller ${i} ${kind} stream ${id} stalled or changed`);
      }
    }
  }
  assert.deepEqual(sockets, { room: count, relay: count });
});

test("the room and call view show the captured camera directly, even with incoming video paused", {
  skip: !process.env.ROOMS_VIDEO_TEST_URL, timeout: 45_000,
}, async () => {
  const { url, browser } = await videoFixture();
  try {
    const page = await browser.newPage({ permissions: ["microphone", "camera"] });
    await page.goto(url.href);
    await page.locator("#join-voice").click();
    await page.locator("#hide-video").click();
    await page.evaluate(() => {
      const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = async constraints => {
        const stream = await capture(constraints);
        if (constraints.video) window.camera = stream;
        return stream;
      };
    });
    await page.locator("#toggle-camera").click();
    const playing = selector => page.waitForFunction(selector => {
      const video = document.querySelector(selector);
      return video?.srcObject === window.camera && video?.videoWidth > 0 &&
        video.getVideoPlaybackQuality().totalVideoFrames > 12;
    }, selector);
    await playing("#camera-grid video");
    await page.locator("#call-view").click();
    await playing("#call-grid video");
    await page.locator("#toggle-camera").click();
    await page.locator("#camera-grid video").waitFor({ state: "detached" });
    await page.locator("#call-grid video").waitFor({ state: "hidden" });
    assert.equal(await page.evaluate(() => window.camera.getVideoTracks()[0].readyState), "ended");
  } finally {
    await browser.close();
  }
});

test("switching call devices keeps mute, deafen, camera quality and the active call", {
  skip: !process.env.ROOMS_VIDEO_TEST_URL, timeout: 90_000,
}, async () => {
  const { url, browser } = await videoFixture();
  try {
    const page = await browser.newPage({ permissions: ["microphone", "camera"] });
    await page.addInitScript(() => {
      const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      window.inputs = { audio: [], video: [] };
      const Peer = RTCPeerConnection;
      window.connections = [];
      window.RTCPeerConnection = class extends Peer {
        constructor(...args) { super(...args); window.connections.push(this); }
      };
      navigator.mediaDevices.getUserMedia = async constraints => {
        if (window.rejectMic && constraints.audio?.deviceId?.exact) throw new DOMException("Busy", "NotReadableError");
        const stream = await capture(constraints);
        for (const track of stream.getTracks()) window.inputs[track.kind].push(track);
        return stream;
      };
    });
    await page.goto(url.href);
    await page.locator("#join-voice").click();
    const peer = await browser.newPage({ permissions: ["microphone", "camera"] });
    await peer.goto(url.href);
    await peer.locator("#join-voice").click();
    await page.locator("#voice-audio audio").waitFor({ state: "attached" });
    const menu = kind => page.locator("#" + kind + "-menu");
    const open = async kind => {
      await page.locator("#" + kind + "-picker").click();
      await menu(kind).waitFor();
    };
    await page.locator("#mute-voice").click();
    await open("audioinput");
    const mic = menu("audioinput").getByRole("radio", { name: "Fake Audio Input 2", exact: true });
    const micId = await mic.getAttribute("value");
    const switchedMic = (index, echoCancellation) => page.waitForFunction(({ index, id, echoCancellation }) => {
      const old = window.inputs.audio[index - 1], next = window.inputs.audio[index];
      return old.readyState === "ended" && next?.getSettings().deviceId === id && !next.enabled &&
        next.getSettings().echoCancellation === echoCancellation &&
        window.connections.some(pc => pc.getSenders().some(sender => sender.track === next));
    }, { index, id: micId, echoCancellation });
    await mic.check();
    await switchedMic(1, true);
    const echo = menu("audioinput").getByRole("checkbox", { name: "Echo cancellation" });
    assert.ok(await echo.isChecked());
    assert.deepEqual(await page.evaluate(() => window.inputs.audio.map(track => track.getConstraints().echoCancellation)), [true, true]);
    await echo.uncheck();
    await switchedMic(2, false);
    await page.evaluate(() => { window.rejectMic = true; });
    await echo.click();
    await page.locator("#media-error").filter({ hasText: /Could not change echo cancellation/ }).waitFor();
    assert.equal(await echo.isChecked(), false);
    await menu("audioinput").getByRole("radio", { name: "Fake Audio Input 1", exact: true }).click();
    await page.locator("#media-error").filter({ hasText: /Could not switch microphone/ }).waitFor();
    assert.ok(await mic.isChecked());
    assert.ok(await page.evaluate(() => window.inputs.audio.at(-1).readyState === "live"));
    await page.evaluate(() => { window.rejectMic = false; });
    await page.keyboard.press("Escape");
    await open("videoinput");
    // Chromium's second fake camera can produce frames that WebRTC cannot encode.
    await menu("videoinput").getByRole("radio", { name: "fake_device_2", exact: true }).check();
    await menu("videoinput").getByRole("radio", { name: "360p", exact: true }).check();
    assert.equal(await page.evaluate(() => window.inputs.video.length), 0);
    await page.keyboard.press("Escape");
    await page.locator("#toggle-camera").click();
    await peer.waitForFunction(() => document.querySelector("#camera-grid video")?.videoWidth > 0);
    await open("videoinput");
    const camera = menu("videoinput").getByRole("radio", { name: "fake_device_0", exact: true });
    const cameraId = await camera.getAttribute("value");
    await camera.check();
    await page.waitForFunction(id => {
      const [old, next] = window.inputs.video;
      return old.readyState === "ended" && next?.getSettings().deviceId === id && next.getSettings().height <= 360;
    }, cameraId);
    for (const participant of [page, peer]) {
      // The replacement camera must reach both the local preview and the remote decoder.
      await participant.waitForFunction(() => {
        const video = document.querySelector("#camera-grid video");
        if (!video?.videoWidth) return false;
        const frames = video.getVideoPlaybackQuality().totalVideoFrames;
        if (window.sample?.stream !== video.srcObject) window.sample = { stream: video.srcObject, frames };
        return frames > window.sample.frames + 12;
      });
    }
    await page.keyboard.press("Escape");
    await page.locator("#call-view").click();
    await page.locator("#deafen-voice").click();
    await open("audiooutput");
    const speaker = menu("audiooutput").getByRole("radio", { name: "Fake Audio Output 2", exact: true });
    const sink = await speaker.getAttribute("value");
    await speaker.check();
    await page.waitForFunction(id => document.querySelector("#voice-audio audio").sinkId === id, sink);
    await page.keyboard.press("Escape");
    assert.ok(await page.locator("#call-dialog").isVisible());
    const third = await browser.newPage({ permissions: ["microphone"] });
    await third.goto(url.href);
    await third.locator("#join-voice").click();
    await page.waitForFunction(id => {
      const audio = [...document.querySelectorAll("#voice-audio audio")];
      return audio.length === 2 && audio.every(el => el.sinkId === id && el.muted);
    }, sink);
    await page.locator("#deafen-voice").click();
    assert.ok(await page.locator("#voice-audio audio").evaluateAll(els => els.every(el => !el.muted)));
    await page.locator("#close-call-view").click();
    await page.locator("#leave-voice").click();
    await page.reload();
    await page.locator("#join-voice").click();
    await page.waitForFunction(id => {
      const [mic] = window.inputs.audio;
      return mic?.readyState === "live" && mic.getSettings().deviceId === id && mic.getSettings().echoCancellation === false;
    }, micId);
    await open("audioinput");
    assert.equal(await echo.isChecked(), false);
    await echo.check();
    await page.waitForFunction(() => window.inputs.audio[1]?.getSettings().echoCancellation === true);
    assert.ok(await page.locator("#deafen-voice").isVisible());
  } finally {
    await browser.close();
  }
});

test("reloading rejoins the current call with its media settings until the user leaves", {
  skip: !process.env.ROOMS_VIDEO_TEST_URL, timeout: 90_000,
}, async () => {
  const { url, browser } = await videoFixture();
  try {
    const caller = await browser.newPage({ permissions: ["microphone", "camera"] });
    await caller.addInitScript(() => {
      window.requests = { audio: 0, video: 0, display: 0 };
      const get = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = constraints => {
        window.requests[constraints.video ? "video" : "audio"]++;
        return get(constraints);
      };
      navigator.mediaDevices.getDisplayMedia = () => { window.requests.display++; return get({ video: true }); };
    });
    const peer = await browser.newPage({ permissions: ["microphone"] });
    for (const page of [caller, peer]) {
      await page.goto(url.href);
      await page.locator("#join-voice").click();
    }
    const bothInCall = () => peer.waitForFunction(() => document.getElementById("room-status").textContent === "2 online · 2 in call");
    await bothInCall();
    await caller.reload();
    await caller.locator('#mute-voice[aria-pressed="false"]').waitFor();
    await bothInCall();
    assert.equal(await caller.evaluate(() => window.requests.audio), 1);
    await caller.locator("#mute-voice").click();
    await caller.locator("#deafen-voice").click();
    await caller.locator("#hide-video").click();
    await caller.locator("#videoinput-picker").click();
    await caller.getByRole("radio", { name: "720p", exact: true }).check();
    await caller.keyboard.press("Escape");
    await caller.locator("#toggle-camera").click();
    await caller.locator("#share-screen").click();
    await peer.waitForFunction(() => document.querySelector("#stage-screen video")?.videoWidth > 0);
    await caller.reload();
    await caller.locator('#toggle-camera[aria-pressed="true"]').waitFor();
    assert.equal(await caller.locator("#video-quality input:checked").inputValue(), "720");
    await bothInCall();
    await peer.waitForFunction(() => !document.querySelector("#stage-screen video") && document.querySelector("#camera-grid video")?.videoWidth > 0);
    for (const id of ["mute-voice", "deafen-voice", "hide-video"])
      assert.equal(await caller.locator("#" + id).getAttribute("aria-pressed"), "true");
    assert.deepEqual(await caller.evaluate(() => window.requests), { audio: 0, video: 1, display: 0 });
    await caller.locator("#leave-voice").click();
    await caller.reload();
    await caller.waitForFunction(() => document.getElementById("room-status").textContent === "2 online · 1 in call");
    assert.ok(await caller.locator("#join-voice").isVisible());
    assert.deepEqual(await caller.evaluate(() => window.requests), { audio: 0, video: 0, display: 0 });
    await caller.locator("#join-voice").click();
    await caller.evaluate(hash => { location.hash = hash; }, randomUUID());
    await caller.waitForFunction(() => document.getElementById("room-status").textContent === "1 online");
    await caller.reload();
    await caller.waitForFunction(() => document.getElementById("room-status").textContent === "1 online");
    assert.ok(await caller.locator("#join-voice").isVisible());
    assert.deepEqual(await caller.evaluate(() => window.requests), { audio: 0, video: 0, display: 0 });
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
    const expectPresence = text => Promise.all(callers.map(page =>
      page.waitForFunction(expected => document.getElementById("room-status").textContent === expected, text)));
    await expectPresence("2 online · 2 in call");
    await viewer.locator("#leave-voice").click();
    await expectPresence("2 online · 1 in call");
    await presenter.locator("#leave-voice").click();
    await expectPresence("2 online");
  } finally {
    await browser.close();
  }
});

for (const relay of [true, false]) test("display and computer audio can be shared independently over " + (relay ? "the encrypted relay" : "direct WebRTC"), {
  skip: !process.env.ROOMS_VIDEO_TEST_URL, timeout: 90_000,
}, async () => {
  const { url, browser } = await videoFixture();
  try {
    const presenter = await browser.newPage({ permissions: ["microphone", "camera"] });
    const viewer = await browser.newPage({ permissions: ["microphone"] });
    await presenter.addInitScript(() => {
      navigator.mediaDevices.getDisplayMedia = async options => {
        window.captureOptions = options;
        if (window.cancelPicker) throw new DOMException("Cancelled", "NotAllowedError");
        const stream = await navigator.mediaDevices.getUserMedia({ video: true });
        if (options.audio && !window.omitAudio) {
          const ctx = window.toneContext ||= new AudioContext();
          await ctx.resume();
          if (!window.tone) {
            window.tone = ctx.createOscillator();
            window.tone.frequency.value = 1100;
            window.tone.start();
          }
          const dest = ctx.createMediaStreamDestination();
          window.tone.connect(dest);
          stream.addTrack(dest.stream.getAudioTracks()[0]);
        }
        window.capture = stream;
        return stream;
      };
    });
    for (const page of [presenter, viewer]) {
      if (!relay) await page.routeWebSocket(/\/rooms\/ws\//, ws => {
        const server = ws.connectToServer();
        server.onMessage(data => {
          const message = JSON.parse(data);
          if ("videoBroker" in message) message.videoBroker = false;
          ws.send(JSON.stringify(message));
        });
      });
      await page.goto(url.href);
      await page.locator("#join-voice").click();
      await page.waitForFunction(() => document.getElementById("mute-voice").getAttribute("aria-pressed") === "false");
    }
    await presenter.locator("#mute-voice").click();
    await viewer.locator("#voice-audio audio").waitFor({ state: "attached" });
    const shareAudioOnly = async () => {
      await presenter.locator("#audioinput-picker").click();
      await presenter.getByRole("button", { name: "Share computer audio only…", exact: true }).click();
    };
    const screen = viewer.locator("#stage-screen video");
    const audioCount = count => viewer.waitForFunction(n => document.querySelectorAll("#voice-audio audio").length === n, count);
    const toneReceived = async () => {
      await audioCount(2);
      await viewer.waitForFunction(async () => {
        const ctx = window.meterContext ||= new AudioContext();
        await ctx.resume();
        const meters = window.meters ||= new WeakMap();
        return [...document.querySelectorAll("#voice-audio audio")].some(player => {
          const stream = player.srcObject;
          if (!stream) return false;
          if (!meters.has(stream)) {
            const analyser = ctx.createAnalyser();
            ctx.createMediaStreamSource(stream).connect(analyser);
            meters.set(stream, analyser);
          }
          const meter = meters.get(stream);
          const bins = new Uint8Array(meter.frequencyBinCount);
          meter.getByteFrequencyData(bins);
          return bins[Math.round(1100 * meter.fftSize / ctx.sampleRate)] > 150;
        });
      });
    };
    await shareAudioOnly();
    await toneReceived();
    assert.ok(await presenter.evaluate(() => window.capture.getVideoTracks()[0].readyState === "ended"));
    assert.equal(await screen.count(), 0);
    await viewer.locator("#hide-video").click();
    await viewer.locator("#deafen-voice").click();
    assert.ok(await viewer.locator("#voice-audio audio").evaluateAll(els => els.every(el => el.muted)));
    await viewer.locator("#deafen-voice").click();
    assert.ok(await viewer.locator("#voice-audio audio").evaluateAll(els => els.every(el => !el.muted)));
    await presenter.getByRole("button", { name: "Stop sharing computer audio", exact: true }).click();
    await audioCount(1);
    await viewer.locator("#hide-video").click();
    await presenter.getByRole("button", { name: "Share screen", exact: true }).click();
    await toneReceived();
    await viewer.waitForFunction(() => document.querySelector("#stage-screen video")?.videoWidth > 0);
    await presenter.evaluate(() => {
      const video = window.capture.getVideoTracks()[0];
      video.stop();
      video.dispatchEvent(new Event("ended"));
    });
    await screen.waitFor({ state: "detached" });
    await audioCount(1);
    assert.ok(await presenter.evaluate(() => window.capture.getTracks().every(t => t.readyState === "ended")));
    await presenter.evaluate(() => { window.omitAudio = true; });
    await shareAudioOnly();
    await presenter.locator("#media-error").filter({ hasText: "No computer audio was captured" }).waitFor();
    assert.ok(await presenter.evaluate(() => window.capture.getTracks().every(t => t.readyState === "ended")));
    assert.equal(await screen.count(), 0);
    await presenter.getByRole("button", { name: "Share screen", exact: true }).click();
    await viewer.waitForFunction(() => document.querySelector("#stage-screen video")?.videoWidth > 0);
    assert.equal(await presenter.locator("#media-error").textContent(), "");
    assert.ok(await presenter.evaluate(() => window.captureOptions.audio));
    await audioCount(1);
    await presenter.getByRole("button", { name: "Stop sharing display", exact: true }).click();
    await screen.waitFor({ state: "detached" });
    await presenter.evaluate(() => { window.captureOptions = null; window.cancelPicker = true; });
    await presenter.getByRole("button", { name: "Share screen", exact: true }).click();
    await presenter.waitForFunction(() => window.captureOptions && !document.getElementById("share-screen").disabled);
    assert.equal(await presenter.locator("#media-error").textContent(), "");
    assert.equal(await presenter.locator("#share-screen").getAttribute("aria-pressed"), "false");
    assert.equal(await presenter.locator("#room-status").textContent(), "2 online · 2 in call");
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
    const online = page.locator("#room-status").filter({ hasText: /^1 online$/ });
    await online.waitFor();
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
      // The narrow header changes height between connecting and online.
      await online.waitFor();
      assert.equal(await size(), 137);
    }
  } finally {
    await browser.close();
  }
});

test("widening a room keeps Invite visible and never adds header rows", {
  skip: !process.env.ROOMS_VIDEO_TEST_URL,
  timeout: 90_000,
}, async () => {
  const { url, browser } = await videoFixture();
  try {
    const page = await browser.newPage({ permissions: ["microphone"] });
    await page.goto(url.href);
    await page.locator("#edit-title").click();
    await page.locator("#title-input").fill("IndieWebCamp San Diego 2026");
    await page.locator("#save-title").click();
    await page.locator("#title-dialog").waitFor({ state: "hidden" });
    const invite = page.getByRole("button", { name: "Invite", exact: true });
    await invite.waitFor();
    for (const inCall of [false, true]) {
      if (inCall) {
        await page.locator("#join-voice").click();
        await page.locator("#call-controls").waitFor();
      }
      let previous = Infinity;
      for (let width = 280; width <= 1440; width += 5) {
        await page.setViewportSize({ width, height: 640 });
        const layout = await invite.evaluate(button => {
          const rect = el => el.getBoundingClientRect();
          const box = rect(button);
          const icon = rect(button.querySelector("svg"));
          const label = document.createRange();
          label.selectNodeContents(button.lastChild);
          const text = label.getBoundingClientRect();
          const exposed = [box.left + 2, box.right - 2].every(x =>
            button.contains(document.elementFromPoint(x, box.top + box.height / 2)));
          return {
            height: rect(button.closest("header")).height,
            visible: exposed && button.innerText.trim() === "Invite" &&
              icon.width > 0 && text.width > 0 && icon.left >= box.left &&
              icon.right <= text.left && text.right <= box.right && box.right <= innerWidth,
          };
        });
        assert.ok(layout.visible, `Invite obscured at ${width}px, inCall=${inCall}`);
        assert.ok(layout.height <= previous, `Header grew at ${width}px, inCall=${inCall}`);
        previous = layout.height;
      }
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

test("an encrypted relay disconnect retries automatically while voice stays joined", {
  skip: !process.env.ROOMS_VIDEO_TEST_URL,
  timeout: 60_000,
}, async () => {
  const { url, browser } = await videoFixture();
  try {
    const page = await browser.newPage({ permissions: ["microphone", "camera"] });
    await page.goto(url.href);
    await page.evaluate(async () => {
      const { Room, RoomEvent, DisconnectReason } = await import("/rooms/livekit/client.mjs");
      const emit = Room.prototype.emit;
      window.videoConnections = [];
      Room.prototype.emit = function (event, ...args) {
        if (event === RoomEvent.Connected) window.videoConnections.push(this);
        return emit.call(this, event, ...args);
      };
      window.dropVideo = () => window.videoConnections[0].emit(RoomEvent.Disconnected, DisconnectReason.MEDIA_FAILURE);
    });
    await page.locator("#join-voice").click();
    await page.locator("#mute-voice").click();
    await page.locator("#toggle-camera").click();
    await page.waitForFunction(() => document.querySelector("#camera-grid video")?.videoWidth > 0);
    await page.evaluate(() => window.dropVideo());
    await page.locator("#broker-status").getByText(/Retrying/).waitFor();
    await page.waitForFunction(() => window.videoConnections.length >= 2 &&
      document.querySelector("#camera-grid video")?.videoWidth > 0);
    assert.equal(await page.evaluate(() => window.videoConnections.length), 2);
    assert.equal(await page.locator("#mute-voice").getAttribute("aria-pressed"), "true");
    assert.ok(await page.locator("#join-voice").isHidden());
  } finally {
    await browser.close();
  }
});

test("chat completes emoji in messages and edits and preserves the Markdown source", {
  skip: !process.env.ROOMS_VIDEO_TEST_URL,
}, async t => {
  const { url, browser } = await videoFixture();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(7500);
  await page.goto(url.href);
  const input = page.locator("#chat-message");
  const menu = page.getByRole("listbox", { name: "Emoji suggestions" });
  await input.fill("Great :smi");
  assert.equal(await menu.locator('[aria-selected="true"]').textContent(), "😄 :smile:");
  await input.press("ArrowDown");
  await input.press("ArrowUp");
  await input.press("Enter");
  assert.equal(await input.inputValue(), "Great :smile: ");
  assert.equal(await page.locator(".chat-line").count(), 0);
  await input.pressSequentially(":rocket:");
  assert.ok(await menu.isHidden());
  await input.press("Enter");
  const row = page.locator(".chat-line");
  assert.equal(await row.locator(".message-body p").textContent(), "Great 😄 🚀");

  await row.hover();
  await row.locator(".edit-message").click();
  const edit = row.locator("textarea");
  assert.equal(await edit.inputValue(), "Great :smile: :rocket:");
  await edit.fill(":thumbsu");
  await edit.press("Tab");
  assert.equal(await edit.inputValue(), ":thumbsup: ");
  const source = ":thumbsup: :+1::-1: **:heart:** :joy: :unknown: \\:wave: `:wave:` [link](https://example.com/:wave:)";
  await edit.fill(source);
  await edit.press("Enter");
  await row.locator(".edited-mark").waitFor();
  await page.reload();
  assert.equal(await row.locator(".message-body p").innerText(), "👍 👍👎 ❤️ 😂 :unknown: :wave: :wave: link(edited)");
  assert.equal(await row.locator(".message-body a").getAttribute("href"), "https://example.com/:wave:");
});

test("reaction search resolves shortcodes and remembers the selected variant across reloads", {
  skip: !process.env.ROOMS_VIDEO_TEST_URL,
}, async () => {
  const { url, browser } = await videoFixture();
  try {
    const page = await browser.newPage();
    await page.goto(url.href);
    await page.locator("#chat-message").fill("Pick a reaction");
    await page.locator("#chat-send").click();
    const row = page.locator(".chat-line").last();
    const picker = page.getByRole("dialog", { name: "Choose a reaction" });
    async function open() {
      await row.hover();
      await row.getByRole("button", { name: "React to message" }).click();
    }
    for (const [query, emoji] of [[":smile:", "😄"], [":+1:", "👍"], ["🧑🏾‍🚀", "🧑🏾‍🚀"]]) {
      await open();
      const search = picker.getByRole("searchbox");
      await search.fill(query);
      await search.press("Enter");
      await row.locator(".message-reactions").getByText(emoji + " 1").waitFor();
    }
    await page.reload();
    await open();
    assert.deepEqual(await picker.locator("section button").allTextContents(), ["🧑🏾‍🚀", "👍", "😄"]);
  } finally {
    await browser.close();
  }
});

async function virtualPasskey(page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", { options: {
    protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true,
    isUserVerified: true, automaticPresenceSimulation: true,
  } });
}

test("the roster kicks the selected membership when nicknames match", {
  skip: !process.env.ROOMS_VIDEO_TEST_URL,
  timeout: 60_000,
}, async () => {
  const { url, browser } = await videoFixture();
  try {
    url.hash = "";
    const admin = await browser.newPage();
    await virtualPasskey(admin);
    await admin.goto(url.href);
    await admin.locator("#create-moderated").click();
    await admin.locator("#create-passkey").click();
    await admin.locator("#manage-room").click();
    async function admit(duplicate) {
      const page = await browser.newPage();
      await page.goto(admin.url());
      await page.locator("#lobby-name").fill("same-name");
      await page.locator("#join-lobby").click();
      const request = admin.locator("#waiting-list li").filter({ hasText: "same-name" });
      await request.waitFor();
      const id = await request.getAttribute("data-member");
      assert.equal(await request.locator("span").textContent(), duplicate ? "same-name · #" + id.slice(0, 8) : "same-name");
      await request.getByRole("button", { name: "Admit" }).click();
      await page.locator("#room").waitFor();
      return { page, id };
    }
    const first = await admit(false);
    await first.page.locator("#chat-message").fill("From the first member");
    await first.page.locator("#chat-send").click();
    const originalAuthor = admin.locator(".chat-line").filter({ hasText: "From the first member" }).locator(".nick");
    await originalAuthor.waitFor({ state: "attached" });
    assert.equal(await originalAuthor.getAttribute("title"), null);
    const second = await admit(true);
    await admin.locator("#close-access").click();
    await admin.getByRole("button", { name: "Kick same-name · #" + first.id.slice(0, 8), exact: true }).waitFor();
    assert.ok((await originalAuthor.getAttribute("title")).includes(first.id.slice(0, 8)));
    await second.page.locator("#chat-message").fill("From the second member");
    await second.page.locator("#chat-send").click();
    const author = admin.locator(".chat-line").filter({ hasText: "From the second member" }).locator(".nick");
    await author.waitFor();
    assert.ok((await author.getAttribute("title")).includes(second.id.slice(0, 8)));
    assert.equal(await second.page.locator("#roster button").count(), 0);
    const row = admin.locator(".chat-line").filter({ hasText: "From the second member" });
    await row.hover();
    assert.equal(await row.locator(".edit-message").count(), 0);
    const height = (await row.boundingBox()).height;
    await row.getByRole("button", { name: "Delete message" }).click();
    assert.equal(await row.locator(".cancel-edit").evaluate(el => el === document.activeElement), true);
    assert.equal((await row.boundingBox()).height, height);
    await admin.keyboard.press("Escape");
    assert.ok(await row.isVisible());
    await row.getByRole("button", { name: "Delete message" }).click();
    await row.getByRole("button", { name: "Delete", exact: true }).click();
    await second.page.getByText("From the second member", { exact: true }).waitFor({ state: "detached" });
    await first.page.reload();
    await first.page.locator("#room").waitFor();
    assert.equal(await first.page.getByText("From the second member", { exact: true }).count(), 0);
    admin.once("dialog", dialog => dialog.accept());
    await admin.locator('#roster button[data-member="' + second.id + '"]').click();
    await second.page.locator("#lobby").waitFor();
    await admin.locator("#manage-room").click();
    await admin.locator('#member-list [data-member="' + second.id + '"]').waitFor({ state: "detached" });
    assert.equal(await admin.locator('#member-list [data-member="' + first.id + '"] span').textContent(), "same-name");
    await admin.locator("#close-access").click();
    await admin.getByRole("button", { name: "Kick same-name", exact: true }).waitFor();
    assert.equal(await originalAuthor.getAttribute("title"), null);
  } finally {
    await browser.close();
  }
});

test("moderation preserves the remaining call connections and rekeys live video on eviction", {
  skip: !process.env.ROOMS_VIDEO_TEST_URL, timeout: 100_000,
}, async () => {
  const { url, browser } = await videoFixture();
  try {
    async function participant(name) {
      const page = await browser.newPage({ permissions: ["camera", "microphone"] });
      await page.addInitScript(name => {
        localStorage.setItem("cc.me room nickname", name);
        window.signaling = [];
        window.connections = [];
        const NativeSocket = WebSocket, NativePeer = RTCPeerConnection;
        window.WebSocket = class extends NativeSocket {
          constructor(...args) {
            super(...args);
            if (!new URL(this.url).pathname.endsWith("/socket")) return;
            window.signaling.push(this);
            this.addEventListener("message", event => {
              const { mediaAccess } = JSON.parse(event.data);
              if (mediaAccess) window.mediaEpoch = mediaAccess.epoch;
            });
          }
        };
        window.RTCPeerConnection = class extends NativePeer {
          constructor(...args) { super(...args); window.connections.push(this); }
        };
      }, name);
      return page;
    }
    const admin = await participant("Admin");
    await virtualPasskey(admin);
    url.hash = "";
    await admin.goto(url.href);
    await admin.locator("#create-moderated").click();
    await admin.locator("#create-passkey").click();
    await admin.locator("#manage-room").waitFor();
    async function request(name) {
      const page = await participant(name);
      await page.goto(admin.url());
      await page.locator("#join-lobby").click();
      return page;
    }
    async function decide(list, name, action) {
      await admin.locator("#manage-room").click();
      await admin.locator("#" + list + " li").filter({ hasText: name }).getByRole("button", { name: action, exact: true }).click();
      await admin.locator("#close-access").click();
    }
    const viewer = await request("Viewer");
    await decide("waiting-list", "Viewer", "Admit");
    for (const page of [admin, viewer]) await page.locator("#join-voice").click();
    await admin.locator("#toggle-camera").click();
    await viewer.waitForFunction(() => document.querySelector("#camera-grid video")?.videoWidth > 0);
    for (const page of [admin, viewer]) {
      await page.evaluate(() => {
        window.initialEpoch = window.mediaEpoch;
        window.callPeers = window.connections.filter(pc => pc.connectionState === "connected");
      });
    }
    const guest = await request("Guest");
    await decide("waiting-list", "Guest", "Admit");
    await guest.locator("#join-voice").click();
    await guest.waitForFunction(() => document.querySelector("#camera-grid video")?.videoWidth > 0);
    await guest.reload();
    await guest.waitForFunction(() => document.querySelector("#camera-grid video")?.videoWidth > 0);
    await decide("member-list", "Guest", "Promote");
    await decide("member-list", "Guest", "Demote");
    const waiting = await request("Waiting");
    await decide("waiting-list", "Waiting", "Decline");
    await waiting.locator("#join-lobby").waitFor();
    for (const page of [admin, viewer]) assert.ok(await page.evaluate(() => window.initialEpoch === window.mediaEpoch));
    admin.once("dialog", dialog => dialog.accept());
    await admin.getByRole("button", { name: "Kick Guest", exact: true }).click();
    await guest.locator("#lobby").waitFor();
    await guest.reload();
    await guest.locator("#join-lobby").waitFor();
    assert.ok(await guest.locator("#call-controls").isHidden());
    for (const page of [admin, viewer]) {
      await page.waitForFunction(() => window.mediaEpoch !== window.initialEpoch &&
        document.getElementById("room-status").textContent === "2 online · 2 in call");
      assert.ok(await page.evaluate(() => window.signaling.length === 1 &&
        window.signaling[0].readyState === WebSocket.OPEN && window.callPeers.length >= 2 &&
        window.callPeers.every(pc => pc.connectionState === "connected")));
      // Count newly decoded frames on the original track after the keys changed.
      const video = page.locator("#camera-grid video");
      const frames = await video.evaluate(v => v.getVideoPlaybackQuality().totalVideoFrames);
      await page.waitForFunction(n => document.querySelector("#camera-grid video").getVideoPlaybackQuality().totalVideoFrames > n + 10, frames);
    }
  } finally {
    await browser.close();
  }
});
