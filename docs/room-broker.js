// One encrypted RTP publication per source. Chat, audio and file transfers use the peer mesh.
export class VideoBroker {
  constructor(rtc, ticket, key) {
    this.rtc = rtc;
    this.ticket = ticket;
    this.key = key;
    this.streams = new Map();
  }

  async join() {
    this.leave();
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
      const provider = new sdk.ExternalE2EEKeyProvider();
      await provider.setKey(this.key.buffer);
      if (this.call !== call) return;
      const worker = call.worker = new Worker(new URL("./livekit/worker.js", import.meta.url));
      const relay = call.relay = new sdk.Room({
        encryption: { keyProvider: provider, worker },
        publishDefaults: { videoCodec: "vp8", simulcast: false, backupCodec: false },
        disconnectOnPageLeave: false,
      });
      const failed = () => this.fail(call, "Encrypted video disconnected. Retry to rejoin.");
      worker.addEventListener("error", failed);
      relay.on(sdk.RoomEvent.Disconnected, failed);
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
      await relay.connect(url.origin, token, { autoSubscribe: false, rtcConfig: { iceServers: this.rtc.iceServers } });
      if (this.call !== call) { await relay.disconnect(false); return; }
      if (!relay.localParticipant.isE2EEEnabled) throw new Error("Video encryption unavailable.");
      this.identity = identity;
      this.rtc.update();
    } catch (error) {
      this.fail(call, error.message?.startsWith("This browser") ? error.message : "Could not connect encrypted video. Retry to rejoin.");
    }
  }

  accepts(identity, source) {
    return this.rtc.inCall && this.rtc.receiveVideo && ["camera", "screen_share"].includes(source) &&
      Array.from(this.rtc.peers.values()).some(p => p.ready && p.voice && p.brokerId === identity);
  }

  subscribe() {
    for (const p of this.call?.relay?.remoteParticipants.values() || []) {
      for (const pub of p.videoTrackPublications.values()) {
        const wanted = pub.isEncrypted && this.accepts(p.identity, pub.source);
        if (pub.isDesired !== wanted) pub.setSubscribed(wanted);
      }
    }
  }

  update() {
    this.subscribe();
    const call = this.call;
    if (!call || !this.identity) return;
    call.writes = call.writes.then(async () => {
      for (const [kind, source] of [["camera", "camera"], ["display", "screen_share"]]) {
        if (this.call !== call) return;
        const local = call.relay.localParticipant;
        const track = this.rtc[kind]?.getVideoTracks()[0];
        const previous = call.tracks.get(kind);
        if (previous === track) continue;
        if (previous) await local.unpublishTrack(previous, false);
        call.tracks.delete(kind);
        if (track && track.readyState === "live" && this.call === call) {
          if (!local.isE2EEEnabled) throw new Error("Encryption unavailable");
          const publication = await local.publishTrack(track, { source, name: kind, simulcast: false,
            backupCodec: false, degradationPreference: kind === "display" ? "maintain-resolution" : "balanced" });
          if (!publication.isEncrypted) throw new Error("Encryption unavailable");
          call.tracks.set(kind, track);
        }
      }
    }).catch(() => this.fail(call, "Could not publish encrypted video. Retry to rejoin."));
  }

  fail(call, message) {
    if (this.call !== call) return;
    this.leave();
    this.error = message;
    this.rtc.update();
  }

  leave() {
    const call = this.call;
    this.call = null;
    this.identity = null;
    this.error = "";
    this.streams.clear();
    if (call?.relay) call.relay.disconnect(false).catch(() => {}).finally(() => call.worker.terminate());
    else call?.worker?.terminate();
  }
}
