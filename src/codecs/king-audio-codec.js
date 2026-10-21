// Experimental King-owned KWA1 audio bitstream. This is deliberately separate
// from the preserved original DSP sources and the production Opus capture path.
export const KING_AUDIO_CODEC_PROFILE = Object.freeze({
  codec: 'kwa1', prototype: true, sampleRate: 48000, channels: 1,
  frameSamples: 960, frameDurationUs: 20000, precisionBits: 9,
  maxPacketBytes: 4096, algorithmicLookaheadSamples: 0,
});
export const KING_AUDIO_NOISE_WEIGHTS = Object.freeze([
  .21467454795129362, .40184814688811665, .5694406935369536,
  .7917784963086888, 1.0405930902883551, 1.179589073867202,
]);
let compiledModule;
const binaryModules = new WeakMap();
const moduleUrl = new URL('../../codecs/audio/king-audio.wasm', import.meta.url);

function configuration(options) {
  const precisionBits = options.precisionBits ?? KING_AUDIO_CODEC_PROFILE.precisionBits;
  if (!Number.isInteger(precisionBits) || precisionBits < 4 || precisionBits > 14) {
    throw new RangeError('KWA1 precisionBits must be an integer from 4 to 14.');
  }
  return { precisionBits };
}

async function loadModule(wasmBinary) {
  if (wasmBinary !== undefined) {
    if (!(wasmBinary instanceof Uint8Array) && !(wasmBinary instanceof ArrayBuffer)) throw new TypeError('KWA1 wasmBinary must contain WASM bytes.');
    if (!binaryModules.has(wasmBinary)) {
      binaryModules.set(wasmBinary, WebAssembly.compile(wasmBinary).catch(error => { binaryModules.delete(wasmBinary); throw error; }));
    }
    return binaryModules.get(wasmBinary);
  }
  compiledModule ??= fetch(moduleUrl).then(response => {
    if (!response.ok) throw Error(`KWA1 WASM load failed: HTTP ${response.status}.`);
    return response.arrayBuffer();
  }).then(binary => WebAssembly.compile(binary)).catch(error => { compiledModule = undefined; throw error; });
  return compiledModule;
}

export function parseKingAudioFrame(payload) {
  if (!(payload instanceof Uint8Array)) throw new TypeError('KWA1 packet must be Uint8Array.');
  if (payload.length < 32 || payload.length > KING_AUDIO_CODEC_PROFILE.maxPacketBytes) throw new RangeError('KWA1 packet length is invalid.');
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  if (view.getUint32(0, false) !== 0x4b574131 || payload[4] !== 1 || payload[5] < 4 || payload[5] > 14 ||
      payload[6] !== 1 || payload[7] !== 1 || view.getUint16(8, true) !== 48000 || view.getUint16(10, true) !== 960 ||
      view.getUint16(12, true) !== payload.length - 32 || payload[14] !== 5 || payload[15] || payload[30] || payload[31]) {
    throw new Error('KWA1 header is invalid or unsupported.');
  }
  const peak = view.getFloat32(16, true);
  if (!Number.isFinite(peak) || peak < 0 || peak > 1 || Object.is(peak, -0)) throw new Error('KWA1 quantizer scale is invalid.');
  for (let index = 24; index < 30; index += 1) {
    const descriptor = payload[index];
    if (descriptor !== 0x80 && ((descriptor & 0xc0) || (descriptor & 31) > 16)) throw new Error('KWA1 band header is invalid.');
  }
  // Header inspection alone does not validate CRC, entropy, or synthesis bounds.
  // decode() always performs those checks in the native implementation.
  return { ...KING_AUDIO_CODEC_PROFILE, precisionBits: payload[5], peak, payloadBytes: payload.length - 32 };
}

export class KingAudioCodec {
  constructor(instance, options = {}) {
    const { precisionBits } = configuration(options);
    const native = instance?.exports;
    if (!(native?.memory instanceof WebAssembly.Memory) ||
        ['kwa_input_pointer', 'kwa_packet_pointer', 'kwa_decoded_pointer', 'kwa_encode', 'kwa_decode'].some(name => typeof native[name] !== 'function')) {
      throw Error('KWA1 WASM ABI is unavailable.');
    }
    this.native = native;
    this.precisionBits = precisionBits;
    this.input = new Float32Array(native.memory.buffer, native.kwa_input_pointer(), 960);
    this.packet = new Uint8Array(native.memory.buffer, native.kwa_packet_pointer(), 4096);
    this.output = new Float32Array(native.memory.buffer, native.kwa_decoded_pointer(), 960);
    this.last = new Float32Array(960);
    this.losses = 0;
    this.counters = { encodedFrames: 0, decodedFrames: 0, concealedFrames: 0, encodedBytes: 0, rejectedFrames: 0 };
  }

  get closed() { return this.native === null; }
  get stats() {
    return { ...this.counters, heapBytes: this.native?.memory.buffer.byteLength ?? 0,
      memoryPages: (this.native?.memory.buffer.byteLength ?? 0) / 65536, precisionBits: this.precisionBits };
  }
  requireOpen() { if (this.closed) throw Error('KWA1 codec is closed.'); }

  encode(samples) {
    this.requireOpen();
    if (!(samples instanceof Float32Array)) throw new TypeError('KWA1 encoder requires Float32Array PCM.');
    if (samples.length !== 960) throw new RangeError('KWA1 encoder requires exactly 960 mono samples.');
    for (const value of samples) if (!Number.isFinite(value) || value < -1 || value > 1) throw new RangeError('KWA1 input must be finite PCM from -1 to 1.');
    this.input.set(samples);
    const bytes = this.native.kwa_encode(this.precisionBits);
    if (bytes < 32 || bytes > 4096) throw Error(`KWA1 native encoding failed (${bytes}).`);
    this.counters.encodedFrames += 1;
    this.counters.encodedBytes += bytes;
    return this.packet.slice(0, bytes);
  }

  decode(payload) {
    this.requireOpen();
    try {
      parseKingAudioFrame(payload);
      this.packet.set(payload);
      const samples = this.native.kwa_decode(payload.length);
      if (samples !== 960) throw Error(`KWA1 native frame validation failed (${samples}).`);
      const result = this.output.slice();
      this.last.set(result);
      this.losses = 0;
      this.counters.decodedFrames += 1;
      return result;
    } catch (error) { this.counters.rejectedFrames += 1; throw error; }
  }

  // A bounded, explicit baseline only: repeat the last decoded waveform while
  // fading to zero over two losses. No claim of speech-aware packet concealment.
  conceal() {
    this.requireOpen();
    const result = new Float32Array(960);
    const initial = Math.max(0, 1 - this.losses * .5);
    for (let index = 0; index < result.length; index += 1) {
      const gain = Math.max(0, initial - (index + 1) / 1920);
      if (gain > 0) result[index] = this.last[index] * gain;
    }
    this.losses += 1;
    this.counters.concealedFrames += 1;
    return result;
  }
  reset() { this.requireOpen(); this.last.fill(0); this.losses = 0; }
  close() {
    if (this.closed) return;
    this.input.fill(0); this.output.fill(0); this.packet.fill(0); this.last.fill(0);
    this.native = null; this.input = null; this.output = null; this.packet = null;
  }
}

export async function createKingAudioCodec(options = {}) {
  configuration(options);
  const module = options.wasmModule instanceof WebAssembly.Module ? options.wasmModule : await loadModule(options.wasmBinary);
  return new KingAudioCodec(await WebAssembly.instantiate(module, {}), options);
}

export async function createKingAudioEncoder(options = {}) {
  const codec = await createKingAudioCodec(options);
  return { encode(samples, { timestamp = 0 } = {}) {
    if (!Number.isFinite(timestamp) || timestamp < 0) throw new RangeError('KWA1 timestamp must be finite and nonnegative.');
    return { payload: codec.encode(samples), sampleRate: 48000, frameSamples: 960, durationUs: 20000, timestamp };
  }, close: () => codec.close(), get stats() { return codec.stats; } };
}
export async function createKingAudioDecoder(options = {}) {
  const codec = await createKingAudioCodec(options);
  return { decode: payload => ({ samples: codec.decode(payload), sampleRate: 48000, frameSamples: 960 }),
    conceal: () => ({ samples: codec.conceal(), sampleRate: 48000, frameSamples: 960 }),
    reset: () => codec.reset(), close: () => codec.close(), get stats() { return codec.stats; } };
}
