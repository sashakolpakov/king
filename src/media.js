import { KIND, isAudioKind, mediaKind } from './media-kinds.js';
import { createOpusAudioEncoder, OpusAudioDecoder, AudioReorderBuffer,
  OPUS_SAMPLE_RATE, OPUS_FRAME_SAMPLES, OPUS_FRAME_DURATION_US } from './codecs/opus.js';
import { createKingVideoEncoder, createKingVideoDecoder, parseKingVideoHeader, KING_VIDEO_PROFILE } from './codecs/king-video.js';

const { width: WIDTH, height: HEIGHT } = KING_VIDEO_PROFILE;
const FPS = 12;
const AUDIO_RATE = OPUS_SAMPLE_RATE;
const AUDIO_SAMPLES = OPUS_FRAME_SAMPLES;
const later = (a, b) => a !== b && ((a - b) >>> 0) < 0x80000000;
export const VIDEO_PROFILE = Object.freeze({ ...KING_VIDEO_PROFILE, fps: FPS });

export function captureConstraints(microphone, camera, { audio, video } = {}) {
  const select = deviceId => deviceId ? { deviceId: { exact: deviceId } } : {};
  return {
    audio: microphone ? { ...select(audio), echoCancellation: true, noiseSuppression: true, autoGainControl: true } : false,
    video: camera ? { ...select(video), width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 15 } } : false,
  };
}

// One local capture pipeline and a bounded decoder/jitter buffer per remote
// participant. The transport hands this class complete, encoded frames.
export class MediaRuntime {
  constructor({ onEncoded, onFrame, onError, onStats, onDiagnostic, onDeviceEnded, codecs = {} } = {}) {
    this.onEncoded = onEncoded || (() => {});
    this.onFrame = onFrame || ((_id, frame) => frame.close());
    this.onError = onError || (() => {});
    this.onStats = onStats || (() => {});
    this.onDiagnostic = onDiagnostic || (() => {});
    this.onDeviceEnded = onDeviceEnded || (() => {});
    this.trackListeners = new Map();
    this.pendingDevices = new Map();
    this.codecs = { createVideoEncoder: createKingVideoEncoder, createVideoDecoder: createKingVideoDecoder,
      createAudioEncoder: createOpusAudioEncoder, createAudioDecoder: options => new OpusAudioDecoder(options), ...codecs };
    this.active = false;
    this.startRevision = 0;
    this.starting = false;
    this.microphone = true;
    this.camera = true;
    this.capabilities = { wlvc: true, audio: { opus: true, sampleRate: AUDIO_RATE } };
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
    this.stats = { audioPackets: 0, videoFrames: 0, videoPayloadBytes: 0, videoTransportRejected: 0,
      decodedAudio: 0, playedAudio: 0, completedAudio: 0, concealedAudio: 0, completedConcealedAudio: 0, decodedVideo: 0, audioLevel: 0, audioState: 'closed', videoCodec: 'wlvc', audioCodec: 'opus', audioUnderruns: 0, audioSkipped: 0, videoErrors: 0 };
  }

  diagnostics() {
    const now = this.audioContext?.currentTime || 0;
    return { active: this.active, audioState: this.audioContext?.state || 'closed', audioSampleRate: this.audioContext?.sampleRate ?? null,
      captureMode: this.captureNode?.port ? 'worklet' : this.captureNode ? 'script' : null,
      captureMessages: this.captureMessages, lastCaptureMessageAt: this.lastCaptureMessageAt ?? null,
      captureRms: this.captureRms ?? null,
      microphone: this.microphone, camera: this.camera, codec: 'wlvc',
      audioCodec: this.stats.audioCodec, audioEncoder: this.audioEncoder ? { backend: this.audioEncoder.backend, ...this.audioEncoder.stats } : null,
      audioCapabilities: this.capabilities.audio, videoProfile: { ...VIDEO_PROFILE },
      videoTransportRejected: this.stats.videoTransportRejected,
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
        codec: mediaKind(peer.kind)?.codecId, decoderErrors: peer.decoderErrors || 0,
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
    for (const track of stream.getTracks()) this.watchTrack(track);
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
      Object.assign(this, this.createCameraSource(stream.getVideoTracks()));
      await this.video.play();
      if (!current()) return;
      const revision = this.videoEncodingRevision;
      const encoder = await this.codecs.createVideoEncoder(KING_VIDEO_PROFILE);
      if (!current() || revision !== this.videoEncodingRevision || !this.camera) { encoder.close(); return; }
      this.encoder = encoder;
    })();
    try { await Promise.all([audio, video]); }
    catch (error) { if (current()) await this.stop(); throw error; }
    if (!current()) return;
    this.starting = false;
    this.videoTimer = setTimeout(() => this.captureVideo(), 0);
    this.audioTimer = setInterval(() => this.playAudio(), 20);
  }

  async startAudio(startRevision = this.startRevision) {
    const Context = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!Context) throw new Error('Web Audio is unavailable in this browser');
    this.audioContext = new Context({ latencyHint: 'interactive', sampleRate: AUDIO_RATE });
    const context = this.audioContext, stream = this.stream;
    const current = () => this.active && this.startRevision === startRevision && this.audioContext === context && this.stream === stream;
    this.audioContext.onstatechange = () => {
      this.stats.audioState = this.audioContext?.state || 'closed';
      this.onDiagnostic('audio-state', { state: this.stats.audioState });
      this.onStats(this.stats);
    };
    this.output = this.audioContext.createGain();
    this.output.gain.value = 1;
    this.output.connect(this.audioContext.destination);
    this.resumeAudio();
    if (context.sampleRate !== AUDIO_RATE) throw new Error('KingRT Opus capture requires a 48 kHz audio context');
    const encoder = await this.codecs.createAudioEncoder({
      onPacket: packet => {
        if (!current() || !this.microphone || packet.revision !== this.captureRevision) return;
        this.stats.audioPackets++;
        this.onEncoded({ kind: KIND.OPUS, payload: packet.payload, sampleRate: AUDIO_RATE, timestamp: packet.timestampUs });
      },
      onError: error => { if (current()) this.onError(`KingRT Opus capture: ${error.message}`); },
    });
    if (!current()) { encoder.close(); return; }
    this.audioEncoder = encoder;
    if (stream.getAudioTracks().length) Object.assign(this, this.createMicrophoneSource(stream.getAudioTracks()));
    this.captureStartedAt = Date.now();
    try {
      await context.audioWorklet.addModule(new URL('./audio-worklet.js', import.meta.url));
      if (!current()) return;
      this.captureNode = new AudioWorkletNode(this.audioContext, 'king-capture', { channelCount: 1, channelCountMode: 'explicit', numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
      this.captureNode.port.onmessage = ({ data }) => this.receiveCapture(data);
      this.captureNode.port.postMessage({ enabled: this.microphone, revision: this.captureRevision, protocol: 3, clock: true });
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

  createCameraSource(tracks) {
    const canvas = document.createElement('canvas');
    canvas.width = WIDTH; canvas.height = HEIGHT;
    const context = canvas.getContext('2d', { alpha: false });
    const video = document.createElement('video');
    video.muted = true; video.playsInline = true;
    video.srcObject = new MediaStream(tracks);
    return { canvas, context, video };
  }

  createMicrophoneSource(tracks) {
    const audioSource = this.audioContext.createMediaStreamSource(new MediaStream(tracks));
    const captureAnalyser = this.audioContext.createAnalyser();
    captureAnalyser.fftSize = 512;
    const captureSamples = new Float32Array(captureAnalyser.fftSize);
    audioSource.connect(captureAnalyser);
    return { audioSource, captureAnalyser, captureSamples };
  }

  watchTrack(track, owned = false) {
    const listener = ({ type }) => {
      this.onDiagnostic('capture-track', { eventType: type, kind: track.kind,
        enabled: track.enabled, muted: track.muted, readyState: track.readyState });
      if (type !== 'ended') return;
      this.releaseTrack(track);
      if (track.kind === 'audio') this.setMicrophone(false);
      else this.setCamera(false);
      this.onDeviceEnded(track.kind);
    };
    this.trackListeners.set(track, { listener, owned });
    for (const type of ['ended', 'mute', 'unmute']) track.addEventListener(type, listener);
  }

  releaseTrack(track, replaced = false) {
    const entry = this.trackListeners.get(track);
    if (!entry) return;
    this.trackListeners.delete(track);
    for (const type of ['ended', 'mute', 'unmute']) track.removeEventListener(type, entry.listener);
    // The lobby owns initial tracks and may reuse them after a failed join.
    if (entry.owned || replaced) track.stop();
    if (entry.owned || replaced || track.readyState === 'ended') this.stream.removeTrack(track);
    if (track.kind === 'audio') {
      this.audioSource?.disconnect(); this.audioSource = null;
      this.captureAnalyser?.disconnect(); this.captureAnalyser = null;
    } else if (this.video) {
      this.video.pause(); this.video.srcObject = null; this.video = null;
    }
  }

  cancelDevice(kind) {
    const pending = this.pendingDevices.get(kind);
    if (!pending) return;
    this.pendingDevices.delete(kind);
    pending.track?.stop();
    pending.source?.audioSource?.disconnect();
    pending.source?.captureAnalyser?.disconnect();
    const video = pending.source?.video;
    if (video) { video.pause(); video.srcObject = null; }
  }

  async enableDevice(kind, deviceId) {
    if (kind !== 'audio' && kind !== 'video') throw new TypeError('Unknown capture device');
    const audio = kind === 'audio', name = audio ? 'microphone' : 'camera';
    const stream = this.stream;
    const canceled = () => new DOMException('Device request canceled', 'AbortError');
    if (!this.active || this.starting) throw canceled();
    if (this.pendingDevices.has(kind)) throw Error(`Waiting for ${name} access.`);
    if (audio && this.audioContext?.state === 'suspended') this.resumeAudio();
    const enable = () => audio ? this.setMicrophone(true) : this.setCamera(true);
    const existing = stream.getTracks().find(track => track.kind === kind);
    // Omitted ID reuses the current input. An explicit empty ID asks the
    // browser to choose its default again.
    const reuse = deviceId === undefined || (deviceId && existing?.getSettings?.().deviceId === deviceId);
    if (existing?.readyState === 'live' && reuse) {
      enable();
      return stream;
    }
    if (!navigator.mediaDevices?.getUserMedia) throw Error(`Open the secure HTTPS address to use your ${name}.`);
    const pending = {};
    const current = () => this.pendingDevices.get(kind) === pending;
    this.pendingDevices.set(kind, pending);
    try {
      const acquired = await navigator.mediaDevices.getUserMedia(captureConstraints(audio, !audio, { [kind]: deviceId }));
      const tracks = acquired.getTracks();
      const track = tracks.find(value => value.kind === kind);
      for (const other of tracks) {
        if ((!current() || other !== track) && !this.trackListeners.has(other)) other.stop();
      }
      if (!current()) throw canceled();
      if (!track || track.readyState === 'ended') throw Error(`No active ${name} found.`);
      if (track === existing) { enable(); return stream; }
      // Keep the old input transmitting until its replacement is ready.
      // In particular video.play() can reject or stay pending across leave.
      pending.track = track;
      if (audio) {
        track.enabled = false;
        pending.source = this.createMicrophoneSource([track]);
        pending.source.captureAnalyser.connect(this.captureNode);
      } else {
        pending.source = this.createCameraSource([track]);
        const ended = () => { if (current()) this.cancelDevice(kind); };
        track.addEventListener('ended', ended);
        try { await pending.source.video.play(); }
        finally { track.removeEventListener('ended', ended); }
        if (!current()) throw canceled();
      }
      stream.addTrack(track);
      if (existing) this.releaseTrack(existing, true);
      Object.assign(this, pending.source);
      this.watchTrack(track, true);
      this.pendingDevices.delete(kind);
      enable();
      return stream;
    } catch (error) {
      if (!current()) throw canceled();
      if (error.name === 'NotAllowedError') throw Error(`Allow ${name} access in your browser, then try again.`);
      if (error.name === 'OverconstrainedError') throw Error(`The selected ${name} is unavailable. Choose another device.`);
      if (error.name === 'NotFoundError') throw Error(`No ${name} found. Connect one and try again.`);
      if (error.name === 'NotReadableError') throw Error(`Could not start the ${name}. Check if another app is using it.`);
      throw error;
    } finally {
      if (current()) this.cancelDevice(kind);
    }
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
    let position = 0, revision = this.captureRevision;
    let samples = new Float32Array(AUDIO_SAMPLES);
    node.onaudioprocess = event => {
      event.outputBuffer.getChannelData(0).fill(0);
      this.tick();
      if (revision !== this.captureRevision) { revision = this.captureRevision; position = 0; samples = new Float32Array(AUDIO_SAMPLES); }
      if (!this.active || !this.microphone) { position = 0; return; }
      const input = event.inputBuffer.getChannelData(0);
      for (let offset = 0; offset < input.length;) {
        const length = Math.min(AUDIO_SAMPLES - position, input.length - offset);
        samples.set(input.subarray(offset, offset + length), position);
        position += length; offset += length;
        if (position === AUDIO_SAMPLES) { this.sendAudio(samples); samples = new Float32Array(AUDIO_SAMPLES); position = 0; }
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
    if (data?.type === 'audio' && data.format === 'float32' && data.sampleRate === AUDIO_RATE &&
        data.buffer instanceof ArrayBuffer && data.revision === this.captureRevision) this.sendAudio(new Float32Array(data.buffer));
    else if (data?.type === 'tick') this.tick();
  }

  resumeAudio() { return this.audioContext?.resume().catch(error => this.onError(`Audio playback: ${error.message}`)); }

  sendAudio(samples) {
    if (!this.active || !this.microphone || !this.audioEncoder || !(samples instanceof Float32Array) || samples.length !== AUDIO_SAMPLES) return;
    this.lastAudioCaptureAt = Date.now();
    const timestampUs = Math.max((this.lastAudioTimestampUs || 0) + 1, Math.round(performance.now() * 1000));
    this.lastAudioTimestampUs = timestampUs;
    this.audioEncoder.encode(samples, timestampUs, { revision: this.captureRevision });
  }

  setMicrophone(enabled) {
    if (!enabled) this.cancelDevice('audio');
    this.microphone = Boolean(enabled);
    this.captureRevision++;
    for (const track of this.stream?.getAudioTracks() || []) track.enabled = this.microphone;
    this.captureNode?.port?.postMessage({ enabled: this.microphone, revision: this.captureRevision });
    this.onDiagnostic('microphone', { enabled: this.microphone });
  }

  setCamera(enabled) {
    if (!enabled) this.cancelDevice('video');
    this.camera = Boolean(enabled);
    this.videoEncodingRevision++;
    this.encoder?.close();
    this.encoder = null;
    for (const track of this.stream?.getVideoTracks() || []) track.enabled = this.camera;
    this.requestKeyFrame();
    this.onDiagnostic('camera', { enabled: this.camera });
  }

  requestKeyFrame() { this.forceKeyFrame = true; }

  retireVideoPrediction() {
    this.videoEncodingRevision++; this.encoder?.close(); this.encoder = null; this.requestKeyFrame();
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
    const revision = this.videoEncodingRevision;
    const current = () => this.active && this.camera && this.startRevision === session && revision === this.videoEncodingRevision;
    try {
      if (this.camera && this.video?.readyState >= 2) {
        this.context.drawImage(this.video, 0, 0, WIDTH, HEIGHT);
        const rgba = this.context.getImageData(0, 0, WIDTH, HEIGHT).data;
        if (!this.encoder) {
          const encoder = await this.codecs.createVideoEncoder(KING_VIDEO_PROFILE);
          if (!current()) { encoder.close(); return; }
          this.encoder = encoder;
        }
        if (!current()) return;
        const encoded = await this.encoder.encode(rgba, { timestamp: Math.round(performance.now() * 1000), key: Boolean(this.forceKeyFrame) });
        if (!current()) return;
        this.stats.videoFrames++; this.stats.videoPayloadBytes += encoded.payload.byteLength; this.lastVideoCaptureAt = Date.now();
        const accepted = await this.onEncoded({ kind: KIND.WLVC, ...encoded });
        if (!current()) return;
        if (accepted === false) { this.stats.videoTransportRejected++; this.requestKeyFrame(); }
        else if (encoded.key) this.forceKeyFrame = false;
      }
    } catch (error) {
      if (this.active && revision === this.videoEncodingRevision) {
        this.retireVideoPrediction();
        this.onDiagnostic('capture-error', { codec: 'wlvc', reason: error.name || 'capture-failed' }); this.onError(`KingRT video capture: ${error.message}`);
      }
    } finally {
      this.captureBusy = false; this.nextVideoAt = start + 1000 / FPS;
      if (this.active) this.videoTimer = setTimeout(() => this.captureVideo(), Math.max(0, this.nextVideoAt - performance.now()));
    }
  }

  receive(packet) {
    if (!this.active) return;
    if (isAudioKind(packet.kind)) this.receiveAudio(packet);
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
    peer.audioReorder?.clear(); peer.audioReorder = null;
    peer.packets.clear();
    for (const source of peer.sources) { source.kingCanceled = true; try { source.stop(); } catch {} }
    peer.nextTime = 0; peer.started = false; peer.missingSince = 0;
    peer.startupTrimmed = false;
    peer.lastGoodAudio = null; peer.concealmentRun = 0;
  }

  receiveAudio(packet) {
    const opus = packet.kind === KIND.OPUS;
    if (!opus && packet.kind !== KIND.AUDIO) return;
    const profile = mediaKind(packet.kind);
    if (!this.audioContext || !profile?.playable || profile.track !== 'audio' ||
        packet.payload.length < profile.minPayloadBytes || packet.payload.length > profile.maxPayloadBytes || packet.sampleRate !== profile.sampleRate) return;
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
    if (opus) {
      if (!peer.audioReorder) peer.audioReorder = new AudioReorderBuffer({
        ...this.audioReorderOptions,
        onReset: () => peer.audioDecoder?.reset(),
        onPacket: encoded => {
          if (!this.active || this.audioPeers.get(packet.origin) !== peer) return;
          if (!peer.audioDecoder || peer.audioDecoder.closed) {
            const generation = peer.audioGeneration;
            peer.audioDecoder = this.codecs.createAudioDecoder({
              onAudio: audio => {
                if (!this.active || this.audioPeers.get(packet.origin) !== peer || peer.audioGeneration !== generation ||
                    audio.timestampUs <= (this.remotePresence.get(packet.origin)?.audioCutoff ?? -1)) return;
                this.queueDecodedAudio(peer, packet.origin, audio.sequence, audio.samples, audio.sampleRate);
              },
              onError: error => {
                if (!this.active || this.audioPeers.get(packet.origin) !== peer || peer.audioGeneration !== generation) return;
                peer.decoderErrors = (peer.decoderErrors || 0) + 1;
                this.onDiagnostic('audio-decoder-error', { peerId: packet.origin, codec: 'opus', reason: error.message });
              },
            });
          }
          peer.audioDecoder.decode(encoded);
        },
      });
      if (!peer.audioReorder.push({ ...packet, timestampUs: packet.timestamp, durationUs: OPUS_FRAME_DURATION_US }, now)) return;
    } else {
      // Receive compatibility for an already open older page. New capture
      // always emits Opus; codec failure never selects a PCM fallback.
      const samples = new Float32Array(packet.payload.byteLength / 2);
      const view = new DataView(packet.payload.buffer, packet.payload.byteOffset, packet.payload.byteLength);
      for (let index = 0; index < samples.length; index++) samples[index] = view.getInt16(index * 2, true) / 32768;
      this.queueDecodedAudio(peer, packet.origin, packet.sequence, samples, profile.sampleRate);
    }
    peer.received++; peer.lastReceivedAt = Date.now(); peer.lastReceiveMono = now;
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
      peer.audioReorder?.tick(now);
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
      const header = parseKingVideoHeader(packet.payload);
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
    for (const kind of this.pendingDevices.keys()) this.cancelDevice(kind);
    this.startRevision++;
    this.starting = false;
    this.audioEncoder?.close(); this.audioEncoder = null;
    this.videoEncodingRevision++;
    if (this.visibilityHandler) document.removeEventListener('visibilitychange', this.visibilityHandler);
    this.visibilityHandler = null;
    for (const track of this.trackListeners.keys()) this.releaseTrack(track);
    clearTimeout(this.videoTimer); clearInterval(this.audioTimer);
    this.encoder?.close();
    this.encoder = null;
    for (const id of new Set([...this.audioPeers.keys(), ...this.videoPeers.keys()])) this.removePeer(id);
    this.peerMuted.clear();
    if (this.captureNode?.port) { this.captureNode.port.onmessage = null; this.captureNode.port.close(); }
    if (this.captureNode) { this.captureNode.onprocessorerror = null; this.captureNode.onaudioprocess = null; this.captureNode.disconnect(); }
    this.captureNode = null;
    this.captureAnalyser?.disconnect();
    this.audioSource?.disconnect();
    this.output?.disconnect();
    if (this.audioContext && this.audioContext.state !== 'closed') await this.audioContext.close();
    if (this.video) { this.video.pause(); this.video.srcObject = null; }
    this.stream = null;
  }
}
