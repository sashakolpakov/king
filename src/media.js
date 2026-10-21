import { KIND } from './packet.js';
import { createKingAudioProcessor } from './codecs/king-audio.js';
import { createKingVideoEncoder, createKingVideoDecoder, parseKingVideoFrame } from './codecs/king-video.js';

const WIDTH = 320;
const HEIGHT = 192;
const FPS = 12;
const AUDIO_RATE = 16000;
const later = (a, b) => a !== b && ((a - b) >>> 0) < 0x80000000;
export function videoBudget(participants) {
  return { quality: 60, fps: participants >= 7 ? 8 : participants >= 4 ? 10 : 12,
    bytesPerSecond: (participants >= 7 ? 12 : participants >= 4 ? 24 : 48) * 1024 };
}

// One local capture pipeline and a bounded decoder/jitter buffer per remote
// participant. The transport hands this class complete, encoded frames.
export class MediaRuntime {
  constructor({ onEncoded, onFrame, onError, onStats, onDiagnostic, onCapabilities, codecs = {} } = {}) {
    this.onEncoded = onEncoded || (() => {});
    this.onFrame = onFrame || ((_id, frame) => frame.close());
    this.onError = onError || (() => {});
    this.onStats = onStats || (() => {});
    this.onDiagnostic = onDiagnostic || (() => {});
    this.onCapabilities = onCapabilities || (() => {});
    this.codecs = { createVideoEncoder: createKingVideoEncoder, createVideoDecoder: createKingVideoDecoder,
      createAudioProcessor: createKingAudioProcessor, ...codecs };
    this.active = false;
    this.startRevision = 0;
    this.starting = false;
    this.microphone = true;
    this.camera = true;
    this.videoCodec = 'wlvc';
    this.capabilities = { wlvc: true, audio: { king: true, pcm: true } };
    this.audioSelection = { codec: 'king_pcm16', sampleRate: AUDIO_RATE };
    this.audioEncodingRevision = 0;
    this.videoBudget = videoBudget(1);
    this.roomParticipants = 1;
    this.nominalVideoBudget = { ...this.videoBudget };
    this.encodedQuality = this.videoBudget.quality;
    this.videoPayloadHistory = [];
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
    this.stats = { audioPackets: 0, videoFrames: 0, videoPayloadBytes: 0, videoBudgetDrops: 0, videoReencodes: 0, videoTransportRejected: 0,
      decodedAudio: 0, playedAudio: 0, completedAudio: 0, concealedAudio: 0, completedConcealedAudio: 0, decodedVideo: 0, audioLevel: 0, audioState: 'closed', videoCodec: 'wlvc', audioCodec: 'king_pcm16', audioUnderruns: 0, audioSkipped: 0, videoErrors: 0 };
  }

  diagnostics() {
    const now = this.audioContext?.currentTime || 0;
    return { active: this.active, audioState: this.audioContext?.state || 'closed', audioSampleRate: this.audioContext?.sampleRate ?? null,
      captureMode: this.captureNode?.port ? 'worklet' : this.captureNode ? 'script' : null,
      captureMessages: this.captureMessages, lastCaptureMessageAt: this.lastCaptureMessageAt ?? null,
      captureRms: this.captureRms ?? null,
      microphone: this.microphone, camera: this.camera, codec: this.videoCodec,
      audioCodec: this.stats.audioCodec, audioEncoder: { backend: this.audioProcessor?.backend || null, processedBlocks: this.kingAudioBlocks || 0 },
      audioCapabilities: this.capabilities.audio, videoBudget: { ...this.videoBudget },
      nominalVideoBudget: { ...this.nominalVideoBudget }, videoScale: this.videoScale,
      videoPayloadBytesLastSecond: this.videoPayloadRate(), videoBudgetDrops: this.stats.videoBudgetDrops,
      videoReencodes: this.stats.videoReencodes, videoTransportRejected: this.stats.videoTransportRejected,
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
        codec: 'king_pcm16', decoderErrors: peer.decoderErrors || 0,
        decoder: peer.audioDecoder ? { ...peer.audioDecoder.stats } : null,
        playingSources: peer.sources.size, level: peer.level, lastReceivedAt: peer.lastReceivedAt,
        lastScheduledAt: peer.lastScheduledAt ?? null, lastCompletedAt: peer.lastCompletedAt ?? null,
        underruns: peer.underruns, skipped: peer.skipped, queueDrops: peer.queueDrops })),
      video: [...this.videoPeers].map(([peerId, peer]) => ({ peerId, received: peer.received, decoded: peer.decoded,
        errors: peer.errors, codec: 'wlvc', waitingKey: peer.waitingKey,
        sequence: peer.sequence, lastReceivedAt: peer.lastReceivedAt, lastDecodedAt: peer.lastDecodedAt ?? null,
        reorderFrames: peer.queue?.size || 0 })),
    };
  }

  async start(stream) {
    this.active = true;
    this.starting = true;
    const startRevision = ++this.startRevision;
    this.stream = stream;
    const current = () => this.active && this.startRevision === startRevision && this.stream === stream;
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
    const audio = this.startAudio(startRevision);
    const video = (async () => {
      if (!stream.getVideoTracks().length) return;
      this.canvas = document.createElement('canvas');
      this.canvas.width = WIDTH; this.canvas.height = HEIGHT;
      this.context = this.canvas.getContext('2d', { alpha: false });
      this.video = document.createElement('video');
      this.video.muted = true; this.video.playsInline = true;
      this.video.srcObject = new MediaStream(stream.getVideoTracks());
      await this.video.play();
      if (!current()) return;
      const revision = this.videoEncodingRevision;
      const encoder = await this.codecs.createVideoEncoder({ width: WIDTH, height: HEIGHT, quality: this.videoBudget.quality, keyFrameInterval: 12 });
      if (!current() || revision !== this.videoEncodingRevision || !this.camera) { encoder.close(); return; }
      this.encoder = encoder;
    })();
    try { await Promise.all([audio, video]); }
    catch (error) { if (current()) await this.stop(); throw error; }
    if (!current()) return;
    this.starting = false;
    this.videoCount = 0;
    this.videoTimer = setTimeout(() => this.captureVideo(), 0);
    this.audioTimer = setInterval(() => this.playAudio(), 20);
  }

  async startAudio(startRevision = this.startRevision) {
    const Context = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!Context) throw new Error('Web Audio is unavailable in this browser');
    this.audioContext = new Context({ latencyHint: 'interactive' });
    const context = this.audioContext, stream = this.stream;
    const current = () => this.active && this.startRevision === startRevision && this.audioContext === context && this.stream === stream;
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
    const processor = await this.codecs.createAudioProcessor({ sampleRate: AUDIO_RATE });
    if (!current()) { processor.close(); return; }
    this.audioProcessor = processor;
    if (stream.getAudioTracks().length) {
      this.audioSource = context.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));
      this.captureAnalyser = this.audioContext.createAnalyser();
      this.captureAnalyser.fftSize = 512;
      this.captureSamples = new Float32Array(this.captureAnalyser.fftSize);
      this.audioSource.connect(this.captureAnalyser);
    }
    this.captureStartedAt = Date.now();
    try {
      await context.audioWorklet.addModule(new URL('./audio-worklet.js', import.meta.url));
      if (!current()) return;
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
      if (!current()) return;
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
    if (!this.active || !this.microphone || !this.audioProcessor || buffer.byteLength !== 1280) return;
    const input = new Float32Array(640), view = new DataView(buffer);
    for (let index = 0; index < input.length; index++) input[index] = view.getInt16(index * 2, true) / 32768;
    const processed = this.audioProcessor.processMono(input), payload = new Uint8Array(1280), output = new DataView(payload.buffer);
    for (let index = 0; index < processed.length; index++) output.setInt16(index * 2, Math.round(processed[index] * 32767), true);
    this.lastAudioCaptureAt = Date.now(); this.stats.audioPackets++; this.kingAudioBlocks = (this.kingAudioBlocks || 0) + 1;
    this.onEncoded({ kind: KIND.AUDIO, payload, sampleRate: AUDIO_RATE, timestamp: Math.round(performance.now() * 1000) });
  }

  resetAudioProcessor() { this.audioProcessor?.reset(); }

  setMicrophone(enabled) {
    this.microphone = Boolean(enabled);
    this.captureRevision++;
    for (const track of this.stream?.getAudioTracks() || []) track.enabled = this.microphone;
    this.captureNode?.port?.postMessage({ enabled: this.microphone, revision: this.captureRevision });
    this.resetAudioProcessor();
    this.onDiagnostic('microphone', { enabled: this.microphone });
  }

  setCamera(enabled) {
    this.camera = Boolean(enabled);
    this.videoEncodingRevision++;
    this.encoder?.close();
    this.encoder = null;
    for (const track of this.stream?.getVideoTracks() || []) track.enabled = this.camera;
    this.requestKeyFrame();
    this.onDiagnostic('camera', { enabled: this.camera });
  }

  setVideoCodec(codec) { if (codec !== 'wlvc') throw new Error('This call requires the KingRT WLVC codec'); }

  requestKeyFrame() { this.forceKeyFrame = true; }

  setRoomSize(participants) {
    this.roomParticipants = participants;
    this.nominalVideoBudget = videoBudget(participants); this.applyVideoBudget();
  }

  applyVideoBudget() {
    const budget = { quality: Math.max(1, Math.min(this.encodedQuality, Math.round(this.nominalVideoBudget.quality * this.videoScale))),
      fps: Math.max(5, Math.round(this.nominalVideoBudget.fps * this.videoScale)),
      bytesPerSecond: this.nominalVideoBudget.bytesPerSecond };
    if (budget.quality === this.videoBudget.quality && budget.fps === this.videoBudget.fps && budget.bytesPerSecond === this.videoBudget.bytesPerSecond) return;
    const reconfigure = budget.quality !== this.videoBudget.quality;
    this.videoBudget = budget;
    if (reconfigure) { this.videoEncodingRevision++; this.encoder?.close(); this.encoder = null; }
    if (this.videoCredit) this.videoCredit.tokens = Math.min(this.videoCredit.tokens, budget.bytesPerSecond);
    this.requestKeyFrame();
  }

  videoPayloadRate(at = performance.now()) {
    while (this.videoPayloadHistory.length && this.videoPayloadHistory[0].at <= at - 1000) this.videoPayloadHistory.shift();
    return this.videoPayloadHistory.reduce((sum, frame) => sum + frame.bytes, 0);
  }

  takeVideoCredit(bytes, at) {
    const rate = this.videoBudget.bytesPerSecond;
    const previous = this.videoCredit || { at, tokens: rate };
    previous.tokens = Math.min(rate, previous.tokens + Math.max(0, at - previous.at) * rate / 1000);
    previous.at = at; this.videoCredit = previous;
    if (bytes > previous.tokens) return false;
    previous.tokens -= bytes; return true;
  }

  lowerVideoQuality(bytes, target, at) {
    const quality = this.videoBudget.quality;
    if (quality <= 1) return false;
    this.encodedQuality = Math.max(1, Math.min(quality - 1, Math.floor(quality * Math.sqrt(target / bytes) * .85)));
    this.lastVideoQualityChangeAt = at;
    this.applyVideoBudget();
    return true;
  }

  retireVideoPrediction() {
    this.videoEncodingRevision++; this.encoder?.close(); this.encoder = null; this.requestKeyFrame();
  }

  dropEncodedVideo(reason, bytes, at) {
    this.stats.videoBudgetDrops++;
    this.lowerVideoQuality(bytes, this.videoBudget.bytesPerSecond / this.videoBudget.fps, at);
    // Native prediction already consumed this frame. A later delta cannot be
    // published against a receiver that never saw it.
    this.retireVideoPrediction();
    this.onDiagnostic('video-byte-budget', { reason, bytes, quality: this.videoBudget.quality, bytesPerSecond: this.videoBudget.bytesPerSecond });
  }

  updateSendPressure({ videoDropped = 0, audioDropped = 0, maxBufferedAmount = 0 } = {}, at = performance.now()) {
    if (videoDropped || audioDropped || maxBufferedAmount >= 48 * 1024) {
      this.pressureWindows = (this.pressureWindows || 0) + 1; this.lastVideoPressureAt = at;
      if (this.pressureWindows >= 2 && at - (this.lastVideoAdaptAt ?? -Infinity) >= 2000) {
        this.videoScale = Math.max(.42, this.videoScale / 2); this.lastVideoAdaptAt = at; this.pressureWindows = 0; this.applyVideoBudget();
      }
    } else {
      this.pressureWindows = 0;
      if (this.videoScale < 1 && at - (this.lastVideoPressureAt || 0) > 10000 && at - (this.lastVideoAdaptAt || 0) > 10000) {
        this.videoScale = Math.min(1, this.videoScale * 1.2); this.lastVideoAdaptAt = at; this.applyVideoBudget();
      }
      if (this.encodedQuality < this.nominalVideoBudget.quality && at - (this.lastVideoQualityChangeAt ?? 0) >= 10000 &&
          at - (this.lastVideoPressureAt ?? -Infinity) >= 10000 && this.videoPayloadRate(at) < this.videoBudget.bytesPerSecond * .7) {
        this.encodedQuality = Math.min(this.nominalVideoBudget.quality, Math.max(this.encodedQuality + 1, Math.ceil(this.encodedQuality * 1.15)));
        this.lastVideoQualityChangeAt = at; this.applyVideoBudget();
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
  }

  async captureVideo() {
    if (!this.active || this.starting || this.captureBusy) return;
    clearTimeout(this.videoTimer); this.captureBusy = true;
    const start = performance.now(), session = this.startRevision;
    let revision = this.videoEncodingRevision;
    const current = () => this.active && this.camera && this.startRevision === session && revision === this.videoEncodingRevision;
    try {
      if (this.camera && this.video?.readyState >= 2) {
        this.context.drawImage(this.video, 0, 0, WIDTH, HEIGHT);
        const rgba = this.context.getImageData(0, 0, WIDTH, HEIGHT).data;
        for (let attempt = 0; attempt < 3; attempt++) {
          if (!this.encoder) {
            const encoder = await this.codecs.createVideoEncoder({ width: WIDTH, height: HEIGHT, quality: this.videoBudget.quality, keyFrameInterval: this.videoBudget.fps });
            if (!current()) { encoder.close(); return; }
            this.encoder = encoder;
          }
          if (!current()) return;
          const elapsed = start - (this.lastKeyFrameAt ?? -Infinity);
          const key = elapsed >= 1000 || Boolean(this.forceKeyFrame && elapsed >= 250);
          const encoded = await this.encoder.encode(rgba, { timestamp: Math.round(performance.now() * 1000), key });
          if (!current()) return;
          const at = performance.now(), bytes = encoded.payload.byteLength;
          const target = Math.min(32 * 1024, this.videoBudget.bytesPerSecond,
            this.videoBudget.bytesPerSecond / this.videoBudget.fps * (encoded.key ? 4 : 1.25));
          if (bytes > target) {
            if (attempt < 2 && this.lowerVideoQuality(bytes, target, at)) {
              this.stats.videoReencodes++; revision = this.videoEncodingRevision; continue;
            }
            this.dropEncodedVideo('frame-too-large', bytes, at); return;
          }
          if (!this.takeVideoCredit(bytes, at)) { this.dropEncodedVideo('rate-limit', bytes, at); return; }
          this.stats.videoFrames++; this.stats.videoPayloadBytes += bytes; this.lastVideoCaptureAt = Date.now();
          this.videoPayloadHistory.push({ at, bytes }); this.videoPayloadRate(at);
          const accepted = await this.onEncoded({ kind: KIND.WLVC, ...encoded });
          if (!current()) return;
          if (accepted === false && this.roomParticipants > 1) { this.stats.videoTransportRejected++; this.retireVideoPrediction(); }
          else if (encoded.key) { this.lastKeyFrameAt = start; this.forceKeyFrame = false; }
          break;
        }
      }
    } catch (error) {
      if (this.active && revision === this.videoEncodingRevision) {
        this.retireVideoPrediction();
        this.onDiagnostic('capture-error', { codec: 'wlvc', reason: error.name || 'capture-failed' }); this.onError(`KingRT video capture: ${error.message}`);
      }
    } finally {
      this.captureBusy = false; this.nextVideoAt = start + 1000 / this.videoBudget.fps;
      if (this.active) this.videoTimer = setTimeout(() => this.captureVideo(), Math.max(0, this.nextVideoAt - performance.now()));
    }
  }

  receive(packet) {
    if (!this.active) return;
    if (packet.kind === KIND.AUDIO) this.receiveAudio(packet);
    else if (packet.kind === KIND.WLVC) this.receiveVideo(packet);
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
    if (presence.camera === false) {
      const peer = this.videoPeers.get(id);
      if (peer) this.resetVideoPeer(peer);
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
    peer.packets.clear();
    for (const source of peer.sources) { source.kingCanceled = true; try { source.stop(); } catch {} }
    peer.nextTime = 0; peer.started = false; peer.missingSince = 0;
    peer.startupTrimmed = false;
    peer.lastGoodAudio = null; peer.concealmentRun = 0;
  }

  receiveAudio(packet) {
    if (!this.audioContext || packet.payload.length !== 1280 || packet.sampleRate !== AUDIO_RATE) return;
    if (packet.timestamp <= (this.remotePresence.get(packet.origin)?.audioCutoff ?? -1)) return;
    const now = performance.now();
    let peer = this.audioPeers.get(packet.origin);
    if (!peer) {
      peer = { packets: new Map(), expected: packet.sequence, arrival: now, nextTime: 0, started: false, sources: new Set(), missingSince: 0,
        kind: packet.kind, sampleRate: packet.sampleRate || AUDIO_RATE, codecSequence: packet.sequence, audioGeneration: 0,
        received: 0, scheduled: 0, completed: 0, underruns: 0, skipped: 0, queueDrops: 0, lastReceiveMono: now, lastReceivedAt: Date.now() };
      this.audioPeers.set(packet.origin, peer);
    }
    if (peer.kind !== packet.kind || peer.sampleRate !== (packet.sampleRate || AUDIO_RATE)) {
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
          // Preserve a short reorder window before declaring a missing block.
          if (now - peer.missingSince < 45) break;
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

  receiveVideo(packet) {
    if (packet.timestamp <= (this.remotePresence.get(packet.origin)?.videoCutoff ?? -1)) return;
    try {
      const header = parseKingVideoFrame(packet.payload);
      if (header.width !== packet.width || header.height !== packet.height || header.key !== packet.key) throw Error('WLVC metadata mismatch');
      packet.wlvcLevels = header.levels;
    } catch (error) { const peer = this.videoPeers.get(packet.origin); if (peer) this.resetVideoPeer(peer); this.stats.videoErrors++; this.onDiagnostic('video-rejected', { peerId: packet.origin, reason: error.message }); return; }
    let peer = this.videoPeers.get(packet.origin);
    if (!peer) {
      peer = { sequence: null, decoder: null, pending: false, waitingKey: true, alive: true, generation: 0, kind: KIND.WLVC,
        queue: new Map(), received: 0, decoded: 0, errors: 0, lastReceivedAt: Date.now() };
      this.videoPeers.set(packet.origin, peer);
    }
    if (peer.sequence !== null && !later(packet.sequence, peer.sequence) || peer.queue.has(packet.sequence)) return;
    peer.received++; peer.lastReceivedAt = Date.now();
    if (packet.key) { peer.queue.clear(); peer.gapSince = null; }
    if (peer.waitingKey && !packet.key) return;
    peer.queue.set(packet.sequence, packet);
    if (peer.queue.size > 12) { this.resetVideoPeer(peer); return; }
    this.drainVideoPeer(packet.origin, peer);
  }

  drainVideos() { for (const [id, peer] of this.videoPeers) this.drainVideoPeer(id, peer); }

  resetVideoPeer(peer) {
    peer.generation = (peer.generation || 0) + 1;
    peer.waitingKey = true; peer.queue.clear(); peer.gapSince = null;
    peer.decoder?.close(); peer.decoder = null;
  }

  async drainVideoPeer(id, peer) {
    if (peer.pending || !peer.alive || !this.active) return;
    const next = peer.waitingKey || peer.sequence === null ? null : peer.queue.get((peer.sequence + 1) >>> 0);
    const packet = next || [...peer.queue.values()].find(frame => frame.key);
    if (!packet) {
      if (peer.queue.size && peer.gapSince == null) peer.gapSince = performance.now();
      if (peer.queue.size && performance.now() - peer.gapSince > this.videoReorderWaitMs) {
        this.resetVideoPeer(peer);
        this.onDiagnostic('video-gap', { peerId: id, reason: 'missing-wlvc-delta' });
      }
      return;
    }
    peer.queue.delete(packet.sequence); peer.pending = true;
    const generation = peer.generation || 0;
    const current = () => this.active && peer.alive && this.videoPeers.get(id) === peer && (peer.generation || 0) === generation;
    try {
      if (peer.decoder && (peer.decoderWidth !== packet.width || peer.decoderHeight !== packet.height || peer.decoderLevels !== packet.wlvcLevels)) {
        peer.decoder.close(); peer.decoder = null;
      }
      if (!peer.decoder) {
        const decoder = await this.codecs.createVideoDecoder({ width: packet.width, height: packet.height, levels: packet.wlvcLevels });
        if (!current()) { decoder.close(); return; }
        peer.decoder = decoder; peer.decoderWidth = packet.width; peer.decoderHeight = packet.height; peer.decoderLevels = packet.wlvcLevels;
      }
      const decoded = await peer.decoder.decode(packet.payload, { timestamp: packet.timestamp });
      if (!current() || packet.timestamp <= (this.remotePresence.get(id)?.videoCutoff ?? -1)) return;
      const frame = await createImageBitmap(new ImageData(decoded.rgba, decoded.width, decoded.height));
      if (!current() || packet.timestamp <= (this.remotePresence.get(id)?.videoCutoff ?? -1)) { frame.close(); return; }
      peer.sequence = packet.sequence; peer.waitingKey = false; peer.gapSince = null;
      this.stats.decodedVideo++; peer.decoded++; peer.lastDecodedAt = Date.now(); this.onFrame(id, frame);
    } catch (error) {
      if (current()) { this.resetVideoPeer(peer); peer.errors++; this.stats.videoErrors++; this.onDiagnostic('decoder-error', { peerId: id, codec: 'wlvc', reason: error.message }); }
    } finally {
      peer.pending = false;
      if (this.active && peer.alive && peer.queue.size) queueMicrotask(() => this.drainVideoPeer(id, peer));
    }
  }

  removePeer(id) {
    const audio = this.audioPeers.get(id);
    if (audio) { this.resetPeerAudio(audio); audio.gain?.disconnect(); this.audioPeers.delete(id); }
    const video = this.videoPeers.get(id);
    if (video) { video.alive = false; this.resetVideoPeer(video); this.videoPeers.delete(id); }
    this.remotePresence.delete(id);
    this.peerMuted.delete(id);
  }

  async stop() {
    this.active = false;
    this.startRevision++;
    this.starting = false;
    this.audioEncodingRevision++;
    this.audioProcessor?.close(); this.audioProcessor = null;
    this.videoEncodingRevision++;
    if (this.visibilityHandler) document.removeEventListener('visibilitychange', this.visibilityHandler);
    this.visibilityHandler = null;
    for (const { track, type, listener } of this.trackListeners || []) track.removeEventListener(type, listener);
    this.trackListeners = [];
    clearTimeout(this.videoTimer); clearInterval(this.audioTimer);
    this.encoder?.close();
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
