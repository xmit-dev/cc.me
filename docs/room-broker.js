// One encrypted RTP publication per camera, display and computer audio source. Voice uses the peer mesh.
async function encryptedRelay(sdk, key, session) {
  const provider = session.provider = new sdk.ExternalE2EEKeyProvider();
  await installKey(session, key);
  const worker = session.worker = new Worker(new URL("./livekit/worker.js", import.meta.url));
  return session.relay = new sdk.Room({
    encryption: { keyProvider: provider, worker },
    publishDefaults: { videoCodec: "vp8", simulcast: false, backupCodec: false },
    disconnectOnPageLeave: false,
  });
}

function installKey(session, key) {
  // Preview setup and a moderation update can reach the same provider together.
  session.keyWrite = (session.keyWrite || Promise.resolve()).then(() => session.provider.setKey(key.buffer));
  return session.keyWrite;
}

function disconnect(session) {
  if (!session) return;
  if (session.relay) session.relay.disconnect(false).catch(() => {}).finally(() => session.worker.terminate());
  else session.worker?.terminate();
}

export class VideoBroker {
  constructor(rtc, ticket, key) {
    this.rtc = rtc;
    this.ticket = ticket;
    this.key = this.roomKey = key;
    this.streams = new Map();
  }

  async setAccess(access) {
    const previous = this.access;
    if (previous?.epoch === access.epoch && previous.legacy === access.legacy) return;
    const call = this.call;
    try {
      // The server only gives the new salt to admitted members. A former member
      // with the room link and an old SFU token cannot derive the next media key.
      if (access.legacy) this.key = this.roomKey;
      else {
        const key = await crypto.subtle.importKey("raw", this.roomKey, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
        this.key = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("media admission " + access.epoch)));
      }
      this.access = access;
      if (!this.call) return;
      if (!previous || previous.legacy || access.legacy) {
        this.join();
      } else {
        await Promise.all([this.call, this.call.preview].filter(s => s?.provider).map(s => installKey(s, this.key)));
      }
    } catch (error) {
      if (call && this.call === call) this.leave();
      throw error;
    }
  }

  async join(retrying = false) {
    const attempts = retrying ? this.attempts : 0;
    this.leave();
    if (!this.rtc.inCall || !this.rtc.id || this.rtc.broker !== this) return;
    this.attempts = attempts;
    const call = this.call = { tracks: new Map(), writes: Promise.resolve() };
    this.error = "";
    this.rtc.changed();
    try {
      const sdk = await import("./livekit/client.mjs");
      if (this.call !== call) return;
      if (!sdk.isE2EESupported()) {
        throw new Error("This browser cannot encrypt relayed video. Voice is available.");
      }
      const { identity, token } = await this.ticket();
      if (this.call !== call) return;
      call.sdk = sdk;
      const relay = await encryptedRelay(sdk, this.key, call);
      if (this.call !== call) { disconnect(call); return; }
      call.worker.addEventListener("error", () => this.fail(call, "The video encryption worker stopped."));
      relay.on(sdk.RoomEvent.Disconnected, reason => {
        const cause = sdk.DisconnectReason?.[reason];
        const message = {
          SERVER_SHUTDOWN: "The video relay restarted.",
          DUPLICATE_IDENTITY: "The relay replaced this video connection.",
          SIGNAL_CLOSE: "The video signaling connection closed.",
          CONNECTION_TIMEOUT: "The video relay connection timed out.",
          MEDIA_FAILURE: "The video network connection failed.",
          PARTICIPANT_REMOVED: "The video relay removed this connection.",
        }[cause] || "The connection to the encrypted video relay was lost.";
        this.fail(call, message, cause !== "PARTICIPANT_REMOVED");
      });
      relay.on(sdk.RoomEvent.Reconnected, () => { if (this.call === call) this.rtc.update(); });
      relay.on(sdk.RoomEvent.TrackPublished, () => this.subscribe());
      relay.on(sdk.RoomEvent.TrackSubscribed, (track, pub, participant) => {
        if (this.call !== call || !pub.isEncrypted || !this.accepts(participant.identity, pub.source)) {
          pub.setSubscribed(false);
          return;
        }
        this.streams.set(participant.identity + "/" + pub.source, new MediaStream([track.mediaStreamTrack]));
        this.rtc.changed();
      });
      relay.on(sdk.RoomEvent.TrackUnsubscribed, (track, pub, participant) => {
        if (this.call !== call) return;
        const id = participant.identity + "/" + pub.source;
        if (this.streams.get(id)?.getTracks()[0] === track.mediaStreamTrack) this.streams.delete(id);
        this.rtc.changed();
      });
      await relay.setE2EEEnabled(true);
      if (this.call !== call) return;
      const url = new URL(location.origin);
      url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
      call.url = url.origin;
      call.options = { autoSubscribe: false, rtcConfig: { iceServers: this.rtc.iceServers } };
      await relay.connect(call.url, token, call.options);
      if (this.call !== call) { await relay.disconnect(false); return; }
      if (!relay.localParticipant.isE2EEEnabled) throw new Error("Video encryption unavailable.");
      this.identity = identity;
      this.stableTimer = setTimeout(() => { this.attempts = 0; }, 30_000);
      this.rtc.update();
    } catch (error) {
      const unsupported = error.message?.startsWith("This browser") || error.message === "Video encryption unavailable.";
      this.fail(call, unsupported ? error.message : "Could not connect to the encrypted video relay.", !unsupported);
    }
  }

  accepts(identity, source) {
    return this.rtc.inCall && (source === "screen_share_audio" || (this.rtc.receiveVideo && ["camera", "screen_share"].includes(source))) &&
      Array.from(this.rtc.peers.values()).some(p => p.ready && p.voice && p.brokerId === identity);
  }

  subscribe() {
    if (this.access && this.identity) {
      const subscribers = ["preview-" + this.identity];
      for (const peer of this.rtc.peers.values()) {
        if (peer.member && peer.ready && peer.voice && peer.brokerId) subscribers.push(peer.brokerId);
      }
      const signature = subscribers.join(",");
      if (this.call.subscribers !== signature) {
        this.call.relay.localParticipant.setTrackSubscriptionPermissions(false,
          subscribers.map(participantIdentity => ({ participantIdentity, allowAll: true })));
        this.call.subscribers = signature;
      }
    }
    for (const p of this.call?.relay?.remoteParticipants.values() || []) {
      for (const pub of p.trackPublications.values()) {
        const wanted = pub.isEncrypted && this.accepts(p.identity, pub.source);
        if (pub.isDesired !== wanted) pub.setSubscribed(wanted);
      }
    }
  }

  // A receive-only session watches our actual encrypted camera publication.
  // The SFU forwards the existing encoding; the preview never publishes.
  async startPreview(call) {
    const preview = call.preview = {};
    const active = () => this.call === call && call.preview === preview;
    const failed = () => {
      if (!active() || preview.failed) return;
      preview.failed = true;
      this.previewStream = null;
      disconnect(preview);
      this.rtc.changed();
    };
    try {
      const { token } = await this.ticket(true);
      if (!active()) return;
      const sdk = call.sdk;
      const relay = await encryptedRelay(sdk, this.key, preview);
      if (!active()) { disconnect(preview); return; }
      const wanted = (p, pub) => p.identity === this.identity && pub.source === "camera" && pub.isEncrypted;
      const subscribe = () => {
        if (!active()) return;
        for (const p of relay.remoteParticipants.values()) {
          for (const pub of p.videoTrackPublications.values()) {
            if (wanted(p, pub) && !pub.isDesired) pub.setSubscribed(true);
          }
        }
      };
      relay.on(sdk.RoomEvent.TrackPublished, subscribe);
      relay.on(sdk.RoomEvent.Reconnected, subscribe);
      relay.on(sdk.RoomEvent.TrackSubscribed, (track, pub, p) => {
        if (!active() || !wanted(p, pub)) { pub.setSubscribed(false); return; }
        this.previewStream = new MediaStream([track.mediaStreamTrack]);
        this.rtc.changed();
      });
      relay.on(sdk.RoomEvent.TrackUnsubscribed, track => {
        if (active() && this.previewStream?.getVideoTracks()[0] === track.mediaStreamTrack) {
          this.previewStream = null; this.rtc.changed();
        }
      });
      relay.on(sdk.RoomEvent.Disconnected, failed);
      preview.worker.addEventListener("error", failed);
      await relay.setE2EEEnabled(true);
      if (!active()) return;
      await relay.connect(call.url, token, call.options);
      if (!active()) { disconnect(preview); return; }
      subscribe();
    } catch { failed(); }
  }

  stopPreview(call) {
    const preview = call?.preview;
    if (preview) { call.preview = null; disconnect(preview); }
    this.previewStream = null;
  }

  update() {
    this.subscribe();
    const call = this.call;
    if (!call || !this.identity) return;
    if (!this.rtc.camera && call.preview) this.stopPreview(call);
    call.writes = call.writes.then(async () => {
      for (const [source, track] of [
        ["camera", this.rtc.camera?.getVideoTracks()[0]],
        ["screen_share", this.rtc.display?.getVideoTracks()[0]],
        ["screen_share_audio", this.rtc.shareAudio],
      ]) {
        if (this.call !== call) return;
        const local = call.relay.localParticipant;
        const previous = call.tracks.get(source);
        if (previous === track) continue;
        if (previous) await local.unpublishTrack(previous, false);
        call.tracks.delete(source);
        if (track && track.readyState === "live" && this.call === call) {
          if (!local.isE2EEEnabled) throw new Error("Encryption unavailable");
          const publication = await local.publishTrack(track, { source, name: source, simulcast: false,
            backupCodec: false, degradationPreference: source === "screen_share" ? "maintain-resolution" : "balanced" });
          if (!publication.isEncrypted) throw new Error("Encryption unavailable");
          call.tracks.set(source, track);
          if (source === "camera" && this.call === call && this.rtc.camera && !call.preview) this.startPreview(call);
        }
      }
    }).catch(() => this.fail(call, "Could not publish encrypted media."));
  }

  fail(call, message, retry = true) {
    if (this.call !== call) return;
    const attempts = this.attempts;
    this.leave();
    this.error = message;
    if (retry && this.rtc.inCall && this.rtc.id && this.rtc.broker === this) {
      const seconds = Math.min(30, 2 ** Math.min(attempts + 1, 5));
      this.attempts = attempts + 1;
      this.error += " Retrying in " + seconds + "s.";
      this.retryTimer = setTimeout(() => this.join(true), seconds * 1000);
    }
    this.rtc.update();
  }

  leave() {
    clearTimeout(this.retryTimer);
    clearTimeout(this.stableTimer);
    this.attempts = 0;
    const call = this.call;
    this.call = null;
    this.identity = null;
    this.error = "";
    this.streams.clear();
    this.stopPreview(call);
    disconnect(call);
  }
}
