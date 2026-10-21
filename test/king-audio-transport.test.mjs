import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { createKingAudioCodec } from '../src/codecs/king-audio-codec.js';
import { createKingGossipSecurity } from '../src/security/gossip.js';
import { KingGossipController } from '../src/kingrt/runtime.js';
import { GOSSIP_IIBIN_CODEC } from '../src/kingrt/gossip.js';
import { KIND, FrameAssembler, fragmentMessages, parsePacket } from '../src/packet.js';
import { buildTopology } from '../shared/topology.mjs';

const wasmModule = await WebAssembly.compile(await readFile(new URL('../codecs/audio/king-audio.wasm', import.meta.url)));
const createCodec = () => createKingAudioCodec({ wasmModule });
async function securityNetwork(ids) {
  const nodes = new Map(), messages = [];
  for (const id of ids) {
    const node = createKingGossipSecurity({ onSignal: (target, signal) => { messages.push({ from: Number(id), target, signal }); return true; } });
    await node.start({ callId: 'kwa-transport', roomId: 'kwa-transport', userId: Number(id) }); nodes.set(Number(id), node);
  }
  for (const [id, node] of nodes) await node.updateParticipants([...nodes.keys()].filter(other => other !== id));
  let budget = 10000;
  while (messages.length) {
    assert.ok(budget-- > 0, 'original key exchange must converge');
    const { from, target, signal } = messages.shift(); await nodes.get(target).handleSignal(from, signal);
  }
  assert.ok([...nodes.values()].every(node => node.readyForTargets()));
  return nodes;
}
const audioFrame = (origin, sequence, payload) => ({ origin, sequence, kind: KIND.KWA1, sampleRate: 48000,
  width: 0, height: 0, key: false, timestamp: 1000000 + sequence * 20000, payload });

test('actual King audio WASM survives original encryption and sparse ten-controller IIBIN forwarding on all 90 paths', async () => {
  const ids = Array.from({ length: 10 }, (_, index) => String(index + 1));
  const nodes = await securityNetwork(ids), codecs = [], controllers = new Map(), frames = new Map(), references = new Map();
  const graph = buildTopology(ids, { maxDegree: 4, targetDegree: 3, preferredChordDistance: 5 });
  let sends = 0;
  try {
    for (const id of ids) {
      const controller = new KingGossipController('kwa-transport', 'kwa-transport'); controllers.set(id, controller);
      const assembler = new FrameAssembler(); frames.set(id, []);
      for (const peer of ids) controller.addPeer(peer);
      controller.applyTopologyHint(id, { type: 'topology_hint', lane: 'ops', room_id: 'kwa-transport', call_id: 'kwa-transport', peer_id: id, topology_epoch: 1,
        neighbors: [...graph.get(id)].map(peer_id => ({ peer_id })) });
      controller.onDataMessage(({ message }) => {
        const buffer = GOSSIP_IIBIN_CODEC.encode(message), packet = parsePacket(buffer); assert.ok(packet);
        assert.equal(packet.kind, KIND.KWA1); assert.equal(packet.message.codec_id, 'king_kwa1');
        const complete = assembler.push(packet); if (complete) frames.get(id).push(complete);
      });
      controller.setDataTransport({ kind: 'generated_in_memory_test', sendData(target, message, from) {
        assert.ok(graph.get(from).has(target)); sends++;
        const copied = GOSSIP_IIBIN_CODEC.decode(GOSSIP_IIBIN_CODEC.encode(message)); controllers.get(target).handleData(target, copied, from);
      } });
    }
    for (const id of ids) {
      const encoder = await createCodec(); codecs.push(encoder);
      for (let sequence = 0; sequence < 2; sequence++) {
        const input = Float32Array.from({ length: 960 }, (_, index) => .01 * Math.sin(2 * Math.PI * (100 + Number(id) * 100) * (index + sequence * 960) / 48000));
        const payload = encoder.encode(input); references.set(`${id}:${sequence}`, encoder.decode(payload));
        const frame = audioFrame(id, sequence, payload), envelope = await nodes.get(Number(id)).protect(frame);
        assert.equal(String.fromCharCode(...envelope.subarray(0, 4)), 'KPMF');
        for (const message of fragmentMessages({ ...frame, payload: envelope, ttl: 9 })) controllers.get(id).publishFrame(id, message);
      }
    }
    let decoded = 0;
    for (const id of ids) {
      assert.equal(frames.get(id).length, 18);
      const received = await Promise.all(frames.get(id).toReversed().map(frame => nodes.get(Number(id)).decrypt(frame)));
      const decoders = new Map();
      for (const frame of received) {
        if (!decoders.has(frame.origin)) { const decoder = await createCodec(); codecs.push(decoder); decoders.set(frame.origin, decoder); }
        assert.deepEqual(decoders.get(frame.origin).decode(frame.payload), references.get(`${frame.origin}:${frame.sequence}`)); decoded++;
      }
      assert.equal(decoders.size, 9);
    }
    assert.equal(decoded, 180);
    const proof = { at: new Date().toISOString(), scope: 'Generated PCM -> actual KWA1 WASM -> original authenticated sessions -> original IIBIN sparse controller graph -> authenticated receive -> actual WASM. Key signals are delivered directly in the fixture; no PHP, browser, RTC sockets, Wi-Fi or live-call performance claim.',
      participants: 10, paths: 90, framesPerPath: 2, decodedComparisons: decoded, transmissions: sends, maximumNeighbors: Math.max(...[...graph.values()].map(neighbors => neighbors.size)), passed: true };
    await mkdir(new URL('../test-results/', import.meta.url), { recursive: true });
    await writeFile(new URL('../test-results/king-audio-transport-proof.json', import.meta.url), `${JSON.stringify(proof, null, 2)}\n`);
  } finally {
    for (const codec of codecs) codec.close();
    for (const controller of controllers.values()) controller.dispose();
    for (const node of nodes.values()) node.close();
  }
});

test('authenticated King audio cannot be relabeled as Opus, replayed, or corrupted before decoder state', async () => {
  const nodes = await securityNetwork(['1', '2']), codec = await createCodec(), decoder = await createCodec();
  try {
    const payload = codec.encode(new Float32Array(960).fill(.002)), frame = audioFrame('1', 0, payload);
    const envelope = await nodes.get(1).protect(frame), damaged = envelope.slice(); damaged[damaged.length - 1] ^= 1;
    await assert.rejects(nodes.get(2).decrypt({ ...frame, payload: damaged }));
    assert.equal(decoder.stats.decodedFrames, 0);
    const clear = await nodes.get(2).decrypt({ ...frame, payload: envelope });
    assert.deepEqual(decoder.decode(clear.payload), codec.decode(payload));
    await assert.rejects(nodes.get(2).decrypt({ ...frame, payload: envelope }));
    const next = audioFrame('1', 1, payload), ciphertext = await nodes.get(1).protect(next);
    await assert.rejects(nodes.get(2).decrypt({ ...next, kind: KIND.OPUS, payload: ciphertext }), /authenticated_metadata_mismatch/);
    for (const override of [{ sampleRate: 16000 }, { payload: new Uint8Array(4097) }]) await assert.rejects(nodes.get(1).protect({ ...next, ...override }));
  } finally { codec.close(); decoder.close(); for (const node of nodes.values()) node.close(); }
});
