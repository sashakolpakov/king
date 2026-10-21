import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import WebSocket from 'ws';
import { createPhpHead } from '../server/php/adapter.mjs';

const php = process.env.KINGRT_PHP_BINARY || 'php';
const available = spawnSync(php, ['-r', 'exit(extension_loaded("sodium") ? 0 : 1);']).status === 0;
const phpTest = (name, fn) => test(name, { skip: available ? false : 'PHP CLI with sodium is required' }, fn);

async function fixture(t, options = {}) {
  const events = [];
  const head = createPhpHead({ phpBinary: php, socketRuntime: 'streams', repairCooldownMs: 60, ...options, audit: { onEvent: record => events.push(record) } });
  await head.start();
  t.after(() => head.stop());
  const origin = `http://127.0.0.1:${head.address().port}`;
  async function bootstrap(room = 'original-room', name = 'Tester', overrideOrigin = origin) {
    const lookup = await fetch(`${origin}/api/calls/resolve/${room}`, { headers: { Origin: overrideOrigin } });
    const resolved = await lookup.json();
    if (!lookup.ok) return { response: lookup, body: resolved };
    const call = resolved.result.call;
    const response = await fetch(`${origin}/api/call-access/${call.id}/session`, { method: 'POST', headers: { Origin: overrideOrigin, 'content-type': 'application/json' }, body: JSON.stringify({ guest_name: name }) });
    return { response, body: await response.json(), call };
  }
  async function connect(bootstrapResult, queryChanges = {}, originHeader = origin) {
    const { session, user, call } = bootstrapResult.body.result;
    const query = new URLSearchParams({ room: call.room_id, call_id: call.id, session: session.id, ...queryChanges });
    const ws = new WebSocket(`${origin.replace('http:', 'ws:')}/ws?${query}`, { origin: originHeader });
    const messages = [], waiters = new Set();
    ws.on('message', bytes => {
      const message = JSON.parse(bytes.toString());
      for (const waiter of waiters) if (waiter.predicate(message)) { waiters.delete(waiter); clearTimeout(waiter.timer); waiter.resolve(message); return; }
      messages.push(message);
    });
    ws.next = (predicate = () => true) => {
      const index = messages.findIndex(predicate);
      if (index >= 0) return Promise.resolve(messages.splice(index, 1)[0]);
      return new Promise((resolve, reject) => {
        const waiter = { predicate, resolve };
        waiter.timer = setTimeout(() => { waiters.delete(waiter); reject(new Error('Timed out waiting for PHP control message')); }, 2000);
        waiters.add(waiter);
      });
    };
    ws.json = message => ws.send(JSON.stringify(message));
    ws.user = user; ws.call = call;
    ws.on('error', () => {});
    t.after(() => { for (const waiter of waiters) clearTimeout(waiter.timer); ws.terminate(); });
    await once(ws, 'open');
    ws.welcome = await ws.next(message => message.type === 'system/welcome');
    return ws;
  }
  async function participant(room = 'original-room', name = 'Tester') {
    const credentials = await bootstrap(room, name);
    assert.equal(credentials.response.status, 200, JSON.stringify(credentials.body));
    return connect(credentials);
  }
  return { head, origin, bootstrap, connect, participant, events };
}

test('restored pure PHP functions match the upstream provenance hashes exactly', async () => {
  const base = new URL('../server/php/upstream/', import.meta.url);
  const provenance = JSON.parse(await readFile(new URL('provenance.json', base), 'utf8'));
  assert.equal(provenance.revision, '1c438d82');
  for (const [file, expected] of Object.entries(provenance.files)) assert.equal(createHash('sha256').update(await readFile(new URL(file, base))).digest('hex'), expected.sha256, file);
});

phpTest('PHP sparse adaptation preserves every connected five-peer physical graph', () => {
  const ids = ['1', '2', '3', '4', '5'];
  const pairs = ids.flatMap((id, index) => ids.slice(index + 1).map(other => [id, other]));
  const cases = [];
  for (let mask = 0; mask < 1 << pairs.length; mask++) {
    const failed = Object.fromEntries(pairs.filter((_, index) => !(mask & (1 << index))).map(pair => [pair.join('|'), true]));
    cases.push({ ids, failed });
  }
  const program = `require 'server/php/upstream/domain/realtime/realtime_gossipmesh.php'; require 'server/php/topology.php'; $cases = json_decode(stream_get_contents(STDIN), true); $graphs = []; foreach ($cases as $case) $graphs[] = kingrt_head_topology($case['ids'], $case['failed']); echo json_encode($graphs);`;
  const result = spawnSync(php, ['-r', program], { input: JSON.stringify(cases), encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
  assert.equal(result.status, 0, result.stderr);
  const graphs = JSON.parse(result.stdout);
  function connected(graph) {
    const seen = new Set(), queue = [ids[0]];
    for (const id of queue) { if (seen.has(id)) continue; seen.add(id); queue.push(...graph[id]); }
    return seen.size === ids.length;
  }
  for (let index = 0; index < cases.length; index++) {
    const { failed } = cases[index], graph = graphs[index];
    const physical = Object.fromEntries(ids.map(id => [id, ids.filter(other => id !== other && !failed[[id, other].sort().join('|')])]));
    assert.equal(connected(graph), connected(physical), `physical graph ${index}`);
    for (const id of ids) {
      assert.ok(graph[id].length <= 4);
      for (const other of graph[id]) { assert.ok(graph[other].includes(id)); assert.ok(!failed[[id, other].sort().join('|')]); }
    }
  }
});

phpTest('real PHP sessions, original welcome/presence and binary-free health execute end to end', async t => {
  const { origin, bootstrap, connect } = await fixture(t);
  const credentials = await bootstrap('original-room', 'Alex');
  assert.equal(credentials.body.status, 'ok');
  assert.equal(credentials.body.result.state, 'session_started');
  assert.equal(typeof credentials.body.result.user.id, 'number');
  assert.ok(credentials.body.result.session.id.length > 80);
  const ws = await connect(credentials);
  assert.equal(ws.welcome.runtime.head, 'php');
  assert.equal(ws.welcome.runtime.king_extension, false);
  assert.equal(ws.welcome.auth.user.display_name, 'Alex');
  const snapshot = await ws.next(message => message.type === 'room/snapshot');
  assert.equal(snapshot.participant_count, 1);
  assert.equal(snapshot.participants[0].user.id, ws.user.id);
  const topology = await ws.next(message => message.type === 'call/gossip-topology');
  assert.equal(topology.payload.type, 'topology_hint');
  assert.equal(topology.payload.lane, 'ops');
  assert.deepEqual(topology.payload.neighbors, []);
  assert.equal((await (await fetch(`${origin}/health`)).json()).mediaRelay, false);
  const authenticated = await fetch(`${origin}/api/auth/session`, { headers: { authorization: `Bearer ${credentials.body.result.session.id}` } });
  assert.equal(authenticated.status, 200);
  assert.equal((await fetch(`${origin}/api/auth/session`)).status, 401);
});

phpTest('original call signaling executes PHP publish and validates scoped generation tokens', async t => {
  const { participant, events } = await fixture(t);
  const first = await participant(), second = await participant();
  const topology = await first.next(message => message.type === 'call/gossip-topology' && message.payload.neighbors.length === 1);
  const generation = topology.payload.neighbors[0].link_generation;
  const payload = { kind: 'webrtc_offer', room_id: first.call.room_id, runtime_path: 'gossipmesh', link_generation: generation, sdp: { type: 'offer', sdp: 'v=0\r\n' } };
  first.json({ type: 'call/offer', target_user_id: second.user.id, payload });
  const delivered = await second.next(message => message.type === 'call/offer');
  assert.deepEqual(delivered.payload, payload);
  assert.equal(delivered.sender.user_id, first.user.id);
  assert.ok(delivered.signal.id.startsWith('signal_'));
  assert.equal((await first.next(message => message.type === 'call/ack')).sent_count, 1);
  first.json({ type: 'call/ice', target_user_id: second.user.id, payload: { link_generation: generation, candidate: null } });
  assert.equal((await second.next(message => message.type === 'call/ice')).payload.candidate, null);
  first.json({ type: 'call/offer', target_user_id: second.user.id, payload: { ...payload, link_generation: 'stale' } });
  assert.equal((await first.next(message => message.type === 'system/error')).code, 'stale_signal');
  first.json({ type: 'call/offer', target_user_id: second.user.id, payload: { ...payload, sdp: { ...payload.sdp, media: 'forbidden' } } });
  assert.equal((await first.next(message => message.type === 'system/error')).code, 'invalid_signal');
  assert.ok(events.some(event => event.event === 'signal_forwarded'));
  assert.ok(!JSON.stringify(events).includes('v=0'));
});

phpTest('ten PHP participants get symmetric bounded topology, authenticated repairs and an enforced cap', async t => {
  const { participant, bootstrap, origin } = await fixture(t);
  const peers = [];
  for (let index = 0; index < 10; index++) peers.push(await participant('capacity', `Peer ${index}`));
  const topologies = await Promise.all(peers.map(peer => peer.next(message => message.type === 'call/gossip-topology' && message.payload.topology_epoch === 10)));
  const graph = new Map(topologies.map(message => [message.payload.peer_id, message.payload.neighbors]));
  for (const [id, neighbors] of graph) {
    assert.equal(neighbors.length, 3);
    for (const neighbor of neighbors) assert.ok(graph.get(neighbor.peer_id).some(reverse => reverse.peer_id === id && reverse.link_generation === neighbor.link_generation));
  }
  assert.equal((await bootstrap('capacity', 'Eleventh')).response.status, 409);
  const first = peers[0], assigned = graph.get(String(first.user.id))[0];
  const repair = { type: 'gossip/topology-repair/request', lane: 'ops', payload: { kind: 'gossip_topology_repair_request', room_id: first.call.room_id, call_id: first.call.id, peer_id: String(first.user.id), lost_peer_id: assigned.peer_id, reason: 'failed' } };
  first.json({ ...repair, payload: { ...repair.payload, peer_id: assigned.peer_id } });
  assert.equal((await first.next(message => message.type === 'system/error')).code, 'gossip_topology_repair_failed');
  first.json(repair);
  const changed = await first.next(message => message.type === 'call/gossip-topology' && message.payload.topology_epoch === 11);
  assert.ok(!changed.payload.neighbors.some(neighbor => neighbor.peer_id === assigned.peer_id));
  for (const neighbor of changed.payload.neighbors) {
    const original = graph.get(String(first.user.id)).find(old => old.peer_id === neighbor.peer_id);
    if (original) assert.equal(neighbor.link_generation, original.link_generation);
  }
  first.json(repair); // Simultaneous reports are idempotent during cooldown.
  first.json({ type: 'room/leave' });
  await once(first, 'close');
  const health = await (await fetch(`${origin}/health`)).json();
  assert.equal(health.participants, 9);
  assert.equal((await bootstrap('capacity', 'Replacement')).response.status, 200);
});

phpTest('session tampering, cross-origin and cross-room reuse fail before admission', async t => {
  const { bootstrap, origin } = await fixture(t);
  assert.equal((await bootstrap('safe-room', 'Tester', 'http://attacker.invalid')).response.status, 403);
  const credentials = await bootstrap('safe-room');
  const token = credentials.body.result.session.id;
  const query = new URLSearchParams({ room: 'other-room', call_id: credentials.call.id, session: token });
  async function rejected(changes = {}, originHeader = origin) {
    const url = new URL(`${origin.replace('http:', 'ws:')}/ws?${query}`);
    for (const [key, value] of Object.entries(changes)) url.searchParams.set(key, value);
    const ws = new WebSocket(url, { origin: originHeader });
    return new Promise((resolve, reject) => {
      ws.on('open', () => { ws.terminate(); reject(new Error('Unauthorized websocket admitted')); });
      ws.on('unexpected-response', (request, response) => { response.resume(); resolve(response.statusCode); });
      ws.on('error', () => {});
    });
  }
  assert.equal(await rejected(), 403);
  assert.equal(await rejected({ room: 'safe-room' }, 'http://attacker.invalid'), 403);
  const flipped = (token[0] === 'A' ? 'B' : 'A') + token.slice(1);
  assert.equal(await rejected({ room: 'safe-room', session: flipped }), 401);
});

phpTest('numeric room names, duplicate sessions and expired sessions cannot corrupt membership', async t => {
  const { bootstrap, connect, origin } = await fixture(t, { sessionTtlSeconds: 2 });
  const credentials = await bootstrap('123');
  const ws = await connect(credentials);
  const query = new URLSearchParams({ room: '123', call_id: credentials.call.id, session: credentials.body.result.session.id });
  const duplicate = new WebSocket(`${origin.replace('http:', 'ws:')}/ws?${query}`, { origin });
  duplicate.on('error', () => {});
  const status = await new Promise(resolve => duplicate.on('unexpected-response', (request, response) => { response.resume(); resolve(response.statusCode); }));
  assert.equal(status, 409);
  ws.json({ type: 'room/join', room_id: 'somewhere-else' });
  assert.equal((await ws.next(message => message.type === 'system/error')).code, 'session_scope_mismatch');
  ws.json({ type: 'room/join', room_id: '123' });
  assert.equal((await ws.next(message => message.type === 'room/snapshot' && message.reason === 'resync')).room_id, '123');
  assert.equal((await once(ws, 'close'))[0], 1008);
  assert.equal((await (await fetch(`${origin}/health`)).json()).participants, 0);
});

phpTest('two-peer cooldown rotates both endpoint generations and room epochs survive empty-room reconnect', async t => {
  const { bootstrap, connect, participant } = await fixture(t);
  const credentials = await bootstrap('reconnect-room');
  const first = await connect(credentials), second = await participant('reconnect-room');
  const before = await first.next(message => message.type === 'call/gossip-topology' && message.payload.neighbors.length === 1);
  const generation = before.payload.neighbors[0].link_generation;
  first.json({ type: 'gossip/topology-repair/request', lane: 'ops', payload: { room_id: first.call.room_id, call_id: first.call.id, peer_id: String(first.user.id), lost_peer_id: String(second.user.id) } });
  const removed = await first.next(message => message.type === 'call/gossip-topology' && message.payload.topology_epoch > before.payload.topology_epoch);
  assert.deepEqual(removed.payload.neighbors, []);
  const repaired = await first.next(message => message.type === 'call/gossip-topology' && message.payload.topology_epoch > removed.payload.topology_epoch);
  const other = await second.next(message => message.type === 'call/gossip-topology' && message.payload.topology_epoch === repaired.payload.topology_epoch);
  assert.notEqual(repaired.payload.neighbors[0].link_generation, generation);
  assert.equal(repaired.payload.neighbors[0].link_generation, other.payload.neighbors[0].link_generation);
  first.json({ type: 'room/leave' }); second.json({ type: 'room/leave' });
  await Promise.all([once(first, 'close'), once(second, 'close')]);
  const returned = await connect(credentials);
  const topology = await returned.next(message => message.type === 'call/gossip-topology');
  assert.ok(topology.payload.topology_epoch > repaired.payload.topology_epoch);
});

phpTest('supervised TTL covers first-seen ten-peer delivery paths in normal, ring and path overlays', async t => {
  const { participant } = await fixture(t, { repairCooldownMs: 60000 });
  const peers = [];
  for (let index = 0; index < 10; index++) peers.push(await participant('ttl-room', `Peer ${index}`));
  let topology = await Promise.all(peers.map(peer => peer.next(message => message.type === 'call/gossip-topology' && message.payload.topology_epoch === 10)));
  assert.ok(topology.every(message => message.payload.ttl === 9), 'normal ten-peer delivery covers long first-seen routes under differing link delays');
  const ids = peers.map(peer => String(peer.user.id)).sort();
  const pair = (a, b) => [a, b].sort().join('|');
  const ring = new Set(ids.map((id, index) => pair(id, ids[(index + 1) % ids.length])));
  async function repair(a, b) {
    const sender = peers.find(peer => String(peer.user.id) === a);
    const previousEpoch = topology[0].payload.topology_epoch;
    sender.json({ type: 'gossip/topology-repair/request', lane: 'ops', payload: { room_id: sender.call.room_id, call_id: sender.call.id, peer_id: a, lost_peer_id: b } });
    topology = await Promise.all(peers.map(peer => peer.next(message => message.type === 'call/gossip-topology' && message.payload.topology_epoch === previousEpoch + 1)));
    assert.ok(topology.every(message => message.payload.connected));
  }
  for (let count = 0; count < 45; count++) {
    const extra = topology.flatMap(message => message.payload.neighbors.map(neighbor => [message.payload.peer_id, neighbor.peer_id])).find(([a, b]) => !ring.has(pair(a, b)));
    if (!extra) break;
    await repair(...extra);
  }
  assert.ok(topology.every(message => message.payload.neighbors.length === 2));
  assert.ok(topology.every(message => message.payload.ttl === 9), 'the repaired ring retains the first-seen path bound');
  await repair(ids[0], ids.at(-1));
  assert.equal(topology.reduce((sum, message) => sum + message.payload.neighbors.length, 0), 18);
  assert.ok(topology.every(message => message.payload.ttl === 9), 'the repaired connected path needs nine supervised hops');
});

phpTest('media, chat, security key and unbounded payloads never pass through the PHP head', async t => {
  const { participant, origin } = await fixture(t);
  const first = await participant(), second = await participant();
  for (const message of [{ type: 'sfu/frame', data: [1, 2] }, { type: 'chat/send', text: 'secret' }, { type: 'media-security/sender-key', target_user_id: second.user.id, payload: 'secret' }, { type: 'media/security/hello', payload: 'secret' }]) {
    first.json(message);
    assert.equal((await first.next(event => event.type === 'system/error')).code, 'unsupported_message');
  }
  first.send(Buffer.from([1, 2, 3]));
  assert.equal((await first.next(event => event.type === 'system/error')).code, 'media_not_supported');
  await once(first, 'close');
  const oversized = await participant();
  oversized.send(JSON.stringify({ type: 'x', payload: 'x'.repeat(65536) }));
  assert.equal((await once(oversized, 'close'))[0], 1009);
  assert.equal((await (await fetch(`${origin}/health`)).json()).status, 'ok');
});

phpTest('PHP lifecycle serializes restart, rejects bind conflicts and cleans all sockets', async t => {
  const head = createPhpHead();
  t.after(() => head.stop());
  const [a, b] = await Promise.all([head.start(), head.start()]);
  assert.deepEqual(a, b);
  const previous = head.address().port;
  await Promise.all([head.stop(), head.stop()]);
  assert.equal(head.address(), null);
  const listener = createServer();
  listener.listen(previous, '127.0.0.1'); await once(listener, 'listening');
  const conflict = createPhpHead({ port: previous });
  t.after(() => conflict.stop());
  await assert.rejects(conflict.start(), /bind|exited/);
  await new Promise(resolve => listener.close(resolve));
  await conflict.start();
  assert.equal(conflict.address().port, previous);
  await conflict.stop();
  await Promise.all([head.start(), head.stop(), head.start()]);
  assert.ok(head.address().port);
});

test('an absent PHP runtime rejects startup and cleanup settles without an exit event', async () => {
  const missing = createPhpHead({ phpBinary: '/nonexistent/kingrt-php-runtime' });
  await assert.rejects(missing.start(), /Could not start PHP control plane/);
  await Promise.race([missing.stop(), new Promise((_, reject) => setTimeout(() => reject(new Error('Missing-runtime cleanup hung')), 300).unref())]);
  assert.equal(missing.address(), null);
});

test('PHP runtime argument configuration rejects shell-like unbounded input', () => {
  assert.throws(() => createPhpHead({ phpArgs: '-n' }), /phpArgs/);
  assert.throws(() => createPhpHead({ phpArgs: ['bad\0argument'] }), /phpArgs/);
  assert.throws(() => createPhpHead({ phpArgs: Array(33).fill('-n') }), /phpArgs/);
});

phpTest('requiring native King never silently falls back to the stream adapter', async () => {
  const hasKing = spawnSync(php, ['-r', 'exit(extension_loaded("king") ? 0 : 1);']).status === 0;
  if (hasKing) return;
  const head = createPhpHead({ requireKingExtension: true });
  await assert.rejects(head.start(), /actual King PHP extension/);
  await head.stop();
  assert.equal(head.address(), null);
});
