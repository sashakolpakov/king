import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildTopology, edgeKey } from '../shared/topology.mjs';
import { MeshClient } from '../src/mesh.js';
import { createKingGossipSecurity } from '../src/security/gossip.js';
import { KIND, parsePacket } from '../src/packet.js';

const ids = Array.from({ length: 10 }, (_, index) => String(index + 1)).sort();
const failedEdges = new Set();
for (let a = 0; a < ids.length; a++) for (let b = a + 2; b < ids.length; b++) failedEdges.add(edgeKey(ids[a], ids[b]));
const options = { targetDegree: 3, preferredChordDistance: 5 };
const graphs = [buildTopology(ids, options), buildTopology(ids, { ...options, failedEdges })];

function simulatedHints() {
  const snapshot = { type: 'room/snapshot', room_id: 'room', participants: ids.map(id => ({ user: { id } })) };
  return graphs.map((graph, index) => Object.fromEntries(ids.map(id => [id, {
    'system/welcome': {
      type: 'system/welcome', auth: { user: { id } }, call_context: { call_id: 'call' },
      runtime: { head: 'php', media_relay: false, chat_relay: false },
    },
    'room/snapshot': snapshot,
    'call/gossip-topology': { type: 'call/gossip-topology', payload: {
      type: 'topology_hint', lane: 'ops', room_id: 'room', call_id: 'call',
      peer_id: id, topology_epoch: index + 1, ttl: 9,
      neighbors: [...graph.get(id)].map(peer_id => ({
        peer_id, transport: 'rtc_datachannel', codec: 'iibin', link_generation: edgeKey(id, peer_id),
      })),
    } },
  }])));
}

async function verifyChat(t, stages) {
  const clients = new Map(), queue = [], pending = [], received = new Map();
  for (const id of ids) {
    const mesh = new MeshClient({ onChat: message => received.get(id).push(message) });
    clients.set(id, mesh);
    t.after(() => mesh.leave());
    const callId = stages[0][id]['call/gossip-topology'].payload.call_id;
    Object.assign(mesh, { admittedId: id, room: 'room', callId, wantConnected: true });
    mesh.security = createKingGossipSecurity({ onSignal: (_, signal) => mesh.publishControl(signal) });
    await mesh.security.start({ callId, roomId: mesh.room, userId: Number(id) });
    const welcome = stages[0][id]['system/welcome'];
    assert.equal(welcome.runtime.chat_relay, false);
    mesh.handleMessage(welcome);

    // Key exchange and chat both use the real send queues, codecs and receiver.
    // Substitute in-memory links for WebRTC, and track pending decryptions.
    mesh.ensureLink = to => {
      if (mesh.links.has(to)) return;
      const link = { id: to, link: mesh.linkGenerations.get(to), pc: { close() {} } };
      mesh.links.set(to, link);
      mesh.attachChannel(link, {
        readyState: 'open', bufferedAmount: 0, close() {},
        send(data) { queue.push({ from: id, to, data }); },
      });
    };
    const consume = mesh.consumeFrame.bind(mesh);
    mesh.consumeFrame = frame => pending.push(consume(frame));
  }

  for (const [index, graph] of graphs.entries()) {
    for (const [id, mesh] of clients) {
      received.set(id, []);
      mesh.handleMessage(stages[index][id]['room/snapshot']);
      mesh.handleMessage(stages[index][id]['call/gossip-topology']);
      assert.equal(mesh.gossipTtl, 9);
      assert.deepEqual(mesh.neighbors, graph.get(id));
    }

    const text = id => `Private room message ${index} from ${id} 🌍`;
    let chats = 0;
    async function flush() {
      let budget = 20000;
      do {
        await Promise.all([...clients.values()].map(mesh => mesh.security.controlTail));
        while (queue.length) {
          assert.ok(--budget > 0, 'gossip must converge');
          const { from, to, data } = queue.pop();
          assert.ok(graph.get(from).has(to), 'no transmission may cross an excluded edge');
          const packet = parsePacket(data);
          if (packet.kind === KIND.CHAT) {
            chats++;
            assert.equal(Buffer.from(packet.payload).subarray(0, 4).toString(), 'KPMF');
            assert.equal(Buffer.from(data).includes(text(packet.origin)), false);
          }
          clients.get(to).links.get(from).channel.onmessage({ data });
        }
        await Promise.all(pending.splice(0));
      } while (queue.length);
    }

    await flush();
    for (const [id, mesh] of clients) {
      assert.ok(mesh.security.readyForTargets(), 'all participants exchanged keys through the mesh');
      assert.ok(await mesh.publish({ kind: KIND.CHAT, payload: new TextEncoder().encode(text(id)) }));
    }
    await flush();
    if (index === 1) assert.equal(chats, 90, 'exactly nine encrypted sends per origin on a path');
    else assert.ok(chats >= 90);
    for (const [id, messages] of received) {
      assert.equal(messages.length, 9);
      assert.deepEqual(new Map(messages.map(({ peerId, text }) => [peerId, text])),
        new Map(ids.filter(peer => peer !== id).map(peer => [peer, text(peer)])));
    }
  }
}

test('encrypted chat reaches all nine other participants before and after a sparse mesh repair',
  t => verifyChat(t, simulatedHints()));

// KINGRT_TEST_PHP_CHAT=1 node --test test/encrypted-chat.test.mjs
const sealedHost = process.env.KINGRT_SOCKET_RUNTIME === 'king' && process.env.KINGRT_RUNTIME_DIR;
if (sealedHost || process.env.KINGRT_TEST_PHP_CHAT === '1') test('sealed PHP head admits ten clients and repairs the encrypted chat mesh without sockets', async t => {
  const { resolvePhpRuntime } = await import('../desktop/runtime.cjs');
  const runtime = resolvePhpRuntime({ packaged: false });
  assert.equal(runtime.socketRuntime, 'king', 'this test requires the verified native runtime');
  const fixture = fileURLToPath(new URL('./fixtures/chat-head.php', import.meta.url));
  const result = spawnSync(runtime.phpBinary, [...runtime.phpArgs, fixture], { encoding: 'utf8', timeout: 10000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  await verifyChat(t, JSON.parse(result.stdout));
});
