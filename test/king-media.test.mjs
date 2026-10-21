import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { setImmediate as turn } from 'node:timers/promises';
import { MediaRuntime } from '../src/media.js';
import { createKingVideoEncoder, createKingVideoDecoder } from '../src/codecs/king-video.js';
import { loadWlvcModule } from '../src/codecs/wlvc-module.js';
import { KIND } from '../src/packet.js';

await loadWlvcModule({ wasmBinary: new Uint8Array(await readFile(new URL('../codecs/wlvc.wasm', import.meta.url))) });
const originalEncoder = await createKingVideoEncoder({ width: 32, height: 32 });
const key = await originalEncoder.encode(new Uint8Array(32 * 32 * 4));
const delta = await originalEncoder.encode(new Uint8Array(32 * 32 * 4)); originalEncoder.close();
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const decoded = () => ({ rgba: new Uint8ClampedArray(32 * 32 * 4), width: 32, height: 32 });
const packet = (sequence = 0, isKey = true) => ({ origin: '1', kind: KIND.WLVC, width: 32, height: 32,
  key: isKey, payload: isKey ? key.payload : delta.payload, sequence, timestamp: 1000 + sequence * 1000 });
async function settle() { await turn(); await turn(); }
function globals(t, values) {
  const previous = new Map(Object.keys(values).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const [name, value] of Object.entries(values)) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  t.after(() => { for (const [name, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name]; } });
}
function fakeDom(t) {
  const document = new EventTarget(); document.visibilityState = 'visible';
  document.createElement = kind => kind === 'canvas' ? { getContext: () => ({ drawImage() {}, getImageData: () => ({ data: new Uint8ClampedArray(320 * 192 * 4) }) }) } :
    { readyState: 2, play: async () => {}, pause() {} };
  globals(t, { document, MediaStream: class { constructor(tracks) { this.tracks = tracks; } } });
  const track = new EventTarget(); Object.assign(track, { kind: 'video', enabled: true });
  return { getTracks: () => [track], getVideoTracks: () => [track], getAudioTracks: () => [] };
}
function bitmapDom(t, create = async () => ({ close() {} })) {
  globals(t, { ImageData: class { constructor(data, width, height) { Object.assign(this, { data, width, height }); } }, createImageBitmap: create });
}

test('retired asynchronous audio DSP initialization closes its result without recreating capture', async t => {
  const pending = deferred(); let closed = 0, sources = 0;
  class Context {
    state = 'running'; destination = {};
    createDynamicsCompressor() { return { threshold: {}, knee: {}, ratio: {}, attack: {}, release: {}, connect() {}, disconnect() {} }; }
    resume() { return Promise.resolve(); }
    close() { this.state = 'closed'; return Promise.resolve(); }
    createMediaStreamSource() { sources++; throw new Error('Retired capture must not create a source'); }
  }
  globals(t, { AudioContext: Context });
  const runtime = new MediaRuntime({ codecs: { createAudioProcessor: () => pending.promise } });
  runtime.active = true; runtime.stream = { getAudioTracks: () => [{}] };
  const starting = runtime.startAudio(); await runtime.stop();
  pending.resolve({ close() { closed++; } }); await starting;
  assert.equal(closed, 1); assert.equal(sources, 0); assert.equal(runtime.audioProcessor, null);
});

test('startup handles both initialization promises immediately and closes a late encoder after failure', async t => {
  const stream = fakeDom(t), audio = deferred(), encoder = deferred(); let closed = 0;
  const runtime = new MediaRuntime({ codecs: { createVideoEncoder: () => encoder.promise } });
  runtime.startAudio = () => audio.promise;
  const starting = runtime.start(stream); await settle(); audio.reject(new Error('Original DSP unavailable'));
  await assert.rejects(starting, /Original DSP unavailable/);
  encoder.resolve({ close() { closed++; } }); await settle();
  assert.equal(closed, 1); assert.equal(runtime.encoder, null); assert.equal(runtime.active, false);
});

test('render-clock ticks cannot create a second encoder while initial setup awaits WASM', async t => {
  const stream = fakeDom(t), encoder = deferred(); let calls = 0, closed = 0;
  const runtime = new MediaRuntime({ codecs: { createVideoEncoder: () => { calls++; return encoder.promise; } } });
  runtime.startAudio = async () => {};
  const starting = runtime.start(stream); await settle(); await runtime.captureVideo();
  assert.equal(calls, 1); await runtime.stop(); encoder.resolve({ close() { closed++; } }); await starting;
  assert.equal(closed, 1); assert.equal(runtime.encoder, null);
});

test('capture encoder creation that finishes after camera-off is discarded', async t => {
  const pending = deferred(); let closed = 0, encoded = 0;
  const runtime = new MediaRuntime({ codecs: { createVideoEncoder: () => pending.promise } });
  runtime.active = true; runtime.video = { readyState: 2, pause() {} }; runtime.context = { drawImage() {}, getImageData: () => ({ data: new Uint8ClampedArray(320 * 192 * 4) }) };
  const capture = runtime.captureVideo(); runtime.setCamera(false);
  pending.resolve({ close() { closed++; }, encode() { encoded++; } }); await capture; await runtime.stop();
  assert.equal(closed, 1); assert.equal(encoded, 0); assert.equal(runtime.encoder, null);
});

test('peer removal closes a late decoder before any removed-peer pixels are decoded', async () => {
  const pending = deferred(); let closed = 0, calls = 0;
  const runtime = new MediaRuntime({ codecs: { createVideoDecoder: () => pending.promise } }); runtime.active = true;
  runtime.receiveVideo(packet()); runtime.removePeer('1');
  pending.resolve({ close() { closed++; }, decode() { calls++; } }); await settle();
  assert.equal(closed, 1); assert.equal(calls, 0); assert.equal(runtime.stats.decodedVideo, 0); await runtime.stop();
});

test('a bitmap completed after quick remote camera off/on is closed and never rendered', async t => {
  const pending = deferred(); let bitmapCalls = 0, closed = 0, rendered = 0;
  bitmapDom(t, () => { bitmapCalls++; return pending.promise; });
  const runtime = new MediaRuntime({ onFrame: () => rendered++, codecs: { createVideoDecoder: async () => ({ decode: async () => decoded(), close() {} }) } }); runtime.active = true;
  runtime.receiveVideo(packet()); await settle(); assert.equal(bitmapCalls, 1);
  runtime.setRemotePresence('1', { camera: false, microphone: true }, 2000);
  runtime.setRemotePresence('1', { camera: true, microphone: true }, 3000);
  pending.resolve({ close() { closed++; } }); await settle();
  assert.equal(closed, 1); assert.equal(rendered, 0); assert.equal(runtime.stats.decodedVideo, 0); await runtime.stop();
});

test('queue overflow invalidates in-flight prediction and recovers only on a fresh keyframe', async t => {
  bitmapDom(t); const pending = deferred(); let decodedCalls = 0, closed = 0, rendered = 0;
  const runtime = new MediaRuntime({ onFrame: (_id, frame) => { rendered++; frame.close(); }, codecs: { createVideoDecoder: async () => ({
    decode() { decodedCalls++; return decodedCalls === 2 ? pending.promise : Promise.resolve(decoded()); }, close() { closed++; },
  }) } }); runtime.active = true;
  runtime.receiveVideo(packet()); await settle(); assert.equal(rendered, 1);
  runtime.receiveVideo(packet(1, false));
  for (let sequence = 2; sequence <= 14; sequence++) runtime.receiveVideo(packet(sequence, false));
  assert.equal(runtime.videoPeers.get('1').waitingKey, true); assert.equal(closed, 1);
  pending.resolve(decoded()); await settle(); assert.equal(rendered, 1); assert.equal(runtime.videoPeers.get('1').waitingKey, true);
  runtime.receiveVideo(packet(20, true)); await settle();
  assert.equal(rendered, 2); assert.equal(runtime.videoPeers.get('1').sequence, 20); await runtime.stop();
});

test('a new WLVC gap starts its own bounded timer and retires prediction at expiration', async t => {
  bitmapDom(t); let now = 0, closed = 0;
  t.mock.method(performance, 'now', () => now);
  const runtime = new MediaRuntime({ codecs: { createVideoDecoder: async () => ({ decode: async () => decoded(), close() { closed++; } }) } }); runtime.active = true;
  runtime.receiveVideo(packet()); await settle(); runtime.receiveVideo(packet(2, false));
  assert.equal(runtime.videoPeers.get('1').gapSince, 0);
  now = 199; runtime.drainVideos(); assert.equal(closed, 0);
  now = 201; runtime.drainVideos(); const peer = runtime.videoPeers.get('1');
  assert.equal(closed, 1); assert.equal(peer.waitingKey, true); assert.equal(peer.queue.size, 0); await runtime.stop();
});

function texture(frame, noise) {
  let seed = 123 + frame * 7919;
  const random = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) / 4294967296; };
  const rgba = new Uint8ClampedArray(320 * 192 * 4);
  for (let y = 0; y < 192; y++) for (let x = 0; x < 320; x++) {
    const at = (y * 320 + x) * 4, base = 70 + 70 * x / 320 + 30 * Math.sin(y / 13) + 30 * Math.sin((x + frame * 2) / 17);
    for (let channel = 0; channel < 3; channel++) rgba[at + channel] = base + (random() - .5) * noise;
    rgba[at + 3] = 255;
  }
  return rgba;
}

test('actual textured WLVC capture adapts native quality within a finite ten-peer byte budget', async t => {
  let now = 0, rgba, creations = 0; const frames = [], quality = [];
  t.mock.method(performance, 'now', () => now);
  const decoder = await createKingVideoDecoder({ worker: false });
  const runtime = new MediaRuntime({ codecs: { createVideoEncoder: options => { creations++; return createKingVideoEncoder({ ...options, worker: false }); } },
    onEncoded: async frame => {
      const pixels = (await decoder.decode(frame.payload)).rgba;
      let squared = 0;
      for (let index = 0; index < rgba.length; index++) if (index % 4 !== 3) squared += (rgba[index] - pixels[index]) ** 2;
      quality.push(10 * Math.log10(255 ** 2 / (squared / (320 * 192 * 3))));
      frames.push({ at: now, bytes: frame.payload.length, key: frame.key }); return true;
    } });
  runtime.active = true; runtime.setRoomSize(10);
  runtime.video = { readyState: 2, pause() {} };
  runtime.context = { drawImage() {}, getImageData: () => ({ data: rgba }) };
  try {
    let bytes = 0;
    for (let index = 0; index < 160; index++) {
      now = index * 125; rgba = texture(index, index < 80 ? 8 : 32);
      if (index % 8 === 0) runtime.updateSendPressure({}, now);
      await runtime.captureVideo();
      bytes = frames.reduce((sum, frame) => sum + frame.bytes, 0);
      assert.ok(bytes <= runtime.videoBudget.bytesPerSecond * (1 + now / 1000), 'Every emitted prefix respects token-bucket rate plus one-second burst');
    }
    assert.ok(frames.length >= 140, `Textured capture must preserve sustained video cadence: ${frames.length}/160`);
    assert.ok(frames.every(frame => frame.bytes <= 6144), 'Keys fit four ten-peer frame allowances; deltas are smaller');
    assert.ok(creations <= 160 * 3, 'Native retries are bounded to three per capture');
    assert.ok(runtime.stats.videoReencodes > 0); assert.ok(runtime.videoBudget.quality < 60);
    assert.ok(Math.min(...quality) >= 19, 'Synthetic decoded output must retain image content after native adaptation');
    const proof = { scope: 'Virtual20-second MediaRuntime capture with actual original native WASM, deterministic moving texture/noise and actual decoding; no network/camera claim',
      emitted: frames.length, payloadBytes: bytes, payloadBytesPerSecond: bytes / 20, budget: runtime.videoBudget,
      reencodes: runtime.stats.videoReencodes, drops: runtime.stats.videoBudgetDrops, minimumPSNR: Math.min(...quality), frames };
    await mkdir(new URL('../test-results/', import.meta.url), { recursive: true });
    await writeFile(new URL('../test-results/king-video-budget-proof.json', import.meta.url), `${JSON.stringify(proof, null, 2)}\n`);
  } finally { decoder.close(); await runtime.stop(); }
});

test('a rejected handoff or exhausted byte bucket retires native prediction before another publication', async t => {
  let now = 0, rejectNext = true; const keys = [];
  t.mock.method(performance, 'now', () => now);
  const runtime = new MediaRuntime({ codecs: { createVideoEncoder: options => createKingVideoEncoder({ ...options, worker: false }) },
    onEncoded: frame => { keys.push(frame.key); if (rejectNext) { rejectNext = false; return false; } return true; } });
  runtime.active = true; runtime.setRoomSize(10); runtime.video = { readyState: 2, pause() {} };
  runtime.context = { drawImage() {}, getImageData: () => ({ data: texture(1, 8) }) };
  try {
    await runtime.captureVideo(); now = 125; await runtime.captureVideo();
    assert.deepEqual(keys.slice(0, 2), [true, true], 'A failed transport handoff cannot be followed by a dependent delta');
    assert.equal(runtime.stats.videoTransportRejected, 1);
    runtime.videoCredit = { at: now, tokens: 0 };
    await runtime.captureVideo(); const published = keys.length;
    assert.ok(runtime.stats.videoBudgetDrops > 0);
    now += 1000; await runtime.captureVideo();
    assert.equal(keys.length, published + 1); assert.equal(keys.at(-1), true, 'A budget-discarded native frame also requires a genuine key');
    assert.ok(runtime.videoPayloadHistory.length <= 12);
  } finally { await runtime.stop(); }
});
