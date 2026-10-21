// Native browser Opus, the codec engine used by the original RTP audio path.
// This WebCodecs adapter keeps raw packets on the encrypted gossip transport.
// It does not define a King-owned bitstream or select an alternative codec.
export const OPUS_SAMPLE_RATE = 48000;
export const OPUS_FRAME_SAMPLES = 1920;
export const OPUS_FRAME_DURATION_US = 40000;
export const OPUS_BITRATE = 32000;
export const OPUS_MAX_PACKET_BYTES = 4096;
export const OPUS_AUDIO_PROFILE = Object.freeze({ codec: 'opus', sampleRate: OPUS_SAMPLE_RATE,
  channels: 1, bitrate: OPUS_BITRATE, durationUs: OPUS_FRAME_DURATION_US });
const later = (a, b) => a !== b && ((a - b) >>> 0) < 0x80000000;
const timestamp = value => Number.isSafeInteger(value) && value >= 0;
const sequence = value => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;

export function opusEncoderConfig() {
  return { codec: 'opus', sampleRate: OPUS_SAMPLE_RATE, numberOfChannels: 1, bitrate: OPUS_BITRATE,
    bitrateMode: 'constant', opus: { format: 'opus', frameDuration: OPUS_FRAME_DURATION_US,
      application: 'voip', signal: 'voice', complexity: 5 } };
}
const decoderConfig = () => ({ codec: 'opus', sampleRate: OPUS_SAMPLE_RATE, numberOfChannels: 1 });
function unsupported() {
  const error = new Error('This browser cannot encode and decode the required 48 kHz Opus audio.');
  error.name = 'NotSupportedError'; return error;
}
function validPacket(packet) {
  return packet?.payload instanceof Uint8Array && packet.payload.length > 0 && packet.payload.length <= OPUS_MAX_PACKET_BYTES &&
    sequence(packet.sequence) && timestamp(packet.timestampUs) && packet.durationUs === OPUS_FRAME_DURATION_US && packet.sampleRate === OPUS_SAMPLE_RATE;
}

export async function createOpusAudioEncoder({ onPacket, onError = () => {}, scope = globalThis } = {}) {
  if (typeof onPacket !== 'function' || typeof onError !== 'function') throw new TypeError('Opus callbacks must be functions.');
  if (!scope.AudioEncoder?.isConfigSupported || !scope.AudioDecoder?.isConfigSupported || !scope.AudioData || !scope.EncodedAudioChunk) throw unsupported();
  const [encoder, decoder] = await Promise.all([
    scope.AudioEncoder.isConfigSupported(opusEncoderConfig()), scope.AudioDecoder.isConfigSupported(decoderConfig()),
  ]);
  if (!encoder.supported || !decoder.supported || encoder.config?.sampleRate !== OPUS_SAMPLE_RATE || encoder.config?.numberOfChannels !== 1 ||
      encoder.config?.opus?.format !== 'opus' || encoder.config?.opus?.frameDuration !== OPUS_FRAME_DURATION_US) throw unsupported();
  return new OpusAudioEncoder({ onPacket, onError, scope });
}

class OpusAudioEncoder {
  constructor({ onPacket, onError, scope }) {
    this.onPacket = onPacket; this.onError = onError; this.scope = scope;
    this.backend = 'browser-opus-webcodecs'; this.profile = OPUS_AUDIO_PROFILE;
    this.closed = false; this.generation = 0; this.pendingInputs = [];
    this.stats = { inputFrames: 0, acceptedFrames: 0, outputPackets: 0, bytes: 0, dropped: 0, errors: 0, pending: 0, maxQueue: 0, unownedOutputs: 0 };
    const generation = this.generation;
    this.encoder = new scope.AudioEncoder({
      output: chunk => {
        if (this.closed || this.generation !== generation) return;
        if (chunk.duration != null && chunk.duration !== OPUS_FRAME_DURATION_US ||
            !Number.isInteger(chunk.byteLength) || chunk.byteLength < 1 || chunk.byteLength > OPUS_MAX_PACKET_BYTES) {
          this.fail(new Error('Native Opus emitted an invalid 40 ms packet.'), generation); return;
        }
        // Native Chromium can synthesize a continuous timestamp clock across
        // capture gaps. Only accepted input metadata owns a live output packet.
        const input = this.pendingInputs.shift(); this.stats.pending = this.pendingInputs.length;
        if (!input) { this.stats.unownedOutputs++; return; }
        try {
          const payload = new Uint8Array(chunk.byteLength); chunk.copyTo(payload);
          if (this.closed || this.generation !== generation) return;
          this.stats.outputPackets++; this.stats.bytes += payload.length;
          const result = this.onPacket({ payload, timestampUs: input.timestampUs, durationUs: OPUS_FRAME_DURATION_US,
            sampleRate: OPUS_SAMPLE_RATE, ...(input.revision === undefined ? {} : { revision: input.revision }) });
          if (typeof result?.then === 'function') Promise.resolve(result).catch(error => this.fail(error, generation));
        } catch (error) { this.fail(error, generation); }
      },
      error: error => this.fail(error, generation),
    });
    try {
      this.encoder.configure(opusEncoderConfig());
      if (this.closed) throw new Error('Native Opus encoder configuration failed.');
    }
    catch (error) { this.close(); throw error; }
  }

  fail(error, generation = this.generation) {
    if (this.closed || generation !== this.generation) return;
    this.stats.errors++; this.close(); this.onError(error);
  }

  encode(samples, timestampUs, { revision } = {}) {
    if (this.closed) return false;
    if (!(samples instanceof Float32Array) || samples.length !== OPUS_FRAME_SAMPLES || !timestamp(timestampUs) ||
        revision !== undefined && (!Number.isSafeInteger(revision) || revision < 0)) throw new TypeError('Expected 1920 Float32 samples and integer capture metadata.');
    for (const value of samples) if (!Number.isFinite(value) || value < -1 || value > 1) throw new RangeError('Opus input samples must be finite normalized PCM.');
    this.stats.inputFrames++;
    if (this.encoder.state !== 'configured' || this.encoder.encodeQueueSize >= 4 || this.pendingInputs.length >= 8) { this.stats.dropped++; return false; }
    let data;
    const generation = this.generation;
    try {
      data = new this.scope.AudioData({ format: 'f32-planar', sampleRate: OPUS_SAMPLE_RATE, numberOfChannels: 1,
        numberOfFrames: OPUS_FRAME_SAMPLES, timestamp: timestampUs, data: samples });
      this.pendingInputs.push({ timestampUs, revision }); this.stats.pending = this.pendingInputs.length;
      this.encoder.encode(data); this.stats.acceptedFrames++;
      this.stats.maxQueue = Math.max(this.stats.maxQueue, this.encoder?.encodeQueueSize || 0);
      return !this.closed && generation === this.generation;
    } catch (error) { this.stats.dropped++; this.fail(error, generation); return false; }
    finally { data?.close(); }
  }

  close() {
    if (this.closed) return;
    this.closed = true; this.generation++;
    const encoder = this.encoder; this.encoder = null;
    this.pendingInputs.length = 0; this.stats.pending = 0;
    if (encoder?.state !== 'closed') encoder?.close();
    // Retired capture epochs are never flushed: flush can manufacture padding
    // and output queued audio after microphone mute or leave.
  }
}

export class OpusAudioDecoder {
  constructor({ onAudio, onError = () => {}, scope = globalThis } = {}) {
    if (typeof onAudio !== 'function' || typeof onError !== 'function') throw new TypeError('Opus callbacks must be functions.');
    if (!scope.AudioDecoder || !scope.EncodedAudioChunk) throw unsupported();
    this.scope = scope; this.onAudio = onAudio; this.onError = onError;
    this.backend = 'browser-opus-webcodecs'; this.profile = OPUS_AUDIO_PROFILE;
    this.closed = false; this.generation = 0; this.pending = [];
    this.stats = { packets: 0, frames: 0, dropped: 0, errors: 0, maxQueue: 0, pending: 0 };
  }

  configure() {
    const generation = ++this.generation;
    try {
      this.decoder = new this.scope.AudioDecoder({
      output: audio => {
        try {
          if (this.closed || generation !== this.generation) return;
          const packet = this.pending.shift(); this.stats.pending = this.pending.length;
          if (!packet) throw new Error('Decoded Opus audio has no accepted input packet.');
          if (audio.numberOfChannels !== 1 || audio.sampleRate !== OPUS_SAMPLE_RATE || audio.numberOfFrames !== OPUS_FRAME_SAMPLES) throw new Error('Native Opus decoded an unexpected audio shape.');
          const samples = new Float32Array(OPUS_FRAME_SAMPLES);
          audio.copyTo(samples, { planeIndex: 0, format: 'f32-planar' });
          for (const value of samples) if (!Number.isFinite(value)) throw new Error('Native Opus decoded invalid audio samples.');
          if (this.closed || generation !== this.generation) return;
          this.stats.frames++;
          this.onAudio({ samples, sampleRate: OPUS_SAMPLE_RATE, sequence: packet.sequence, timestampUs: packet.timestampUs });
        } catch (error) { this.fail(error, generation); }
        finally { audio.close(); }
      },
      error: error => this.fail(error, generation),
      });
      // Raw Opus packets require no description. Feeding Chromium's optional
      // OpusHead here introduces pre-skip/trimming and breaks fixed live framing.
      this.decoder.configure(decoderConfig());
      return !this.closed && generation === this.generation;
    } catch (error) { this.fail(error, generation); return false; }
  }

  fail(error, generation = this.generation) {
    if (this.closed || generation !== this.generation) return;
    this.stats.errors++; this.close(); this.onError(error);
  }

  // Callers must reorder encoded packets before this stateful native decoder.
  decode(packet) {
    if (this.closed) return false;
    if (!validPacket(packet) || this.lastSequence !== undefined && !later(packet.sequence, this.lastSequence)) { this.stats.dropped++; return false; }
    let generation = this.generation;
    try {
      if (!this.decoder && !this.configure()) return false;
      generation = this.generation;
      if (this.closed) return false;
      if (this.decoder.state !== 'configured' || this.decoder.decodeQueueSize >= 8 || this.pending.length >= 12) { this.stats.dropped++; return false; }
      this.pending.push({ timestampUs: packet.timestampUs, sequence: packet.sequence }); this.stats.pending = this.pending.length;
      this.lastSequence = packet.sequence;
      this.decoder.decode(new this.scope.EncodedAudioChunk({ type: 'key', timestamp: packet.timestampUs,
        duration: OPUS_FRAME_DURATION_US, data: packet.payload }));
      this.stats.packets++; this.stats.maxQueue = Math.max(this.stats.maxQueue, this.decoder?.decodeQueueSize || 0);
      return !this.closed && generation === this.generation;
    } catch (error) { this.stats.dropped++; this.fail(error, generation); return false; }
  }

  retire() {
    this.generation++;
    const decoder = this.decoder; this.decoder = null;
    this.stats.dropped += this.pending.length; this.pending.length = 0; this.stats.pending = 0;
    this.lastSequence = undefined;
    if (decoder?.state !== 'closed') decoder?.close();
  }
  reset() { if (this.closed) return false; this.retire(); return true; }
  close() { if (this.closed) return; this.closed = true; this.retire(); }
}

export class AudioReorderBuffer {
  constructor({ onPacket, onReset = () => {}, holdMs = 80, gapWaitMs = 45, maxAgeMs = 240, maxPackets = 12 } = {}) {
    if (typeof onPacket !== 'function' || typeof onReset !== 'function' || !Number.isInteger(maxPackets) || maxPackets < 5 || maxPackets > 12 ||
        [holdMs, gapWaitMs, maxAgeMs].some(value => !Number.isFinite(value) || value < 0 || value > 2000)) throw new TypeError('Invalid Opus reorder configuration.');
    Object.assign(this, { onPacket, onReset, holdMs, gapWaitMs, maxAgeMs, maxPackets });
    this.packets = new Map(); this.revision = 0; this.draining = false;
    this.stats = { received: 0, emitted: 0, late: 0, overflow: 0, gaps: 0, resets: 0, maxQueued: 0 };
  }

  push(packet, at = performance.now()) {
    if (!sequence(packet?.sequence) || !(packet.payload instanceof Uint8Array) || !packet.payload.length || packet.payload.length > OPUS_MAX_PACKET_BYTES || !Number.isFinite(at)) return false;
    const startupOlder = this.expected !== undefined && later(this.expected, packet.sequence) && at < this.startAt && ((this.expected - packet.sequence) >>> 0) < 5;
    if (this.expected !== undefined && (later(this.expected, packet.sequence) && !startupOlder || packet.sequence !== this.expected && !later(packet.sequence, this.expected) && !later(this.expected, packet.sequence))) { this.stats.late++; return false; }
    if (this.expected === undefined || at - this.lastArrival > 500) {
      const restarting = this.expected !== undefined, revision = ++this.revision;
      this.packets.clear(); this.expected = packet.sequence; this.startAt = at + this.holdMs; this.missingAt = undefined;
      if (restarting) { this.stats.resets++; this.onReset(); if (this.revision !== revision) return false; }
    }
    this.lastArrival = at;
    if (at < this.startAt && later(this.expected, packet.sequence) && ((this.expected - packet.sequence) >>> 0) < 5) this.expected = packet.sequence;
    if (later(this.expected, packet.sequence) || this.packets.has(packet.sequence)) { this.stats.late++; return false; }
    this.packets.set(packet.sequence, { packet, at }); this.stats.received++;
    if (this.packets.size > this.maxPackets) {
      const ordered = [...this.packets.keys()].sort((a, b) => ((a - this.expected) >>> 0) - ((b - this.expected) >>> 0));
      while (ordered.length > 5) { this.packets.delete(ordered.shift()); this.stats.overflow++; }
      this.expected = ordered[0]; this.missingAt = undefined;
      const revision = ++this.revision; this.stats.resets++; this.onReset(); if (this.revision !== revision) return false;
    }
    this.stats.maxQueued = Math.max(this.stats.maxQueued, this.packets.size);
    this.tick(at); return true;
  }

  tick(at = performance.now()) {
    if (this.draining || this.expected === undefined || at < this.startAt) return;
    this.draining = true; const revision = this.revision;
    try {
      for (let attempts = 0; attempts < this.maxPackets && this.packets.size && this.revision === revision; attempts++) {
        const item = this.packets.get(this.expected);
        if (item) {
          this.packets.delete(this.expected); this.expected = (this.expected + 1) >>> 0; this.missingAt = undefined;
          if (at - item.at > this.maxAgeMs) { this.stats.late++; continue; }
          this.stats.emitted++; this.onPacket(item.packet); continue;
        }
        this.missingAt ??= at;
        if (at - this.missingAt < this.gapWaitMs) return;
        const next = [...this.packets.keys()].sort((a, b) => ((a - this.expected) >>> 0) - ((b - this.expected) >>> 0))[0];
        const gap = (next - this.expected) >>> 0;
        if (gap >= 0x80000000) { this.packets.delete(next); this.stats.late++; continue; }
        this.stats.gaps += gap; this.expected = next; this.missingAt = undefined;
      }
    } finally { this.draining = false; }
  }

  clear() {
    this.revision++; this.packets.clear(); this.expected = undefined;
    this.lastArrival = undefined; this.startAt = undefined; this.missingAt = undefined;
  }
}
