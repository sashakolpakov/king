import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IIBINEncoder, IIBINDecoder, iibinDiagnostics, equalIibinBytes } from '../src/kingrt/iibin-wasm.js';
import { fragmentMessages, GossipPacketEncoder, parsePacket, KIND, MAX_FRAME_BYTES } from '../src/packet.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const encoder = new IIBINEncoder();
const vectors = JSON.parse(await readFile(new URL('./fixtures/iibin-v1-vectors.json', import.meta.url), 'utf8'));
const bytes = hex => Uint8Array.from(Buffer.from(hex, 'hex')).buffer;
const envelope = data => ({ type: 5, id: String(data.frame_id || data.frameId || data.route_id || ''), timestamp: data.timestamp || 1, data,
  metadata: { contract: 'king-video-chat-gossipmesh-iibin-media-envelope', codec_id: 'iibin',
    native_object_store_contract: 'king-object-store-gossipmesh-control-plane', transport_stack: ['rtc_datachannel', 'king_lsquic_http3', 'king_websocket_binary'] } });

test('shipped IIBIN WASM matches frozen v1 wire vectors across supported values', () => {
  const values = new Map([['null', null], ['undefined', undefined], ['true', true], ['false', false], ['negative-zero', -0],
    ['int8-min', -128], ['int8-max', 127], ['int16-negative', -129], ['int16-positive', 128], ['int16-min', -32768], ['int16-max', 32767],
    ['int32-negative', -32769], ['int32-positive', 32768], ['int32-min', -2147483648], ['int32-max', 2147483647],
    ['int64-positive', 2147483648], ['int64-negative', -2147483649], ['safe-integer-max', Number.MAX_SAFE_INTEGER],
    ['fraction', 1.25], ['negative-fraction', -.5], ['empty-string', ''], ['unicode', 'hello λ 世界 🛰️'],
    ['date-zero', new Date(0)], ['date', new Date(1792700000000)], ['empty-binary', new Uint8Array()],
    ['binary-offset', new Uint8Array([77, 1, 2, 3, 88]).subarray(1, 4)], ['empty-array', []], ['empty-object', {}],
    ['array', [1, 'x', null]], ['object', { unicode: '🛰️', binary: new Uint8Array([0, 255]) }]]);
  assert.equal(vectors.cases.length, values.size);
  for (const { name, header, hex } of vectors.cases) {
    assert.ok(values.has(name));
    const data = values.get(name), actual = encoder.encode({ ...header, data });
    assert.deepEqual(actual, bytes(hex), name);
    assert.deepEqual(new IIBINDecoder(bytes(hex)).decode(), { ...header, id: header.id, metadata: header.metadata,
      data: data === undefined ? null : Object.is(data, -0) ? 0 : data }, name);
  }
  assert.equal(iibinDiagnostics().backend, 'king-iibin-wasm');
  assert.ok(iibinDiagnostics().encodes >= values.size);
  assert.ok(iibinDiagnostics().decodes >= values.size);
});

test('native outer packets preserve original field ordering, forwarding metadata and large binary ownership', () => {
  const packets = new GossipPacketEncoder();
  const [fixed] = fragmentMessages({ origin: '3', sequence: 9, kind: KIND.WLVC, width: 320, height: 192,
    timestamp: 123456, payload: Uint8Array.from({ length: 32 }, (_, index) => index), key: true });
  assert.deepEqual(packets.encode(fixed), bytes(vectors.packet.direct));
  assert.deepEqual(packets.encode({ ...fixed, ttl: 4, route_id: 'call:3:9', last_hop_sent_at_ms: 1792700000000 }), bytes(vectors.packet.forwarded));
  for (let sequence = 0; sequence < 64; sequence++) {
    for (const message of fragmentMessages({ origin: '3', sequence, kind: KIND.WLVC, width: 320, height: 192,
      timestamp: sequence + 1, payload: new Uint8Array(12000 + sequence).fill(sequence), key: sequence % 8 === 0 })) {
      const forwarded = { ...message, ttl: 4, route_id: `call:3:${sequence}`, last_hop_sent_at_ms: 1792700000000 + sequence };
      assert.deepEqual(parsePacket(packets.encode(forwarded)).message, forwarded);
    }
  }
  const data = new Uint8Array(MAX_FRAME_BYTES - 256).fill(31), wire = encoder.encode({ type: 2, timestamp: 1, data });
  const decoded = new IIBINDecoder(wire).decode().data;
  const saved = wire.slice(0);
  encoder.encode({ type: 1, timestamp: 1, data: new Uint8Array(4096) });
  assert.deepEqual(wire, saved); assert.deepEqual(decoded, data);
  const a = new Uint8Array([0, 1, 2, 3]).subarray(1), b = a.slice();
  assert.equal(equalIibinBytes(a, b), true); b[2] = 4; assert.equal(equalIibinBytes(a, b), false);
});

test('native parser rejects malformed UTF-8, unsafe/duplicate keys, invalid flags, lengths and excessive trees', () => {
  const message = { type: 5, timestamp: 1, data: { first: 'abc', other: 1 }, metadata: {} }, valid = encoder.encode(message);
  for (let size = 0; size < valid.byteLength; size++) assert.throws(() => new IIBINDecoder(valid.slice(0, size)).decode());
  const bad = change => { const bytes = valid.slice(0); change(new Uint8Array(bytes), new DataView(bytes)); assert.throws(() => new IIBINDecoder(bytes).decode()); };
  bad(bytes => { bytes[0] = 0; }); bad(bytes => { bytes[5] = 2; });
  bad((bytes, view) => view.setFloat64(6, Infinity, true));
  bad((bytes, view) => view.setUint32(15, 0xffffffff, true));
  bad(bytes => { const at = Buffer.from(bytes).indexOf('abc'); bytes[at] = 0xc0; bytes[at + 1] = 0x80; });
  bad(bytes => { const at = Buffer.from(bytes).indexOf('other'); bytes.set(new TextEncoder().encode('first'), at); });
  for (const vector of vectors.malformed) assert.throws(() => new IIBINDecoder(bytes(vector.hex)).decode(), vector.name);
  assert.throws(() => new IIBINDecoder(valid, { maxNodes: 1 }).decode());
  assert.throws(() => new IIBINDecoder(valid, { maxDepth: 0 }).decode());
  let nested = 1; for (let i = 0; i < 14; i++) nested = [nested];
  for (const data of [nested, Array(129).fill(1), Array.from({ length: 128 }, () => Array(128).fill(0)), Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`k${i}`, i]))]) {
    assert.throws(() => encoder.encode({ ...message, data }));
  }
  for (const data of [NaN, Infinity, -Infinity, new Date(NaN)]) assert.throws(() => encoder.encode({ ...message, data }));
  const cycle = {}; cycle.cycle = cycle; assert.throws(() => encoder.encode({ ...message, data: cycle }));
  assert.deepEqual(encoder.encode(message), valid, 'a failed call cannot corrupt the next native operation');
});

test('seeded mutated packets stay bounded and accepted native trees preserve exact wire bytes', async () => {
  const [message] = fragmentMessages({ origin: '1', sequence: 9, kind: KIND.WLVC, width: 320, height: 192,
    timestamp: 100, payload: new Uint8Array(320).fill(73) });
  const valid = encoder.encode(envelope(message));
  const { instance: { exports: native } } = await WebAssembly.instantiate(await readFile(join(root, 'codecs/iibin/iibin.wasm')), {});
  const nativeInput = new Uint8Array(native.memory.buffer, native.iibin_input_pointer(), 524288);
  let state = 12345, accepted = 0, rejected = 0;
  const random = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
  for (let iteration = 0; iteration < 900; iteration++) {
    const bytes = new Uint8Array(valid.slice(0));
    for (let n = 0, count = 1 + random() % 3; n < count; n++) bytes[random() % bytes.length] ^= 1 << (random() % 8);
    try { new IIBINDecoder(bytes.buffer).decode(); } catch { rejected++; continue; }
    accepted++; nativeInput.set(bytes);
    const count = native.iibin_decode(bytes.length, 524288, 12, 2048);
    assert.ok(count > 0 && count <= 2048);
    assert.equal(native.iibin_encode(bytes.length, count, 524288), bytes.length);
    assert.deepEqual(new Uint8Array(native.memory.buffer, native.iibin_output_pointer(), bytes.length), bytes);
  }
  assert.ok(accepted > 0 && rejected > 0);
  assert.equal(iibinDiagnostics().memoryBytes, 2097152);
});

test('portable C passes address/undefined sanitizers and the shipped WASM has audited fixed-memory inputs', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'kingrt-iibin-native-'));
  try {
    const binary = join(temporary, 'iibin');
    execFileSync(process.env.CC || 'clang', ['-std=c11', '-O1', '-fsanitize=address,undefined', '-fno-omit-frame-pointer',
      '-I', join(root, 'codecs/iibin/native'), join(root, 'test/fixtures/iibin-native.c'), '-lm', '-o', binary], { timeout: 30000 });
    const input = encoder.encode({ type: 5, timestamp: 1, data: { text: 'native 🛰️', nested: [true, -129, new Date(1)],
      payload: new Uint8Array(9000).fill(31) }, metadata: {} });
    const result = JSON.parse(execFileSync(binary, [], { input: Buffer.from(input), encoding: 'utf8', timeout: 20000 }));
    assert.equal(result.roundtrip, true); assert.equal(result.mutations, 3000);
    const manifest = JSON.parse(await readFile(join(root, 'codecs/iibin/iibin-build.json'), 'utf8'));
    const hash = data => createHash('sha256').update(data).digest('hex');
    for (const [name, expected] of Object.entries(manifest.sources)) assert.equal(hash(await readFile(join(root, name))), expected);
    assert.equal(vectors.source.sha256, manifest.upstream.referenceSha256);
    const wasm = await readFile(join(root, 'codecs/iibin/iibin.wasm'));
    assert.equal(hash(wasm), manifest.outputs['iibin.wasm']);
    const module = new WebAssembly.Module(wasm);
    assert.deepEqual(WebAssembly.Module.imports(module), []);
    const instance = new WebAssembly.Instance(module, {});
    assert.equal(instance.exports.memory.buffer.byteLength, manifest.memoryBytes);
    assert.throws(() => instance.exports.memory.grow(1), RangeError);
  } finally { await rm(temporary, { recursive: true, force: true }); }
});
