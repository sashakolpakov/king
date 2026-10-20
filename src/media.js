import { KIND, isAudioKind } from './packet.js';
import { AudioPacketEncoder, AudioPacketDecoder, AudioReorderBuffer, PCM_AUDIO, OPUS_AUDIO, probeAudioCodecs, selectAudioCodec } from './codecs/opus.js';

const WIDTH = 320;
const HEIGHT = 180;
const FPS = 12;
const AUDIO_RATE = 16000;
const later = (a, b) => a !== b && ((a - b) >>> 0) < 0x80000000;
export function videoBudget(participants) {
  if (participants >= 7) return { bitrate: 80000, fps: 8 };
  if (participants >= 5) return { bitrate: 120000, fps: 10 };
  return { bitrate: 160000, fps: FPS };
}

// Inspect the actual JPEG dimensions before handing compressed data to an image
// decoder. An envelope alone must not let a small packet allocate a huge bitmap.
export function jpegDimensions(bytes) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 3 < bytes.length) {
    if (bytes[offset++] !== 0xff) return null;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0xda || marker === 0xd9) return null;
    if (marker === 0x01 || marker >= 0xd0 && marker <= 0xd7) continue;
    if (offset + 2 > bytes.length) return null;
    const length = bytes[offset] * 256 + bytes[offset + 1];
    if (length < 2 || offset + length > bytes.length) return null;
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      if (length < 8) return null;
      return { width: bytes[offset + 5] * 256 + bytes[offset + 6], height: bytes[offset + 3] * 256 + bytes[offset + 4] };
    }
    offset += length;
  }
  return null;
}

// One local capture pipeline and a bounded decoder/jitter buffer per remote
// participant. The transport hands this class complete, encoded frames.
export class MediaRuntime {
  constructor({ onEncoded, onFrame, onError, onStats, onDiagnostic, onCapabilities } = {}) {
    this.onEncoded = onEncoded || (() => {});
    this.onFrame = onFrame || ((_id, frame) => frame.close());
    this.onError = onError || (() => {});
    this.onStats = onStats || (() => {});
    this.onDiagnostic = onDiagnostic || (() => {});
    this.onCapabilities = onCapabilities || (() => {});
    this.active = false;
    this.microphone = true;
    this.camera = true;
    this.videoCodec = 'jpeg';
    this.capabilities = { vp8: false, audio: { pcm: true, opus: { encode: [], decode: [] } } };
    this.audioSelection = selectAudioCodec(null);
    this.audioEncodingRevision = 0;
    this.videoBudget = videoBudget(1);
    this.nominalVideoBudget = { ...this.videoBudget };
    this.videoScale = 1;
    this.videoReorderWaitMs = 200;
    this.audioLeadSeconds = .025;
    this.networkRttMs = 0;
    this.videoEncodingRevision = 0;
    this.audioPeers = new Map();
    this.peerMuted = new Map();
    this.videoPeers = new Map();
    this.remotePresence = new Map();
    this.captureRevision = 0;
    this.captureMessages = 0;
    this.videoCount = 0;
    this.stats = { audioPackets: 0, videoFrames: 0, decodedAudio: 0, playedAudio: 0, completedAudio: 0, concealedAudio: 0, completedConcealedAudio: 0, decodedVideo: 0, audioLevel: 0, audioState: 'closed', videoCodec: 'jpeg', audioCodec: PCM_AUDIO, audioUnderruns: 0, audioSkipped: 0, videoErrors: 0 };
  }

  diagnostics() {
    const now = this.audioContext?.currentTime || 0;
    return { active: this.active, audioState: this.audioContext?.state || 'closed', audioSampleRate: this.audioContext?.sampleRate ?? null,
      captureMode: this.captureNode?.port ? 'worklet' : this.captureNode ? 'script' : null,
      captureMessages: this.captureMessages, lastCaptureMessageAt: this.lastCaptureMessageAt ?? null,
      captureRms: this.captureRms ?? null,
      microphone: this.microphone, camera: this.camera, codec: this.videoCodec,
      audioCodec: this.stats.audioCodec, audioEncoder: this.audioPacketEncoder ? { ...this.audioPacketEncoder.stats } : null,
      audioCapabilities: this.capabilities.audio, videoBudget: { ...this.videoBudget },
      nominalVideoBudget: { ...this.nominalVideoBudget }, videoScale: this.videoScale,
      networkRttMs: this.networkRttMs, videoReorderWaitMs: this.videoReorderWaitMs, audioLeadMs: this.audioLeadSeconds * 1000,
      tracks: (this.stream?.getTracks() || []).map(track => ({ kind: track.kind, enabled: track.enabled, muted: track.muted, readyState: track.readyState })),
      videoSource: this.video ? { readyState: this.video.readyState, paused: this.video.paused, currentTime: this.video.currentTime,
        decodedFrames: this.video.getVideoPlaybackQuality?.().totalVideoFrames ?? null } : null,
      lastAudioCaptureAt: this.lastAudioCaptureAt ?? null, lastVideoCaptureAt: this.lastVideoCaptureAt ?? null,
      audio: [...this.audioPeers].map(([peerId, peer]) => ({ peerId, received: peer.received, scheduled: peer.scheduled,
        muted: this.isPeerMuted(peerId), gain: peer.gain?.gain.value ?? (this.isPeerMuted(peerId) ? 0 : 0.7),
        completed: peer.completed, queuedPackets: peer.packets.size, scheduledAheadMs: Math.max(0, (peer.nextTime - now) * 1000),
        latePackets: peer.latePackets || 0,
        concealed: peer.concealed || 0, completedConcealed: peer.completedConcealed || 0,
        codec: peer.kind === KIND.OPUS ? OPUS_AUDIO : PCM_AUDIO, decoderErrors: peer.decoderErrors || 0,
        compressedQueuedPackets: peer.opusReorder?.packets.size || 0, compressedReorder: peer.opusReorder ? { ...peer.opusReorder.stats } : null,
        decoder: peer.audioDecoder ? { ...peer.audioDecoder.stats } : null,
        playingSources: peer.sources.size, level: peer.level, lastReceivedAt: peer.lastReceivedAt,
        lastScheduledAt: peer.lastScheduledAt ?? null, lastCompletedAt: peer.lastCompletedAt ?? null,
        underruns: peer.underruns, skipped: peer.skipped, queueDrops: peer.queueDrops })),
      video: [...this.videoPeers].map(([peerId, peer]) => ({ peerId, received: peer.received, decoded: peer.decoded,
        errors: peer.errors, codec: peer.kind === KIND.VP8 ? 'vp8' : 'jpeg', waitingKey: peer.waitingKey,
        sequence: peer.sequence, lastReceivedAt: peer.lastReceivedAt, lastDecodedAt: peer.lastDecodedAt ?? null,
        reorderFrames: peer.queue?.size || 0 })),
    };
  }

  async start(stream) {
    this.active = true;
    this.stream = stream;
    this.trackListeners = [];
    for (const track of stream.getTracks()) {
      for (const type of ['ended', 'mute', 'unmute']) {
        const listener = () => this.onDiagnostic('capture-track', { eventType: type, kind: track.kind,
          enabled: track.enabled, muted: track.muted, readyState: track.readyState });
        track.addEventListener(type, listener); this.trackListeners.push({ track, type, listener });
      }
    }
    this.visibilityHandler = () => {
      this.onDiagnostic('visibility', { state: document.visibilityState, audioState: this.audioContext?.state || 'closed' });
      if (document.visibilityState === 'visible') { this.requestKeyFrame(); this.tick(); }
    };
    document.addEventListener('visibilitychange', this.visibilityHandler);
    this.microphone = stream.getAudioTracks().some(track => track.enabled);
    this.camera = stream.getVideoTracks().some(track => track.enabled);
    const audio = this.startAudio().catch(error => this.onError(`Audio setup: ${error.message}`));
    const audioCapabilities = probeAudioCodecs().then(capabilities => { if (this.active) this.capabilities.audio = capabilities; });
    if (stream.getVideoTracks().length) {
      this.canvas = document.createElement('canvas');
      this.canvas.width = WIDTH; this.canvas.height = HEIGHT;
      this.context = this.canvas.getContext('2d', { alpha: false });
      this.video = document.createElement('video');
      this.video.muted = true; this.video.playsInline = true;
      this.video.srcObject = new MediaStream(stream.getVideoTracks());
      await this.video.play().catch(error => this.onError(`Camera playback: ${error.message}`));
    }
    if ('VideoEncoder' in globalThis && 'VideoDecoder' in globalThis && 'VideoFrame' in globalThis) {
      try {
        const [encoder, decoder] = await Promise.all([
          VideoEncoder.isConfigSupported({ codec: 'vp8', width: WIDTH, height: HEIGHT, bitrate: 160000, framerate: FPS, latencyMode: 'realtime' }),
          VideoDecoder.isConfigSupported({ codec: 'vp8', codedWidth: WIDTH, codedHeight: HEIGHT, optimizeForLatency: true }),
        ]);
        this.capabilities.vp8 = encoder.supported && decoder.supported;
      } catch { /* Independent JPEG frames work without WebCodecs. */ }
    }
    await Promise.all([audio, audioCapabilities]);
    if (!this.active) return;
    this.videoCount = 0;
    this.videoTimer = setTimeout(() => this.captureVideo(), 0);
    this.audioTimer = setInterval(() => this.playAudio(), 20);
  }

  async startAudio() {
    const Context = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!Context) throw new Error('Web Audio is unavailable in this browser');
    this.audioContext = new Context({ latencyHint: 'interactive' });
    this.audioContext.onstatechange = () => {
      this.stats.audioState = this.audioContext?.state || 'closed';
      this.onDiagnostic('audio-state', { state: this.stats.audioState });
      this.onStats(this.stats);
    };
    this.output = this.audioContext.createDynamicsCompressor();
    this.output.threshold.value = -12; this.output.knee.value = 18; this.output.ratio.value = 6;
    this.output.attack.value = 0.003; this.output.release.value = 0.15;
    this.output.connect(this.audioContext.destination);
    this.resumeAudio();
    if (this.stream.getAudioTracks().length) {
      this.audioSource = this.audioContext.createMediaStreamSource(new MediaStream(this.stream.getAudioTracks()));
      this.captureAnalyser = this.audioContext.createAnalyser();
      this.captureAnalyser.fftSize = 512;
      this.captureSamples = new Float32Array(this.captureAnalyser.fftSize);
      this.audioSource.connect(this.captureAnalyser);
    }
    this.captureStartedAt = Date.now();
    try {
      await this.audioContext.audioWorklet.addModule(new URL('./audio-worklet.js', import.meta.url));
      if (!this.active) return;
      this.captureNode = new AudioWorkletNode(this.audioContext, 'king-capture', { channelCount: 1, channelCountMode: 'explicit', numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
      this.captureNode.port.onmessage = ({ data }) => this.receiveCapture(data);
      this.captureNode.port.postMessage({ enabled: this.microphone, revision: this.captureRevision, protocol: 2, clock: true });
      const node = this.captureNode;
      node.onprocessorerror = () => {
        if (!this.active || this.captureNode !== node) return;
        this.onDiagnostic('capture-processor-error', { reason: 'worklet-processor-failed' });
        try { this.useScriptCapture('worklet-processor-failed'); }
        catch (error) { this.onDiagnostic('capture-error', { reason: error.name || 'fallback-failed' }); this.onError('The microphone processor stopped. Leave and rejoin to retry capture.'); }
      };
    } catch (error) {
      if (!this.active) return;
      this.useScriptCapture(error.name || 'worklet-unavailable');
      return;
    }
    this.captureAnalyser?.connect(this.captureNode);
    this.captureNode.connect(this.audioContext.destination);
  }

  useScriptCapture(reason) {
    const previous = this.captureNode;
    if (previous) {
      previous.onprocessorerror = null;
      if (previous.port) { previous.port.onmessage = null; previous.port.close(); }
      try { this.captureAnalyser?.disconnect(previous); } catch {}
      previous.disconnect();
    }
    const node = this.audioContext.createScriptProcessor(4096, 1, 1);
    this.captureNode = node;
    let position = 0, sum = 0, remaining = this.audioContext.sampleRate / AUDIO_RATE;
    let revision = this.captureRevision;
    const ratio = remaining;
    let bytes = new ArrayBuffer(1280), view = new DataView(bytes);
    node.onaudioprocess = event => {
      event.outputBuffer.getChannelData(0).fill(0);
      this.tick();
      if (revision !== this.captureRevision) {
        revision = this.captureRevision; position = 0; sum = 0; remaining = ratio;
        bytes = new ArrayBuffer(1280); view = new DataView(bytes);
      }
      if (!this.active || !this.microphone) { position = 0; sum = 0; remaining = ratio; return; }
      for (const sample of event.inputBuffer.getChannelData(0)) {
        let weight = 1;
        while (weight > 1e-8) {
          const used = Math.min(weight, remaining);
          sum += sample * used; remaining -= used; weight -= used;
          if (remaining < 1e-8) {
            view.setInt16(position++ * 2, Math.round(Math.max(-1, Math.min(1, sum / ratio)) * 32767), true);
            sum = 0; remaining = ratio;
            if (position === 640) { this.sendAudio(bytes); bytes = new ArrayBuffer(1280); view = new DataView(bytes); position = 0; }
          }
        }
      }
    };
    this.captureAnalyser?.connect(node);
    node.connect(this.audioContext.destination);
    this.onDiagnostic('capture-fallback', { reason });
  }

  checkCaptureHealth() {
    if (!this.active) return;
    if (this.captureAnalyser) {
      this.captureAnalyser.getFloatTimeDomainData(this.captureSamples);
      let energy = 0;
      for (const value of this.captureSamples) energy += value * value;
      this.captureRms = Math.sqrt(energy / this.captureSamples.length);
    }
    const hasLiveInput = this.stream?.getAudioTracks().some(track => track.readyState === 'live' && track.enabled && !track.muted);
    if (this.microphone && hasLiveInput && this.audioContext?.state === 'running' && Date.now() - (this.lastAudioCaptureAt || this.captureStartedAt) > 2000) {
      this.onDiagnostic('capture-stalled', { reason: 'no-audio-packets', captureMode: this.captureNode?.port ? 'worklet' : 'script',
        messages: this.captureMessages, sourceRms: this.captureRms ?? 0,
        lastMessageAgoMs: this.lastCaptureMessageAt ? Date.now() - this.lastCaptureMessageAt : null });
    }
  }

  tick() {
    if (!this.active) return;
    this.playAudio();
    this.drainVideos();
    if (!this.nextVideoAt || performance.now() >= this.nextVideoAt) this.captureVideo();
  }

  receiveCapture(data) {
    this.captureMessages++; this.lastCaptureMessageAt = Date.now();
    if (data instanceof ArrayBuffer) this.sendAudio(data);
    else if (data?.type === 'audio' && data.buffer instanceof ArrayBuffer && data.revision === this.captureRevision) this.sendAudio(data.buffer);
    else if (data?.type === 'tick') this.tick();
  }

  resumeAudio() { return this.audioContext?.resume().catch(error => this.onError(`Audio playback: ${error.message}`)); }

  sendAudio(buffer) {
    if (!this.active || !this.microphone) return;
    this.lastAudioCaptureAt = Date.now();
    this.stats.audioPackets++;
    const timestamp = Math.round(performance.now() * 1000);
    if (!this.audioPacketEncoder) this.resetAudioEncoder();
    this.audioPacketEncoder?.encode(buffer, timestamp);
  }

  setAudioCodec(selection) {
    if (selection.codec === this.audioSelection.codec && selection.sampleRate === this.audioSelection.sampleRate && selection.bitrate === this.audioSelection.bitrate) return;
    this.audioSelection = { ...selection };
    this.resetAudioEncoder();
    this.onDiagnostic('audio-codec', { codec: this.stats.audioCodec, sampleRate: this.audioSelection.sampleRate });
  }

  resetAudioEncoder() {
    const revision = ++this.audioEncodingRevision;
    // Closing, rather than flushing, discards padded tail packets and queued
    // output from a muted or retired capture generation.
    this.audioPacketEncoder?.close(); this.audioPacketEncoder = null;
    this.stats.audioCodec = this.audioSelection.codec;
    if (!this.active || !this.microphone) return;
    this.audioPacketEncoder = new AudioPacketEncoder(this.audioSelection, {
      onPacket: packet => {
        if (!this.active || !this.microphone || revision !== this.audioEncodingRevision) return;
        this.onEncoded({ kind: packet.codec === OPUS_AUDIO ? KIND.OPUS : KIND.AUDIO, payload: packet.payload,
          sampleRate: packet.sampleRate, timestamp: packet.timestampUs });
      },
      onFallback: ({ reason, selection }) => {
        if (!this.active || revision !== this.audioEncodingRevision) return;
        this.audioSelection = selection; this.stats.audioCodec = PCM_AUDIO;
        this.capabilities.audio.opus.encode = [];
        this.onDiagnostic('audio-encoder-fallback', { reason });
        queueMicrotask(() => { if (this.active && revision === this.audioEncodingRevision) this.onCapabilities(); });
      },
    });
  }

  setMicrophone(enabled) {
    this.microphone = Boolean(enabled);
    this.captureRevision++;
    for (const track of this.stream?.getAudioTracks() || []) track.enabled = this.microphone;
    this.captureNode?.port?.postMessage({ enabled: this.microphone, revision: this.captureRevision });
    this.resetAudioEncoder();
    this.onDiagnostic('microphone', { enabled: this.microphone });
  }

  setCamera(enabled) {
    this.camera = Boolean(enabled);
    this.videoEncodingRevision++;
    if (this.encoder && this.encoder.state !== 'closed') this.encoder.close();
    this.encoder = null;
    for (const track of this.stream?.getVideoTracks() || []) track.enabled = this.camera;
    this.requestKeyFrame();
    this.onDiagnostic('camera', { enabled: this.camera });
  }

  setVideoCodec(codec) {
    const desired = codec === 'vp8' && this.capabilities.vp8 ? 'vp8' : 'jpeg';
    if (desired === this.videoCodec) return;
    this.videoCodec = desired;
    this.videoEncodingRevision++;
    this.stats.videoCodec = desired;
    if (this.encoder && this.encoder.state !== 'closed') this.encoder.close();
    this.encoder = null;
    this.requestKeyFrame();
    this.onDiagnostic('video-codec', { codec: desired });
  }

  requestKeyFrame() { this.forceKeyFrame = true; }

  setRoomSize(participants) {
    const budget = videoBudget(participants);
    if (budget.bitrate === this.nominalVideoBudget.bitrate && budget.fps === this.nominalVideoBudget.fps) return;
    this.nominalVideoBudget = budget;
    this.applyVideoBudget();
    this.onDiagnostic('video-budget', { participants, ...this.videoBudget });
  }

  applyVideoBudget() {
    this.videoScale = Math.max(40000 / this.nominalVideoBudget.bitrate, Math.min(1, this.videoScale));
    const budget = { bitrate: Math.round(this.nominalVideoBudget.bitrate * this.videoScale), fps: Math.max(5, Math.round(this.nominalVideoBudget.fps * this.videoScale)) };
    if (budget.bitrate === this.videoBudget.bitrate && budget.fps === this.videoBudget.fps) return;
    this.videoBudget = budget;
    this.videoEncodingRevision++;
    if (this.encoder && this.encoder.state !== 'closed') this.encoder.close();
    this.encoder = null;
    this.requestKeyFrame();
  }

  updateSendPressure({ videoDropped = 0, audioDropped = 0, maxBufferedAmount = 0 } = {}, at = performance.now()) {
    const pressured = videoDropped > 0 || audioDropped > 0 || maxBufferedAmount >= 48 * 1024;
    if (pressured) {
      this.pressureWindows = (this.pressureWindows || 0) + 1;
      this.lastVideoPressureAt = at;
      if (this.pressureWindows >= 2 && at - (this.lastVideoAdaptAt ?? -Infinity) >= 2000) {
        const previous = this.videoScale;
        this.videoScale = Math.max(40000 / this.nominalVideoBudget.bitrate, this.videoScale / 2);
        this.lastVideoAdaptAt = at; this.pressureWindows = 0;
        this.applyVideoBudget();
        if (previous !== this.videoScale) this.onDiagnostic('video-pressure', { ...this.videoBudget });
      }
    } else {
      this.pressureWindows = 0;
      if (this.videoScale < 1 && at - (this.lastVideoPressureAt ?? at) >= 10000 && at - (this.lastVideoAdaptAt ?? -Infinity) >= 10000) {
        this.videoScale = Math.min(1, this.videoScale * 1.2);
        this.lastVideoAdaptAt = at; this.applyVideoBudget();
        this.onDiagnostic('video-recovery', { ...this.videoBudget });
      }
    }
  }

  setNetworkRtt(rttMs) {
    if (!Number.isFinite(rttMs) || rttMs < 0) return;
    this.networkRttMs = Math.min(1000, rttMs);
    this.videoReorderWaitMs = Math.max(200, Math.min(400, Math.round(rttMs * 2 + 40)));
    this.audioLeadSeconds = Math.max(.025, Math.min(.08, rttMs / 1000));
    const holdMs = Math.max(80, Math.min(120, Math.round(rttMs * 1.2)));
    const gapWaitMs = Math.max(45, Math.min(100, Math.round(rttMs)));
    this.audioReorderOptions = { holdMs, gapWaitMs, maxAgeMs: Math.max(240, holdMs + gapWaitMs + 80) };
    for (const peer of this.audioPeers.values()) if (peer.opusReorder) Object.assign(peer.opusReorder, this.audioReorderOptions);
  }

  async captureVideo() {
    if (!this.active || this.captureBusy) return;
    clearTimeout(this.videoTimer);
    this.captureBusy = true;
    const start = performance.now();
    const revision = this.videoEncodingRevision;
    try {
      if (this.camera && this.video?.readyState >= 2) {
        this.context.drawImage(this.video, 0, 0, WIDTH, HEIGHT);
        if (this.videoCodec === 'vp8') {
          if (!this.encoder) {
            const encoderRevision = this.videoEncodingRevision;
            this.encoder = new VideoEncoder({
              output: chunk => {
                if (!this.active || !this.camera || this.videoCodec !== 'vp8' || encoderRevision !== this.videoEncodingRevision) return;
                const payload = new Uint8Array(chunk.byteLength);
                chunk.copyTo(payload);
                this.stats.videoFrames++;
                this.lastVideoCaptureAt = Date.now();
                this.onEncoded({ kind: KIND.VP8, payload, timestamp: chunk.timestamp, key: chunk.type === 'key', width: WIDTH, height: HEIGHT });
              },
              error: error => { if (!this.active || encoderRevision !== this.videoEncodingRevision) return; this.onDiagnostic('encoder-error', { reason: error.name || 'encode-failed' }); this.capabilities.vp8 = false; this.setVideoCodec('jpeg'); this.onCapabilities(); },
            });
            this.encoder.configure({ codec: 'vp8', width: WIDTH, height: HEIGHT, bitrate: this.videoBudget.bitrate, framerate: this.videoBudget.fps, latencyMode: 'realtime' });
            this.encoderNeedsKeyFrame = true;
          }
          if (this.encoder.encodeQueueSize < 2) {
            const elapsed = start - (this.lastKeyFrameAt ?? -Infinity);
            const keyFrame = elapsed >= 1000 || (this.forceKeyFrame || this.encoderNeedsKeyFrame) && elapsed >= 250;
            // A replacement encoder must start with a keyframe; waiting until
            // its slot avoids topology churn creating an unbounded burst.
            if (!this.encoderNeedsKeyFrame || keyFrame) {
              const frame = new VideoFrame(this.canvas, { timestamp: Math.round(performance.now() * 1000) });
              try {
                this.encoder.encode(frame, { keyFrame });
                if (keyFrame) { this.lastKeyFrameAt = start; this.forceKeyFrame = false; this.encoderNeedsKeyFrame = false; }
              } finally { frame.close(); }
            }
          }
        } else {
          const blob = await new Promise(resolve => this.canvas.toBlob(resolve, 'image/jpeg', 0.38));
          if (blob && this.active && this.camera && revision === this.videoEncodingRevision) {
            const payload = new Uint8Array(await blob.arrayBuffer());
            if (this.active && this.camera && this.videoCodec === 'jpeg' && revision === this.videoEncodingRevision) { this.stats.videoFrames++; this.lastVideoCaptureAt = Date.now(); this.onEncoded({ kind: KIND.JPEG, payload, timestamp: Math.round(performance.now() * 1000), key: true, width: WIDTH, height: HEIGHT }); }
          }
        }
      }
    } catch (error) {
      this.onDiagnostic('capture-error', { reason: error.name || 'capture-failed' });
      if (this.videoCodec === 'vp8') { this.capabilities.vp8 = false; this.setVideoCodec('jpeg'); this.onCapabilities(); }
      else this.onError(`Video capture: ${error.message}`);
    }
    this.captureBusy = false;
    this.nextVideoAt = start + 1000 / (this.videoCodec === 'vp8' ? this.videoBudget.fps : Math.min(8, this.videoBudget.fps));
    if (this.active) this.videoTimer = setTimeout(() => this.captureVideo(), Math.max(0, this.nextVideoAt - performance.now()));
  }

  receive(packet) {
    if (!this.active) return;
    if (isAudioKind(packet.kind)) this.receiveAudio(packet);
    else if (packet.kind === KIND.JPEG || packet.kind === KIND.VP8) this.receiveVideo(packet);
  }

  setRemotePresence(id, presence, timestamp) {
    const previous = this.remotePresence.get(id) || {};
    this.remotePresence.set(id, { microphone: presence.microphone, camera: presence.camera,
      audioCutoff: presence.microphone === false ? timestamp : previous.audioCutoff,
      videoCutoff: presence.camera === false ? timestamp : previous.videoCutoff });
    if (presence.microphone === false) {
      const peer = this.audioPeers.get(id);
      if (peer) {
        this.resetPeerAudio(peer);
      }
    }
  }

  setPeerMuted(id, muted) {
    this.peerMuted.set(id, Boolean(muted));
    const peer = this.audioPeers.get(id);
    if (peer?.gain) peer.gain.gain.value = muted ? 0 : 0.7;
    this.onDiagnostic('peer-playback-mute', { peerId: id, muted: Boolean(muted) });
  }

  isPeerMuted(id) { return this.peerMuted.get(id) === true; }

  resetPeerAudio(peer) {
    peer.audioGeneration = (peer.audioGeneration || 0) + 1;
    peer.audioDecoder?.close(); peer.audioDecoder = null;
    peer.opusReorder?.clear(); peer.opusReorder = null;
    peer.packets.clear();
    for (const source of peer.sources) { source.kingCanceled = true; try { source.stop(); } catch {} }
    peer.nextTime = 0; peer.started = false; peer.missingSince = 0;
    peer.startupTrimmed = false;
    peer.lastGoodAudio = null; peer.concealmentRun = 0;
  }

  receiveAudio(packet) {
    if (!this.audioContext) return;
    if (packet.timestamp <= (this.remotePresence.get(packet.origin)?.audioCutoff ?? -1)) return;
    if (packet.kind === KIND.OPUS && !this.capabilities.audio.opus.decode.includes(packet.sampleRate)) return;
    const now = performance.now();
    let peer = this.audioPeers.get(packet.origin);
    if (!peer) {
      peer = { packets: new Map(), expected: packet.sequence, arrival: now, nextTime: 0, started: false, sources: new Set(), missingSince: 0,
        kind: packet.kind, sampleRate: packet.sampleRate || AUDIO_RATE, codecSequence: packet.sequence, audioGeneration: 0,
        received: 0, scheduled: 0, completed: 0, underruns: 0, skipped: 0, queueDrops: 0, lastReceiveMono: now, lastReceivedAt: Date.now() };
      this.audioPeers.set(packet.origin, peer);
    }
    if (peer.kind !== packet.kind || peer.sampleRate !== (packet.sampleRate || AUDIO_RATE)) {
      // PCM and Opus share one sender sequence. An old packet cannot switch
      // playback back to a retired codec after a newer transition arrived.
      if (!later(packet.sequence, peer.codecSequence)) return;
      this.resetPeerAudio(peer);
      peer.kind = packet.kind; peer.sampleRate = packet.sampleRate || AUDIO_RATE;
      peer.expected = packet.sequence; peer.arrival = now;
    }
    if (now - peer.lastReceiveMono > 500) {
      // Silence does not make an old delayed packet a new playback epoch.
      if (!later(packet.sequence, peer.codecSequence)) { peer.latePackets = (peer.latePackets || 0) + 1; return; }
      this.resetPeerAudio(peer); peer.expected = packet.sequence; peer.arrival = now;
    }
    if (later(packet.sequence, peer.codecSequence)) peer.codecSequence = packet.sequence;
    if (packet.kind === KIND.OPUS) {
      if (!peer.opusReorder) {
        peer.expected = packet.sequence; peer.arrival = now;
        const generation = peer.audioGeneration;
        peer.audioDecoder = new AudioPacketDecoder({ sampleRate: packet.sampleRate,
          onAudio: audio => {
            if (!this.active || this.audioPeers.get(packet.origin) !== peer || generation !== peer.audioGeneration ||
              audio.timestampUs <= (this.remotePresence.get(packet.origin)?.audioCutoff ?? -1)) return;
            // The compressed reorder already held the initial jitter window.
            if (!peer.started) peer.arrival = performance.now() - 80;
            this.queueDecodedAudio(peer, packet.origin, audio.sequence, audio.samples, audio.sampleRate);
          },
          onError: error => {
            if (!this.active || generation !== peer.audioGeneration) return;
            peer.decoderErrors = (peer.decoderErrors || 0) + 1;
            peer.audioDecoder?.reset();
            this.onDiagnostic('audio-decoder-error', { peerId: packet.origin, reason: error.name || 'opus-decode-failed' });
            const failures = this.audioDecodeFailures ||= new Map();
            const previous = failures.get(packet.sampleRate);
            const count = previous && Date.now() - previous.at < 10000 ? previous.count + 1 : 1;
            failures.set(packet.sampleRate, { at: Date.now(), count });
            if (error.name === 'NotSupportedError' || count >= 3) {
              this.capabilities.audio.opus.decode = this.capabilities.audio.opus.decode.filter(rate => rate !== packet.sampleRate);
              for (const affected of this.audioPeers.values()) {
                if (affected.kind === KIND.OPUS && affected.sampleRate === packet.sampleRate) this.resetPeerAudio(affected);
              }
              this.onDiagnostic('audio-decoder-fallback', { peerId: packet.origin, sampleRate: packet.sampleRate, reason: error.name || 'repeated-decode-failure' });
              this.onCapabilities();
            }
          },
        });
        peer.opusReorder = new AudioReorderBuffer({
          ...this.audioReorderOptions,
          onPacket: value => peer.audioDecoder?.decode(value),
          onReset: () => peer.audioDecoder?.reset(),
        });
      }
      const accepted = peer.opusReorder.push({ codec: OPUS_AUDIO, payload: packet.payload, sampleRate: packet.sampleRate,
        channels: 1, durationUs: 40000, timestampUs: packet.timestamp, sequence: packet.sequence }, now);
      if (accepted) { peer.received++; peer.lastReceivedAt = Date.now(); peer.lastReceiveMono = now; }
      this.playAudio();
      return;
    }
    if (!this.acceptAudioSequence(peer, packet.sequence, now)) return;
    if (peer.packets.has(packet.sequence)) return;
    const samples = new Float32Array(packet.payload.byteLength / 2);
    const view = new DataView(packet.payload.buffer, packet.payload.byteOffset, packet.payload.byteLength);
    for (let index = 0; index < samples.length; index++) samples[index] = view.getInt16(index * 2, true) / 32768;
    peer.received++; peer.lastReceivedAt = Date.now(); peer.lastReceiveMono = now;
    this.queueDecodedAudio(peer, packet.origin, packet.sequence, samples, AUDIO_RATE);
  }

  acceptAudioSequence(peer, sequence, now = performance.now()) {
    if (!later(peer.expected, sequence)) return true;
    if (!peer.started && !peer.startupTrimmed && now - peer.arrival < 80 && ((peer.expected - sequence) >>> 0) < 5) {
      peer.expected = sequence; return true;
    }
    peer.latePackets = (peer.latePackets || 0) + 1;
    return false;
  }

  pruneLateAudio(peer) {
    for (const sequence of peer.packets.keys()) {
      if (later(peer.expected, sequence)) { peer.packets.delete(sequence); peer.latePackets = (peer.latePackets || 0) + 1; }
    }
  }

  queueDecodedAudio(peer, peerId, sequence, samples, sampleRate) {
    if (!this.acceptAudioSequence(peer, sequence)) return;
    if (peer.packets.has(sequence)) return;
    let energy = 0;
    for (const value of samples) energy += value * value;
    this.stats.audioLevel = Math.sqrt(energy / samples.length);
    peer.level = this.stats.audioLevel;
    this.stats.decodedAudio++;
    peer.packets.set(sequence, { samples, sampleRate });
    if (peer.packets.size > 12) {
      this.pruneLateAudio(peer);
      const sequences = [...peer.packets.keys()].sort((a, b) => ((a - peer.expected) >>> 0) - ((b - peer.expected) >>> 0));
      while (sequences.length > 5) { peer.packets.delete(sequences.shift()); peer.queueDrops++; }
      peer.expected = sequences[0];
      peer.startupTrimmed = true;
      this.onDiagnostic('audio-queue-trim', { peerId, dropped: peer.queueDrops });
    }
    // Network events are not subject to hidden-tab timer clamping. Schedule on
    // arrival as well as on the audio render clock, never solely on setInterval.
    this.playAudio();
  }

  concealedFrame(peer) {
    const previous = peer.lastGoodAudio;
    if (!previous || (peer.concealmentRun || 0) >= 2) return null;
    const length = Math.round(previous.sampleRate * .04), tailLength = Math.min(previous.samples.length, Math.round(previous.sampleRate * .02));
    const samples = new Float32Array(length), offset = previous.samples.length - tailLength;
    const boundary = previous.samples.at(-1), crossfade = Math.max(1, Math.round(previous.sampleRate * .002));
    for (let index = 0; index < length; index++) {
      const phase = index % tailLength, blend = Math.min(1, phase / crossfade);
      const value = boundary * (1 - blend) + previous.samples[offset + phase] * blend;
      samples[index] = value * Math.max(0, 1 - ((peer.concealmentRun || 0) * length + index) / (2 * length - 1));
    }
    return { samples, sampleRate: previous.sampleRate };
  }

  scheduleAudio(peer, peerId, audio, concealed = false) {
    const context = this.audioContext, buffer = context.createBuffer(1, audio.samples.length, audio.sampleRate);
    buffer.copyToChannel(audio.samples, 0);
    const source = context.createBufferSource(); source.buffer = buffer; source.kingConcealed = concealed;
    if (!peer.gain) {
      peer.gain = context.createGain(); peer.gain.gain.value = this.isPeerMuted(peerId) ? 0 : 0.7;
      peer.gain.connect(this.output || context.destination);
    }
    source.connect(peer.gain);
    source.onended = () => {
      source.disconnect(); peer.sources.delete(source);
      if (source.kingCanceled) return;
      if (concealed) { peer.completedConcealed = (peer.completedConcealed || 0) + 1; this.stats.completedConcealedAudio++; }
      else { peer.completed++; peer.lastCompletedAt = Date.now(); this.stats.completedAudio++; }
    };
    peer.sources.add(source); source.start(peer.nextTime); peer.nextTime += buffer.duration;
    peer.starved = false;
    if (concealed) {
      peer.concealmentRun = (peer.concealmentRun || 0) + 1;
      peer.concealed = (peer.concealed || 0) + 1; this.stats.concealedAudio++;
    } else {
      peer.concealmentRun = 0; peer.lastGoodAudio = audio;
      peer.scheduled++; peer.lastScheduledAt = Date.now(); this.stats.playedAudio++;
    }
  }

  playAudio() {
    const context = this.audioContext;
    if (!this.active || !context || context.state !== 'running' || this.playingAudio) return;
    this.playingAudio = true;
    try {
    const now = performance.now();
    for (const [peerId, peer] of this.audioPeers) {
      peer.opusReorder?.tick(now);
      this.pruneLateAudio(peer);
      if (!peer.started && !peer.packets.size) continue;
      if (!peer.started && now - peer.arrival < 80) continue;
      peer.started = true;
      if (peer.nextTime < context.currentTime) {
        if (peer.nextTime && peer.started && this.remotePresence.get(peerId)?.microphone !== false && !peer.starved) {
          peer.underruns++; this.stats.audioUnderruns++; peer.starved = true;
          this.onDiagnostic('audio-starvation', { peerId, lastReceivedAgoMs: Math.round(now - peer.lastReceiveMono) });
        }
        // An expired timeline cannot be repaired by replaying an old tail.
        if (peer.nextTime) { peer.lastGoodAudio = null; peer.concealmentRun = 0; }
        peer.nextTime = context.currentTime + this.audioLeadSeconds;
      }
      let attempts = 0;
      while (peer.nextTime < context.currentTime + 0.16 && peer.packets.size && attempts++ < 6) {
        const audio = peer.packets.get(peer.expected);
        if (!audio) {
          if (!peer.missingSince) peer.missingSince = now;
          // Opus was reordered before decoding. Its ordered native output has
          // already crossed this gap; only raw PCM needs another reorder wait.
          if (peer.kind !== KIND.OPUS && now - peer.missingSince < 45) break;
          this.pruneLateAudio(peer);
          if (!peer.packets.size) break;
          const sequences = [...peer.packets.keys()].sort((a, b) => ((a - peer.expected) >>> 0) - ((b - peer.expected) >>> 0));
          const skipped = (sequences[0] - peer.expected) >>> 0;
          if (skipped > 0 && skipped <= 2 && (peer.concealmentRun || 0) + skipped <= 2 &&
              now - peer.lastReceiveMono < 250 && this.remotePresence.get(peerId)?.microphone !== false) {
            const concealed = this.concealedFrame(peer);
            if (concealed) {
              this.scheduleAudio(peer, peerId, concealed, true);
              peer.expected = (peer.expected + 1) >>> 0;
              peer.skipped++; this.stats.audioSkipped++;
              continue;
            }
          }
          peer.skipped += skipped; this.stats.audioSkipped += skipped;
          this.onDiagnostic('audio-gap', { peerId, skipped });
          peer.expected = sequences[0]; peer.missingSince = 0;
          continue;
        }
        peer.packets.delete(peer.expected);
        peer.expected = (peer.expected + 1) >>> 0;
        peer.missingSince = 0;
        this.scheduleAudio(peer, peerId, audio);
      }
    }
    } finally { this.playingAudio = false; }
  }

  async receiveVideo(packet) {
    if (packet.timestamp <= (this.remotePresence.get(packet.origin)?.videoCutoff ?? -1)) return;
    let peer = this.videoPeers.get(packet.origin);
    if (!peer) {
      peer = { sequence: null, latest: null, decoder: null, pending: false, waitingKey: true, alive: true, kind: packet.kind,
        version: 0, queue: new Map(), received: 0, decoded: 0, errors: 0, lastReceivedAt: Date.now() };
      this.videoPeers.set(packet.origin, peer);
    }
    if (peer.sequence !== null && !later(packet.sequence, peer.sequence)) return;
    if (peer.kind !== packet.kind) {
      if (peer.latest !== null && !later(packet.sequence, peer.latest)) return;
      peer.kind = packet.kind; peer.version++; peer.waitingKey = true; peer.queue.clear(); peer.gapSince = null;
      if (peer.decoder && peer.decoder.state !== 'closed') peer.decoder.close();
      peer.decoder = null;
    }
    peer.received++; peer.lastReceivedAt = Date.now();
    if (peer.latest === null || later(packet.sequence, peer.latest)) peer.latest = packet.sequence;
    if (packet.kind === KIND.JPEG) {
      if (peer.pending) return;
      const dimensions = jpegDimensions(packet.payload);
      if (!dimensions || dimensions.width !== packet.width || dimensions.height !== packet.height) {
        peer.errors++; this.stats.videoErrors++; this.onDiagnostic('video-rejected', { peerId: packet.origin, reason: 'jpeg-dimensions' }); return;
      }
      peer.sequence = packet.sequence;
      peer.pending = true;
      const version = peer.version;
      try {
        const frame = await createImageBitmap(new Blob([packet.payload], { type: 'image/jpeg' }));
        if (!this.active || !peer.alive || version !== peer.version || packet.timestamp <= (this.remotePresence.get(packet.origin)?.videoCutoff ?? -1)) { frame.close(); return; }
        this.stats.decodedVideo++;
        peer.decoded++; peer.lastDecodedAt = Date.now();
        this.onFrame(packet.origin, frame);
      } catch (error) { peer.errors++; this.stats.videoErrors++; this.onDiagnostic('decoder-error', { peerId: packet.origin, codec: 'jpeg', reason: error.name || 'decode-failed' }); }
      finally { peer.pending = false; }
      return;
    }
    if (!this.capabilities.vp8) return;
    if (packet.key) {
      if (packet.payload.length < 10 || packet.payload[0] & 1 || packet.payload[3] !== 0x9d || packet.payload[4] !== 1 || packet.payload[5] !== 0x2a ||
        ((packet.payload[6] | packet.payload[7] << 8) & 0x3fff) !== packet.width || ((packet.payload[8] | packet.payload[9] << 8) & 0x3fff) !== packet.height) {
        peer.errors++; this.stats.videoErrors++; this.onDiagnostic('video-rejected', { peerId: packet.origin, reason: 'vp8-dimensions' }); return;
      }
      peer.queue.clear(); peer.gapSince = null; this.decodeVP8(peer, packet); return;
    }
    if (peer.waitingKey && !packet.key) return;
    if (peer.queue.has(packet.sequence)) return;
    peer.queue.set(packet.sequence, packet);
    if (peer.gapSince == null) peer.gapSince = performance.now();
    if (peer.queue.size > 12) { peer.queue.clear(); peer.gapSince = null; peer.waitingKey = true; this.onDiagnostic('video-gap', { peerId: packet.origin, reason: 'reorder-limit' }); return; }
    this.drainVideos();
  }

  drainVideos() {
    for (const [peerId, peer] of this.videoPeers) {
      if (peer.kind !== KIND.VP8 || peer.waitingKey || !peer.queue.size) continue;
      let packet;
      while ((packet = peer.queue.get((peer.sequence + 1) >>> 0))) {
        peer.queue.delete(packet.sequence); this.decodeVP8(peer, packet);
        if (peer.waitingKey) { peer.queue.clear(); break; }
        peer.gapSince = peer.queue.size ? performance.now() : null;
      }
      if (peer.queue.size && performance.now() - peer.gapSince > this.videoReorderWaitMs) {
        peer.waitingKey = true; peer.queue.clear(); peer.gapSince = null; this.onDiagnostic('video-gap', { peerId, reason: 'missing-delta' });
      }
    }
  }

  decodeVP8(peer, packet) {
    peer.sequence = packet.sequence;
    try {
      if (!peer.decoder || peer.decoder.state === 'closed' || (packet.key && peer.waitingKey)) {
        if (peer.decoder && peer.decoder.state !== 'closed') peer.decoder.close();
        const version = peer.version;
        peer.decoder = new VideoDecoder({
          output: frame => {
            if (!this.active || !peer.alive || version !== peer.version || frame.timestamp <= (this.remotePresence.get(packet.origin)?.videoCutoff ?? -1)) { frame.close(); return; }
            if (frame.displayWidth !== packet.width || frame.displayHeight !== packet.height) { frame.close(); peer.waitingKey = true; return; }
            this.stats.decodedVideo++; peer.decoded++; peer.lastDecodedAt = Date.now(); this.onFrame(packet.origin, frame);
          },
          error: error => { peer.waitingKey = true; peer.errors++; this.stats.videoErrors++; this.onDiagnostic('decoder-error', { peerId: packet.origin, codec: 'vp8', reason: error.name || 'decode-failed' }); },
        });
        peer.decoder.configure({ codec: 'vp8', codedWidth: packet.width, codedHeight: packet.height, optimizeForLatency: true });
      }
      if (peer.decoder.decodeQueueSize > 4) { peer.waitingKey = true; return; }
      peer.waitingKey = false;
      peer.decoder.decode(new EncodedVideoChunk({ type: packet.key ? 'key' : 'delta', timestamp: packet.timestamp, data: packet.payload }));
    } catch (error) { peer.waitingKey = true; peer.errors++; this.stats.videoErrors++; this.onDiagnostic('decoder-error', { peerId: packet.origin, codec: 'vp8', reason: error.name || 'decode-failed' }); }
  }

  removePeer(id) {
    const audio = this.audioPeers.get(id);
    if (audio) { this.resetPeerAudio(audio); audio.gain?.disconnect(); this.audioPeers.delete(id); }
    const video = this.videoPeers.get(id);
    if (video) { video.alive = false; if (video.decoder && video.decoder.state !== 'closed') video.decoder.close(); this.videoPeers.delete(id); }
    this.remotePresence.delete(id);
    this.peerMuted.delete(id);
  }

  async stop() {
    this.active = false;
    this.audioEncodingRevision++;
    this.audioPacketEncoder?.close(); this.audioPacketEncoder = null;
    this.videoEncodingRevision++;
    if (this.visibilityHandler) document.removeEventListener('visibilitychange', this.visibilityHandler);
    this.visibilityHandler = null;
    for (const { track, type, listener } of this.trackListeners || []) track.removeEventListener(type, listener);
    this.trackListeners = [];
    clearTimeout(this.videoTimer); clearInterval(this.audioTimer);
    if (this.encoder && this.encoder.state !== 'closed') this.encoder.close();
    this.encoder = null;
    for (const id of new Set([...this.audioPeers.keys(), ...this.videoPeers.keys()])) this.removePeer(id);
    this.peerMuted.clear();
    if (this.captureNode?.port) { this.captureNode.port.onmessage = null; this.captureNode.port.close(); }
    if (this.captureNode) { this.captureNode.onprocessorerror = null; this.captureNode.onaudioprocess = null; this.captureNode.disconnect(); }
    this.captureAnalyser?.disconnect();
    this.audioSource?.disconnect();
    this.output?.disconnect();
    if (this.audioContext && this.audioContext.state !== 'closed') await this.audioContext.close();
    if (this.video) { this.video.pause(); this.video.srcObject = null; }
    this.stream = null;
  }
}
