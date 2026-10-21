import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { setImmediate as turn } from 'node:timers/promises';
import { MediaRuntime, VIDEO_PROFILE } from '../src/media.js';
import { MeshClient } from '../src/mesh.js';
import { createKingVideoEncoder, createKingVideoDecoder, parseKingVideoFrame, KING_VIDEO_PROFILE } from '../src/codecs/king-video.js';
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

test('retired asynchronous Opus encoder initialization closes its result without recreating capture', async t => {
  const pending = deferred(); let closed = 0, sources = 0;
  class Context {
    state = 'running'; destination = {}; sampleRate = 48000;
    createGain() { return { gain: {}, connect() {}, disconnect() {} }; }
    resume() { return Promise.resolve(); }
    close() { this.state = 'closed'; return Promise.resolve(); }
    createMediaStreamSource() { sources++; throw new Error('Retired capture must not create a source'); }
  }
  globals(t, { AudioContext: Context });
  const runtime = new MediaRuntime({ codecs: { createAudioEncoder: () => pending.promise } });
  runtime.active = true; runtime.stream = { getAudioTracks: () => [{}] };
  const starting = runtime.startAudio(); await runtime.stop();
  pending.resolve({ close() { closed++; } }); await starting;
  assert.equal(closed, 1); assert.equal(sources, 0); assert.equal(runtime.audioEncoder, null);
});

test('startup handles both initialization promises immediately and closes a late encoder after failure', async t => {
  const stream = fakeDom(t), audio = deferred(), encoder = deferred(); let closed = 0;
  const runtime = new MediaRuntime({ codecs: { createVideoEncoder: () => encoder.promise } });
  runtime.startAudio = () => audio.promise;
  const starting = runtime.start(stream); await settle(); audio.reject(new Error('Audio encoder unavailable'));
  await assert.rejects(starting, /Audio encoder unavailable/);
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

test('compiled WLVC capture preserves its exact fixed profile through roster and transport changes', async t => {
  let now = 0, rgba; const frames = [], creations = [];
  t.mock.method(performance, 'now', () => now);
  const reference = await createKingVideoEncoder({ ...KING_VIDEO_PROFILE, worker: false });
  const decoder = await createKingVideoDecoder({ worker: false });
  const runtime = new MediaRuntime({ codecs: { createVideoEncoder: options => { creations.push({ ...options }); return createKingVideoEncoder({ ...options, worker: false }); } },
    onEncoded: async frame => {
      const direct = await reference.encode(rgba, { key: frame.key });
      assert.deepEqual(frame.payload, direct.payload, 'The call passes the original compiled encoder bytes unchanged');
      const header = parseKingVideoFrame(frame.payload);
      assert.equal(header.quality, KING_VIDEO_PROFILE.quality);
      assert.equal(header.width, KING_VIDEO_PROFILE.width); assert.equal(header.height, KING_VIDEO_PROFILE.height);
      await decoder.decode(frame.payload);
      frames.push({ at: now, bytes: frame.payload.length, key: frame.key }); return true;
    } });
  const mesh = new MeshClient(); mesh.id = '99'; mesh.room = 'fixed-codec'; mesh.media = runtime;
  const known = new Map();
  mesh.gossip = { getPeer: id => known.get(id), addPeer: id => known.set(id, {}), removePeer: id => known.delete(id) };
  mesh.security = { updateParticipants: () => Promise.resolve() };
  mesh.links.set('1', { closed: false, pc: { getStats: async () => new Map() }, channel: { readyState: 'open', bufferedAmount: 1024 * 1024 } });
  runtime.active = true;
  runtime.video = { readyState: 2, pause() {} };
  runtime.context = { drawImage() {}, getImageData: () => ({ data: rgba }) };
  try {
    for (let index = 0; index < 32; index++) {
      now = index * 1000 / VIDEO_PROFILE.fps; rgba = texture(index, index < 16 ? 8 : 32);
      if (index % 8 === 0) {
        const participants = [1, 3, 10, 3][index / 8];
        mesh.applyRoster({ room_id: mesh.room, participants: [{ user: { id: 99 } }, ...Array.from({ length: participants - 1 }, (_, member) => ({ user: { id: member + 1 } }))] });
        mesh.sampleTransportStats(); runtime.setNetworkRtt(100);
      }
      await runtime.captureVideo();
      assert.equal(runtime.nextVideoAt, now + 1000 / VIDEO_PROFILE.fps);
    }
    assert.equal(frames.length, 32, 'No frame is discarded or re-encoded to satisfy a video byte policy');
    assert.ok(frames.some(frame => frame.bytes > 32 * 1024), 'Large native outputs pass beyond the removed policy ceiling');
    assert.deepEqual(creations, [{ ...KING_VIDEO_PROFILE }]);
    const proof = { scope: 'Actual original compiled WASM bytes compared against a direct encoder through one/three/ten/three roster changes and high transport buffers; generated texture only',
      emitted: frames.length, profile: VIDEO_PROFILE, frames };
    await mkdir(new URL('../test-results/', import.meta.url), { recursive: true });
    await writeFile(new URL('../test-results/king-video-fixed-proof.json', import.meta.url), `${JSON.stringify(proof, null, 2)}\n`);
  } finally { reference.close(); decoder.close(); await runtime.stop(); }
});

test('a rejected handoff requests a genuine native keyframe at the unchanged codec profile', async t => {
  let now = 0, rejectNext = true; const keys = [];
  const profiles = [];
  t.mock.method(performance, 'now', () => now);
  const runtime = new MediaRuntime({ codecs: { createVideoEncoder: options => { profiles.push({ ...options }); return createKingVideoEncoder({ ...options, worker: false }); } },
    onEncoded: frame => { keys.push(frame.key); if (rejectNext) { rejectNext = false; return false; } return true; } });
  runtime.active = true; runtime.video = { readyState: 2, pause() {} };
  runtime.context = { drawImage() {}, getImageData: () => ({ data: texture(1, 8) }) };
  try {
    await runtime.captureVideo(); now = 125; await runtime.captureVideo();
    assert.deepEqual(keys.slice(0, 2), [true, true], 'A failed transport handoff cannot be followed by a dependent delta');
    assert.equal(runtime.stats.videoTransportRejected, 1);
    assert.equal(profiles.length, 1, 'A temporarily unavailable receiver does not reload the compiled WASM worker');
    runtime.setCamera(false); runtime.setCamera(true); now += 125; await runtime.captureVideo();
    assert.equal(keys.at(-1), true);
    assert.deepEqual(profiles, [{ ...KING_VIDEO_PROFILE }, { ...KING_VIDEO_PROFILE }]);
  } finally { await runtime.stop(); }
});

test('asynchronous Opus output cannot publish pre-mute capture or escape a stopped session', async t => {
  const published = [], pending = [];
  class Context {
    state = 'running'; sampleRate = 48000; destination = {};
    audioWorklet = { addModule: async () => {} };
    createGain() { return { gain: {}, connect() {}, disconnect() {} }; }
    resume() { return Promise.resolve(); }
    close() { this.state = 'closed'; return Promise.resolve(); }
  }
  class Worklet {
    port = { postMessage() {}, close() {} }; connect() {} disconnect() {}
  }
  globals(t, { AudioContext: Context, AudioWorkletNode: Worklet });
  let callback;
  const runtime = new MediaRuntime({ onEncoded: frame => published.push(frame), codecs: {
    createAudioEncoder: async ({ onPacket }) => {
      callback = onPacket;
      return { encode(samples, timestampUs, metadata) { pending.push({ payload: new Uint8Array(160), timestampUs, ...metadata }); }, close() {} };
    },
  } });
  runtime.active = true; runtime.stream = { getAudioTracks: () => [] };
  await runtime.startAudio(); runtime.setMicrophone(true);
  runtime.sendAudio(new Float32Array(1920));
  runtime.setMicrophone(false); runtime.setMicrophone(true);
  runtime.sendAudio(new Float32Array(1920));
  callback(pending[0]); callback(pending[1]);
  assert.equal(published.length, 1); assert.equal(published[0].kind, KIND.OPUS); assert.equal(published[0].sampleRate, 48000);
  await runtime.stop(); callback(pending[1]);
  assert.equal(published.length, 1);
});

test('Opus reaches its stateful decoder in sequence and retired output cannot revive a removed peer', async () => {
  const accepted = [], outputs = []; let closed = 0;
  const runtime = new MediaRuntime({ codecs: { createAudioDecoder: ({ onAudio }) => {
    outputs.push(onAudio);
    return { decode(packet) { accepted.push(packet.sequence); }, reset() {}, close() { closed++; } };
  } } });
  runtime.active = true; runtime.audioContext = { state: 'suspended' };
  const audio = sequence => ({ origin: '1', kind: KIND.OPUS, sequence, payload: new Uint8Array(160), sampleRate: 48000, timestamp: 100000 + sequence * 40000 });
  runtime.receiveAudio(audio(2)); runtime.receiveAudio(audio(0)); runtime.receiveAudio(audio(1));
  const peer = runtime.audioPeers.get('1'); peer.audioReorder.tick(performance.now() + 90);
  assert.deepEqual(accepted, [0, 1, 2]);
  runtime.removePeer('1');
  outputs[0]({ sequence: 0, timestampUs: 100000, samples: new Float32Array(1920), sampleRate: 48000 });
  assert.equal(closed, 1); assert.equal(runtime.audioPeers.size, 0); assert.equal(runtime.stats.decodedAudio, 0);
});
