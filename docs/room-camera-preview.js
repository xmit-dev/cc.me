// In direct calls every peer has its own WebRTC encoding. Use a local
// encode/decode pair and follow the first active sender's codec and limits.
export class DirectCameraPreview {
  constructor(rtc) { this.rtc = rtc; }

  setTrack(track) {
    if (track === this.track) return;
    this.close();
    this.track = track;
    if (track) this.start(track).catch(() => {
      if (this.track === track) { this.close(); this.track = track; this.failed = true; this.rtc.changed(); }
    });
  }

  async start(track) {
    const tx = this.tx = new RTCPeerConnection({ iceServers: [] });
    const rx = this.rx = new RTCPeerConnection({ iceServers: [] });
    const live = () => this.tx === tx;
    // Exchange ICE only between the two endpoints inside this browser.
    const pending = new Map([[tx, []], [rx, []]]);
    for (const [from, to] of [[tx, rx], [rx, tx]]) {
      from.onicecandidate = ({ candidate }) => {
        if (!candidate || !live()) return;
        if (to.remoteDescription) to.addIceCandidate(candidate).catch(() => {});
        else pending.get(to).push(candidate);
      };
    }
    rx.ontrack = ({ track: decoded }) => {
      if (!live()) return;
      this.stream = new MediaStream([decoded]);
      this.rtc.changed();
    };
    const transceiver = tx.addTransceiver(track, { direction: "sendonly" });
    let activeCodec = "";
    const negotiate = async () => {
      await tx.setLocalDescription(await tx.createOffer());
      if (!live()) return;
      await rx.setRemoteDescription(tx.localDescription);
      for (const candidate of pending.get(rx).splice(0)) await rx.addIceCandidate(candidate);
      await rx.setLocalDescription(await rx.createAnswer());
      if (!live()) return;
      await tx.setRemoteDescription(rx.localDescription);
      for (const candidate of pending.get(tx).splice(0)) await tx.addIceCandidate(candidate);
    };
    await negotiate();
    const follow = async () => {
      if (!live()) return;
      try {
        const peer = Array.from(this.rtc.peers.values()).find(p => p.ready && p.videoSender?.track === track);
        if (!peer) return;
        const stats = await peer.videoSender.getStats();
        const sent = Array.from(stats.values()).find(s => s.type === "outbound-rtp" && s.kind === "video" && s.framesEncoded);
        if (!sent || !live()) return;
        const codec = stats.get(sent.codecId);
        if (codec && activeCodec !== codec.mimeType && transceiver.setCodecPreferences) {
          const codecs = RTCRtpSender.getCapabilities("video").codecs;
          const match = codecs.filter(c => c.mimeType === codec.mimeType && (!codec.sdpFmtpLine || c.sdpFmtpLine === codec.sdpFmtpLine));
          if (match.length) {
            transceiver.setCodecPreferences([...match, ...codecs.filter(c => !match.includes(c))]);
            await negotiate();
          }
          activeCodec = codec.mimeType;
        }
        if (!live()) return;
        const params = transceiver.sender.getParameters();
        const enc = params.encodings[0];
        const settings = track.getSettings();
        if (enc && sent.frameWidth && sent.frameHeight) {
          enc.scaleResolutionDownBy = Math.max(1, settings.width / sent.frameWidth, settings.height / sent.frameHeight);
          if (sent.targetBitrate > 0) enc.maxBitrate = Math.round(sent.targetBitrate);
          if (sent.framesPerSecond > 0) enc.maxFramerate = sent.framesPerSecond;
          await transceiver.sender.setParameters(params);
        }
      } finally {
        if (live()) this.timer = setTimeout(() => follow().catch(() => {}), 1500);
      }
    };
    await follow().catch(() => {});
  }

  close() {
    clearTimeout(this.timer);
    this.tx?.close(); this.rx?.close();
    this.tx = this.rx = this.track = this.stream = null;
    this.failed = false;
  }
}
