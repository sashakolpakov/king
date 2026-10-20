import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { createCoordinator } from '../server/coordinator.mjs';
import { edgeKey } from '../shared/topology.mjs';

// Bun's Node HTTP client does not emit upgrade for an HTTP 101 response. Its
// native WebSocket exercises the same wire protocol without that adapter bug.
function clientSocket(url) {
  if (!globalThis.Bun) return new WebSocket(url);
  const native = new globalThis.WebSocket(url);
  const client = new EventEmitter();
  native.addEventListener('open', () => client.emit('open'));
  native.addEventListener('message', event => client.emit('message', typeof event.data === 'string' ? Buffer.from(event.data) : Buffer.from(event.data)));
  native.addEventListener('error', event => client.emit('error', new Error(event.message || 'WebSocket connection failed')));
  native.addEventListener('close', event => client.emit('close', event.code, event.reason));
  client.send = value => native.send(value);
  client.close = () => native.close();
  client.terminate = () => native.close();
  return client;
}

async function fixture(t, options = {}) {
  const coordinator = createCoordinator({ port: 0, host: '127.0.0.1', ...options });
  await coordinator.start();
  t.after(() => coordinator.stop());
  const url = `http://127.0.0.1:${coordinator.address().port}`;
  async function connect() {
    const ws = clientSocket(url.replace('http:', 'ws:') + '/signal');
    const messages = [];
    const waiters = new Set();
    ws.on('message', data => {
      const message = JSON.parse(data.toString());
      for (const waiter of waiters) {
        if (!waiter.predicate(message)) continue;
        waiters.delete(waiter);
        clearTimeout(waiter.timer);
        waiter.resolve(message);
        return;
      }
      messages.push(message);
    });
    ws.next = (predicate = () => true) => {
      const index = messages.findIndex(predicate);
      if (index >= 0) return Promise.resolve(messages.splice(index, 1)[0]);
      return new Promise((resolve, reject) => {
        const waiter = { predicate, resolve };
        waiter.timer = setTimeout(() => { waiters.delete(waiter); reject(new Error('Timed out waiting for coordinator message')); }, 2000);
        waiters.add(waiter);
      });
    };
    ws.json = value => ws.send(JSON.stringify(value));
    await once(ws, 'open');
    t.after(() => ws.terminate());
    return ws;
  }
  async function participant(room = 'test-room', name = 'Tester') {
    const ws = await connect();
    ws.json({ type: 'join', protocol: 2, room, name });
    ws.welcome = await ws.next(message => message.type === 'welcome');
    return ws;
  }
  return { coordinator, url, connect, participant };
}

test('head serves only public/browser assets and reports media is never relayed', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kingrt-server-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await Promise.all(['public', 'src', 'shared'].map(directory => mkdir(join(root, directory))));
  await Promise.all([
    writeFile(join(root, 'public/index.html'), '<!doctype html><title>KingRT</title>'),
    writeFile(join(root, 'src/app.mjs'), 'export const ready = true;'),
    writeFile(join(root, 'secret.env'), 'private'),
    writeFile(join(root, 'public/.hidden'), 'private'),
  ]);
  const { url } = await fixture(t, { staticRoot: root });
  const health = await (await fetch(url + '/health')).json();
  assert.deepEqual(health, { status: 'ok', rooms: 0, participants: 0, mediaRelay: false });
  assert.match(await (await fetch(url)).text(), /KingRT/);
  assert.match((await fetch(url + '/src/app.mjs')).headers.get('content-type'), /javascript/);
  assert.equal((await fetch(url + '/secret.env')).status, 404);
  assert.equal((await fetch(url + '/.hidden')).status, 404);
  assert.equal((await fetch(url + '/src/%2e%2e%2fsecret.env')).status, 404);
  assert.equal((await fetch(url + '/health', { method: 'POST' })).status, 405);
  assert.equal((await (await fetch(url + '/api/config')).json()).maxPeers, 10);
});

test('ten real clients join a symmetric sparse connected overlay and the eleventh is rejected', async t => {
  const { coordinator, participant, connect } = await fixture(t);
  const participants = [];
  for (let i = 0; i < 10; i++) participants.push(await participant('capacity', `Person ${i}`));
  const room = coordinator.rooms.get('capacity');
  assert.equal(room.members.size, 10);
  for (const [id, neighbors] of room.topology) {
    assert.equal(neighbors.size, 3, 'normal ten-person rooms use three links and keep four available for repair');
    for (const neighbor of neighbors) assert.ok(room.topology.get(neighbor).has(id));
  }
  const ids = new Set();
  const queue = [participants[0].welcome.id];
  for (const id of queue) { if (ids.has(id)) continue; ids.add(id); queue.push(...room.topology.get(id)); }
  assert.equal(ids.size, 10);
  const extra = await connect();
  extra.json({ type: 'join', protocol: 2, room: 'capacity', name: 'Eleventh' });
  assert.equal((await extra.next()).code, 'room_full');
  assert.equal(room.members.size, 10);
  const snapshot = await participants[0].next(message => message.type === 'topology' && message.peers.length === 10);
  assert.equal(snapshot.epoch, 10);
  assert.equal(snapshot.connected, true);
});

test('seven-person policy preserves edge generations across a failed-chord repair', async t => {
  const { coordinator, participant } = await fixture(t, { repairCooldownMs: 60_000 });
  const clients = [];
  for (let index = 0; index < 7; index++) clients.push(await participant('soft-target', `Person ${index}`));
  const room = coordinator.rooms.get('soft-target');
  for (const neighbors of room.topology.values()) assert.ok(neighbors.size <= 3);
  const before = new Map(room.links), ids = [...room.members.keys()].sort();
  const ring = new Set(ids.map((id, index) => edgeKey(id, ids[(index + 1) % ids.length])));
  const failed = [...room.links.keys()].find(edge => !ring.has(edge));
  const [a, b] = JSON.parse(failed), sender = clients.find(client => client.welcome.id === a);
  const epoch = room.epoch;
  sender.json({ type: 'repair', peer: b });
  const snapshot = await sender.next(message => message.type === 'topology' && message.epoch > epoch);
  assert.equal(snapshot.connected, true);
  assert.equal(room.links.has(failed), false);
  let surviving = 0;
  for (const [edge, token] of before) if (room.links.has(edge)) { assert.equal(room.links.get(edge), token); surviving++; }
  assert.ok(surviving > 0);
  for (const [id, neighbors] of room.topology) for (const peer of neighbors) {
    assert.ok(neighbors.size <= 4);
    assert.ok(room.topology.get(peer).has(id));
  }
});

test('only assigned neighbors exchange bounded SDP and ICE messages', async t => {
  const { coordinator, participant } = await fixture(t);
  const clients = [];
  for (let i = 0; i < 7; i++) clients.push(await participant('signals', `Person ${i}`));
  const sender = clients[0];
  const topology = coordinator.rooms.get('signals').topology;
  const recipient = clients.find(client => topology.get(sender.welcome.id).has(client.welcome.id));
  const link = coordinator.rooms.get('signals').links.get(edgeKey(sender.welcome.id, recipient.welcome.id));
  sender.json({ type: 'signal', to: recipient.welcome.id, link, description: { type: 'offer', sdp: 'v=0\r\n' } });
  assert.deepEqual(await recipient.next(message => message.type === 'signal'), { type: 'signal', from: sender.welcome.id, link, description: { type: 'offer', sdp: 'v=0\r\n' } });
  recipient.json({ type: 'signal', to: sender.welcome.id, link, candidate: { candidate: 'candidate:1 1 UDP 1 127.0.0.1 1234 typ host', sdpMid: '0', sdpMLineIndex: 0 } });
  assert.equal((await sender.next(message => message.type === 'signal')).from, recipient.welcome.id);
  const nonNeighbor = clients.find(client => client !== sender && !topology.get(sender.welcome.id).has(client.welcome.id));
  sender.json({ type: 'signal', to: nonNeighbor.welcome.id, candidate: null });
  assert.equal((await sender.next(message => message.type === 'error')).code, 'not_neighbor');
  sender.json({ type: 'signal', to: recipient.welcome.id, link, description: { type: 'offer', sdp: 'v=0', media: 'forbidden' } });
  assert.equal((await sender.next(message => message.type === 'error')).code, 'invalid_signal');
  sender.json({ type: 'signal', to: recipient.welcome.id, link, candidate: { candidate: 'x'.repeat(3000) } });
  assert.equal((await sender.next(message => message.type === 'error')).code, 'invalid_signal');
  const outside = await participant('another-room', 'Other room');
  sender.json({ type: 'signal', to: outside.welcome.id, candidate: null });
  assert.equal((await sender.next(message => message.type === 'error')).code, 'not_neighbor');
});

test('failed neighbors are excluded, topology epochs advance, and leave/disconnect clean rooms', async t => {
  const { coordinator, participant } = await fixture(t);
  const clients = [];
  for (let i = 0; i < 6; i++) clients.push(await participant('repair', `Person ${i}`));
  const sender = clients[0];
  const room = coordinator.rooms.get('repair');
  const failed = [...room.topology.get(sender.welcome.id)][0];
  const epoch = room.epoch;
  sender.json({ type: 'repair', peer: failed });
  const repaired = await sender.next(message => message.type === 'topology' && message.epoch > epoch);
  assert.equal(repaired.connected, true);
  assert.ok(!repaired.neighbors.includes(failed));
  assert.ok(!room.topology.get(failed).has(sender.welcome.id));
  const repairEpoch = room.epoch;
  sender.json({ type: 'repair', peer: failed });
  sender.json({ type: 'leave' });
  await sender.next(message => message.type === 'left');
  assert.equal(room.epoch, repairEpoch + 1, 'duplicate failure reports do not add an epoch or reset cooldown');
  assert.equal(room.members.size, 5);
  assert.ok(!room.members.has(sender.welcome.id));
  const closed = Promise.all(clients.slice(1).map(client => once(client, 'close')));
  for (const client of clients.slice(1)) client.close();
  await closed;
  for (let i = 0; i < 20 && coordinator.rooms.size; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(coordinator.rooms.size, 0);
});

test('binary and JSON media are rejected and invalid joins cannot create rooms', async t => {
  const { coordinator, connect, participant } = await fixture(t);
  const invalid = await connect();
  invalid.json({ type: 'join', protocol: 2, room: '../private', name: 'No' });
  assert.equal((await invalid.next()).code, 'invalid_join');
  assert.equal(coordinator.rooms.size, 0);
  const client = await participant();
  client.json({ type: 'media', bytes: [1, 2, 3] });
  assert.equal((await client.next(message => message.type === 'error')).code, 'unsupported_message');
  const closed = once(client, 'close');
  client.send(Buffer.from([1, 2, 3]));
  assert.equal((await client.next(message => message.type === 'error')).code, 'media_not_supported');
  assert.equal((await closed)[0], 1008);
});

test('a two-person room retries a transient failed edge after a cooldown', async t => {
  const { participant } = await fixture(t, { repairCooldownMs: 30 });
  const first = await participant('two-person', 'One');
  const second = await participant('two-person', 'Two');
  const assigned = await first.next(message => message.type === 'topology');
  assert.deepEqual(assigned.neighbors, [second.welcome.id]);
  first.json({ type: 'repair', peer: second.welcome.id });
  const removed = await first.next(message => message.type === 'topology' && message.epoch > assigned.epoch);
  assert.deepEqual(removed.neighbors, []);
  assert.equal(removed.connected, false);
  const retried = await first.next(message => message.type === 'topology' && message.epoch > removed.epoch);
  assert.deepEqual(retried.neighbors, [second.welcome.id]);
  assert.equal(retried.connected, true);
  assert.deepEqual((await second.next(message => message.type === 'topology' && message.epoch === retried.epoch)).neighbors, [first.welcome.id]);
});

test('heartbeat removes a half-open signaling connection', async t => {
  const { coordinator, url, participant } = await fixture(t, { heartbeatMs: 25 });
  if (globalThis.Bun) {
    const client = await participant('heartbeat', 'Silent');
    const closed = once(client, 'close');
    coordinator.rooms.get('heartbeat').members.get(client.welcome.id).ws.alive = false;
    await closed;
    assert.equal(coordinator.rooms.size, 0);
    return;
  }
  const client = new WebSocket(url.replace('http:', 'ws:') + '/signal', { autoPong: false });
  t.after(() => client.terminate());
  await once(client, 'open');
  client.send(JSON.stringify({ type: 'join', protocol: 2, room: 'heartbeat', name: 'Silent' }));
  await once(client, 'message');
  await once(client, 'close');
  for (let i = 0; i < 20 && coordinator.rooms.size; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(coordinator.rooms.size, 0);
});

test('authoritative edge tokens reject old SDP and ICE after repair while surviving links stay stable', async t => {
  const { coordinator, participant } = await fixture(t, { repairCooldownMs: 25 });
  const first = await participant('generations', 'One');
  const second = await participant('generations', 'Two');
  const original = second.welcome.links[first.welcome.id];
  assert.equal((await first.next(message => message.type === 'topology')).links[second.welcome.id], original);
  await participant('generations', 'Three');
  const stable = await first.next(message => message.type === 'topology' && message.peers.length === 3);
  assert.equal(stable.links[second.welcome.id], original);
  first.json({ type: 'repair', peer: second.welcome.id });
  await first.next(message => message.type === 'topology' && !message.neighbors.includes(second.welcome.id));
  const retried = await first.next(message => message.type === 'topology' && message.epoch > stable.epoch && message.neighbors.includes(second.welcome.id));
  const current = retried.links[second.welcome.id];
  assert.notEqual(current, original);
  assert.equal(coordinator.rooms.get('generations').links.get(edgeKey(first.welcome.id, second.welcome.id)), current);
  for (const payload of [{ description: { type: 'offer', sdp: 'stale' } }, { candidate: null }]) {
    first.json({ type: 'signal', to: second.welcome.id, link: original, ...payload });
    assert.equal((await first.next(message => message.type === 'error')).code, 'stale_signal');
  }
  first.json({ type: 'signal', to: second.welcome.id, candidate: null });
  assert.equal((await first.next(message => message.type === 'error')).code, 'stale_signal');
  first.json({ type: 'signal', to: second.welcome.id, link: current, description: { type: 'offer', sdp: 'current' } });
  assert.equal((await second.next(message => message.type === 'signal')).link, current);
});

test('opt-in diagnostics are bounded, membership-stamped and sanitized without logging SDP', async t => {
  const samples = [], events = [];
  const { url, participant } = await fixture(t, { audit: { onSample: record => samples.push(record), onEvent: record => events.push(record) } });
  const first = await participant('diagnostics', 'Alice');
  const second = await participant('diagnostics', 'Bob');
  const config = await (await fetch(url + '/api/config')).json();
  assert.equal(config.auditEnabled, true);
  assert.deepEqual(config.auditRuntimeVersions, ['core-v2', 'core-v3-opus']);
  assert.deepEqual(config.auditFields, ['completedAudio', 'concealedAudio', 'completedConcealedAudio', 'audioUnderruns', 'audioSkipped']);
  const sample = { state: 'joined', runtimeVersion: 'core-v2', local: { microphone: true, camera: true, captureMode: 'worklet', audioSampleRate: 48000, audioState: 'running', lastAudioCaptureAt: null, audioTracks: 1, videoTracks: 1, capabilitiesVp8: true }, stats: { receivedVideo: 12, audioLevel: 0.1, audioState: 'running', audioSuspended: false, videoCodec: 'jpeg' }, links: [{ peer: second.welcome.id, connection: 'connected', ice: 'completed', channel: 'open', buffered: 0, signalingState: 'stable', iceGatheringState: 'complete', localDescriptionType: 'offer', remoteDescriptionType: 'answer' }] };
  first.json({ type: 'diagnostic', sample });
  for (let i = 0; i < 20 && !samples.length; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(samples.length, 1);
  assert.deepEqual(samples[0].sample, sample);
  assert.deepEqual({ id: samples[0].id, room: samples[0].room, name: samples[0].name }, { id: first.welcome.id, room: 'diagnostics', name: 'Alice' });
  assert.ok(Number.isFinite(Date.parse(samples[0].timestamp)));
  for (const invalid of [null, { ...sample, media: 'secret' }, { ...sample, stats: { receivedVideo: 'secret' } }, { ...sample, links: [{ ...sample.links[0], media: 'secret' }] }, { ...sample, stats: { receivedVideo: Infinity } }, { ...sample, state: 'x'.repeat(13 * 1024) }]) {
    first.json({ type: 'diagnostic', sample: invalid });
    assert.equal((await first.next(message => message.type === 'error')).code, 'invalid_diagnostic');
  }
  for (const key of config.auditFields) {
    for (const value of [-1, Infinity, Number.MAX_SAFE_INTEGER + 1, 'secret', { media: 'secret' }]) {
      first.json({ type: 'diagnostic', sample: { ...sample, stats: { [key]: value } } });
      assert.equal((await first.next(message => message.type === 'error')).code, 'invalid_diagnostic');
    }
  }
  first.json({ type: 'signal', to: second.welcome.id, link: 'old-generation', description: { type: 'offer', sdp: 'SDP_MUST_NOT_BE_LOGGED' } });
  await first.next(message => message.type === 'error');
  assert.ok(events.some(record => record.event === 'join'));
  assert.ok(events.some(record => record.event === 'topology' && record.adjacency));
  assert.ok(events.some(record => record.event === 'signal_rejected' && record.code === 'stale_signal'));
  assert.ok(!JSON.stringify(events).includes('SDP_MUST_NOT_BE_LOGGED'));
  assert.equal(samples.length, 1);
  first.json({ type: 'diagnostic', sample });
  assert.equal((await first.next(message => message.type === 'error')).code, 'diagnostic_rate_limit');
  const link = second.welcome.links[first.welcome.id];
  first.json({ type: 'signal', to: second.welcome.id, link, description: { type: 'offer', sdp: 'VALID_SDP_MUST_NOT_BE_LOGGED' } });
  await second.next(message => message.type === 'signal');
  assert.ok(events.some(record => record.event === 'signal_received' && record.kind === 'offer'));
  assert.ok(events.some(record => record.event === 'signal_forwarded' && record.kind === 'offer' && record.from === first.welcome.id && record.to === second.welcome.id));
  assert.ok(!JSON.stringify(events).includes('VALID_SDP_MUST_NOT_BE_LOGGED'));
  const playout = { completedAudio: 120, concealedAudio: 5, completedConcealedAudio: 4, audioUnderruns: 0, audioSkipped: Number.MAX_SAFE_INTEGER };
  second.json({ type: 'diagnostic', sample: { ...sample, runtimeVersion: 'core-v3-opus', stats: { ...sample.stats, ...playout }, links: [] } });
  for (let i = 0; i < 20 && samples.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(samples.length, 2);
  assert.equal(samples[1].sample.runtimeVersion, 'core-v3-opus');
  assert.deepEqual(Object.fromEntries(config.auditFields.map(key => [key, samples[1].sample.stats[key]])), playout);
  second.json({ type: 'diagnostic', sample: { ...sample, runtimeVersion: 'unknown-runtime', links: [] } });
  assert.equal((await second.next(message => message.type === 'error')).code, 'invalid_diagnostic');
});

test('diagnostics default off and callback failures cannot interrupt the coordinator', async t => {
  const disabled = await fixture(t);
  const participant = await disabled.participant();
  participant.json({ type: 'diagnostic', sample: {} });
  assert.equal((await participant.next(message => message.type === 'error')).code, 'unsupported_message');
  const disabledConfig = await (await fetch(disabled.url + '/api/config')).json();
  assert.equal(disabledConfig.auditEnabled, undefined);
  assert.equal(disabledConfig.auditFields, undefined);
  const enabled = await fixture(t, { audit: { onSample() { throw new Error('deliberate callback failure'); }, onEvent() { return Promise.reject(new Error('deliberate async callback failure')); } } });
  const client = await enabled.participant();
  client.json({ type: 'diagnostic', sample: { state: 'joined', stats: {}, links: [] } });
  client.json({ type: 'leave' });
  await client.next(message => message.type === 'left');
  assert.equal((await (await fetch(enabled.url + '/health')).json()).participants, 0);
});

test('concurrent lifecycle calls coalesce and an immediate stop cannot leave a listener running', { timeout: 3000 }, async t => {
  const coordinator = createCoordinator({ port: 0, host: '127.0.0.1' });
  t.after(() => coordinator.stop());
  const first = await Promise.allSettled([coordinator.start(), coordinator.start()]);
  assert.deepEqual(first.map(result => result.status), ['fulfilled', 'fulfilled']);
  assert.ok(coordinator.address()?.port);
  await coordinator.stop();
  await Promise.race([
    Promise.all([coordinator.start(), coordinator.stop()]),
    new Promise((_, reject) => setTimeout(() => reject(new Error('Overlapping start/stop did not settle')), 300).unref()),
  ]);
  assert.equal(coordinator.address(), null);
  await Promise.all([coordinator.start(), coordinator.stop(), coordinator.start()]);
  assert.ok(coordinator.address()?.port);
});

test('malformed signaling stays bounded and cannot mutate membership or bypass generation checks', async t => {
  const { coordinator, connect, participant } = await fixture(t);
  const bad = await connect();
  for (const message of [null, [], 3, { type: {} }, { type: 'join', protocol: 2, room: 'safe', name: [] }, { type: 'join', protocol: 2, room: 'safe', name: 'x', extra: true }, { type: 'join', protocol: 2, room: 'x'.repeat(81), name: 'x' }, { type: 'join', protocol: 2, room: 'safe', name: 'x\n' }]) {
    bad.json(message);
    assert.equal((await bad.next(message => message.type === 'error')).type, 'error');
    assert.equal(coordinator.rooms.size, 0);
  }
  const first = await participant('malformed', 'First');
  const second = await participant('malformed', 'Second');
  const link = second.welcome.links[first.welcome.id];
  for (const payload of [
    { description: null }, { description: [] }, { description: { type: 'rollback', sdp: '' } },
    { description: { type: 'offer', sdp: {} } }, { candidate: [] },
    { candidate: { candidate: '😀'.repeat(600) } }, { candidate: { candidate: '', sdpMid: {} } },
    { candidate: { candidate: '', sdpMLineIndex: 0.1 } }, { candidate: { candidate: '', sdpMLineIndex: -1 } },
    { candidate: { candidate: '', usernameFragment: [] } }, { candidate: { candidate: '', media: 'forbidden' } },
    { description: { type: 'offer', sdp: '' }, candidate: null },
  ]) {
    first.json({ type: 'signal', to: second.welcome.id, link, ...payload });
    assert.equal((await first.next(message => message.type === 'error')).code, 'invalid_signal');
  }
  assert.equal(coordinator.rooms.get('malformed').members.size, 2);
  first.json({ type: 'signal', to: second.welcome.id, link, candidate: null });
  assert.equal((await second.next(message => message.type === 'signal')).candidate, null);
});

test('oversized and invalid UTF-8 frames are closed without taking down the head', { skip: Boolean(globalThis.Bun) }, async t => {
  const { url, connect } = await fixture(t);
  const large = await connect();
  const largeClosed = once(large, 'close');
  large.send('x'.repeat(64 * 1024 + 1));
  assert.equal((await largeClosed)[0], 1009);
  const invalid = await connect();
  const invalidClosed = once(invalid, 'close');
  invalid.send(Buffer.from([0xc3, 0x28]), { binary: false });
  assert.equal((await invalidClosed)[0], 1007);
  assert.equal((await fetch(url + '/health')).status, 200);
});

test('room limits, join timeouts and repeated leave/rejoin release all capacity', async t => {
  const { coordinator, connect, participant } = await fixture(t, { maxRooms: 1, joinTimeoutMs: 70 });
  const idle = await connect();
  assert.equal((await once(idle, 'close'))[0], 1008);
  const member = await participant('one-room', 'One');
  const extra = await connect();
  extra.json({ type: 'join', protocol: 2, room: 'another-room', name: 'Extra' });
  assert.equal((await extra.next(message => message.type === 'error')).code, 'server_full');
  for (let i = 0; i < 12; i++) {
    const previous = member.welcome.id;
    member.json({ type: 'leave' });
    await member.next(message => message.type === 'left');
    assert.equal(coordinator.rooms.size, 0);
    member.json({ type: 'join', protocol: 2, room: 'one-room', name: 'One' });
    member.welcome = await member.next(message => message.type === 'welcome');
    assert.notEqual(member.welcome.id, previous);
    assert.deepEqual(member.welcome.peers.map(peer => peer.id), [member.welcome.id]);
  }
  member.json({ type: 'leave' });
  await member.next(message => message.type === 'left');
  assert.equal((await once(member, 'close'))[0], 1008, 'leave rearms the unjoined timeout');
  assert.equal(coordinator.rooms.size, 0);
});

test('ten peers retain symmetric connected assignments during burst repairs and participant churn', async t => {
  const { coordinator, participant } = await fixture(t, { repairCooldownMs: 60_000 });
  let clients = [];
  for (let i = 0; i < 10; i++) clients.push(await participant('churn', `Person ${i}`));
  const room = coordinator.rooms.get('churn');
  const ids = [...room.members.keys()].sort();
  const protectedRing = new Set(ids.map((id, i) => edgeKey(id, ids[(i + 1) % ids.length])));
  let previousEpoch = 0;
  let previousTokens = new Map(room.links);
  const verifySnapshot = async () => {
    const epoch = room.epoch;
    assert.ok(epoch > previousEpoch);
    previousEpoch = epoch;
    const messages = await Promise.all(clients.map(client => client.welcome.epoch === epoch ? client.welcome : client.next(message => message.type === 'topology' && message.epoch === epoch)));
    const adjacency = new Map(messages.map((message, i) => [clients[i].welcome.id, new Set(message.neighbors)]));
    const seen = new Set(), queue = [clients[0].welcome.id];
    for (const id of queue) { if (seen.has(id)) continue; seen.add(id); queue.push(...adjacency.get(id)); }
    assert.equal(seen.size, 10);
    for (let i = 0; i < messages.length; i++) {
      const message = messages[i], id = clients[i].welcome.id;
      assert.equal(message.peers.length, 10);
      assert.ok(message.neighbors.length <= 4);
      assert.deepEqual(new Set(Object.keys(message.links)), adjacency.get(id));
      for (const peer of message.neighbors) {
        assert.ok(adjacency.get(peer).has(id));
        const edge = edgeKey(id, peer);
        assert.ok(!room.failedEdges.has(edge));
        assert.equal(message.links[peer], room.links.get(edge));
        if (previousTokens.has(edge)) assert.equal(room.links.get(edge), previousTokens.get(edge));
      }
    }
    previousTokens = new Map(room.links);
  };
  await verifySnapshot();
  for (let wave = 0; wave < 3; wave++) {
    const repairs = [...room.links.keys()].filter(edge => !protectedRing.has(edge));
    if (!repairs.length) break;
    const oldEpoch = room.epoch;
    for (const edge of repairs) {
      const [a, b] = JSON.parse(edge);
      clients.find(client => client.welcome.id === a).json({ type: 'repair', peer: b });
      clients.find(client => client.welcome.id === b).json({ type: 'repair', peer: a });
    }
    for (let i = 0; i < 20 && room.epoch === oldEpoch; i++) await new Promise(resolve => setTimeout(resolve, 5));
    await new Promise(resolve => setTimeout(resolve, 10));
    await verifySnapshot();
  }
  for (let wave = 0; wave < 8; wave++) {
    const outgoing = clients.shift();
    const left = once(outgoing, 'close');
    outgoing.close();
    await left;
    for (let i = 0; i < 20 && room.members.size !== 9; i++) await new Promise(resolve => setTimeout(resolve, 5));
    clients.push(await participant('churn', `Replacement ${wave}`));
    previousTokens = new Map(); // New insertion may remove then recreate an edge in two epochs.
    await verifySnapshot();
    assert.ok(!room.members.has(outgoing.welcome.id));
    for (const edge of room.failedEdges) assert.ok(!JSON.parse(edge).includes(outgoing.welcome.id));
  }
});

test('old app protocols are rejected with an explicit reload instruction before admission', async t => {
  const { coordinator, connect, url } = await fixture(t);
  assert.equal((await (await fetch(url + '/api/config')).json()).protocolVersion, 2);
  for (const protocol of [undefined, 1, '2', 3]) {
    const client = await connect();
    const closed = once(client, 'close');
    client.json({ type: 'join', protocol, room: 'old-version', name: 'Old app' });
    const error = await client.next(message => message.type === 'error');
    assert.equal(error.code, 'reload_app');
    assert.match(error.message, /Reload/);
    assert.equal((await closed)[0], 1008);
    assert.equal(coordinator.rooms.size, 0);
  }
});
