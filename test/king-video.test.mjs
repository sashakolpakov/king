import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createKingVideoEncoder, createKingVideoDecoder, parseKingVideoFrame, parseKingVideoHeader, KING_VIDEO_PROFILE } from '../src/codecs/king-video.js';
import { loadWlvcModule } from '../src/codecs/wlvc-module.js';

const wasmBinary = new Uint8Array(await readFile(new URL('../codecs/wlvc.wasm', import.meta.url)));
const loading = loadWlvcModule({ wasmBinary });
assert.equal(loadWlvcModule(), loading);
await loading;

function scene(width, height, frame = 0) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const offset = (y * width + x) * 4, box = x >= frame * 3 && x < frame * 3 + width / 4 && y > height / 3 && y < height * 2 / 3;
    rgba[offset] = box ? 240 : Math.round(30 + 150 * x / width);
    rgba[offset + 1] = box ? 50 : Math.round(40 + 170 * y / height);
    rgba[offset + 2] = box ? 40 : 100; rgba[offset + 3] = 255;
  }
  return rgba;
}
function psnr(first, second) {
  let error = 0;
  for (let index = 0; index < first.length; index++) if (index % 4 !== 3) error += (first[index] - second[index]) ** 2;
  return 10 * Math.log10(255 ** 2 / (error / (first.length * 3 / 4)));
}

test('actual original WASM preserves moving frames and actual key/delta metadata', async t => {
  const encoder = await createKingVideoEncoder(), decoder = await createKingVideoDecoder();
  t.after(() => { encoder.close(); decoder.close(); });
  const { width, height } = KING_VIDEO_PROFILE;
  const sizes = [], quality = [];
  for (let frame = 0; frame < 12; frame++) {
    const input = scene(width, height, frame), encoded = await encoder.encode(input, { timestamp: frame * 125000 });
    assert.equal(encoded.key, frame % 8 === 0, 'metadata comes from actual original frame byte5');
    const output = await decoder.decode(encoded.payload, { timestamp: encoded.timestamp });
    assert.equal(output.timestamp, frame * 125000); assert.equal(output.rgba.length, input.length);
    assert.ok(output.rgba.every((value, index) => index % 4 !== 3 || value === 255));
    sizes.push(encoded.payload.length); quality.push(psnr(input, output.rgba));
  }
  assert.ok(Math.min(...quality) > 30, `moving-frame PSNR must remain useful: ${quality}`);
  assert.ok(sizes.every(size => size < 16384));
  assert.equal(encoder.stats.frames, 12); assert.equal(decoder.stats.frames, 12);
  assert.equal(encoder.backend, 'king-wlvc-wasm');
});

test('temporal prediction keeps brightness and chroma error bounded between anchors', async t => {
  for (const keyFrameInterval of [8, 120]) {
    for (const color of [false, true]) {
      const options = { width: 32, height: 32, keyFrameInterval };
      const encoder = await createKingVideoEncoder(options), decoder = await createKingVideoDecoder(options);
      t.after(() => { encoder.close(); decoder.close(); });
      const errors = [];
      for (let frame = 0; frame < 80; frame++) {
        const input = new Uint8ClampedArray(32 * 32 * 4);
        for (let pixel = 0; pixel < 32 * 32; pixel++) {
          const block = ((pixel % 32) >> 3) + ((pixel / 32) >> 3);
          input[pixel * 4] = 70 + block + frame;
          input[pixel * 4 + 1] = color ? 100 + block + Math.floor(frame / 2) : input[pixel * 4];
          input[pixel * 4 + 2] = color ? 150 + block - Math.floor(frame / 3) : input[pixel * 4];
          input[pixel * 4 + 3] = 255;
        }
        const encoded = await encoder.encode(input, { timestamp: frame * 83333 });
        assert.equal(encoded.key, frame % keyFrameInterval === 0);
        const output = await decoder.decode(encoded.payload);
        let squared = 0;
        for (let index = 0; index < input.length; index++) if (index % 4 !== 3) squared += (input[index] - output.rgba[index]) ** 2;
        errors.push(squared / (32 * 32 * 3));
      }
      assert.ok(Math.max(...errors) < (color ? 3 : 1.1),
        `prediction must not accumulate quantization error (color=${color}, interval=${keyFrameInterval}): ${errors}`);
    }
  }
});

test('copied native outputs survive subsequent encoding and decoding', async t => {
  const options = { width: 32, height: 32 };
  const encoder = await createKingVideoEncoder(options), decoder = await createKingVideoDecoder(options);
  t.after(() => { encoder.close(); decoder.close(); });
  const first = await encoder.encode(scene(32, 32)), savedPayload = first.payload.slice();
  const pixels = await decoder.decode(first.payload), savedPixels = pixels.rgba.slice();
  const second = await encoder.encode(scene(32, 32, 1)); await decoder.decode(second.payload);
  assert.deepEqual(first.payload, savedPayload); assert.deepEqual(pixels.rgba, savedPixels);
});

test('loss/reset requires a genuine keyframe and explicit key requests reset native prediction', async t => {
  const options = { width: 32, height: 32 };
  const encoder = await createKingVideoEncoder(options), decoder = await createKingVideoDecoder(options);
  t.after(() => { encoder.close(); decoder.close(); });
  await decoder.decode((await encoder.encode(scene(32, 32))).payload);
  await encoder.encode(scene(32, 32, 1)); // A lost delta is deliberately not decoded.
  const delta = await encoder.encode(scene(32, 32, 2)); assert.equal(delta.key, false);
  await decoder.reset();
  await assert.rejects(decoder.decode(delta.payload), /keyframe is required/);
  const forced = await encoder.encode(scene(32, 32, 3), { key: true }); assert.equal(forced.key, true);
  assert.equal((await decoder.decode(forced.payload)).key, true);
});

test('one in-flight operation is enforced and closing invalidates a pending native result', async () => {
  const encoder = await createKingVideoEncoder({ width: 32, height: 32 });
  const first = encoder.encode(scene(32, 32));
  await assert.rejects(encoder.encode(scene(32, 32, 1)), { name: 'CodecBusyError' });
  await first;
  const retired = encoder.encode(scene(32, 32, 2)); encoder.close();
  await assert.rejects(retired, { name: 'AbortError' });
  await assert.rejects(encoder.encode(scene(32, 32)), { name: 'AbortError' });
  encoder.close();
});

test('a stale decoded result cannot undo a prediction reset', async t => {
  const options = { width: 32, height: 32 };
  const encoder = await createKingVideoEncoder(options), decoder = await createKingVideoDecoder(options);
  t.after(() => { encoder.close(); decoder.close(); });
  const key = await encoder.encode(scene(32, 32));
  const oldResult = decoder.decode(key.payload); await decoder.reset();
  await assert.rejects(oldResult, { name: 'AbortError' }); assert.equal(decoder.waitingKey, true);
  const delta = await encoder.encode(scene(32, 32, 1));
  await assert.rejects(decoder.decode(delta.payload), /keyframe is required/);
});

test('strict original frame parsing rejects geometry, modes, counts and hostile RLE runs', async t => {
  const encoder = await createKingVideoEncoder({ width: 32, height: 32 }); t.after(() => encoder.close());
  const { payload } = await encoder.encode(scene(32, 32));
  const padded = new Uint8Array(payload.length + 7); padded.set(payload, 7);
  assert.equal(parseKingVideoFrame(padded.subarray(7)).width, 32, 'typed-array offsets are respected');
  for (const change of [
    view => view.setUint8(4, 1), view => view.setUint8(6, 100), view => view.setUint16(8, 32, true),
    view => view.setUint8(28, 1), view => view.setUint8(30, 1), view => view.setUint16(24, 32, false),
    view => view.setUint32(33, 0xffffffff, true), view => view.setUint16(43, 0, true), view => view.setUint16(43, 65535, true),
  ]) {
    const bad = payload.slice(); change(new DataView(bad.buffer)); assert.throws(() => parseKingVideoFrame(bad));
  }
  assert.throws(() => parseKingVideoFrame(payload.subarray(0, payload.length - 1)), /length mismatch/);
  assert.throws(() => parseKingVideoFrame(new Uint8Array([...payload, 0])), /length mismatch/);
});

test('packet dimensions cannot write outside the decoder allocation', async t => {
  const encoder = await createKingVideoEncoder({ width: 32, height: 32 }); t.after(() => encoder.close());
  const { payload } = await encoder.encode(scene(32, 32));
  let calls = 0;
  const decoder = await createKingVideoDecoder({ width: 64, height: 32, worker: false,
    moduleLoader: async () => ({ Decoder: class { decode() { calls++; } reset() {} delete() {} } }) });
  t.after(() => decoder.close());
  await assert.rejects(decoder.decode(payload), /decoder allocation/); assert.equal(calls, 0);
});

test('page metadata preflight keeps strict header bounds while the native boundary rejects hostile RLE', async t => {
  const encoder = await createKingVideoEncoder({ width: 32, height: 32 }); t.after(() => encoder.close());
  const { payload } = await encoder.encode(scene(32, 32));
  assert.deepEqual(parseKingVideoHeader(payload), parseKingVideoFrame(payload));
  const badRun = payload.slice(); new DataView(badRun.buffer).setUint16(43, 0, true);
  assert.deepEqual(parseKingVideoHeader(badRun), parseKingVideoHeader(payload), 'header preflight does not walk untrusted RLE data');
  assert.throws(() => parseKingVideoFrame(badRun), /RLE run/);
  let calls = 0;
  const decoder = await createKingVideoDecoder({ width: 32, height: 32, worker: false,
    moduleLoader: async () => ({ Decoder: class { decode() { calls++; } reset() {} delete() {} } }) });
  t.after(() => decoder.close());
  await assert.rejects(decoder.decode(badRun), /RLE run/); assert.equal(calls, 0, 'no malformed RLE crosses the native boundary');
  for (const change of [
    view => view.setUint8(4, 1), view => view.setUint8(5, 2), view => view.setUint8(6, 100),
    view => view.setUint8(7, 5), view => view.setUint16(8, 31, false), view => view.setUint16(24, 32, false),
    view => view.setUint8(28, 1), view => view.setUint8(31, 255), view => view.setUint32(12, 0xffffffff, false),
  ]) {
    const bad = payload.slice(); change(new DataView(bad.buffer)); assert.throws(() => parseKingVideoHeader(bad));
  }
  assert.throws(() => parseKingVideoHeader(payload.subarray(0, 32)), /length/);
});

test('worker clients preflight metadata and leave full RLE validation at their isolated native boundary', async t => {
  const original = await createKingVideoEncoder({ width: 32, height: 32, worker: false });
  const { payload } = await original.encode(scene(32, 32)); original.close();
  const badRun = payload.slice(); new DataView(badRun.buffer).setUint16(43, 0, true);
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'Worker'); let requests = 0, boundaryCalls = 0;
  class BoundaryWorker {
    postMessage(message) {
      if (!message.requestId) return;
      let result = { backend: 'test-native-boundary' }, error;
      try {
        if (message.type === 'decode') { requests++; parseKingVideoFrame(new Uint8Array(message.buffer)); boundaryCalls++; }
      } catch (failure) { error = { name: failure.name, message: failure.message }; }
      if (message.type === 'decode') new Uint8Array(message.buffer).fill(0);
      queueMicrotask(() => this.onmessage?.({ data: { requestId: message.requestId, result, error } }));
    }
    terminate() {}
  }
  Object.defineProperty(globalThis, 'Worker', { configurable: true, writable: true, value: BoundaryWorker });
  const decoder = await createKingVideoDecoder({ width: 32, height: 32 });
  t.after(() => { decoder.close(); if (previous) Object.defineProperty(globalThis, 'Worker', previous); else delete globalThis.Worker; });
  await assert.rejects(decoder.decode(badRun), /RLE run/);
  assert.equal(requests, 1, 'valid metadata reaches the worker without a duplicate main-thread RLE scan');
  assert.equal(boundaryCalls, 0, 'the full boundary preflight blocks native decoding');
  const badHeader = payload.slice(); badHeader[4] = 1;
  await assert.rejects(decoder.decode(badHeader), /version/); assert.equal(requests, 1, 'malformed metadata never leaves the page');
  assert.deepEqual(badRun.subarray(0, 8), payload.subarray(0, 8), 'worker transfer uses an owned copy');
});

test('a dropped busy frame or malformed frame cannot leave prediction falsely ready', async t => {
  const options = { width: 32, height: 32 };
  const encoder = await createKingVideoEncoder(options), decoder = await createKingVideoDecoder(options);
  t.after(() => { encoder.close(); decoder.close(); });
  const key = await encoder.encode(scene(32, 32)), delta = await encoder.encode(scene(32, 32, 1));
  const first = decoder.decode(key.payload);
  await assert.rejects(decoder.decode(delta.payload), { name: 'CodecBusyError' });
  await first; assert.equal(decoder.waitingKey, true);
  await assert.rejects(decoder.decode(delta.payload), /keyframe is required/);
  const recovery = await encoder.encode(scene(32, 32, 2), { key: true }); await decoder.decode(recovery.payload);
  const malformed = recovery.payload.slice(); malformed[0] = 0;
  await assert.rejects(decoder.decode(malformed)); assert.equal(decoder.waitingKey, true);
});

test('unaligned chroma, quality100, and unavailable original modules fail explicitly', async () => {
  await assert.rejects(createKingVideoEncoder({ width: 320, height: 180 }), /align/);
  await assert.rejects(createKingVideoEncoder({ quality: 100 }), /1–99/);
  await assert.rejects(createKingVideoEncoder({ worker: false, moduleLoader: async () => { throw new Error('Original WASM missing'); } }), /Original WASM missing/);
});
