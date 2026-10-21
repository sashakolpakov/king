import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createCoordinator } from '../server/coordinator.mjs';

// Release verification supplies both actual built artifacts. Missing artifacts
// are an explicit skip here, never evidence that native execution passed.
const phpBinary = process.env.KINGRT_NATIVE_PHP;
const extension = process.env.KINGRT_NATIVE_EXTENSION;
const nativeOptions = { timeout: 20000, skip: phpBinary && extension ? false : 'Set KINGRT_NATIVE_PHP and KINGRT_NATIVE_EXTENSION to verify actual King native socket execution' };

test('actual King native sockets preserve original PHP control wire and reject binary control disguises', nativeOptions, async t => {
  const coordinator = createCoordinator({ port: 0, host: '127.0.0.1', phpBinary, phpArgs: ['-n', '-d', `extension=${extension}`], socketRuntime: 'king', requireKingExtension: true, repairCooldownMs: 150, heartbeatMs: 1000 });
  await coordinator.start(); t.after(() => coordinator.stop());
  assert.equal(coordinator.php.address().socketRuntime, 'king');
  assert.ok(coordinator.php.address().websocketPort);
  const origin = `http://127.0.0.1:${coordinator.address().port}`;
  async function participant(name, websocketOptions = {}) {
    const call = (await (await fetch(`${origin}/api/calls/resolve/native-room`)).json()).result.call;
    const response = await fetch(`${origin}/api/call-access/${call.id}/session`, { method: 'POST', body: JSON.stringify({ guest_name: name }) });
    assert.equal(response.status, 200);
    const { session, user } = (await response.json()).result;
    const query = new URLSearchParams({ room: call.room_id, call_id: call.id, session: session.id });
    const ws = new WebSocket(`${origin.replace('http:', 'ws:')}/ws?${query}`, { origin, ...websocketOptions });
    const messages = [], waiters = new Set();
    ws.on('message', bytes => {
      const message = JSON.parse(bytes.toString());
      for (const waiter of waiters) if (waiter.predicate(message)) { waiters.delete(waiter); clearTimeout(waiter.timer); waiter.resolve(message); return; }
      messages.push(message);
    });
    ws.next = predicate => {
      const index = messages.findIndex(predicate);
      if (index >= 0) return Promise.resolve(messages.splice(index, 1)[0]);
      return new Promise((resolve, reject) => {
        const waiter = { predicate, resolve };
        waiter.timer = setTimeout(() => { waiters.delete(waiter); reject(new Error(`Native King signaling timed out; queued types=${messages.slice(-20).map(message => `${message.type}:${message.code || ''}`).join(',')}; head=${coordinator.php.lastError?.message || 'running'}`)); }, 4000);
        waiters.add(waiter);
      });
    };
    ws.json = message => ws.send(JSON.stringify(message));
    ws.messages = messages;
    ws.user = user; ws.call = call;
    ws.on('error', () => {});
    t.after(() => { for (const waiter of waiters) clearTimeout(waiter.timer); ws.terminate(); });
    await once(ws, 'open');
    const welcome = await ws.next(message => message.type === 'system/welcome');
    assert.equal(welcome.runtime.socket_adapter, 'king_native');
    assert.equal(welcome.runtime.king_extension, true);
    assert.equal(welcome.runtime.king_extension_used, true);
    return ws;
  }
  const first = await participant('Native1'), second = await participant('Native2'), third = await participant('Native3');
  for (const peer of [first, second, third]) assert.ok(!peer.messages.some(message => message.code === 'invalid_json'), 'idle native polls do not become empty control messages');
  const topology = await first.next(message => message.type === 'call/gossip-topology' && message.payload.topology_epoch === 3);
  const neighbor = topology.payload.neighbors.find(peer => peer.peer_id === String(second.user.id));
  assert.ok(neighbor);
  first.json({ type: 'call/offer', target_user_id: second.user.id, payload: { kind: 'webrtc_offer', runtime_path: 'gossipmesh', link_generation: neighbor.link_generation, sdp: { type: 'offer', sdp: 'v=0\r\n' } } });
  assert.equal((await second.next(message => message.type === 'call/offer')).sender.user_id, first.user.id);
  assert.equal((await first.next(message => message.type === 'call/ack')).sent_count, 1);
  first.send('');
  assert.equal((await first.next(message => message.type === 'system/error')).code, 'invalid_json', 'actual empty text is rejected once rather than confused with idle');
  const health = await (await fetch(`${origin}/health`)).json();
  assert.equal(health.kingExtensionUsed, true); assert.equal(health.participants, 3);
  first.json({ type: 'gossip/topology-repair/request', lane: 'ops', payload: { room_id: first.call.room_id, call_id: first.call.id, peer_id: String(first.user.id), lost_peer_id: String(second.user.id) } });
  const removed = await first.next(message => message.type === 'call/gossip-topology' && message.payload.topology_epoch > 3);
  assert.ok(!removed.payload.neighbors.some(peer => peer.peer_id === String(second.user.id)));
  const restored = await first.next(message => message.type === 'call/gossip-topology' && message.payload.topology_epoch > removed.payload.topology_epoch);
  const newNeighbor = restored.payload.neighbors.find(peer => peer.peer_id === String(second.user.id));
  assert.ok(newNeighbor); assert.notEqual(newNeighbor.link_generation, neighbor.link_generation);
  third.send(Buffer.from(JSON.stringify({ type: 'ping' })), { binary: true });
  assert.equal((await third.next(message => message.type === 'system/error')).code, 'media_not_supported');
  assert.equal((await once(third, 'close'))[0], 1003);
  assert.equal((await (await fetch(`${origin}/health`)).json()).participants, 2);
  const noPong = await participant('NoPong', { autoPong: false });
  assert.equal((await once(noPong, 'close'))[0], 1001);
  const alive = await (await fetch(`${origin}/health`)).json();
  assert.equal(alive.participants, 2, 'healthy native peers survive pong checks while the nonresponsive peer is removed');
});
