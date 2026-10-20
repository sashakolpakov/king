// Bounded PCM/Opus codecs used by the browser capture and playback pipeline.
// Raw Opus packets need no decoder description. Chrome may still emit OpusHead
// in encoder metadata; passing that header to a decoder enables pre-skip.
// https://www.w3.org/TR/webcodecs-opus-codec-registration/
export const PCM_AUDIO = 'pcm-s16le';
export const OPUS_AUDIO = 'opus';
export const INPUT_RATE = 16000;
export const FRAME_SAMPLES = 640;
export const FRAME_DURATION_US = 40000;
const now = () => performance.now();
const later = (a, b) => a !== b && ((a - b) >>> 0) < 0x80000000;

export function opusEncoderConfig(sampleRate = INPUT_RATE, bitrate = 24000) {
  return { codec: 'opus', sampleRate, numberOfChannels: 1, bitrate, bitrateMode: 'constant',
    opus: { format: 'opus', frameDuration: FRAME_DURATION_US, application: 'voip', signal: 'voice', complexity: 5 } };
}

export async function probeAudioCodecs(scope = globalThis) {
  const capabilities = { pcm: true, opus: { encode: [], decode: [] } };
  if (!scope.AudioData || !scope.EncodedAudioChunk) return capabilities;
  for (const sampleRate of [16000, 48000]) {
    try {
      if (scope.AudioEncoder) {
        const support = await scope.AudioEncoder.isConfigSupported(opusEncoderConfig(sampleRate));
        if (support.supported && support.config?.opus?.frameDuration === FRAME_DURATION_US && support.config?.opus?.format === 'opus') capabilities.opus.encode.push(sampleRate);
      }
    } catch { /* PCM remains mandatory. */ }
    try {
      if (scope.AudioDecoder && (await scope.AudioDecoder.isConfigSupported({ codec: 'opus', sampleRate, numberOfChannels: 1 })).supported) capabilities.opus.decode.push(sampleRate);
    } catch { /* Receiving Opus must be negotiated explicitly. */ }
  }
  return capabilities;
}

// Select once all current listeners advertise their decode capabilities. A new
// unknown/legacy listener requires PCM until room negotiation completes again.
export function selectAudioCodec(local, listeners = [], bitrate = 24000) {
  if (![24000, 32000].includes(bitrate)) throw new RangeError('Opus bitrate must be 24 or 32 kbps.');
  for (const sampleRate of [16000, 48000]) {
    if (local?.opus?.encode?.includes(sampleRate) && listeners.every(peer => peer?.opus?.decode?.includes(sampleRate))) {
      return { codec: OPUS_AUDIO, sampleRate, channels: 1, durationUs: FRAME_DURATION_US, bitrate };
    }
  }
  return { codec: PCM_AUDIO, sampleRate: INPUT_RATE, channels: 1, durationUs: FRAME_DURATION_US, bitrate: INPUT_RATE * 16 };
}

function pcmBytes(input) {
  const bytes = input instanceof ArrayBuffer ? new Uint8Array(input)
    : ArrayBuffer.isView(input) ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : null;
  if (!bytes || bytes.byteLength !== FRAME_SAMPLES * 2) throw new TypeError('Expected 640 mono PCM16 little-endian samples.');
  return bytes;
}

function floatSamples(input, sampleRate = INPUT_RATE) {
  const bytes = pcmBytes(input), view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const result = new Float32Array(FRAME_SAMPLES * sampleRate / INPUT_RATE);
  for (let index = 0; index < result.length; index++) {
    const position = index * INPUT_RATE / sampleRate;
    const first = Math.floor(position), second = Math.min(FRAME_SAMPLES - 1, first + 1), fraction = position - first;
    result[index] = (view.getInt16(first * 2, true) * (1 - fraction) + view.getInt16(second * 2, true) * fraction) / 32768;
  }
  return result;
}

export class AudioPacketEncoder {
  constructor(selection, { onPacket, onConfig = () => {}, onFallback = () => {}, scope = globalThis } = {}) {
    if (typeof onPacket !== 'function') throw new TypeError('onPacket is required.');
    this.selection = { ...selection }; this.onPacket = onPacket; this.onConfig = onConfig;
    this.onFallback = onFallback; this.scope = scope; this.sequence = 0; this.closed = false;
    this.pendingInputs = [];
    this.stats = { inputFrames: 0, outputPackets: 0, bytes: 0, dropped: 0, fallback: 0, descriptionBytes: 0, maxQueue: 0, pending: 0 };
    if (selection.codec === OPUS_AUDIO) {
      try {
        this.encoder = new scope.AudioEncoder({
          output: (chunk, metadata) => {
            if (this.closed || this.selection.codec !== OPUS_AUDIO) return;
            if (metadata.decoderConfig) {
              const description = metadata.decoderConfig.description ? new Uint8Array(metadata.decoderConfig.description).slice() : undefined;
              this.stats.descriptionBytes = description?.byteLength || 0;
              this.onConfig({ ...metadata.decoderConfig, ...(description ? { description } : {}) });
            }
            // Configuration callbacks may retire this capture/codec epoch.
            if (this.closed || this.selection.codec !== OPUS_AUDIO) return;
            if (chunk.duration && chunk.duration !== FRAME_DURATION_US) { this.fallback('opus-frame-duration'); return; }
            const input = this.pendingInputs.shift(); this.stats.pending = this.pendingInputs.length;
            // Native encoders can synthesize a continuous output clock across
            // capture gaps. Preserve accepted input timestamps instead. Flush
            // may append padding with no input owner; never transmit that tail.
            if (!input) return;
            const payload = new Uint8Array(chunk.byteLength); chunk.copyTo(payload);
            this.emit({ codec: OPUS_AUDIO, format: 'opus', payload, sampleRate: selection.sampleRate,
              channels: 1, timestampUs: input.timestampUs, durationUs: FRAME_DURATION_US });
          },
          error: error => this.fallback(error.name || 'opus-encoder-error'),
        });
        this.encoder.configure(opusEncoderConfig(selection.sampleRate, selection.bitrate));
      } catch (error) { this.fallback(error.name || 'opus-unavailable'); }
    } else if (selection.codec !== PCM_AUDIO) throw new TypeError('Unknown audio codec.');
  }

  fallback(reason) {
    if (this.closed || this.selection.codec === PCM_AUDIO) return;
    if (this.encoder?.state !== 'closed') this.encoder?.close();
    this.encoder = null;
    this.pendingInputs = []; this.stats.pending = 0;
    this.selection = selectAudioCodec(null);
    this.stats.fallback++;
    // The integration must announce/use the PCM discriminator, never label
    // these bytes as Opus or put compressed bytes in the existing PCM kind.
    this.onFallback({ reason, selection: { ...this.selection } });
  }

  emit(packet) {
    if (this.closed) return false;
    packet.sequence = this.sequence++ >>> 0;
    this.stats.outputPackets++; this.stats.bytes += packet.payload.byteLength;
    this.onPacket(packet);
    return true;
  }

  encode(input, timestampUs) {
    if (this.closed) return false;
    const bytes = pcmBytes(input);
    if (!Number.isSafeInteger(timestampUs)) throw new TypeError('Audio timestamps must be integer microseconds.');
    this.stats.inputFrames++;
    if (this.selection.codec === OPUS_AUDIO) {
      if (this.encoder.encodeQueueSize >= 4 || this.pendingInputs.length >= 8) { this.stats.dropped++; return false; }
      let data;
      try {
        const samples = floatSamples(bytes, this.selection.sampleRate);
        data = new this.scope.AudioData({ format: 'f32-planar', sampleRate: this.selection.sampleRate,
          numberOfChannels: 1, numberOfFrames: samples.length, timestamp: timestampUs, data: samples });
        this.pendingInputs.push({ timestampUs }); this.stats.pending = this.pendingInputs.length;
        this.encoder.encode(data);
        this.stats.maxQueue = Math.max(this.stats.maxQueue, this.encoder.encodeQueueSize);
        return true;
      } catch (error) { this.fallback(error.name || 'opus-encode-failed'); }
      finally { data?.close(); }
    }
    return this.emit({ codec: PCM_AUDIO, payload: bytes.slice(), sampleRate: INPUT_RATE, channels: 1,
      timestampUs, durationUs: FRAME_DURATION_US });
  }

  async flush() { if (this.encoder?.state === 'configured') await this.encoder.flush(); }
  close() {
    this.closed = true; if (this.encoder?.state !== 'closed') this.encoder?.close(); this.encoder = null;
    this.pendingInputs = []; this.stats.pending = 0;
  }
}

export class AudioPacketDecoder {
  constructor({ sampleRate = INPUT_RATE, description, onAudio, onError = () => {}, scope = globalThis } = {}) {
    if (![16000, 48000].includes(sampleRate) || typeof onAudio !== 'function') throw new TypeError('Expected a negotiated sample rate and onAudio callback.');
    this.sampleRate = sampleRate; this.description = description; this.onAudio = onAudio;
    this.onError = onError; this.scope = scope; this.closed = false;
    this.pending = []; this.generation = 0;
    this.stats = { packets: 0, frames: 0, dropped: 0, errors: 0, maxQueue: 0, pending: 0 };
  }

  configure() {
    const generation = ++this.generation;
    this.decoder = new this.scope.AudioDecoder({ output: audio => {
      try {
        if (this.closed || generation !== this.generation) return;
        const packet = this.pending.shift(); this.stats.pending = this.pending.length;
        if (!packet) throw new Error('Decoded audio has no matching input packet.');
        if (audio.numberOfChannels !== 1 || audio.numberOfFrames > audio.sampleRate * .12) throw new Error('Unexpected decoded audio shape.');
        const expected = Math.round(packet.durationUs * audio.sampleRate / 1000000);
        if (!this.description && audio.numberOfFrames !== expected) throw new Error('Decoded packet duration differs from its negotiated duration.');
        const samples = new Float32Array(audio.numberOfFrames);
        audio.copyTo(samples, { planeIndex: 0, format: 'f32-planar' });
        this.stats.frames++;
        this.onAudio({ samples, sampleRate: audio.sampleRate, channels: audio.numberOfChannels,
          // Chromium synthesizes continuous decoder timestamps across missing
          // packets. Preserve the transport's original capture clock instead.
          timestampUs: packet.timestampUs, sequence: packet.sequence,
          decoderTimestampUs: audio.timestamp, durationUs: audio.duration });
      } catch (error) { this.stats.errors++; this.onError(error); }
      finally { audio.close(); }
    }, error: error => {
      if (this.closed || generation !== this.generation) return;
      this.stats.errors++; this.onError(error);
    } });
    this.decoder.configure({ codec: 'opus', sampleRate: this.sampleRate, numberOfChannels: 1,
      ...(this.description ? { description: this.description } : {}) });
  }

  // Opus must reach this decoder in sequence order. Reordering decoded output
  // afterward cannot repair the codec's prediction state.
  decode(packet) {
    if (this.closed) return false;
    if (!(packet?.payload instanceof Uint8Array) || !Number.isSafeInteger(packet.timestampUs)) return false;
    if (packet.codec === PCM_AUDIO) {
      if (packet.payload.byteLength !== FRAME_SAMPLES * 2 || packet.sampleRate !== INPUT_RATE || packet.channels !== 1) return false;
      const samples = floatSamples(packet.payload);
      this.stats.packets++; this.stats.frames++;
      this.onAudio({ samples, sampleRate: INPUT_RATE, channels: 1, timestampUs: packet.timestampUs, durationUs: FRAME_DURATION_US });
      return true;
    }
    if (packet.codec !== OPUS_AUDIO || packet.sampleRate !== this.sampleRate || packet.channels !== 1 ||
      !packet.payload.length || packet.payload.length > 4096 || !Number.isSafeInteger(packet.durationUs) || packet.durationUs < 2500 || packet.durationUs > 120000) return false;
    try {
      if (!this.decoder) this.configure();
      if (this.decoder.state !== 'configured' || this.decoder.decodeQueueSize >= 8 || this.pending.length >= 12) { this.stats.dropped++; return false; }
      this.pending.push({ timestampUs: packet.timestampUs, durationUs: packet.durationUs, sequence: packet.sequence });
      this.stats.pending = this.pending.length;
      this.decoder.decode(new this.scope.EncodedAudioChunk({ type: 'key', timestamp: packet.timestampUs, duration: packet.durationUs, data: packet.payload }));
      this.stats.packets++; this.stats.maxQueue = Math.max(this.stats.maxQueue, this.decoder.decodeQueueSize);
      return true;
    } catch (error) {
      if (this.pending.at(-1)?.timestampUs === packet.timestampUs) this.pending.pop();
      this.stats.pending = this.pending.length; this.stats.errors++; this.onError(error); return false;
    }
  }

  async flush() { if (this.decoder?.state === 'configured') await this.decoder.flush(); }
  reset() {
    this.generation++;
    if (this.decoder?.state !== 'closed') this.decoder?.close(); this.decoder = null;
    this.stats.dropped += this.pending.length; this.pending = []; this.stats.pending = 0;
  }
  close() { this.closed = true; this.reset(); }
}

export class AudioReorderBuffer {
  constructor({ onPacket, onReset = () => {}, holdMs = 80, gapWaitMs = 45, maxAgeMs = 240, maxPackets = 12 } = {}) {
    this.onPacket = onPacket; this.onReset = onReset; this.holdMs = holdMs; this.gapWaitMs = gapWaitMs;
    this.maxAgeMs = maxAgeMs; this.maxPackets = maxPackets; this.packets = new Map();
    this.stats = { received: 0, emitted: 0, late: 0, overflow: 0, gaps: 0, resets: 0, maxQueued: 0 };
  }

  push(packet, at = now()) {
    if (!Number.isInteger(packet?.sequence) || packet.sequence < 0 || packet.sequence > 0xffffffff ||
      !(packet.payload instanceof Uint8Array) || packet.payload.length > 4096) return false;
    // Idle recovery must not let a delayed packet rewind a live origin. A
    // small backward adjustment is valid only inside the initial hold window.
    if (this.expected !== undefined && later(this.expected, packet.sequence) &&
      !(at < this.startAt && ((this.expected - packet.sequence) >>> 0) < 5)) { this.stats.late++; return false; }
    if (this.expected === undefined || at - this.lastArrival > 500) {
      if (this.expected !== undefined) { this.stats.resets++; this.onReset(); }
      this.packets.clear(); this.expected = packet.sequence; this.startAt = at + this.holdMs; this.missingAt = undefined;
    }
    this.lastArrival = at;
    if (at < this.startAt && later(this.expected, packet.sequence) && ((this.expected - packet.sequence) >>> 0) < 5) this.expected = packet.sequence;
    if (later(this.expected, packet.sequence) || this.packets.has(packet.sequence)) { this.stats.late++; return false; }
    this.packets.set(packet.sequence, { packet, at }); this.stats.received++;
    if (this.packets.size > this.maxPackets) {
      const ordered = [...this.packets.keys()].sort((a, b) => ((a - this.expected) >>> 0) - ((b - this.expected) >>> 0));
      while (ordered.length > 5) { this.packets.delete(ordered.shift()); this.stats.overflow++; }
      this.expected = ordered[0]; this.stats.resets++; this.onReset();
    }
    this.stats.maxQueued = Math.max(this.stats.maxQueued, this.packets.size);
    this.tick(at); return true;
  }

  tick(at = now()) {
    if (this.expected === undefined || at < this.startAt) return;
    for (let attempts = 0; attempts < this.maxPackets && this.packets.size; attempts++) {
      const item = this.packets.get(this.expected);
      if (item) {
        this.packets.delete(this.expected); this.expected = (this.expected + 1) >>> 0; this.missingAt = undefined;
        if (at - item.at > this.maxAgeMs) { this.stats.late++; continue; }
        this.stats.emitted++; this.onPacket(item.packet); continue;
      }
      this.missingAt ??= at;
      if (at - this.missingAt < this.gapWaitMs) return;
      const next = [...this.packets.keys()].sort((a, b) => ((a - this.expected) >>> 0) - ((b - this.expected) >>> 0))[0];
      this.stats.gaps += (next - this.expected) >>> 0; this.expected = next; this.missingAt = undefined;
    }
  }

  clear() { this.packets.clear(); this.expected = undefined; this.lastArrival = undefined; }
}
