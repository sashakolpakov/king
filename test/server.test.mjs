import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect as connectTcp, createServer as createTcpServer } from 'node:net';
import { request as httpRequest } from 'node:http';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import selfsigned from 'selfsigned';
import WebSocket from 'ws';
import { createCoordinator } from '../server/coordinator.mjs';

async function fixture(t, options = {}) {
  const coordinator = createCoordinator({ port: 0, host: '127.0.0.1', socketRuntime: 'streams', requireKingExtension: false, repairCooldownMs: 60, ...options });
  await coordinator.start();
  t.after(() => coordinator.stop());
  const origin = `http://127.0.0.1:${coordinator.address().port}`;
  async function bootstrap(room = 'original-room', name = 'Tester') {
    const lookup = await (await fetch(`${origin}/api/calls/resolve/${room}`)).json();
    const call = lookup.result.call;
    const response = await fetch(`${origin}/api/call-access/${call.id}/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ guest_name: name }) });
    return { response, body: await response.json(), call };
  }
  async function connect(credentials) {
    const { session, user, call } = credentials.body.result;
    const query = new URLSearchParams({ room: call.room_id, call_id: call.id, session: session.id });
    const ws = new WebSocket(`${origin.replace('http:', 'ws:')}/ws?${query}`, { origin });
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
        waiter.timer = setTimeout(() => { waiters.delete(waiter); reject(new Error('Timed out waiting for proxied PHP message')); }, 2500);
        waiters.add(waiter);
      });
    };
    ws.json = value => ws.send(JSON.stringify(value));
    ws.user = user; ws.call = call;
    ws.on('error', () => {});
    t.after(() => { for (const waiter of waiters) clearTimeout(waiter.timer); ws.terminate(); });
    await once(ws, 'open');
    ws.welcome = await ws.next(message => message.type === 'system/welcome');
    return ws;
  }
  async function participant(room, name) {
    const credentials = await bootstrap(room, name);
    assert.equal(credentials.response.status, 200, JSON.stringify(credentials.body));
    return connect(credentials);
  }
  return { coordinator, origin, bootstrap, connect, participant };
}

function rejectedUpgrade(url, origin) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { origin });
    ws.on('unexpected-response', (request, response) => { response.resume(); resolve(response.statusCode); });
    ws.on('open', () => { ws.terminate(); reject(new Error('Rejected upgrade unexpectedly succeeded')); });
    ws.on('error', () => {});
  });
}

test('TLS/static host serves bounded browser and WASM assets with the original PHP control plane', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kingrt-proxy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await Promise.all(['public', 'src', 'shared', 'codecs'].map(directory => mkdir(join(root, directory))));
  await mkdir(join(root, 'codecs/audio'));
  await mkdir(join(root, 'codecs/iibin'));
  const wasm = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]);
  await Promise.all([
    writeFile(join(root, 'public/index.html'), '<!doctype html><title>KingRT</title>'),
    writeFile(join(root, 'src/app.mjs'), 'export const ready = true;'),
    writeFile(join(root, 'shared/example.mjs'), 'export const shared = true;'),
    writeFile(join(root, 'codecs/wlvc.js'), 'export const WLVC = true;'),
    writeFile(join(root, 'codecs/wlvc.wasm'), wasm),
    writeFile(join(root, 'codecs/audio/king-audio.wasm'), wasm),
    writeFile(join(root, 'codecs/iibin/iibin.wasm'), wasm),
    writeFile(join(root, 'codecs/iibin/private.c'), 'private'),
    writeFile(join(root, 'codecs/audio/private.c'), 'private'),
    writeFile(join(root, 'codecs/private.txt'), 'private'),
    writeFile(join(root, 'secret.env'), 'private'),
    writeFile(join(root, 'public/.hidden'), 'private'),
  ]);
  const { origin } = await fixture(t, { staticRoot: root });
  const index = await fetch(origin);
  assert.match(await index.text(), /KingRT/);
  assert.match(index.headers.get('content-security-policy'), /script-src 'self' 'wasm-unsafe-eval'/);
  assert.match(index.headers.get('content-security-policy'), /worker-src 'self'/);
  assert.equal(index.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(index.headers.get('referrer-policy'), 'no-referrer');
  for (const asset of ['/codecs/wlvc.wasm', '/codecs/audio/king-audio.wasm', '/codecs/iibin/iibin.wasm']) {
    const binary = await fetch(origin + asset);
    assert.equal(binary.headers.get('content-type'), 'application/wasm');
    assert.deepEqual(Buffer.from(await binary.arrayBuffer()), wasm);
  }
  for (const path of ['/src/app.mjs', '/shared/example.mjs', '/codecs/wlvc.js']) assert.match((await fetch(origin + path)).headers.get('content-type'), /javascript/);
  for (const path of ['/secret.env', '/.hidden', '/codecs/private.txt', '/codecs/audio/private.c', '/codecs/iibin/private.c', '/server/php/head.php', '/src/%2e%2e%2fsecret.env', '/codecs/%2e%2e/secret.env']) assert.equal((await fetch(origin + path)).status, 404, path);
  assert.equal((await fetch(origin, { method: 'POST' })).status, 405);
  const health = await (await fetch(`${origin}/health`)).json();
  assert.equal(health.runtime, 'php');
  assert.equal(health.mediaRelay, false); assert.equal(health.chatRelay, false);
  const config = await (await fetch(`${origin}/api/config`)).json();
  assert.equal(config.signalingPath, '/ws');
  assert.equal(config.protectedMediaRequired, true);
  assert.equal(config.codecs.video, 'wlvc_wasm');
  assert.equal(config.maxPeers, 10);
});

test('ten real WebSockets through Node receive symmetric PHP topology and reject the eleventh', async t => {
  const { participant, bootstrap } = await fixture(t);
  const clients = [];
  for (let index = 0; index < 10; index++) clients.push(await participant('capacity', `Peer ${index}`));
  const messages = await Promise.all(clients.map(client => client.next(message => message.type === 'call/gossip-topology' && message.payload.topology_epoch === 10)));
  const graph = new Map(messages.map(message => [message.payload.peer_id, message.payload.neighbors]));
  for (const [id, neighbors] of graph) {
    assert.equal(neighbors.length, 3);
    for (const neighbor of neighbors) {
      assert.equal(neighbor.codec, 'iibin');
      assert.ok(graph.get(neighbor.peer_id).some(other => other.peer_id === id && other.link_generation === neighbor.link_generation));
    }
  }
  const seen = new Set(), queue = [String(clients[0].user.id)];
  for (const id of queue) { if (seen.has(id)) continue; seen.add(id); queue.push(...graph.get(id).map(other => other.peer_id)); }
  assert.equal(seen.size, 10);
  assert.equal((await bootstrap('capacity', 'Eleventh')).response.status, 409);
});

test('proxied SDP and ICE retain original envelopes and cannot cross room, neighbor or generation boundaries', async t => {
  const events = [];
  const { participant } = await fixture(t, { audit: { onEvent: event => events.push(event) } });
  const clients = [];
  for (let index = 0; index < 7; index++) clients.push(await participant('signals'));
  const sender = clients[0];
  const topology = await sender.next(message => message.type === 'call/gossip-topology' && message.payload.topology_epoch === 7);
  const assigned = topology.payload.neighbors[0], recipient = clients.find(client => String(client.user.id) === assigned.peer_id);
  const outsider = await participant('other-room');
  const payload = { kind: 'webrtc_offer', room_id: sender.call.room_id, runtime_path: 'gossipmesh', link_generation: assigned.link_generation, sdp: { type: 'offer', sdp: 'v=0\r\n' } };
  sender.json({ type: 'call/offer', target_user_id: recipient.user.id, payload });
  const offer = await recipient.next(message => message.type === 'call/offer');
  assert.deepEqual(offer.payload, payload);
  assert.equal(offer.sender.user_id, sender.user.id);
  assert.equal((await sender.next(message => message.type === 'call/ack')).sent_count, 1);
  sender.json({ type: 'call/ice', target_user_id: recipient.user.id, payload: { link_generation: assigned.link_generation, candidate: { candidate: 'candidate:fixture', sdpMid: '0', sdpMLineIndex: 0 } } });
  assert.equal((await recipient.next(message => message.type === 'call/ice')).payload.candidate.sdpMid, '0');
  const nonneighbor = clients.find(client => client !== sender && !topology.payload.neighbors.some(peer => peer.peer_id === String(client.user.id)));
  for (const target of [nonneighbor, outsider]) {
    sender.json({ type: 'call/offer', target_user_id: target.user.id, payload });
    assert.equal((await sender.next(message => message.type === 'system/error')).code, 'not_neighbor');
  }
  sender.json({ type: 'call/offer', target_user_id: recipient.user.id, payload: { ...payload, link_generation: 'stale' } });
  assert.equal((await sender.next(message => message.type === 'system/error')).code, 'stale_signal');
  for (const invalid of [{ ...payload, media: 'forbidden' }, { ...payload, sdp: { ...payload.sdp, bytes: [1] } }, { ...payload, reason: { secret: true } }]) {
    sender.json({ type: 'call/offer', target_user_id: recipient.user.id, payload: invalid });
    assert.equal((await sender.next(message => message.type === 'system/error')).code, 'invalid_signal');
  }
  assert.ok(events.some(event => event.event === 'signal_forwarded'));
  assert.ok(!JSON.stringify(events).includes('v=0'));
  assert.ok(!JSON.stringify(events).includes('candidate:fixture'));
});

test('original repair messages broadcast symmetric generations and cleanup capacity through the proxy', async t => {
  const { participant, origin } = await fixture(t);
  const first = await participant('repair'), second = await participant('repair');
  const before = await first.next(message => message.type === 'call/gossip-topology' && message.payload.neighbors.length === 1);
  const generation = before.payload.neighbors[0].link_generation;
  const repair = { type: 'gossip/topology-repair/request', lane: 'ops', payload: { kind: 'gossip_topology_repair_request', room_id: first.call.room_id, call_id: first.call.id, peer_id: String(first.user.id), lost_peer_id: String(second.user.id), reason: 'failed' } };
  first.json(repair);
  const removed = await first.next(message => message.type === 'call/gossip-topology' && message.payload.topology_epoch > before.payload.topology_epoch);
  assert.deepEqual(removed.payload.neighbors, []);
  second.json({ ...repair, payload: { ...repair.payload, peer_id: String(second.user.id), lost_peer_id: String(first.user.id) } });
  const retried = await first.next(message => message.type === 'call/gossip-topology' && message.payload.topology_epoch > removed.payload.topology_epoch);
  const reverse = await second.next(message => message.type === 'call/gossip-topology' && message.payload.topology_epoch === retried.payload.topology_epoch);
  assert.notEqual(retried.payload.neighbors[0].link_generation, generation);
  assert.equal(retried.payload.neighbors[0].link_generation, reverse.payload.neighbors[0].link_generation);
  first.json({ type: 'call/ice', target_user_id: second.user.id, payload: { link_generation: generation, candidate: null } });
  assert.equal((await first.next(message => message.type === 'system/error')).code, 'stale_signal');
  first.json({ type: 'room/leave' }); second.json({ type: 'room/leave' });
  await Promise.all([once(first, 'close'), once(second, 'close')]);
  const health = await (await fetch(`${origin}/health`)).json();
  assert.equal(health.participants, 0); assert.equal(health.rooms, 0);
});

test('proxy origin and authenticated session scope reject mismatches before WebSocket admission', async t => {
  const { bootstrap, origin } = await fixture(t);
  assert.equal((await fetch(`${origin}/api/calls/resolve/safe`, { headers: { Origin: 'http://attacker.invalid' } })).status, 403);
  const credentials = await bootstrap('safe');
  const query = new URLSearchParams({ room: 'safe', call_id: credentials.call.id, session: credentials.body.result.session.id });
  const url = `${origin.replace('http:', 'ws:')}/ws?${query}`;
  assert.equal(await rejectedUpgrade(url, 'http://attacker.invalid'), 403);
  const otherPort = new URL(origin);
  otherPort.port = String(Number(otherPort.port) === 65535 ? 65534 : Number(otherPort.port) + 1);
  assert.equal(await rejectedUpgrade(url, otherPort.origin), 403);
  assert.equal(await rejectedUpgrade(url.replace('room=safe', 'room=other'), origin), 403);
  assert.equal(await rejectedUpgrade(`${origin.replace('http:', 'ws:')}/signal`, origin), 404);
  assert.equal((await fetch(`${origin}/api/auth/session`)).status, 401);
  const authenticated = await fetch(`${origin}/api/auth/session`, { headers: { authorization: `Bearer ${credentials.body.result.session.id}`, 'x-forwarded-proto': 'https' } });
  assert.equal(authenticated.status, 200, 'the public listener overwrites a forged forwarding scheme');
});

test('malformed, oversized and media/chat/key messages cannot pass through the public head', async t => {
  const { participant, origin } = await fixture(t);
  const client = await participant();
  for (const frame of ['{', 'null', '[]', '{"type":4}']) {
    client.send(frame);
    assert.ok(['invalid_json', 'invalid_message'].includes((await client.next(message => message.type === 'system/error')).code));
  }
  for (const message of [{ type: 'sfu/frame', data: [1] }, { type: 'chat/send', text: 'secret' }, { type: 'media-security/sender-key', payload: 'secret' }, { type: 'media', bytes: [1] }]) {
    client.json(message);
    assert.equal((await client.next(event => event.type === 'system/error')).code, 'unsupported_message');
  }
  client.send(Buffer.from([1, 2]));
  assert.equal((await client.next(message => message.type === 'system/error')).code, 'media_not_supported');
  assert.equal((await once(client, 'close'))[0], 1003);
  const oversized = await participant();
  oversized.send('x'.repeat(65537));
  assert.equal((await once(oversized, 'close'))[0], 1009);
  const invalidUtf8 = await participant();
  invalidUtf8.send(Buffer.from([0xc3, 0x28]), { binary: false });
  assert.equal((await once(invalidUtf8, 'close'))[0], 1007);
  assert.equal((await (await fetch(`${origin}/health`)).json()).status, 'ok');
});

test('chunked control bodies are bounded and normalized before reaching PHP', async t => {
  const { bootstrap, origin } = await fixture(t);
  const credentials = await bootstrap('chunked');
  async function post(chunks) {
    return new Promise((resolve, reject) => {
      const request = httpRequest(`${origin}/api/call-access/${credentials.call.id}/session`, { method: 'POST', headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' } }, response => {
        let body = ''; response.on('data', bytes => body += bytes); response.on('end', () => resolve({ status: response.statusCode, body }));
      });
      request.on('error', reject);
      for (const chunk of chunks) request.write(chunk);
      request.end();
    });
  }
  assert.equal((await post(['{"guest_', 'name":"Chunked"}'])).status, 200);
  assert.equal((await post(['x'.repeat(4096), 'x'.repeat(4097)])).status, 413);
  const response = await fetch(`${origin}/api/call-access/${credentials.call.id}/session`, { method: 'POST', body: 'x'.repeat(8193) });
  assert.equal(response.status, 413);
});

test('PHP death returns bounded unavailable responses and shutdown closes pending HTTP and WS sockets', async t => {
  const { coordinator, origin, participant } = await fixture(t);
  const client = await participant();
  process.kill(coordinator.php.pid, 'SIGTERM');
  for (let attempt = 0; attempt < 100 && coordinator.php.address(); attempt++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(coordinator.php.address(), null);
  assert.equal((await fetch(`${origin}/health`)).status, 503);
  assert.equal(await rejectedUpgrade(`${origin.replace('http:', 'ws:')}/ws`, origin), 503);
  await coordinator.stop();
  await coordinator.start();
  const address = coordinator.address();
  const pending = connectTcp({ host: '127.0.0.1', port: address.port });
  pending.on('error', () => {}); await once(pending, 'connect');
  pending.write('POST /api/calls HTTP/1.1\r\nHost: localhost\r\nContent-Length: 100\r\n\r\nx');
  const closed = new Promise(resolve => pending.once('close', resolve));
  await coordinator.stop(); await closed;
  assert.equal(coordinator.address(), null);
  assert.equal(coordinator.php.address(), null);
  client.terminate();
});

test('concurrent start/stop and occupied public listeners roll back the PHP process', async t => {
  const coordinator = createCoordinator({ port: 0, host: '127.0.0.1' });
  t.after(() => coordinator.stop());
  await Promise.all([coordinator.start(), coordinator.stop(), coordinator.start()]);
  assert.ok(coordinator.address().port);
  const occupied = createTcpServer(); occupied.listen(0, '127.0.0.1'); await once(occupied, 'listening');
  const conflict = createCoordinator({ port: occupied.address().port, host: '127.0.0.1' });
  t.after(() => conflict.stop());
  await assert.rejects(conflict.start(), /EADDRINUSE/);
  assert.equal(conflict.php.address(), null);
  await new Promise(resolve => occupied.close(resolve));
  await conflict.start();
  assert.ok(conflict.address().port);
  const missing = createCoordinator({ port: 0, host: '127.0.0.1', phpBinary: '/nonexistent/kingrt-php' });
  await assert.rejects(missing.start(), /Could not start PHP/);
  await missing.stop(); assert.equal(missing.address(), null);
});

test('HTTPS proxy conveys the real public origin to scoped PHP sessions', async t => {
  const certificate = await selfsigned.generate([{ name: 'commonName', value: 'localhost' }], { keySize: 2048, algorithm: 'sha256' });
  const coordinator = createCoordinator({ port: 0, host: '127.0.0.1', https: { port: 0, key: certificate.private, cert: certificate.cert } });
  await coordinator.start(); t.after(() => coordinator.stop());
  const origin = `https://127.0.0.1:${coordinator.address('https').port}`;
  const { request: httpsRequest } = await import('node:https');
  async function request(path, body) {
    return new Promise((resolve, reject) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const outgoing = httpsRequest(origin + path, { rejectUnauthorized: false, method: bytes ? 'POST' : 'GET', headers: { Origin: origin, ...(bytes ? { 'content-type': 'application/json', 'content-length': bytes.length } : {}) } }, response => {
        let payload = ''; response.on('data', chunk => payload += chunk); response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(payload) }));
      });
      outgoing.on('error', reject); outgoing.end(bytes);
    });
  }
  const call = (await request('/api/calls/resolve/https-room')).body.result.call;
  const credentials = await request(`/api/call-access/${call.id}/session`, { guest_name: 'Secure' });
  assert.equal(credentials.status, 200);
  const query = new URLSearchParams({ room: call.room_id, call_id: call.id, session: credentials.body.result.session.id });
  const ws = new WebSocket(`${origin.replace('https:', 'wss:')}/ws?${query}`, { origin, rejectUnauthorized: false });
  t.after(() => ws.terminate());
  const welcome = new Promise(resolve => ws.on('message', bytes => { const value = JSON.parse(bytes.toString()); if (value.type === 'system/welcome') resolve(value); }));
  await once(ws, 'open');
  assert.equal((await welcome).auth.user.display_name, 'Secure');
});
