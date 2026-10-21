import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { GossipSender } from '../src/gossip-sender.js';
import { KIND, FrameAssembler, fragmentMessages, encodeGossipMessage, parsePacket } from '../src/packet.js';
import { createKingVideoEncoder, createKingVideoDecoder } from '../src/codecs/king-video.js';
import { loadWlvcModule } from '../src/codecs/wlvc-module.js';

function fixture() {
  let now = 0;
  const sent = [], drops = [], channel = { readyState: 'open', bufferedAmount: 0,
    send(buffer) { sent.push(parsePacket(buffer)); this.bufferedAmount += buffer.byteLength; } };
  const sender = new GossipSender(channel, { localId: '1', now: () => now, onDrop: detail => drops.push(detail), schedule: () => 1, cancel() {} });
  return { sender, channel, sent, drops, advance(ms) { now += ms; sender.pump(); },
    enqueue(frame) { return fragmentMessages({ origin: '1', sequence: 0, width: 320, height: 192, kind: KIND.WLVC, key: true, ...frame })
      .map(message => sender.enqueue(message, encodeGossipMessage(message))); },
    drain() { channel.bufferedAmount = 0; sender.pump(); } };
}

test('a textured original WLVC frame larger than the old send limit survives paced buffer drainage intact', async t => {
  await loadWlvcModule({ wasmBinary: new Uint8Array(await readFile(new URL('../codecs/wlvc.wasm', import.meta.url))) });
  const encoder = await createKingVideoEncoder(), decoder = await createKingVideoDecoder();
  const f = fixture(); t.after(() => { f.sender.close(); encoder.close(); decoder.close(); });
  const rgba = new Uint8ClampedArray(320 * 192 * 4); let random = 31;
  for (let y = 0; y < 192; y++) for (let x = 0; x < 320; x++) {
    const offset = (y * 320 + x) * 4;
    for (let c = 0; c < 3; c++) { random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
      rgba[offset + c] = [30 + 150 * x / 320, 40 + 170 * y / 192, 100][c] + (random % 33) - 16; }
    rgba[offset + 3] = 255;
  }
  const encoded = await encoder.encode(rgba);
  assert.ok(encoded.payload.length > 64 * 1024, `fixture must exercise the actual old failure (${encoded.payload.length} bytes)`);
  assert.ok(f.enqueue({ payload: encoded.payload }).every(Boolean));
  assert.ok(f.sender.queuedBytes > 0, 'video waits for real buffer space instead of dropping its tail');
  assert.ok(f.channel.bufferedAmount < 144 * 1024);
  for (let turn = 0; f.sender.groups.size && turn < 100; turn++) f.drain();
  assert.equal(f.sender.groups.size, 0); assert.equal(f.sender.queuedBytes, 0); assert.equal(f.drops.length, 0);
  const assembler = new FrameAssembler(); let complete;
  for (const packet of f.sent) complete = assembler.push(packet);
  assert.deepEqual(complete.payload, encoded.payload);
  assert.equal((await decoder.decode(complete.payload)).rgba.length, rgba.length);
});

test('control and audio precede queued video, with separate finite admission and frame expiry', () => {
  const f = fixture(); f.channel.bufferedAmount = 300 * 1024;
  f.enqueue({ payload: new Uint8Array(200000) });
  const small = { width: 0, height: 0, payload: new Uint8Array(1280), key: false };
  f.enqueue({ ...small, kind: KIND.AUDIO }); f.enqueue({ ...small, kind: KIND.CONTROL });
  f.drain(); assert.deepEqual(f.sent.slice(0, 2).map(packet => packet.kind), [KIND.CONTROL, KIND.AUDIO]);
  f.channel.bufferedAmount = 300 * 1024;
  for (let seq = 1; seq < 100; seq++) f.enqueue({ origin: String(seq % 9 + 1), sequence: seq, payload: new Uint8Array(250000) });
  assert.ok(f.sender.reserved.video <= 2 * 1024 * 1024);
  assert.ok(f.sender.queuedBytes <= 2 * 1024 * 1024);
  assert.ok(f.drops.some(drop => drop.reason === 'queue-capacity'));
  f.advance(2001); assert.equal(f.sender.groups.size, 0); assert.equal(f.sender.queuedBytes, 0);
  assert.ok(f.drops.some(drop => drop.reason === 'queue-expired'));
  assert.equal(f.enqueue({ sequence: 101, key: false, payload: new Uint8Array(5000) })[0], false);
  f.drain(); assert.ok(f.enqueue({ sequence: 102, key: true, payload: new Uint8Array(5000) }).every(Boolean));
  f.sender.removeOrigin('1'); assert.equal(f.sender.needKey.has('1'), false); assert.equal(f.sender.latestKey.has('1'), false);
  f.sender.close(); assert.equal(f.sender.queuedBytes, 0); assert.equal(f.sender.diagnostics().reservedBytes, 0);
});

test('Opus uses the same prioritized bounded audio lane and short expiration as legacy PCM', () => {
  const f = fixture(); f.channel.bufferedAmount = 300 * 1024;
  f.enqueue({ payload: new Uint8Array(200000) });
  f.enqueue({ kind: KIND.OPUS, width: 0, height: 0, sampleRate: 48000, key: false, payload: new Uint8Array(200) });
  f.drain(); assert.equal(f.sent[0].kind, KIND.OPUS);
  f.channel.bufferedAmount = 300 * 1024;
  f.enqueue({ kind: KIND.OPUS, sequence: 1, width: 0, height: 0, sampleRate: 48000, key: false, payload: new Uint8Array(200) });
  assert.ok(f.sender.reserved.audio > 0); f.advance(251);
  assert.equal(f.sender.reserved.audio, 0); assert.ok(f.drops.some(drop => drop.kind === KIND.OPUS && drop.reason === 'queue-expired'));
  f.sender.close();
});

test('forwarding can pace a subset of fragments without waiting for those excluded by original previous-hop routing', () => {
  const f = fixture();
  const messages = fragmentMessages({ origin: '1', sequence: 0, kind: KIND.WLVC, payload: new Uint8Array(60000), width: 320, height: 192, key: true });
  for (const message of messages.filter((_, index) => index % 2 === 0)) assert.equal(f.sender.enqueue(message, encodeGossipMessage(message)), true);
  assert.equal(f.sent.length, Math.ceil(messages.length / 2));
  assert.equal(f.sender.queuedBytes, 0);
  f.advance(2000); assert.equal(f.sender.groups.size, 0); assert.equal(f.drops.length, 0);
  f.sender.close();
});

test('default browser timer calls retain the global receiver while queued fragments wait', t => {
  let scheduled = 0, canceled = 0;
  // Native Window timers reject an arbitrary receiver. Node timers do not,
  // which otherwise hides this bug until a real browser queue becomes nonempty.
  t.mock.method(globalThis, 'setTimeout', function () { assert.ok(this === globalThis || this === undefined); scheduled++; return 123; });
  t.mock.method(globalThis, 'clearTimeout', function (id) { assert.ok(this === globalThis || this === undefined); assert.equal(id, 123); canceled++; });
  const sender = new GossipSender({ readyState: 'open', bufferedAmount: 300 * 1024 });
  const message = fragmentMessages({ origin: '1', sequence: 0, kind: KIND.AUDIO, payload: new Uint8Array(1280) })[0];
  assert.equal(sender.enqueue(message, encodeGossipMessage(message)), true);
  sender.close(); assert.equal(scheduled, 1); assert.equal(canceled, 1);
});

test('valid IIBIN fragments cannot alter frame metadata to escape a reserved queue bound', () => {
  const f = fixture(); f.channel.bufferedAmount = 300 * 1024;
  const small = fragmentMessages({ origin: '1', sequence: 0, kind: KIND.WLVC, payload: new Uint8Array(6145), width: 320, height: 192, key: true });
  const large = fragmentMessages({ origin: '1', sequence: 0, kind: KIND.WLVC, payload: new Uint8Array(512 * 1024), width: 320, height: 192, key: true });
  assert.ok(parsePacket(encodeGossipMessage(small[0]))); assert.ok(parsePacket(encodeGossipMessage(large[1])));
  assert.equal(f.sender.enqueue(small[0], encodeGossipMessage(small[0])), true);
  assert.equal(f.sender.enqueue(large[1], encodeGossipMessage(large[1])), false);
  for (const message of large.slice(2)) assert.equal(f.sender.enqueue(message, encodeGossipMessage(message)), false);
  assert.equal(f.sender.queuedBytes, 0); assert.equal(f.sender.diagnostics().reservedBytes, 0);
  assert.equal(f.drops[0].reason, 'inconsistent-frame'); f.sender.close();
});

test('a fresh keyframe reclaims old prediction before capacity admission', () => {
  const f = fixture(); f.channel.bufferedAmount = 300 * 1024;
  for (let sequence = 0; sequence < 3; sequence++) assert.ok(f.enqueue({ sequence, key: sequence === 0, payload: new Uint8Array(400000) }).every(Boolean));
  assert.ok(f.sender.reserved.video > 1500000);
  assert.ok(f.enqueue({ sequence: 3, key: true, payload: new Uint8Array(400000) }).every(Boolean));
  assert.equal(f.sender.groups.size, 1); assert.equal(f.drops.length, 0); assert.ok(f.sender.reserved.video < 600000); f.sender.close();
});

test('partial forwarded frames release excluded-hop reservations immediately after drainage', () => {
  const f = fixture();
  for (let origin = 2; origin <= 10; origin++) {
    const [message] = fragmentMessages({ origin: String(origin), sequence: 0, kind: KIND.WLVC, payload: new Uint8Array(400000), width: 320, height: 192, key: true });
    assert.equal(f.sender.enqueue(message, encodeGossipMessage(message)), true); f.drain();
  }
  assert.equal(f.sent.length, 9); assert.equal(f.sender.queuedBytes, 0);
  assert.equal(f.sender.diagnostics().reservedBytes, 0); assert.equal(f.drops.length, 0); f.sender.close();
});
