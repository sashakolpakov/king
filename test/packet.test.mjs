import test from 'node:test';
import assert from 'node:assert/strict';
import { IIBINDecoder, IIBINEncoder, MessageType } from '../src/kingrt/iibin.js';
import { GOSSIP_IIBIN_ENVELOPE_CONTRACT, GOSSIP_IIBIN_CODEC } from '../src/kingrt/gossip.js';
import { KingGossipController } from '../src/kingrt/runtime.js';
import { buildTopology } from '../shared/topology.mjs';
import { KIND, isAudioKind, MAX_PACKET_BYTES, MAX_FRAME_BYTES, CHUNK_BYTES, SeenPackets, FrameAssembler, GossipPacketEncoder, fragmentMessages, fragmentFrame, parsePacket, forwardPacket, validateIibin, encodeGossipMessage } from '../src/packet.js';

const frame = (overrides = {}) => ({ origin: '1', sequence: 7, kind: KIND.WLVC, payload: Uint8Array.from({ length: 18000 }, (_, index) => index % 251), timestamp: 123456, width: 320, height: 192, key: true, ...overrides });

test('live packet format is decoded by the original KingRT IIBIN implementation', () => {
  const source = frame(), packets = fragmentFrame(source), assembler = new FrameAssembler();
  assert.ok(packets.length > 1);
  let reconstructed;
  for (const buffer of packets.toReversed()) {
    assert.ok(buffer.byteLength <= MAX_PACKET_BYTES);
    assert.deepEqual([...new Uint8Array(buffer).subarray(0, 4)], [73, 73, 66, 1]);
    const original = new IIBINDecoder(buffer).decode();
    assert.equal(original.type, MessageType.VIDEO_MESSAGE);
    assert.equal(original.metadata.contract, GOSSIP_IIBIN_ENVELOPE_CONTRACT);
    assert.equal(original.metadata.codec_id, 'iibin');
    assert.equal(original.data.type, 'sfu/frame');
    assert.equal(original.data.codec_id, 'wlvc_wasm');
    const packet = parsePacket(buffer); assert.ok(packet);
    reconstructed ||= assembler.push(packet);
  }
  assert.deepEqual(reconstructed.payload, source.payload);
  assert.equal(reconstructed.sequence, source.sequence);
  assert.equal(assembler.bytes, 0);
  assert.equal(assembler.frames.size, 0);
});

test('maximum protected frame reassembles exactly and every fragment survives original codec roundtrip', () => {
  const source = frame({ payload: new Uint8Array(MAX_FRAME_BYTES).fill(37) }), assembler = new FrameAssembler();
  let result;
  for (const buffer of fragmentFrame(source)) result = assembler.push(parsePacket(buffer));
  assert.deepEqual(result.payload, source.payload);
  assert.throws(() => fragmentFrame(frame({ payload: new Uint8Array(MAX_FRAME_BYTES + 1) })), /limits/);
});

test('Audio formats keep explicit codec identities and independent sample-rate contracts', () => {
  for (const [kind, codec, rate] of [[KIND.AUDIO, 'king_pcm16', 16000], [KIND.OPUS, 'opus', 48000], [KIND.KWA1, 'king_kwa1', 48000]]) {
    assert.equal(isAudioKind(kind), true);
    // These bytes represent an encrypted envelope, whose framing overhead is
    // separate from the authenticated inner Opus unit's 4096-byte raw bound.
    const [message] = fragmentMessages({ origin: '1', sequence: 1, kind, payload: new Uint8Array(4800) });
    assert.equal(message.track_id, 'audio'); assert.equal(message.codec_id, codec); assert.equal(message.sample_rate, rate);
    assert.equal(parsePacket(encodeGossipMessage(message)).sampleRate, rate);
    assert.equal(parsePacket(encodeGossipMessage({ ...message, sample_rate: rate === 48000 ? 16000 : 48000 })), null);
    assert.equal(parsePacket(encodeGossipMessage({ ...message, codec_id: codec === 'opus' ? 'king_pcm16' : 'opus' })), null);
  }
  assert.equal(isAudioKind(KIND.WLVC), false);
});

test('neighbor serialization reuse preserves original bytes and independent buffer ownership', () => {
  const encoder = new GossipPacketEncoder(), [message] = fragmentMessages(frame());
  const first = encoder.encode(message), expected = encodeGossipMessage(message);
  assert.deepEqual(first, expected); new Uint8Array(first).fill(0);
  assert.deepEqual(encoder.encode({ ...message }), expected, 'one neighbor cannot mutate another queued packet');
  assert.equal(encoder.hits, 1);
  for (const update of [{ ttl: 5 }, { timestamp: 99 }, { frame_type: 'delta' }, { extra: 'metadata' }]) {
    const changed = { ...message, ...update }; assert.deepEqual(encoder.encode(changed), encodeGossipMessage(changed));
  }
  encoder.encode(message); message.protected_frame_bytes[0] ^= 255;
  assert.deepEqual(encoder.encode(message), encodeGossipMessage(message), 'a mutated payload never reuses stale bytes');
  const nested = { ...message, extra: { value: 1 } }; encoder.encode(nested); nested.extra.value = 2;
  assert.deepEqual(encoder.encode(nested), encodeGossipMessage(nested));
  encoder.clear(); assert.equal(encoder.previous, null);
});

test('reused original encoder remains byte-exact across scratch growth, offset views and mutable payload tails', t => {
  t.mock.method(Date, 'now', () => 1792570000000);
  const encoder = new GossipPacketEncoder(), scratch = encoder.encoder, retained = [];
  for (let index = 0; index < 120; index++) {
    const input = frame({ sequence: index, timestamp: index % 3 ? 123456 + index : 0,
      payload: Uint8Array.from({ length: 1 + index * 53 % CHUNK_BYTES }, (_, byte) => (byte + index) % 251) });
    const [message] = fragmentMessages(input), padded = new Uint8Array(message.protected_frame_bytes.length + 13);
    padded.set(message.protected_frame_bytes, 13); message.protected_frame_bytes = padded.subarray(13);
    const expected = encodeGossipMessage(message), actual = encoder.encode(message);
    assert.deepEqual(actual, expected); assert.equal(encoder.encoder, scratch);
    if (index % 10 === 0) retained.push({ actual, expected: expected.slice(0) });
    if (message.timestamp) {
      assert.deepEqual(encoder.encode({ ...message }), expected);
      message.protected_frame_bytes[message.protected_frame_bytes.length - 1] ^= 255;
      assert.deepEqual(encoder.encode(message), encodeGossipMessage(message), 'tail mutations are compared without trusting buffer identity');
    }
  }
  for (const { actual, expected } of retained) assert.deepEqual(actual, expected, 'later scratch reuse cannot overwrite prior outputs');
  const [message] = fragmentMessages(frame());
  assert.throws(() => encoder.encode({ ...message, extra: new Uint8Array(MAX_PACKET_BYTES) }), /limits/);
  assert.deepEqual(encoder.encode(message), encodeGossipMessage(message), 'oversize failure cannot poison the next encoding');
  encoder.clear(); assert.notEqual(encoder.encoder, scratch); assert.equal(encoder.previous, null);
});

test('original envelope contract, malformed lengths and trailing bytes are rejected before generic decode', () => {
  const packet = fragmentFrame(frame())[0];
  const wrong = new IIBINDecoder(packet).decode(); wrong.metadata.contract = 'invented-protocol';
  assert.equal(parsePacket(new IIBINEncoder().encode(wrong)), null);
  for (const size of [0, 1, 5, 15, packet.byteLength - 1]) assert.equal(validateIibin(packet.slice(0, size)), false);
  const trailing = new Uint8Array(packet.byteLength + 1); trailing.set(new Uint8Array(packet));
  assert.equal(validateIibin(trailing.buffer), false);
  const declared = packet.slice(0); new DataView(declared).setUint32(6, 0xffffffff, true);
  assert.equal(validateIibin(declared), false);
  const unsafe = new IIBINDecoder(packet).decode(); unsafe.data = Object.create(null); unsafe.data.__proto__ = 'poison';
  assert.equal(validateIibin(new IIBINEncoder().encode(unsafe)), false);
  const deep = new IIBINDecoder(packet).decode(); let nested = {}; deep.data = nested;
  for (let index = 0; index < 20; index++) { nested.next = {}; nested = nested.next; }
  assert.equal(validateIibin(new IIBINEncoder().encode(deep)), false);
});

test('fragment metadata cannot mix frames or escape retained-byte and time bounds', () => {
  const packets = fragmentFrame(frame()).map(parsePacket), assembler = new FrameAssembler({ maxBytes: CHUNK_BYTES + 1 });
  assert.equal(assembler.push(packets[0], 0), null);
  assert.equal(assembler.push(packets[1], 1), null);
  assert.ok(assembler.bytes <= CHUNK_BYTES + 1);
  const normal = new FrameAssembler(); normal.push(packets[0], 0);
  assert.equal(normal.push({ ...packets[1], timestamp: packets[1].timestamp + 1 }, 1), null);
  assert.equal(normal.bytes, 0);
  normal.push(packets[0], 0); normal.prune(2001);
  assert.equal(normal.frames.size, 0);
  const badCount = { ...packets[0].message, chunk_count: 5000 };
  assert.equal(parsePacket(encodeGossipMessage(badCount)), null);
});

test('TTL forwarding remains original IIBIN and terminates; seen history remains finite', () => {
  let packet = fragmentFrame(frame({ ttl: 3 }))[0];
  for (let ttl = 2; ttl >= 0; ttl--) { packet = forwardPacket(packet); assert.equal(parsePacket(packet).ttl, ttl); }
  assert.equal(forwardPacket(packet), null);
  const seen = new SeenPackets({ max: 3, lifetime: 10 });
  for (const id of ['a', 'b', 'c', 'd']) assert.equal(seen.accept(id, 0), true);
  assert.equal(seen.entries.size, 3); assert.equal(seen.accept('d', 1), false); assert.equal(seen.accept('d', 11), true);
});

test('a congested late gossip copy cannot restart flooding after the old eight-second window', () => {
  const seen = new SeenPackets();
  assert.equal(seen.accept('1:audio:99', 0), true);
  assert.equal(seen.accept('1:audio:99', 13000), false);
  assert.equal(seen.accept('1:audio:99', 29000), false);
  assert.equal(seen.accept('1:audio:99', 30001), true);
  for (let index = 0; index < 40000; index++) seen.accept(`frame-${index}`, 30001);
  assert.equal(seen.entries.size, 32768);
  seen.prune(60002); assert.equal(seen.entries.size, 0);
});

for (const shape of ['normal', 'ring', 'path']) test(`ten original KingRT controllers deliver through supervised ${shape} links`, () => {
  const ids = Array.from({ length: 10 }, (_, index) => String(index + 1));
  const graph = shape === 'normal' ? buildTopology(ids, { maxDegree: 4, targetDegree: 3, preferredChordDistance: 5 }) : new Map(ids.map(id => [id, new Set()]));
  if (shape !== 'normal') for (let index = 0; index < (shape === 'ring' ? ids.length : ids.length - 1); index++) {
    const a = ids[index], b = ids[(index + 1) % ids.length]; graph.get(a).add(b); graph.get(b).add(a);
  }
  const ttl = shape === 'normal' ? 4 : shape === 'ring' ? 5 : 9;
  const controllers = new Map(), assemblers = new Map(), delivered = new Map();
  try {
    for (const id of ids) {
      const controller = new KingGossipController('room', 'call'); controllers.set(id, controller);
      assemblers.set(id, new FrameAssembler()); delivered.set(id, new Map());
      for (const peer of ids) controller.addPeer(peer);
      controller.applyTopologyHint(id, { type: 'topology_hint', lane: 'ops', room_id: 'room', call_id: 'call', peer_id: id, topology_epoch: 1,
        neighbors: [...graph.get(id)].map(peer_id => ({ peer_id })) });
      controller.onDataMessage(({ message }) => {
        const packet = parsePacket(GOSSIP_IIBIN_CODEC.encode(message)); assert.ok(packet);
        const result = assemblers.get(id).push(packet);
        if (result) delivered.get(id).set(result.origin, result.payload);
      });
      controller.setDataTransport({ kind: 'rtc_datachannel', sendData: (target, message, from) => {
        assert.ok(graph.get(from).has(target));
        const copied = GOSSIP_IIBIN_CODEC.decode(GOSSIP_IIBIN_CODEC.encode(message));
        controllers.get(target).handleData(target, copied, from);
      } });
    }
    for (const id of ids) for (const buffer of fragmentFrame(frame({ origin: id, ttl }))) controllers.get(id).publishFrame(id, GOSSIP_IIBIN_CODEC.decode(buffer));
    for (const id of ids) {
      assert.equal(delivered.get(id).size, 9);
      for (const origin of ids.filter(peer => peer !== id)) assert.deepEqual(delivered.get(id).get(origin), frame().payload);
      assert.ok(controllers.get(id).events.length <= 1024);
    }
  } finally { for (const controller of controllers.values()) controller.dispose(); }
});

test('bounded ten-peer TTL survives varied hop delays despite original first-arrival suppression', () => {
  const ids = Array.from({ length: 10 }, (_, index) => String(index + 1));
  const graph = buildTopology(ids, { maxDegree: 4, targetDegree: 3, preferredChordDistance: 5 });
  function trials(ttl) {
    let random = 37, missing = 0;
    const delay = () => { random = (Math.imul(random, 1664525) + 1013904223) >>> 0; return 1 + Math.floor(random / 2 ** 32 * 20); };
    for (let trial = 0; trial < 100; trial++) {
      const controllers = new Map(), delivered = new Map(), queue = []; let now = 0;
      try {
        for (const id of ids) {
          const controller = new KingGossipController('room', 'call'); controllers.set(id, controller); delivered.set(id, new Set());
          for (const peer of ids) controller.addPeer(peer);
          controller.applyTopologyHint(id, { type: 'topology_hint', lane: 'ops', room_id: 'room', call_id: 'call', peer_id: id, topology_epoch: 1,
            neighbors: [...graph.get(id)].map(peer_id => ({ peer_id })) });
          controller.onDataMessage(({ message }) => delivered.get(id).add(message.publisher_id));
          controller.setDataTransport({ kind: 'rtc_datachannel', sendData: (target, message, from) => queue.push({ target, message, from, at: now + delay() }) });
        }
        for (const origin of ids) controllers.get(origin).publishFrame(origin, GOSSIP_IIBIN_CODEC.decode(fragmentFrame(frame({ origin, ttl, payload: new Uint8Array(100) }))[0]));
        while (queue.length) {
          queue.sort((a, b) => a.at - b.at); const delivery = queue.shift(); now = delivery.at;
          controllers.get(delivery.target).handleData(delivery.target, delivery.message, delivery.from);
        }
        for (const origins of delivered.values()) missing += 9 - origins.size;
      } finally { for (const controller of controllers.values()) controller.dispose(); }
    }
    return missing;
  }
  assert.ok(trials(4) > 0, 'positive control reproduces a depleted first-arrival TTL blocking a later shorter route');
  assert.equal(trials(9), 0, 'a ten-peer simple path needs at most nine hops under any first-arrival ordering');
});
