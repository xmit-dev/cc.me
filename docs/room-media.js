import { emojiValue, reactionButton, rememberReaction } from "./reactions.js";

import { CallDevices } from "./devices.js";
import { nicknameCodes } from "./access.js";
import { splitter } from "./workspace.js";

const $ = id => document.getElementById(id);
const qualityOptions = { 360: [640, 360], 720: [1280, 720], 1080: [1920, 1080] };
function videoConstraints(quality) {
  const [width, height] = qualityOptions[quality];
  return { width: { ideal: width, max: width }, height: { ideal: height, max: height }, frameRate: { ideal: 24, max: 30 } };
}

function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(svg.namespaceURI, "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

function mediaPanes(id) {
  const root = $(id);
  const screen = root.querySelector(".screen-pane");
  const people = root.querySelector(".people-pane");
  const divider = root.querySelector(".screen-divider");
  const narrow = matchMedia("(max-width: 47.5em)");
  const split = splitter(divider, root, 65, () => "cc.me screen split " + id + (narrow.matches ? " stacked" : " wide"), size => {
    root.style.setProperty("--screen-track", size + "fr");
    root.style.setProperty("--people-track", (100 - size) + "fr");
    root.dataset.screenSize = size;
    const collapsed = size === 0 ? "Screen" : size === 100 ? "People" : "";
    divider.textContent = collapsed;
    return collapsed;
  });
  function restore() {
    divider.setAttribute("aria-orientation", narrow.matches ? "horizontal" : "vertical");
    split.restore();
  }
  narrow.addEventListener("change", restore);
  restore();
  return { root, screen, people, divider, grid: people.firstElementChild, picker: screen.querySelector("select") };
}

// Touch has no hover. A first tap reveals controls, and a second tap can pin the participant.
document.addEventListener("click", event => {
  const previous = document.querySelector("[data-touch-actions]");
  const tile = event.target.closest?.(".video-tile");
  if (previous !== tile) previous?.removeAttribute("data-touch-actions");
  if (!tile || previous === tile || event.detail === 0 || event.target.closest(".add-reaction") ||
      !(event.pointerType === "touch" || matchMedia("(hover: none)").matches)) return;
  tile.setAttribute("data-touch-actions", "");
  event.preventDefault(); event.stopPropagation();
}, true);

const stageView = mediaPanes("video-stage");
const callView = mediaPanes("call-panes");

// Keep one set of controls so media state and keyboard shortcuts work in both views.
const callDialog = $("call-dialog");
const callSurface = $("call-surface");
const fullscreenButton = $("toggle-fullscreen");
let switchingFullscreen = false;
let hideControlsTimer;
function revealCallControls() {
  callDialog.toggleAttribute("data-show-controls", true);
  clearTimeout(hideControlsTimer);
  hideControlsTimer = setTimeout(() => callDialog.removeAttribute("data-show-controls"), 2400);
}
callDialog.addEventListener("pointermove", revealCallControls);
callDialog.addEventListener("pointerdown", revealCallControls, true);
callDialog.addEventListener("keydown", revealCallControls);

function openCallView() {
  if (callDialog.open) return;
  fullscreenButton.hidden = !document.fullscreenEnabled || !callSurface.requestFullscreen;
  $("fullscreen-tools").prepend($("call-controls"));
  $("fullscreen-tools").append($("media-notices"));
  callDialog.showModal();
  revealCallControls();
}
function closeCallView() {
  if (document.fullscreenElement === callSurface) document.exitFullscreen().catch(() => {});
  if (callDialog.open) callDialog.close();
  clearTimeout(hideControlsTimer);
  callDialog.removeAttribute("data-show-controls");
  if ($("call-controls").parentElement !== $("call")) {
    $("call").append($("call-controls"));
    $("room").prepend($("media-notices"));
    if (!$("room-toolbar").hidden) ($("call-controls").hidden ? $("join-voice") : $("call-view")).focus({ preventScroll: true });
  }
}
fullscreenButton.onclick = async () => {
  if (switchingFullscreen) return;
  switchingFullscreen = true;
  try {
    if (document.fullscreenElement === callSurface) await document.exitFullscreen();
    else await callSurface.requestFullscreen();
  } catch {
    $("media-error").textContent = "Your browser couldn’t switch fullscreen mode.";
  } finally {
    switchingFullscreen = false;
  }
};
callDialog.addEventListener("cancel", event => {
  if (document.fullscreenElement === callSurface) {
    event.preventDefault();
    document.exitFullscreen().catch(() => {});
  }
});
document.addEventListener("fullscreenchange", () => {
  const active = document.fullscreenElement === callSurface;
  const label = active ? "Exit fullscreen" : "Enter fullscreen";
  fullscreenButton.title = label;
  fullscreenButton.setAttribute("aria-label", label);
  fullscreenButton.querySelector("use").setAttribute("href", active ? "#i-contract" : "#i-expand");
  if (callDialog.open) revealCallControls();
  else if (active) document.exitFullscreen().catch(() => {});
});
callDialog.addEventListener("close", () => { if (!callDialog.open) closeCallView(); });

// Keep the native picker and its keyboard selection intact across speaking updates.
function syncScreenPicker(picker, screens, selected) {
  picker.hidden = screens.size < 2;
  const entries = Array.from(screens, ([id, feed]) => {
    const duplicate = Array.from(screens.values()).some(other => other !== feed && other.name === feed.name);
    return [id, duplicate ? feed.label + " · " + id.slice(-4) : feed.label];
  });
  if (picker.options.length !== entries.length || entries.some(([id, label], i) => {
    const option = picker.options[i];
    return option.value !== id || option.text !== label;
  })) picker.replaceChildren(...entries.map(([id, label]) => new Option(label, id)));
  if (selected && picker.value !== selected) picker.value = selected;
}

// Size the actual feeds when the stage grows. Prefer larger 16:9 tiles,
// keeping a short strip horizontally scrollable when many cameras are on.
const stage = stageView.grid;
function arrangeFeeds() {
  const count = stage.childElementCount, width = stage.clientWidth, height = stage.clientHeight;
  if (!count || !width || !height) return;
  if (stage.hasAttribute("data-pinned")) {
    stage.style.justifyContent = "stretch";
    stage.style.gridTemplateColumns = count > 1 ? "minmax(0, 3fr) minmax(0, 1fr)" : "minmax(0, 1fr)";
    stage.style.gridTemplateRows = "repeat(" + Math.max(1, count - 1) + ", minmax(4em, 1fr))";
    return;
  }
  const gap = parseFloat(getComputedStyle(stage).columnGap);
  let columns = count, rows = 1, tileWidth = 0;
  if (height < 140 && width / count < 100) {
    tileWidth = Math.max(100, Math.floor(height * 16 / 9));
    stage.style.justifyContent = "start";
  } else {
    for (let n = 1; n <= count; n++) {
      const r = Math.ceil(count / n);
      const availableWidth = (width - gap * (n - 1)) / n;
      const availableHeight = (height - gap * (r - 1)) / r;
      const w = Math.min(availableWidth, availableHeight * 16 / 9);
      if (w > tileWidth) { columns = n; rows = r; tileWidth = w; }
    }
    stage.style.justifyContent = "center";
  }
  stage.style.gridTemplateColumns = "repeat(" + columns + ", " + Math.max(1, Math.floor(tileWidth)) + "px)";
  stage.style.gridTemplateRows = "repeat(" + rows + ", minmax(0, 1fr))";
}
new ResizeObserver(arrangeFeeds).observe(stage);
new MutationObserver(arrangeFeeds).observe(stage, { childList: true, attributeFilter: ["data-pinned"] });

export class RoomMedia {
  audio = new Map();
  outputWrites = new WeakMap();
  video = new Map();
  gallery = new Map();
  layout = "speaker";
  deafened = false;
  echoCancellation = true;
  pending = new Set();
  generation = 0;

  constructor(rtc, access, rosterChanged, rememberCall) {
    this.rtc = rtc;
    this.access = access;
    this.rosterChanged = rosterChanged;
    this.rememberCall = rememberCall;
    this.devices = new CallDevices(this);
    this.output = this.devices.selected.audiooutput;
    this.quality = $("video-quality").querySelector("input[checked]").value;
    try {
      this.echoCancellation = localStorage.getItem("cc.me echo cancellation") !== "false";
      const saved = localStorage.getItem("cc.me camera quality");
      if (Object.hasOwn(qualityOptions, saved)) this.quality = saved;
    } catch {}
    $("video-quality").querySelector(`[value="${this.quality}"]`).checked = true;
    const echo = $("echo-cancellation");
    echo.parentElement.hidden = !navigator.mediaDevices?.getSupportedConstraints?.().echoCancellation;
    echo.onchange = () => this.setEchoCancellation(echo.checked);
    const dialog = $("call-dialog");
    for (const picker of [stageView.picker, callView.picker]) {
      picker.onchange = () => { this.selectedScreen = picker.value; this.render(); };
    }
    $("call-view").onclick = () => { openCallView(); this.render(); };
    dialog.onclose = () => {
      if (!dialog.open) this.syncTiles(this.gallery, callView, new Map(), new Map());
    };
    $("close-call-view").onclick = closeCallView;
    for (const layout of ["speaker", "gallery"]) $(layout + "-layout").onclick = () => { this.pinned = null; this.layout = layout; this.render(); };
    $("share-screen").onclick = () => this.shareDisplay();
    $("share-audio").onclick = () => {
      $("audioinput-menu").hidePopover();
      this.shareDisplay({ audioOnly: true });
    };
    $("retry-video").onclick = () => rtc.broker?.join();
    rtc.onVideoReaction = (target, emoji, nickname) => this.showReaction(target, emoji, nickname);
    $("media-error").textContent = "";
  }

  async capture(kind, { device, echoCancellation } = {}) {
    if (!this.rtc.inCall || this.pending.has(kind)) return;
    const epoch = this.generation;
    const switching = Boolean(this.rtc[kind]);
    const camera = kind === "camera";
    const input = camera ? "videoinput" : "audioinput";
    device ??= this.devices.selected[input];
    this.pending.add(kind);
    this.render();
    $("media-error").textContent = "";
    try {
      const capture = id => {
        const constraints = camera ? videoConstraints(this.quality) : {
          // Only a live toggle requires an exact match. A saved preference must never block capture.
          echoCancellation: echoCancellation === undefined ? this.echoCancellation : { exact: echoCancellation },
        };
        if (id) constraints.deviceId = { exact: id };
        return navigator.mediaDevices.getUserMedia(camera ? { video: constraints } : { audio: constraints });
      };
      let media;
      try { media = await capture(device); }
      catch (error) {
        if (!device || switching || epoch !== this.generation || !["OverconstrainedError", "NotFoundError"].includes(error.name)) throw error;
        // A previously selected device may have been disconnected between calls.
        device = "";
        media = await capture(device);
      }
      if (epoch !== this.generation) { media.getTracks().forEach(track => track.stop()); return; }
      const previous = this.rtc[kind];
      const track = media.getTracks()[0];
      if (!camera && previous) track.enabled = previous.getAudioTracks()[0].enabled;
      this.rtc[kind] = media;
      const settings = track.getSettings();
      this.devices.remember(input, settings.deviceId && device !== settings.deviceId ? "" : device);
      previous?.getTracks().forEach(old => old.stop());
      track.onended = () => {
        if (this.rtc[kind] !== media) return;
        this.rtc[kind] = null;
        if (!camera) this.stopMeter();
        this.rtc.update();
      };
      if (!camera) {
        $("echo-cancellation").checked = settings.echoCancellation ?? echoCancellation ?? this.echoCancellation;
        this.startMeter(media);
      }
      this.devices.refresh();
    } catch (error) {
      if (switching) throw error;
      if (epoch === this.generation) $("media-error").textContent = camera ? "Camera unavailable. Check camera access in your browser." : "Listening only. Allow microphone access to speak.";
    } finally {
      if (epoch === this.generation) { this.pending.delete(kind); this.rtc.update(); }
    }
  }

  join({ microphone = true, camera = false, deafened = false, receiveVideo = this.rtc.receiveVideo } = {}) {
    if (this.rtc.inCall) return;
    this.deafened = deafened;
    this.rtc.receiveVideo = receiveVideo;
    this.rtc.inCall = true;
    this.devices.start();
    this.rtc.broker?.join();
    this.rtc.update();
    if (microphone) this.capture("stream");
    if (camera) this.capture("camera");
  }

  async switchDevice(kind, id) {
    if (!this.rtc.inCall) return;
    const epoch = this.generation;
    $("media-error").textContent = "";
    if (kind === "audiooutput") {
      const previous = this.output;
      this.output = id;
      try {
        const players = this.audio.size ? [...this.audio.values()] : [new Audio()];
        await Promise.all(players.map(player => this.routeAudio(player)));
      } catch (error) {
        if (epoch === this.generation) {
          this.output = previous;
          await Promise.allSettled([...this.audio.values()].map(player => this.routeAudio(player)));
        }
        throw error;
      }
    } else {
      const source = kind === "videoinput" ? "camera" : "stream";
      if (this.rtc[source]) {
        await this.capture(source, { device: id });
        return;
      }
    }
    if (epoch === this.generation) this.devices.remember(kind, id);
  }

  async setEchoCancellation(enabled) {
    const epoch = this.generation;
    if (this.rtc.stream) {
      // Some browsers accept applyConstraints without changing the live mic's processing.
      try { await this.capture("stream", { echoCancellation: enabled }); }
      catch {
        if (epoch !== this.generation) return;
        $("echo-cancellation").checked = !enabled;
        $("media-error").textContent = "Could not change echo cancellation.";
        return;
      }
      if (epoch !== this.generation) return;
    }
    this.echoCancellation = enabled;
    try { localStorage.setItem("cc.me echo cancellation", String(enabled)); } catch {}
  }

  routeAudio(player) {
    const output = this.output;
    player.muted = true;
    const write = (this.outputWrites.get(player) || Promise.resolve()).catch(() => {}).then(async () => {
      if (this.output === output && (player.sinkId || "") !== output) await player.setSinkId(output);
    }).finally(() => {
      player.muted = this.deafened || (player.sinkId || "") !== this.output;
    });
    this.outputWrites.set(player, write);
    return write;
  }

  mute() {
    const track = this.rtc.stream?.getAudioTracks()[0];
    if (!track) { this.capture("stream"); return; }
    track.enabled = !track.enabled;
    if (!track.enabled) this.rtc.setSpeaking(false);
    this.rtc.update();
  }

  deafen() {
    this.deafened = !this.deafened;
    this.render();
  }

  camera() {
    if (!this.rtc.camera) { this.capture("camera"); return; }
    this.rtc.camera.getTracks().forEach(track => track.stop());
    this.rtc.camera = null;
    this.rtc.update();
  }

  stopSharing() {
    this.rtc.display?.getTracks().forEach(track => track.stop());
    this.rtc.shareAudio?.stop();
    this.rtc.display = this.rtc.shareAudio = null;
  }

  async shareDisplay({ audioOnly = false } = {}) {
    const rtc = this.rtc;
    if (rtc.display || rtc.shareAudio) {
      this.stopSharing();
      rtc.update();
      return;
    }
    if (!rtc.inCall || this.pending.has("display") || !navigator.mediaDevices?.getDisplayMedia) return;
    const epoch = this.generation;
    this.pending.add("display"); this.render();
    $("media-error").textContent = "";
    try {
      // The screen capture API requires video, even when only audio will be published.
      const media = await navigator.mediaDevices.getDisplayMedia({ video: true,
        audio: { restrictOwnAudio: true }, systemAudio: "include", windowAudio: "window" });
      if (this.generation !== epoch) { media.getTracks().forEach(t => t.stop()); return; }
      const video = !audioOnly && media.getVideoTracks().find(t => t.readyState === "live");
      const audio = media.getAudioTracks().find(t => t.readyState === "live");
      for (const track of media.getTracks()) if (track !== video && track !== audio) track.stop();
      if (video) {
        video.contentHint = "detail";
        const display = rtc.display = new MediaStream([video]);
        video.onended = () => {
          if (rtc.display === display) { this.stopSharing(); rtc.update(); }
        };
      }
      if (audio) {
        rtc.shareAudio = audio;
        audio.onended = () => {
          if (rtc.shareAudio === audio) { rtc.shareAudio = null; rtc.update(); }
        };
      } else if (audioOnly) {
        $("media-error").textContent = "No computer audio was captured. Choose a source that offers audio and enable audio in the browser picker.";
      }
    } catch (error) {
      if (epoch === this.generation && !["NotAllowedError", "AbortError"].includes(error.name))
        $("media-error").textContent = "Screen sharing unavailable. Check screen recording access in your browser.";
    } finally {
      if (epoch === this.generation) { this.pending.delete("display"); rtc.update(); }
    }
  }

  toggleIncomingVideo() {
    this.rtc.receiveVideo = !this.rtc.receiveVideo;
    for (const peer of this.rtc.peers.values()) {
      for (const stream of [peer.remoteVideo, peer.remoteDisplay])
        for (const track of stream?.getVideoTracks() || []) track.enabled = this.rtc.receiveVideo;
    }
    this.rtc.update();
  }

  sendReaction(id, emoji) {
    if (!this.rtc.inCall || (!this.video.has(id) && !this.gallery.has(id)) || performance.now() < (this.nextReaction || 0)) return;
    this.nextReaction = performance.now() + 250;
    const target = id.replace(/local$/, this.rtc.id);
    const frame = JSON.stringify({ videoReaction: { target, emoji } });
    for (const peer of this.rtc.peers.values()) {
      if (peer.ready && peer.voice) peer.catalog.send(frame);
    }
    this.showReaction(target, emoji, this.rtc.nickname);
    rememberReaction(emoji);
  }

  showReaction(target, value, nickname) {
    const id = target.endsWith(this.rtc.id) ? target.slice(0, -this.rtc.id.length) + "local" : target;
    const emoji = emojiValue(value);
    if (!this.rtc.inCall || !emoji) return;
    const overlays = [this.video.get(id), this.gallery.get(id)].filter(Boolean).map(tile => tile.querySelector(".video-reactions"));
    for (const overlay of overlays) {
      const badge = document.createElement("span");
      const glyph = document.createElement("b");
      glyph.textContent = emoji;
      badge.append(glyph, document.createTextNode(nickname));
      badge.title = `${nickname} reacted ${emoji}`;
      if (overlay.children.length >= 24) continue;
      const lane = Number(overlay.dataset.lane || 0);
      overlay.dataset.lane = (lane + 1) % 3;
      badge.style.setProperty("--reaction-start", [5, 38, 19][lane] + "%");
      overlay.append(badge);
      setTimeout(() => badge.remove(), 4000);
    }
  }

  async setQuality(quality) {
    if (!Object.hasOwn(qualityOptions, quality)) return;
    const epoch = this.generation;
    const track = this.rtc.camera?.getVideoTracks()[0];
    this.pending.add("quality");
    this.render();
    try {
      if (track) await track.applyConstraints(videoConstraints(quality));
      if (epoch !== this.generation) return;
      this.quality = quality;
      try { localStorage.setItem("cc.me camera quality", quality); } catch {}
    } catch {
      if (epoch === this.generation) $("media-error").textContent = "This camera does not support that quality.";
    } finally {
      if (epoch === this.generation) {
        this.pending.delete("quality");
        $("video-quality").querySelector(`[value="${this.quality}"]`).checked = true;
        this.render();
      }
    }
  }

  startMeter(stream) {
    this.stopMeter();
    try {
      const context = this.context = new AudioContext();
      const source = context.createMediaStreamSource(stream);
      const analyser = context.createAnalyser();
      source.connect(analyser);
      analyser.fftSize = 512;
      const values = new Float32Array(analyser.fftSize);
      let lastVoice = -Infinity;
      context.resume().catch(() => {});
      this.timer = setInterval(() => {
        const enabled = stream.getAudioTracks()[0]?.enabled;
        analyser.getFloatTimeDomainData(values);
        let energy = 0;
        for (const sample of values) energy += sample * sample;
        const now = performance.now();
        if (enabled && energy / values.length > 0.00022) lastVoice = now;
        this.rtc.setSpeaking(Boolean(enabled && now - lastVoice < 350));
      }, 100);
    } catch { /* The call can still carry audio without a local level meter. */ }
  }

  stopMeter() {
    clearInterval(this.timer);
    this.context?.close().catch(() => {});
    this.context = null;
    this.rtc.setSpeaking(false);
  }

  leave() {
    this.generation++;
    this.devices.stop();
    this.output = this.devices.selected.audiooutput;
    this.pending.clear();
    this.rtc.inCall = false;
    this.rtc.broker?.leave();
    clearTimeout(this.speakerTimer);
    this.lead = null;
    this.pinned = null;
    closeCallView();
    this.stopSharing();
    for (const stream of [this.rtc.stream, this.rtc.camera]) stream?.getTracks().forEach(track => track.stop());
    this.rtc.stream = this.rtc.camera = null;
    this.deafened = false;
    this.stopMeter();
    $("media-error").textContent = "";
    this.rtc.update();
  }

  async play() {
    try {
      await Promise.all(Array.from(this.audio.values(), player => player.play()));
      $("play-voice").hidden = true;
    } catch { $("media-error").textContent = "Allow audio playback in your browser."; }
  }

  render() {
    const { rtc } = this;
    if (rtc.inCall) this.rememberCall({
      microphone: rtc.stream ? rtc.stream.getAudioTracks()[0].enabled : this.pending.has("stream"),
      camera: Boolean(rtc.camera) || this.pending.has("camera"),
      deafened: this.deafened,
      receiveVideo: rtc.receiveVideo,
    });
    const others = Array.from(rtc.peers.values()).filter(peer => peer.ready);
    const people = [{ id: "local", nickname: rtc.nickname, voice: rtc.inCall, muted: !rtc.stream?.getAudioTracks()[0]?.enabled, speaking: rtc.speaking }, ...others];
    $("join-voice").hidden = rtc.inCall;
    $("join-voice").disabled = !rtc.id;
    $("call-controls").hidden = !rtc.inCall;
    const pressed = (id, value, label) => {
      const button = $(id);
      button.setAttribute("aria-pressed", String(value));
      button.setAttribute("aria-label", label);
      button.title = label;
    };
    pressed("mute-voice", people[0].muted, people[0].muted ? "Unmute microphone" : "Mute microphone");
    pressed("deafen-voice", this.deafened, this.deafened ? "Undeafen audio" : "Deafen audio");
    pressed("hide-video", !rtc.receiveVideo, rtc.receiveVideo ? "Pause incoming video" : "Resume incoming video");
    pressed("toggle-camera", Boolean(rtc.camera), rtc.camera ? "Turn camera off" : "Turn camera on");
    $("mute-voice").disabled = this.pending.has("stream") && !rtc.stream;
    $("toggle-camera").disabled = this.pending.has("camera") || this.pending.has("quality");
    $("video-quality").disabled = this.pending.has("camera") || this.pending.has("quality");
    $("videoinput-picker").disabled = $("video-quality").disabled;
    $("videoinput-menu").querySelector("fieldset").disabled = $("video-quality").disabled;
    $("audioinput-picker").disabled = this.pending.has("stream");
    $("audioinput-menu").querySelector("fieldset").disabled = this.pending.has("stream");
    if (!rtc.stream) $("echo-cancellation").checked = this.echoCancellation;

    this.renderRoster(people);

    const broker = rtc.broker;
    const audible = new Map();
    for (const peer of others) {
      if (!rtc.inCall || !peer.voice) continue;
      if (peer.remoteAudio) audible.set(peer.id, peer.remoteAudio);
      const shared = peer.shareAudio && (broker ? broker.streams.get(peer.brokerId + "/screen_share_audio") : peer.remoteShareAudio);
      if (shared) audible.set("share/" + peer.id, shared);
    }
    for (const [id, player] of this.audio) {
      if (audible.has(id)) continue;
      player.srcObject = null; player.remove(); this.audio.delete(id);
    }
    for (const [id, stream] of audible) {
      let player = this.audio.get(id);
      if (!player) {
        player = document.createElement("audio");
        player.muted = this.deafened || Boolean(this.output);
        this.audio.set(id, player);
        $("voice-audio").append(player);
        if (this.output) this.routeAudio(player).catch(() => {
          if (this.audio.get(id) === player) $("media-error").textContent = "Selected speaker unavailable. Choose an output beside the headphones.";
        });
      }
      if (player.srcObject !== stream) {
        player.srcObject = stream;
        player.play().catch(() => { if (this.audio.get(id) === player) $("play-voice").hidden = false; });
      }
      player.muted = this.deafened || (player.sinkId || "") !== this.output;
    }
    if (!this.audio.size) $("play-voice").hidden = true;

    const waiting = broker && !broker.identity;
    $("broker-status").textContent = rtc.inCall && rtc.id && waiting ? broker.error || "Connecting encrypted video…" : "";
    $("retry-video").hidden = !(rtc.inCall && broker?.error);
    $("toggle-camera").disabled ||= Boolean(waiting && !rtc.camera);
    $("share-screen").hidden = !navigator.mediaDevices?.getDisplayMedia;
    const sharing = rtc.display && rtc.shareAudio ? "display and computer audio" : rtc.shareAudio ? "computer audio" : rtc.display ? "display" : "";
    $("share-screen").disabled = this.pending.has("display") || Boolean(waiting && !sharing);
    pressed("share-screen", Boolean(sharing), sharing ? "Stop sharing " + sharing : "Share screen");
    $("share-audio").hidden = $("share-screen").hidden || Boolean(rtc.display);
    $("share-audio").disabled = $("share-screen").disabled;
    $("share-audio").textContent = rtc.shareAudio ? "Stop sharing computer audio" : "Share computer audio only…";

    const cameras = new Map(), participants = new Map(), screens = new Map();
    for (const p of people.filter(p => p.voice && rtc.inCall)) {
      const local = p.id === "local";
      const name = (p.nickname || "Guest") + (local ? " (you)" : "");
      const camera = local ? rtc.camera : rtc.receiveVideo && p.video &&
        (broker ? broker.streams.get(p.brokerId + "/camera") : p.remoteVideo);
      const display = local ? rtc.display : rtc.receiveVideo && p.display &&
        (broker ? broker.streams.get(p.brokerId + "/screen_share") : p.remoteDisplay);
      const talking = Boolean(p.speaking && !p.muted);
      const face = { name, label: name, stream: camera || null, talking };
      participants.set(p.id, face);
      if (camera) cameras.set(p.id, face);
      if (display) {
        const screen = { name, label: name + " · Screen", stream: display, screen: true, talking: false };
        screens.set("screen/" + p.id, screen);
      }
    }
    if (!screens.has(this.selectedScreen)) this.selectedScreen = screens.keys().next().value;
    if (!participants.has(this.pinned)) this.pinned = null;
    stage.toggleAttribute("data-pinned", cameras.has(this.pinned));
    this.syncTiles(this.video, stageView, cameras, screens);
    stageView.root.hidden = !cameras.size && !screens.size;
    if (!$("call-dialog").open) return;
    const grid = $("call-grid");
    grid.dataset.layout = this.pinned ? "speaker" : this.layout;
    grid.style.setProperty("--call-rows", Math.max(1, participants.size - 1));
    grid.style.setProperty("--gallery-columns", Math.ceil(Math.sqrt(participants.size)));
    grid.dataset.count = participants.size;
    for (const layout of ["gallery", "speaker"]) $(layout + "-layout").setAttribute("aria-pressed", String(!this.pinned && layout === this.layout));
    this.syncTiles(this.gallery, callView, participants, screens);
    // Keep the last speaker through silence. In a tie, keep the current speaker.
    const talking = [...participants.keys()].filter(id => participants.get(id).talking);
    const next = talking.includes(this.lead) ? this.lead : talking.find(id => id !== "local") || talking[0];
    const fallback = [...participants.keys()].find(id => id !== "local") || "local";
    const now = performance.now();
    if (!participants.has(this.lead)) { this.lead = next || fallback; this.switched = now; }
    else if (next && next !== this.lead) {
      clearTimeout(this.speakerTimer);
      if (now - this.switched >= 900) { this.lead = next; this.switched = now; }
      else this.speakerTimer = setTimeout(() => this.render(), 910 - (now - this.switched));
    }
    for (const [id, tile] of this.gallery) tile.classList.toggle("lead", id === (this.pinned || this.lead));
  }

  renderRoster(people) {
    const roster = $("roster"), access = this.access;
    const identity = person => person.id === "local" ? access?.state?.me || this.rtc.id : person.member || person.id;
    const members = people.map(person => [person.nickname || "Guest", identity(person)]);
    const codes = nicknameCodes(members);
    const rows = people.map(person => {
      const self = person.id === "local";
      const name = person.nickname || "Guest";
      const member = self ? access?.state?.me : person.member;
      const code = codes.get(name)?.get(identity(person));
      const talking = Boolean(person.voice && !person.muted && person.speaking);
      const label = name + (code ? " · " + code : "") + (self ? " (you)" : "");
      const kick = !self && access?.canKick(member);
      return { id: person.id, name, member, label, talking, voice: person.voice, kick: Boolean(kick) };
    });
    // Keep buttons under the pointer and keyboard focus as speaking indicators change.
    const signature = JSON.stringify(rows.map(row => [row.id, row.label, row.member, row.kick]));
    if (signature !== this.rosterSignature) {
      this.rosterSignature = signature;
      if (access) this.rosterChanged(members);
      const focused = roster.contains(document.activeElement) && document.activeElement.dataset.member;
      roster.replaceChildren(...rows.map(row => {
        const chip = document.createElement("li"), text = document.createElement("span");
        const nick = document.createElement("bdi");
        nick.textContent = row.name;
        text.append(nick, row.label.slice(row.name.length));
        const content = [icon("people"), text];
        if (row.kick) {
          const action = document.createElement("button");
          action.type = "button"; action.dataset.member = row.member;
          action.title = "Kick " + row.label; action.setAttribute("aria-label", action.title);
          action.append(...content);
          action.onclick = () => access.kick(row.member, row.label);
          chip.append(action);
        } else chip.append(...content);
        return chip;
      }));
      if (focused) Array.from(roster.querySelectorAll("button")).find(el => el.dataset.member === focused)?.focus({preventScroll:true});
    }
    rows.forEach((row, index) => {
      const chip = roster.children[index];
      const state = row.talking ? "speaking" : row.voice ? "in call" : "in room";
      chip.classList.toggle("talking", row.talking);
      chip.title = row.label + " · " + state;
      chip.querySelector("use").setAttribute("href", row.talking ? "#i-speaking" : row.voice ? "#i-mic" : "#i-people");
    });
  }

  syncTiles(tiles, view, people, screens) {
    const feeds = new Map(people);
    if (screens.has(this.selectedScreen)) feeds.set(this.selectedScreen, screens.get(this.selectedScreen));
    view.people.hidden = !people.size;
    view.screen.hidden = !screens.size;
    view.divider.hidden = !screens.size || !people.size;
    view.root.toggleAttribute("data-split", !view.divider.hidden);
    syncScreenPicker(view.picker, screens, this.selectedScreen);
    for (const [id, tile] of tiles) {
      if (feeds.has(id)) continue;
      tile.querySelector("video").srcObject = null;
      tile.remove(); tiles.delete(id);
    }
    for (const [id, feed] of feeds) {
      let tile = tiles.get(id);
      if (!tile) {
        tile = document.createElement("div");
        tile.className = "video-tile";
        const face = document.createElement(feed.screen ? "div" : "button");
        face.className = "video-face";
        face.innerHTML = '<video autoplay playsinline muted></video><span class="call-avatar" aria-hidden="true"></span><span class="video-caption"></span>';
        if (!feed.screen) {
          face.type = "button";
          const pin = icon("pin");
          pin.classList.add("pin-mark");
          face.append(pin);
          face.onclick = () => { this.pinned = this.pinned === id ? null : id; this.render(); };
        }
        const reactions = document.createElement("div");
        reactions.className = "video-reactions";
        reactions.setAttribute("role", "status");
        tile.append(face, reactions);
        tile.append(reactionButton("React to video", emoji => this.sendReaction(id, emoji)));
        (feed.screen ? view.screen : view.grid).append(tile); tiles.set(id, tile);
      }
      const player = tile.querySelector("video");
      player.muted = true;
      if (player.srcObject !== feed.stream) player.srcObject = feed.stream;
      player.hidden = !feed.stream;
      tile.classList.toggle("screen-feed", Boolean(feed.screen));
      tile.classList.toggle("talking", feed.talking);
      const avatar = tile.querySelector(".call-avatar");
      avatar.hidden = Boolean(feed.stream);
      avatar.textContent = Array.from(feed.name)[0]?.toLocaleUpperCase() || "?";
      tile.querySelector(".video-caption").textContent = feed.label;
      if (!feed.screen) {
        const pinned = id === this.pinned;
        tile.classList.toggle("pinned", pinned);
        const button = tile.querySelector(".video-face");
        button.setAttribute("aria-pressed", String(pinned));
        button.setAttribute("aria-label", "Pin " + feed.name);
        button.title = (pinned ? "Unpin " : "Pin ") + feed.name;
      }
      player.setAttribute("aria-label", feed.label + (feed.screen ? "" : " camera"));
      const react = tile.querySelector(".add-reaction");
      react.hidden = !feed.stream && id !== "local";
      react.title = "React to " + feed.label + " video";
      react.setAttribute("aria-label", react.title);
    }
  }
}
