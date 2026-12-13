import { emojiValue, reactionButton } from "./reactions.js";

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

export class RoomMedia {
  audio = new Map();
  video = new Map();
  deafened = false;
  pending = new Set();
  generation = 0;

  constructor(rtc) {
    this.rtc = rtc;
    this.quality = "720";
    try {
      const saved = localStorage.getItem("cc.me camera quality");
      if (Object.hasOwn(qualityOptions, saved)) this.quality = saved;
    } catch {}
    $("video-quality").value = this.quality;
    $("close-video").onclick = () => $("video-dialog").close();
    $("video-dialog").onclose = () => {
      $("focus-video").srcObject = null;
      $("focus-reactions").replaceChildren();
      this.focused = null;
    };
    $("focus-react").replaceChildren(reactionButton("React to this video", emoji => this.sendReaction(this.focused, emoji)));
    rtc.onVideoReaction = (target, emoji, nickname) => this.showReaction(target, emoji, nickname);
    $("media-error").textContent = "";
  }

  async capture(kind) {
    if (!this.rtc.inCall || this.pending.has(kind)) return;
    const epoch = this.generation;
    const camera = kind === "camera";
    this.pending.add(kind);
    this.render();
    $("media-error").textContent = "";
    try {
      const media = await navigator.mediaDevices.getUserMedia(camera ? { video: videoConstraints(this.quality) } : { audio: true });
      if (epoch !== this.generation) { media.getTracks().forEach(track => track.stop()); return; }
      this.rtc[kind] = media;
      const track = media.getTracks()[0];
      track.onended = () => {
        if (this.rtc[kind] !== media) return;
        this.rtc[kind] = null;
        if (!camera) this.stopMeter();
        this.rtc.update();
      };
      if (!camera) this.startMeter(media);
    } catch {
      if (epoch === this.generation) $("media-error").textContent = camera ? "Camera unavailable. Check camera access in your browser." : "Listening only. Allow microphone access to speak.";
    } finally {
      if (epoch === this.generation) { this.pending.delete(kind); this.rtc.update(); }
    }
  }

  join() {
    if (this.rtc.inCall) return;
    this.rtc.inCall = true;
    this.rtc.update();
    this.capture("stream");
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

  toggleIncomingVideo() {
    this.rtc.receiveVideo = !this.rtc.receiveVideo;
    for (const peer of this.rtc.peers.values()) {
      for (const track of peer.remoteVideo?.getVideoTracks() || []) track.enabled = this.rtc.receiveVideo;
    }
    this.rtc.update();
  }

  sendReaction(id, emoji) {
    if (!this.rtc.inCall || !this.video.has(id) || performance.now() < (this.nextReaction || 0)) return;
    this.nextReaction = performance.now() + 250;
    const target = id === "local" ? this.rtc.id : id;
    const frame = JSON.stringify({ videoReaction: { target, emoji } });
    for (const peer of this.rtc.peers.values()) {
      if (peer.ready && peer.voice) peer.catalog.send(frame);
    }
    this.showReaction(target, emoji, this.rtc.nickname);
  }

  showReaction(target, value, nickname) {
    const id = target === this.rtc.id ? "local" : target;
    const tile = this.video.get(id);
    const emoji = emojiValue(value);
    if (!this.rtc.inCall || !tile || !emoji) return;
    const overlays = [tile.querySelector(".video-reactions")];
    if (this.focused === id) overlays.push($("focus-reactions"));
    for (const overlay of overlays) {
      const badge = document.createElement("span");
      const glyph = document.createElement("b");
      glyph.textContent = emoji;
      badge.append(glyph, document.createTextNode(nickname));
      badge.title = `${nickname} reacted ${emoji}`;
      if (overlay.children.length >= 3) overlay.firstElementChild.remove();
      overlay.append(badge);
      setTimeout(() => badge.remove(), 3000);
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
        $("video-quality").value = this.quality;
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
    this.pending.clear();
    this.rtc.inCall = false;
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
    const others = Array.from(rtc.peers.values()).filter(peer => peer.ready);
    const people = [{ id: "local", nickname: rtc.nickname, voice: rtc.inCall, muted: !rtc.stream?.getAudioTracks()[0]?.enabled, speaking: rtc.speaking }, ...others];
    const speakers = people.filter(person => person.voice && !person.muted && person.speaking);
    const count = people.filter(person => person.voice).length;
    const summary = speakers.length ? speakers.map(person => person.nickname || "Guest").join(", ") + " speaking" : count ? `${count} in call` : "No one in call";
    $("voice-status").textContent = summary;
    $("voice-status").title = summary;
    $("voice-status").classList.toggle("talking", Boolean(speakers.length));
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
    $("hide-video").querySelector(".call-label").textContent = rtc.receiveVideo ? "Hide video" : "Show video";
    $("mute-voice").querySelector(".call-label").textContent = people[0].muted ? "Unmute" : "Mute";
    $("deafen-voice").querySelector(".call-label").textContent = this.deafened ? "Undeafen" : "Deafen";
    pressed("toggle-camera", Boolean(rtc.camera), rtc.camera ? "Turn camera off" : "Turn camera on");
    $("mute-voice").disabled = this.pending.has("stream");
    $("toggle-camera").disabled = this.pending.has("camera") || this.pending.has("quality");
    $("video-quality").disabled = this.pending.has("camera") || this.pending.has("quality");

    const roster = $("roster");
    const chips = people.map(person => {
      const speaking = person.voice && !person.muted && person.speaking;
      const name = person.nickname || "Guest";
      const state = speaking ? "speaking" : person.voice ? person.muted ? "muted" : "in call" : "in room";
      const chip = document.createElement("li");
      chip.classList.toggle("talking", Boolean(speaking));
      chip.title = `${name} · ${state}`;
      chip.setAttribute("aria-label", chip.title);
      const label = document.createElement("span");
      label.textContent = name + (person.id === "local" ? " (you)" : "");
      chip.append(icon(speaking ? "speaking" : person.voice ? "mic" : "people"), label);
      return chip;
    });
    roster.replaceChildren(...chips);

    const audible = new Map((rtc.inCall ? others : []).filter(peer => peer.voice && peer.remoteAudio).map(peer => [peer.id, peer.remoteAudio]));
    for (const [id, player] of this.audio) {
      if (audible.has(id)) continue;
      player.srcObject = null; player.remove(); this.audio.delete(id);
    }
    for (const [id, stream] of audible) {
      let player = this.audio.get(id);
      if (!player) {
        player = document.createElement("audio");
        player.muted = this.deafened;
        player.srcObject = stream;
        this.audio.set(id, player);
        $("voice-audio").append(player);
        player.play().catch(() => { if (this.audio.get(id) === player) $("play-voice").hidden = false; });
      }
      player.muted = this.deafened;
    }
    if (!this.audio.size) $("play-voice").hidden = true;

    const cameras = new Map();
    if (rtc.camera) cameras.set("local", [rtc.camera, `${rtc.nickname} (you)`]);
    if (rtc.inCall && rtc.receiveVideo) for (const peer of others) {
      if (peer.voice && peer.video && peer.remoteVideo) cameras.set(peer.id, [peer.remoteVideo, peer.nickname || "Guest"]);
    }
    for (const [id, tile] of this.video) {
      if (cameras.has(id)) continue;
      tile.querySelector("video").srcObject = null; tile.remove(); this.video.delete(id);
    }
    for (const [id, [stream, label]] of cameras) {
      let tile = this.video.get(id);
      if (!tile) {
        tile = document.createElement("div");
        tile.className = "video-tile";
        const enlarge = document.createElement("button");
        enlarge.type = "button";
        enlarge.className = "video-open";
        enlarge.onclick = () => {
          this.focused = id;
          $("focus-video").srcObject = tile.querySelector("video").srcObject;
          $("video-title").textContent = tile.querySelector(".video-caption").textContent;
          $("video-dialog").showModal();
        };
        const player = document.createElement("video");
        player.autoplay = player.playsInline = player.muted = true;
        const caption = document.createElement("span");
        caption.className = "video-caption";
        enlarge.append(player, caption);
        const overlay = document.createElement("div");
        overlay.className = "video-reactions";
        overlay.setAttribute("role", "status");
        tile.append(enlarge, reactionButton("React to video", emoji => this.sendReaction(id, emoji)), overlay);
        this.video.set(id, tile);
        $("video-stage").append(tile);
      }
      const player = tile.querySelector("video");
      if (player.srcObject !== stream) player.srcObject = stream;
      tile.querySelector(".video-caption").textContent = label;
      player.setAttribute("aria-label", `${label} camera`);
      tile.querySelector(".video-open").setAttribute("aria-label", `Enlarge ${label} video`);
      const react = tile.querySelector(".add-reaction");
      react.title = `React to ${label} video`;
      react.setAttribute("aria-label", react.title);
      if (this.focused === id) $("video-title").textContent = label;
    }
    if (this.focused && !cameras.has(this.focused)) $("video-dialog").close();
    $("video-stage").hidden = cameras.size === 0;
  }
}
