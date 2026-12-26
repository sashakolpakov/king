import test from 'node:test';
import assert from 'node:assert/strict';
import { peerIceServers, isRelayCandidate, peerDescription } from '../shared/ice.js';
import { createHost } from '../server/host.mjs';
import { createCoordinator } from '../server/coordinator.mjs';
import { createPhpHead } from '../server/php/adapter.mjs';
import { MeshClient } from '../src/mesh.js';

const hostCandidate = { candidate: 'candidate:1 1 udp 100 192.0.2.1 12345 typ host' };
const relayCandidate = { candidate: 'candidate:2 1 udp 10 192.0.2.2 23456 typ relay raddr 192.0.2.3 rport 34567' };

test('peer-only hosts reject TURN, including mixed STUN/TURN entries, before starting any runtime', async () => {
  for (const server of [
    { urls: 'turn:relay.example:3478', username: 'secret', credential: 'password' },
    { urls: ['stun:discovery.example:3478', 'turns:relay.example:443?transport=tcp'] },
    { urls: 'TURN:relay.example:3478' },
  ]) {
    const options = { iceServers: [server] };
    assert.throws(() => createCoordinator(options), /peer-only/);
    assert.throws(() => createPhpHead(options), /peer-only/);
    await assert.rejects(createHost(options), /peer-only/);
  }
  for (const invalid of [null, {}, [null], [{ urls: [] }], [{ urls: 'https://discovery.example' }]]) {
    assert.throws(() => peerIceServers(invalid), TypeError);
  }
  const input = [{ urls: ['stun:discovery.example:3478', 'stuns:[2001:db8::1]:5349'], credential: 'unused' }];
  const selected = peerIceServers(input);
  assert.deepEqual(selected, [{ urls: input[0].urls }]);
  input[0].urls.push('turn:relay.example');
  assert.equal(selected[0].urls.length, 2, 'accepted discovery configuration owns its URL list');
  const iceServers = [], head = createPhpHead({ iceServers });
  iceServers.push({ urls: 'turn:relay.example' });
  await assert.rejects(head.start(), /peer-only/, 'runtime startup rechecks discovery entries added after construction');
  await head.stop();
});

test('a browser rejects relay configuration before requesting room admission', async t => {
  const mesh = new MeshClient(), requests = [];
  mesh.url = 'ws://localhost/ws'; mesh.room = 'peer-test'; mesh.name = 'Tester'; mesh.wantConnected = true;
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(url.pathname);
    return { ok: true, json: async () => ({ protocol: 'kingrt-php-iibin', protectedMediaRequired: true,
      iceServers: [{ urls: 'turn:relay.example' }] }) };
  });
  await assert.rejects(mesh.bootstrapSession(mesh.session), /peer-only/);
  assert.deepEqual(requests, ['/api/config']);
  assert.equal(mesh.configAbort, null);
});

test('trickle and embedded relay candidates cannot become peer routes or leak into diagnostics', async () => {
  assert.equal(isRelayCandidate(relayCandidate), true);
  assert.equal(isRelayCandidate({ ...relayCandidate, type: 'host' }), true, 'candidate text also determines relay use');
  assert.equal(isRelayCandidate(hostCandidate), false);
  const description = { type: 'answer', sdp: ['v=0', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    `a=${hostCandidate.candidate}`, `a=${relayCandidate.candidate}`, 'a=ice-ufrag:private', 'a=sctp-port:5000', ''].join('\r\n') };
  const expected = { ...description, sdp: description.sdp.replace(`a=${relayCandidate.candidate}\r\n`, '') };
  assert.deepEqual(peerDescription(description), expected);
  const mesh = new MeshClient(), applied = [], descriptions = [];
  mesh.id = '1'; mesh.neighbors.add('2'); mesh.linkGenerations.set('2', 'generation');
  const record = { id: '2', link: 'generation', candidates: [], closed: false,
    ice: { received: 0, applied: 0, rejected: 0, remoteTypes: {} }, pc: {
      async addIceCandidate(candidate) { applied.push(candidate); },
      async setRemoteDescription(value) { this.remoteDescription = value; descriptions.push(value); },
    } };
  mesh.links.set('2', record);
  await mesh.receiveSignal({ from: '2', link: 'generation', candidate: relayCandidate });
  assert.equal(record.candidates.length, 0, 'relay candidates cannot wait in the pre-description queue');
  await mesh.applyCandidate(record, relayCandidate);
  assert.equal(mesh.sendSignal({ type: 'signal', candidate: relayCandidate }), false);
  assert.equal(record.ice.rejected, 2);
  assert.equal(applied.length, 0);
  await mesh.receiveSignal({ from: '2', link: 'generation', description });
  assert.deepEqual(descriptions, [expected]);
  await mesh.applyCandidate(record, hostCandidate);
  assert.deepEqual(applied, [hostCandidate]);
  assert.doesNotMatch(JSON.stringify(mesh.diagnosticHistory), /192\.0\.2\.|12345|23456|34567|private/);
});

test('stalled assigned links request repair while working peer paths stay open', t => {
  const mesh = new MeshClient(), sent = [], now = 100_000;
  t.mock.method(Date, 'now', () => now);
  mesh.id = '1'; mesh.wantConnected = true; mesh.lastConnectionCheck = now;
  for (const id of ['2', '3']) { mesh.neighbors.add(id); mesh.peers.set(id, { id }); }
  mesh.links.set('2', { created: now - 30001, closed: false, channel: { readyState: 'connecting' } });
  const working = { created: now - 60000, closed: false, channel: { readyState: 'open' } };
  mesh.links.set('3', working);
  mesh.sendSignal = message => { sent.push(message); return true; };
  mesh.checkConnections(); mesh.checkConnections();
  assert.deepEqual(sent, [{ type: 'repair', peer: '2' }]);
  assert.equal(mesh.links.get('3'), working);
  assert.equal(mesh.connectivity, 'connected');
});

test('an isolated participant gets a bounded connectivity failure and can recover without rejoining', async () => {
  const mesh = new MeshClient();
  mesh.id = '1'; mesh.wantConnected = true;
  mesh.checkConnectivity(0); assert.equal(mesh.connectivity, 'waiting');
  mesh.peers.set('2', { id: '2' });
  mesh.checkConnectivity(0); assert.equal(mesh.connectivity, 'connecting');
  mesh.checkConnectivity(44999); assert.equal(mesh.connectivity, 'connecting');
  mesh.checkConnectivity(45000); assert.equal(mesh.connectivity, 'unreachable');
  mesh.links.set('2', { closed: false, channel: { readyState: 'open' } });
  mesh.checkConnectivity(46000); assert.equal(mesh.connectivity, 'connected');
  mesh.links.clear(); mesh.checkConnectivity(47000);
  mesh.checkConnectivity(47001); assert.equal(mesh.connectivity, 'connecting', 'a later disconnection gets its own recovery window');
  await mesh.leave();
  assert.equal(mesh.connectivity, 'idle'); assert.equal(mesh.noPeerSince, null);
});
