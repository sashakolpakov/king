import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createKingAudioCodec, createKingAudioEncoder, createKingAudioDecoder, KING_AUDIO_CODEC_PROFILE,
  KING_AUDIO_NOISE_WEIGHTS, parseKingAudioFrame } from '../src/codecs/king-audio-codec.js';

const bytes = await readFile(new URL('../codecs/audio/king-audio.wasm', import.meta.url));
const module = await WebAssembly.compile(bytes);
const create = options => createKingAudioCodec({ wasmModule: module, ...options });
const tone = (frequency = 440, amplitude = .2) => Float32Array.from({ length: 960 }, (_, index) => amplitude * Math.sin(index * 2 * Math.PI * frequency / 48000));
const crc = payload => {
  let result = 0xffffffff;
  for (let i = 0; i < payload.length; i += 1) {
    if (i >= 20 && i < 24) continue;
    result ^= payload[i];
    for (let bit = 0; bit < 8; bit += 1) result = (result >>> 1) ^ (0xedb88320 & -(result & 1));
  }
  new DataView(payload.buffer, payload.byteOffset, payload.byteLength).setUint32(20, (~result) >>> 0, true);
  return payload;
};

test('KWA1 artifact has no imports, fixed memory and source/build provenance', async () => {
  assert.deepEqual(WebAssembly.Module.imports(module), []);
  const codec = await create();
  try {
    assert.equal(codec.stats.heapBytes, 131072);
    assert.equal(codec.stats.memoryPages, 2);
    assert.throws(() => codec.native.memory.grow(1), RangeError);
    assert.deepEqual(KING_AUDIO_CODEC_PROFILE, { codec: 'kwa1', prototype: true, sampleRate: 48000, channels: 1,
      frameSamples: 960, frameDurationUs: 20000, precisionBits: 9, maxPacketBytes: 4096, algorithmicLookaheadSamples: 0 });
    const manifest = JSON.parse(await readFile(new URL('../codecs/audio/king-audio-build.json', import.meta.url)));
    const hash = value => createHash('sha256').update(value).digest('hex');
    assert.equal(manifest.outputs['king-audio.wasm'], hash(bytes));
    assert.equal(manifest.sources['codecs/audio/native/king_audio.c'], hash(await readFile(new URL('../codecs/audio/native/king_audio.c', import.meta.url))));
  } finally { codec.close(); }
});

test('independent frames preserve quiet sound, exact silence and caller ownership', async () => {
  const encoder = await create();
  const decoder = await create();
  try {
    assert.equal(encoder.encode(new Float32Array(960)).length, 32);
    assert.deepEqual(decoder.decode(encoder.encode(new Float32Array(960))), new Float32Array(960));
    for (const amplitude of [.000001, .0001, .01, .2, .99]) {
      const samples = tone(440, amplitude), retained = samples.slice();
      const payload = encoder.encode(samples), preserved = payload.slice();
      assert.deepEqual(samples, retained);
      const output = decoder.decode(payload);
      assert.deepEqual(payload, preserved);
      const sourceEnergy = samples.reduce((sum, value) => sum + value * value, 0);
      const errorEnergy = samples.reduce((sum, value, index) => sum + (value - output[index]) ** 2, 0);
      assert.ok(10 * Math.log10(sourceEnergy / errorEnergy) > 55);
      assert.ok(output.some(value => value !== 0), 'quiet frames have no fixed amplitude gate');
      assert.equal(parseKingAudioFrame(payload).precisionBits, 9);
      decoder.reset();
      assert.deepEqual(decoder.decode(payload), output, 'frame recovery needs no preceding frame');
      encoder.encode(tone(2000)); decoder.decode(encoder.encode(tone(3000)));
      assert.deepEqual(payload, preserved, 'later native calls cannot overwrite owned output');
    }
  } finally { encoder.close(); decoder.close(); }
});

test('native input boundary rejects malformed PCM and explicit precision is fixed', async () => {
  for (const precisionBits of [3, 15, 7.5, NaN]) await assert.rejects(create({ precisionBits }), RangeError);
  for (const precisionBits of [4, 9, 14]) {
    const codec = await create({ precisionBits });
    try {
      for (const value of [NaN, Infinity, -Infinity, 1.01, -1.01]) {
        const samples = tone(); samples[33] = value;
        assert.throws(() => codec.encode(samples), RangeError);
        codec.input.set(samples);
        assert.equal(codec.native.kwa_encode(precisionBits), -2);
      }
      assert.throws(() => codec.encode(new Float32Array(959)), RangeError);
      assert.throws(() => codec.encode([0]), TypeError);
      const alternating = Float32Array.from({ length: 960 }, (_, index) => index % 2 ? -1 : 1);
      const output = codec.decode(codec.encode(alternating));
      assert.ok(output.every(value => Number.isFinite(value) && Math.abs(value) <= 1));
      assert.equal(codec.stats.precisionBits, precisionBits);
    } finally { codec.close(); }
  }
});

test('native decoder validates CRC, bounded entropy and padding without poisoning recovery', async () => {
  const codec = await create();
  try {
    const valid = codec.encode(tone()), expected = codec.decode(valid);
    const corruptions = [valid.slice(0, -1), new Uint8Array(4097), valid.map((value, index) => index === valid.length - 1 ? value ^ 1 : value)];
    for (const offset of [0, 4, 5, 6, 7, 8, 10, 12, 14, 15, 24, 30]) {
      const broken = valid.slice(); broken[offset] = 255;
      corruptions.push(crc(broken));
    }
    const badScale = valid.slice();
    new DataView(badScale.buffer).setFloat32(16, NaN, true);
    corruptions.push(crc(badScale));
    const appended = new Uint8Array(valid.length + 1); appended.set(valid);
    new DataView(appended.buffer).setUint16(12, appended.length - 32, true);
    corruptions.push(crc(appended));
    for (const broken of corruptions) {
      assert.throws(() => codec.decode(broken));
      if (broken.length <= 4096) {
        codec.packet.set(broken);
        assert.ok(codec.native.kwa_decode(broken.length) < 0, 'native decoder also rejects without the JS parser');
        assert.deepEqual(codec.output, expected, 'rejected packets do not commit decoded PCM');
      }
    }
    assert.equal(codec.native.kwa_decode(-1), -1);
    assert.equal(codec.native.kwa_decode(4097), -1);
    assert.deepEqual(codec.decode(valid), expected);
    // Exercise the entropy parser behind a valid CRC, not only its checksum guard.
    let state = 0xc01dcafe;
    for (let iteration = 0; iteration < 400; iteration += 1) {
      const broken = valid.slice();
      for (let offset = 32; offset < broken.length; offset += 1) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        broken[offset] = state >>> 24;
      }
      crc(broken);
      codec.packet.set(broken);
      const result = codec.native.kwa_decode(broken.length);
      assert.ok(result < 0 || result === 960);
      assert.equal(codec.stats.heapBytes, 131072);
    }
    assert.deepEqual(codec.decode(valid), expected);
  } finally { codec.close(); }
});

test('Rice escape, zero-run and maximum quantized-coefficient boundaries are checked natively', async () => {
  const codec = await create();
  const make = ({ firstValue = 7, escapedValue, extraUnary = false, run = 29, predictor = false, secondValue } = {}) => {
    const bits = [];
    const unsigned = (value, count) => { for (let i = count - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1); };
    const rice = (value, k, forceEscape = false) => {
      const quotient = value >>> k;
      const unary = forceEscape ? 7 : Math.min(7, quotient);
      for (let i = 0; i < unary; i += 1) bits.push(0);
      bits.push(1); unsigned(value, forceEscape || quotient >= 7 ? 20 : k);
    };
    if (extraUnary) { bits.push(...new Array(8).fill(0), 1); unsigned(firstValue, 20); }
    else rice(escapedValue ?? firstValue, 0, escapedValue !== undefined);
    if (secondValue !== undefined) rice(secondValue, 0);
    rice(0, 0); rice(run - 1, 2);
    const payload = new Uint8Array(32 + Math.ceil(bits.length / 8));
    payload.set(codec.encode(new Float32Array(960)).subarray(0, 32));
    payload[5] = 14; payload[24] = predictor ? 0x20 : 0;
    const view = new DataView(payload.buffer);
    view.setFloat32(16, 1, true); view.setUint16(12, payload.length - 32, true);
    bits.forEach((value, index) => { payload[32 + Math.floor(index / 8)] |= value << (7 - index % 8); });
    return crc(payload);
  };
  try {
    assert.ok(codec.decode(make()).every(value => Number.isFinite(value) && Math.abs(value) <= 1));
    assert.ok(codec.decode(make({ firstValue: 262142 })).every(value => Number.isFinite(value) && Math.abs(value) <= 1), '+131071 quantized coefficient is legal');
    for (const payload of [
      make({ escapedValue: 6 }), // q<7 must not use the raw escape.
      make({ extraUnary: true }),
      make({ run: 30 }), // Only 29 coefficients remain in the band.
      make({ firstValue: 262144 }), // +131072 exceeds MAX_Q.
      make({ firstValue: 1048575 }), // Largest 20-bit escape is bounded before synthesis.
      make({ firstValue: 262142, predictor: true, secondValue: 262142, run: 28 }), // Predictor accumulation cannot exceed MAX_Q.
    ]) {
      codec.packet.set(payload);
      assert.ok(codec.native.kwa_decode(payload.length) < 0);
      assert.throws(() => codec.decode(payload));
    }
  } finally { codec.close(); }
});

test('per-source concealment is bounded, resettable and closes all public calls', async () => {
  const a = await create(), b = await create();
  a.decode(a.encode(tone()));
  assert.ok(a.conceal().some(value => value !== 0));
  assert.deepEqual(b.conceal(), new Float32Array(960));
  a.conceal(); assert.deepEqual(a.conceal(), new Float32Array(960));
  a.decode(a.encode(tone())); a.reset();
  assert.deepEqual(a.conceal(), new Float32Array(960));
  a.close(); a.close(); b.close();
  assert.equal(a.closed, true);
  for (const invoke of [() => a.encode(tone()), () => a.decode(new Uint8Array(32)), () => a.conceal(), () => a.reset()]) assert.throws(invoke, /closed/);
  assert.equal(a.stats.heapBytes, 0);
});

test('encoder and decoder factories carry explicit timing metadata', async () => {
  const encoder = await createKingAudioEncoder({ wasmModule: module });
  const decoder = await createKingAudioDecoder({ wasmModule: module });
  try {
    const frame = encoder.encode(tone(), { timestamp: 1230000 });
    assert.equal(frame.timestamp, 1230000); assert.equal(frame.durationUs, 20000);
    const output = decoder.decode(frame.payload);
    assert.equal(output.frameSamples, 960); assert.equal(output.sampleRate, 48000);
    assert.throws(() => encoder.encode(tone(), { timestamp: NaN }), RangeError);
  } finally { encoder.close(); decoder.close(); }
});

test('CDF 5/3 finite-frame noise weights follow synthesis-basis energy', () => {
  const bands = [[0, 30], [30, 30], [60, 60], [120, 120], [240, 240], [480, 480]];
  for (const [band, [start, count]] of bands.entries()) {
    let norm = 0;
    for (let index = start; index < start + count; index += 1) {
      const data = new Float64Array(960); data[index] = 1;
      for (let size = 60; size <= 960; size *= 2) {
        const half = size / 2, scratch = new Float64Array(size);
        for (let i = 0; i < half; i += 1) scratch[2 * i] = data[i] - .25 * (data[half + Math.max(0, i - 1)] + data[half + i]);
        for (let i = 0; i < half; i += 1) scratch[2 * i + 1] = data[half + i] + .5 * (scratch[2 * i] + scratch[2 * Math.min(i + 1, half - 1)]);
        data.set(scratch);
      }
      norm += data.reduce((sum, value) => sum + value * value, 0);
    }
    assert.ok(Math.abs(KING_AUDIO_NOISE_WEIGHTS[band] - 1 / Math.sqrt(norm / count)) < 1e-12);
  }
});

test('native C and WASM produce byte-identical bitstreams and PCM', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'king-audio-native-'));
  const codec = await create();
  try {
    const source = fileURLToPath(new URL('../codecs/audio/native/king_audio.c', import.meta.url));
    await writeFile(join(directory, 'check.c'), `#include <stdio.h>\n#include ${JSON.stringify(source)}\nint main(void) { if (fread(input, sizeof(float), N, stdin) != N) return 1; int length = kwa_encode(9); if (length < 0) return 2; fwrite(packet, 1, length, stdout); if (kwa_decode(length) != N) return 3; return fwrite(decoded, sizeof(float), N, stdout) == N ? 0 : 4; }\n`);
    const build = spawnSync(process.env.CC || 'clang', ['-O3', '-std=c11', '-ffp-contract=off', join(directory, 'check.c'), '-o', join(directory, 'check')], { encoding: 'utf8' });
    assert.equal(build.status, 0, build.stderr);
    for (const samples of [tone(), tone(7000, .0001), new Float32Array(960).fill(1)]) {
      const native = spawnSync(join(directory, 'check'), [], { input: Buffer.from(samples.buffer), maxBuffer: 8192 });
      assert.equal(native.status, 0, native.stderr?.toString());
      const packet = codec.encode(samples), output = codec.decode(packet);
      assert.deepEqual(new Uint8Array(native.stdout.subarray(0, packet.length)), packet);
      assert.deepEqual(new Uint8Array(native.stdout.subarray(packet.length)), new Uint8Array(output.buffer));
    }
  } finally { codec.close(); await rm(directory, { recursive: true, force: true }); }
});
