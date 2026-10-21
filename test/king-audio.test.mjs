import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import createWlvcModule from '../codecs/wlvc.js';
import { createKingAudioProcessor, KING_AUDIO_PROCESSOR } from '../src/codecs/king-audio.js';

const wasmModule = readFile(new URL('../codecs/wlvc.wasm', import.meta.url))
  .then(wasmBinary => createWlvcModule({ wasmBinary }));
const create = options => createKingAudioProcessor({ ...options, moduleLoader: () => wasmModule });
const tone = (sampleRate, seconds = 0.04) => Float32Array.from({ length: sampleRate * seconds }, (_, index) => 0.2 * Math.sin(index * 2 * Math.PI * 440 / sampleRate));

test('original King WASM audio processes quiet and voiced PCM at 16/48kHz', async () => {
  for (const sampleRate of [16000, 48000]) {
    const processor = await create({ sampleRate });
    try {
      assert.equal(processor.backend, KING_AUDIO_PROCESSOR);
      const quiet = new Float32Array(sampleRate * 0.04).fill(0.004);
      assert.ok(processor.processMono(quiet).every(value => value === 0));
      const input = tone(sampleRate);
      const preserved = input.slice();
      const output = processor.processMono(input);
      assert.deepEqual(input, preserved, 'processing does not modify caller-owned capture samples');
      assert.ok(output.some((value, index) => Math.abs(value - input[index]) > 0.01), 'original gate/makeup gain actually changes PCM');
      assert.ok(output.every(Number.isFinite));
      assert.ok(Math.max(...output) > 0.28 && Math.max(...output) < 0.29);
      assert.equal(output.length, sampleRate * 0.04);
      assert.equal(processor.processMono(new Float32Array(sampleRate * 0.04).fill(1))[0], Math.fround(0.99));
    } finally { processor.close(); }
  }
});

test('original King DSP is continuous across blocks, resettable and preserves stereo channels', async () => {
  const whole = await create({ sampleRate: 16000 });
  const blocked = await create({ sampleRate: 16000 });
  try {
    const input = tone(16000, 0.12);
    const expected = whole.processMono(input);
    const actual = new Float32Array(input.length);
    for (let offset = 0; offset < input.length; offset += 640) actual.set(blocked.processMono(input.slice(offset, offset + 640)), offset);
    assert.deepEqual(actual, expected, 'DSP envelopes retain their state across capture blocks');
    blocked.reset();
    assert.deepEqual(blocked.processMono(input), expected);
    const retained = actual.slice();
    blocked.processMono(tone(16000));
    assert.deepEqual(actual, retained, 'later calls cannot overwrite returned samples');
    blocked.reset();
    const stereo = new Float32Array(1280);
    const left = tone(16000);
    for (let index = 0; index < left.length; index += 1) stereo[index * 2] = left[index];
    const out = blocked.processInterleaved(stereo);
    assert.ok(out.some(value => value !== 0));
    assert.ok(out.every((value, index) => index % 2 === 0 || value === 0), 'right channel stays independent');
  } finally { whole.close(); blocked.close(); }
});

test('audio adapter rejects malformed PCM before mutating DSP state and owns its lifecycle', async () => {
  const processor = await create({ sampleRate: 16000 });
  try {
    for (const input of [new Float32Array([NaN]), new Float32Array([Infinity]), new Float32Array([1.01]), new Float32Array(16001)]) {
      assert.throws(() => processor.processMono(input), RangeError);
    }
    assert.throws(() => processor.processInterleaved(new Float32Array(3)), /complete left\/right pairs/);
    assert.throws(() => processor.processMono([0, 0]), TypeError);
    assert.equal(processor.processMono(new Float32Array()).length, 0);
  } finally { processor.close(); }
  processor.close();
  assert.equal(processor.closed, true);
  assert.throws(() => processor.processMono(tone(16000)), /closed/);
  assert.throws(() => processor.reset(), /closed/);
});

test('missing WASM or invalid audio settings fail explicitly without a substitute processor', async () => {
  for (const options of [{ sampleRate: NaN }, { sampleRate: 0 }, { sampleRate: 16000.5 }, { gateThreshold: -1 }, { compressorThreshold: 0 }]) {
    await assert.rejects(create(options), RangeError);
  }
  await assert.rejects(createKingAudioProcessor({ moduleLoader: async () => ({}) }), /binding is unavailable/);
  await assert.rejects(createKingAudioProcessor({ moduleLoader: async () => { throw new Error('load failed'); } }), /load failed/);
});
