import test from 'node:test';
import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { createStunServer } from '../server/stun.mjs';

const COOKIE = 0x2112a442;
function checksum(bytes) {
  let value = 0xffffffff;
  for (const byte of bytes) {
    value ^= byte;
    for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  }
  return ((value ^ 0xffffffff) ^ 0x5354554e) >>> 0;
}
function attr(type, value = Buffer.alloc(0)) {
  const bytes = Buffer.alloc(4 + Math.ceil(value.length / 4) * 4);
  bytes.writeUInt16BE(type); bytes.writeUInt16BE(value.length, 2); value.copy(bytes, 4);
  return bytes;
}
function request(attributes = [], withFingerprint = false) {
  const body = Buffer.concat([...attributes, ...(withFingerprint ? [attr(0x8028, Buffer.alloc(4))] : [])]);
  const bytes = Buffer.alloc(20 + body.length);
  bytes.writeUInt16BE(1); bytes.writeUInt16BE(body.length, 2); bytes.writeUInt32BE(COOKIE, 4);
  randomBytes(12).copy(bytes, 8); body.copy(bytes, 20);
  if (withFingerprint) bytes.writeUInt32BE(checksum(bytes.subarray(0, bytes.length - 8)), bytes.length - 4);
  return bytes;
}
function attributes(packet) {
  const result = new Map();
  for (let at = 20; at < packet.length;) {
    const length = packet.readUInt16BE(at + 2);
    result.set(packet.readUInt16BE(at), packet.subarray(at + 4, at + 4 + length));
    at += 4 + Math.ceil(length / 4) * 4;
  }
  return result;
}
function validResponse(response, original, type = 0x0101) {
  assert.equal(response.readUInt16BE(0), type);
  assert.equal(response.readUInt16BE(2), response.length - 20);
  assert.equal(response.readUInt32BE(4), COOKIE);
  assert.deepEqual(response.subarray(8, 20), original.subarray(8, 20));
  assert.equal(response.readUInt16BE(response.length - 8), 0x8028);
  assert.equal(response.readUInt16BE(response.length - 6), 4);
  assert.equal(response.readUInt32BE(response.length - 4), checksum(response.subarray(0, response.length - 8)));
}
async function fixture(t, options = {}) {
  const server = createStunServer({ host: '127.0.0.1', port: 0, ...options });
  await server.start();
  const clients = [];
  t.after(async () => { await Promise.all(clients.map(client => new Promise(resolve => client.close(resolve)))); await server.stop(); });
  async function client(host = '127.0.0.1') {
    const socket = createSocket('udp4');
    socket.bind(0, host); await once(socket, 'listening'); clients.push(socket);
    return socket;
  }
  async function exchange(socket, packet, timeout = 250) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { socket.off('message', onMessage); resolve(null); }, timeout);
      const onMessage = data => { clearTimeout(timer); socket.off('message', onMessage); resolve(data); };
      socket.on('message', onMessage);
      socket.send(packet, server.address().port, '127.0.0.1', error => { if (error) { clearTimeout(timer); socket.off('message', onMessage); reject(error); } });
    });
  }
  return { server, client, exchange };
}

test('UDP Binding uses actual source endpoint, preserves transactions, and supports optional FINGERPRINT', async t => {
  const { server, client, exchange } = await fixture(t);
  const socket = await client();
  for (const withFingerprint of [false, true]) {
    const packet = request([], withFingerprint);
    const reply = await exchange(socket, packet);
    assert.ok(reply); validResponse(reply, packet);
    assert.equal(reply.length, 40);
    const mapped = attributes(reply).get(0x0020);
    assert.equal(mapped[1], 1);
    assert.equal(mapped.readUInt16BE(2) ^ 0x2112, socket.address().port);
    const ip = (mapped.readUInt32BE(4) ^ COOKIE) >>> 0;
    assert.deepEqual([ip >>> 24, (ip >>> 16) & 255, (ip >>> 8) & 255, ip & 255], [127, 0, 0, 1]);
    assert.deepEqual(await exchange(socket, packet), reply, 'retransmission is idempotent without transaction state');
  }
  assert.equal(server.stats().trackedClients, 1);
  assert.equal(server.stats().responsesSent, 4);
});

test('malformed, oversized, nonbinding, media, and incorrect fingerprints receive no reply', async t => {
  const { server, client, exchange } = await fixture(t);
  const socket = await client();
  const wrongCookie = request(); wrongCookie.writeUInt32BE(0, 4);
  const wrongType = request(); wrongType.writeUInt16BE(0x0011);
  const responseType = request(); responseType.writeUInt16BE(0x0101);
  const wrongLength = request(); wrongLength.writeUInt16BE(4, 2);
  const unaligned = Buffer.concat([request(), Buffer.from([0])]); unaligned.writeUInt16BE(1, 2);
  const truncatedAttribute = request([attr(0x8022)]); truncatedAttribute.writeUInt16BE(20, 22);
  const wrongFingerprint = request([], true); wrongFingerprint[wrongFingerprint.length - 1] ^= 1;
  const fingerprintNotLast = request([attr(0x8028, Buffer.alloc(4)), attr(0x8022)]);
  const oversize = request([attr(0x8022, Buffer.alloc(1180))]);
  const media = Buffer.from('camera frame data');
  const packets = [Buffer.alloc(0), Buffer.alloc(19), wrongCookie, wrongType, responseType, wrongLength, unaligned, truncatedAttribute, wrongFingerprint, fingerprintNotLast, oversize, media];
  // Send the whole bad-input batch, then wait once for any forbidden response.
  const replies = [];
  socket.on('message', data => replies.push(data));
  for (const packet of packets) await new Promise((resolve, reject) => socket.send(packet, server.address().port, '127.0.0.1', error => error ? reject(error) : resolve()));
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(replies.length, 0);
  assert.equal(server.stats().invalidPackets, packets.length);
  assert.equal(server.stats().trackedClients, 0, 'invalid packets allocate no IP state');
  socket.removeAllListeners('message');
  assert.ok(await exchange(socket, request()));
});

test('unknown required attributes return 420 and only their sorted types; optional values are not reflected', async t => {
  const { client, exchange } = await fixture(t);
  const socket = await client();
  const packet = request([attr(0x7777, Buffer.from('private payload')), attr(0x1111), attr(0x7777), attr(0xabcd, Buffer.from('ignored optional'))], true);
  const reply = await exchange(socket, packet);
  validResponse(reply, packet, 0x0111);
  const values = attributes(reply);
  assert.equal(values.get(0x0009)[2] * 100 + values.get(0x0009)[3], 420);
  assert.deepEqual(values.get(0x000a), Buffer.from([0x11, 0x11, 0x77, 0x77]));
  assert.ok(!reply.includes(Buffer.from('private payload')));
  assert.ok(!reply.includes(Buffer.from('ignored optional')));
  const optional = request([attr(0xabcd, Buffer.alloc(1176, 0x73))]);
  assert.equal(optional.length, 1200);
  assert.equal((await exchange(socket, optional)).length, 40, 'a large optional value produces a fixed small reply');
  const many = request(Array.from({ length: 295 }, (_, index) => attr(0x1000 + index)));
  assert.equal(many.length, 1200);
  const error = await exchange(socket, many);
  assert.ok(error.length < many.length);
  assert.equal(attributes(error).get(0x000a).length, 590);
});

test('credential-bearing requests cannot receive an unauthenticated success or echoed secrets', async t => {
  const { client, exchange } = await fixture(t);
  const socket = await client();
  for (const type of [0x0006, 0x0008, 0x0014, 0x0015, 0x001c, 0x001d, 0x001e, 0x8002]) {
    const packet = request([attr(type, Buffer.from('credential should not be reflected'))]);
    const reply = await exchange(socket, packet);
    validResponse(reply, packet, 0x0111);
    const values = attributes(reply);
    assert.equal(values.get(0x0009)[2] * 100 + values.get(0x0009)[3], 400);
    assert.equal(values.has(0x0020), false);
    assert.equal(values.has(0x0008), false);
    assert.equal(values.has(0x001c), false);
    assert.ok(!reply.includes(Buffer.from('credential')));
  }
});

test('per-IP and global token buckets bound replies and refill', async t => {
  const { server, client, exchange } = await fixture(t, { perIpBurst: 2, perIpRate: 10, globalBurst: 100 });
  const socket = await client();
  assert.ok(await exchange(socket, request())); assert.ok(await exchange(socket, request()));
  assert.equal(await exchange(socket, request(), 30), null);
  await new Promise(resolve => setTimeout(resolve, 90));
  assert.ok(await exchange(socket, request()));
  assert.equal(server.stats().rateLimited, 1);

  const second = await fixture(t, { globalBurst: 1, globalRate: 0.01 });
  const other = await second.client();
  assert.ok(await second.exchange(other, request()));
  assert.equal(await second.exchange(other, request(), 30), null);
  assert.equal(second.server.stats().responsesSent, 1);
  assert.equal(second.server.stats().rateLimited, 1);
});

test('IP tracking is bounded, expires inactive clients, and is cleared on stop', async t => {
  const anotherAddress = Object.values(networkInterfaces()).flat().find(address => address?.family === 'IPv4' && !address.internal)?.address;
  if (!anotherAddress) { t.skip('This machine has no second IPv4 interface address'); return; }
  const { server, client, exchange } = await fixture(t, { maxClients: 1, clientTtlMs: 60 });
  const first = await client('127.0.0.1');
  const second = await client(anotherAddress);
  assert.ok(await exchange(first, request()));
  assert.equal(await exchange(second, request(), 20), null);
  assert.equal(server.stats().trackedClients, 1);
  assert.equal(server.stats().capacityDropped, 1);
  await new Promise(resolve => setTimeout(resolve, 65));
  assert.ok(await exchange(second, request()));
  assert.equal(server.stats().trackedClients, 1);
  await server.stop();
  assert.equal(server.stats().trackedClients, 0);
  assert.equal(server.stats().pendingSends, 0);
});

test('start/stop serialize, stop releases the port, restart works, and failed binds can retry', async t => {
  const server = createStunServer({ host: '127.0.0.1', port: 0 });
  t.after(() => server.stop());
  const starts = await Promise.all([server.start(), server.start()]);
  assert.equal(starts[0].port, starts[1].port);
  const busy = createStunServer({ host: '127.0.0.1', port: starts[0].port });
  t.after(() => busy.stop());
  await assert.rejects(busy.start(), { code: 'EADDRINUSE' });
  assert.equal(busy.address(), null);
  await Promise.all([server.stop(), server.stop(), server.start(), server.stop()]);
  assert.equal(server.address(), null);
  assert.equal(server.stats().running, false);
  await busy.start();
  assert.equal(busy.address().port, starts[0].port);
  await busy.stop();
  await server.start();
  assert.ok(server.address().port);
});

test('invalid listener and limiter options fail before opening a socket', () => {
  for (const options of [{ port: -1 }, { port: 65536 }, { host: '' }, { perIpRate: 0 }, { globalBurst: 1.5 }, { maxClients: Infinity }, { maxPendingSends: 0 }, { clientTtlMs: NaN }]) assert.throws(() => createStunServer(options), TypeError);
});
