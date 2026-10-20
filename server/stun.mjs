import { createSocket } from 'node:dgram';
import { isIPv4 } from 'node:net';
import { performance } from 'node:perf_hooks';

const COOKIE = 0x2112a442;
const FINGERPRINT = 0x8028;
const MAX_PACKET_BYTES = 1200;
const AUTH_ATTRIBUTES = new Set([0x0006, 0x0008, 0x0014, 0x0015, 0x001c, 0x001d, 0x001e, 0x8002]);
// These base STUN response attributes are understood but have no effect in a
// Binding request. TURN/ICE extensions are deliberately not implemented here.
const KNOWN_ATTRIBUTES = new Set([0x0001, 0x0009, 0x000a, 0x0020, 0x8022, 0x8023, FINGERPRINT]);

const crcTable = Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  return value >>> 0;
});

function fingerprint(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
  return ((crc ^ 0xffffffff) ^ 0x5354554e) >>> 0;
}

function attribute(type, value) {
  const result = Buffer.alloc(4 + ((value.length + 3) & ~3));
  result.writeUInt16BE(type, 0);
  result.writeUInt16BE(value.length, 2);
  value.copy(result, 4);
  return result;
}

function response(request, attributes, error = false) {
  const length = 20 + attributes.reduce((total, value) => total + value.length, 0) + 8;
  const result = Buffer.alloc(length);
  result.writeUInt16BE(error ? 0x0111 : 0x0101, 0);
  result.writeUInt16BE(length - 20, 2);
  result.writeUInt32BE(COOKIE, 4);
  request.copy(result, 8, 8, 20);
  let offset = 20;
  for (const value of attributes) { value.copy(result, offset); offset += value.length; }
  result.writeUInt16BE(FINGERPRINT, offset);
  result.writeUInt16BE(4, offset + 2);
  result.writeUInt32BE(fingerprint(result.subarray(0, offset)), offset + 4);
  return result;
}

function errorResponse(request, code, reason, unknown = []) {
  const value = Buffer.alloc(4 + Buffer.byteLength(reason));
  value[2] = Math.floor(code / 100);
  value[3] = code % 100;
  value.write(reason, 4);
  const attributes = [attribute(0x0009, value)];
  if (unknown.length) {
    const values = Buffer.alloc(unknown.length * 2);
    unknown.forEach((type, index) => values.writeUInt16BE(type, index * 2));
    attributes.push(attribute(0x000a, values));
  }
  return response(request, attributes, true);
}

function parseRequest(packet) {
  if (packet.length < 20 || packet.length > MAX_PACKET_BYTES || packet.readUInt16BE(0) !== 0x0001 ||
      packet.readUInt32BE(4) !== COOKIE || packet.readUInt16BE(2) % 4 !== 0 || packet.readUInt16BE(2) !== packet.length - 20) return null;
  const unknown = new Set();
  let authentication = false;
  for (let offset = 20; offset < packet.length;) {
    if (offset + 4 > packet.length) return null;
    const type = packet.readUInt16BE(offset);
    const length = packet.readUInt16BE(offset + 2);
    const next = offset + 4 + ((length + 3) & ~3);
    if (next > packet.length) return null;
    if (type === FINGERPRINT) {
      if (length !== 4 || next !== packet.length || packet.readUInt32BE(offset + 4) !== fingerprint(packet.subarray(0, offset))) return null;
    } else if (AUTH_ATTRIBUTES.has(type)) authentication = true;
    else if (type < 0x8000 && !KNOWN_ATTRIBUTES.has(type)) unknown.add(type);
    offset = next;
  }
  return { unknown: [...unknown].sort((a, b) => a - b), authentication };
}

function take(bucket, rate, burst, now) {
  bucket.tokens = Math.min(burst, bucket.tokens + Math.max(0, now - bucket.at) * rate / 1000);
  bucket.at = now;
  if (bucket.tokens < 1) return false;
  bucket.tokens--;
  return true;
}

function boundedNumber(name, value, maximum, integer = false) {
  if (!Number.isFinite(value) || value <= 0 || value > maximum || (integer && !Number.isInteger(value))) throw new TypeError(`${name} is outside its supported range`);
  return value;
}

function closeSocket(socket) {
  return new Promise((resolve, reject) => {
    try { socket.close(resolve); }
    catch (error) { if (error.code === 'ERR_SOCKET_DGRAM_NOT_RUNNING') resolve(); else reject(error); }
  });
}

/**
 * Anonymous, IPv4, UDP Binding discovery using RFC 8489 wire messages. This is
 * intentionally not TURN, ICE connectivity checks, a media relay, or the RFC's
 * full standalone UDP+TCP server usage. No remote credentials are accepted.
 */
export function createStunServer({
  host = '0.0.0.0', port = 3478,
  perIpRate = 20, perIpBurst = 40, globalRate = 200, globalBurst = 400,
  maxClients = 256, clientTtlMs = 60_000, maxPendingSends = 64,
} = {}) {
  if (typeof host !== 'string' || !host.length || host.length > 253) throw new TypeError('STUN host must be a bind address');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new TypeError('STUN port must be between 0 and 65535');
  boundedNumber('perIpRate', perIpRate, 10_000);
  boundedNumber('perIpBurst', perIpBurst, 10_000, true);
  boundedNumber('globalRate', globalRate, 10_000);
  boundedNumber('globalBurst', globalBurst, 10_000, true);
  boundedNumber('maxClients', maxClients, 4096, true);
  boundedNumber('clientTtlMs', clientTtlMs, 3_600_000);
  boundedNumber('maxPendingSends', maxPendingSends, 1024, true);

  let current = null;
  let operations = Promise.resolve();
  const counters = { packetsReceived: 0, responsesSent: 0, invalidPackets: 0, rateLimited: 0, capacityDropped: 0, sendErrors: 0, socketErrors: 0 };
  const serialize = task => {
    const result = operations.then(task);
    operations = result.catch(() => {});
    return result;
  };
  const address = () => current?.listening ? current.socket.address() : null;

  async function start() {
    return serialize(async () => {
      if (current?.listening) return address();
      const now = performance.now();
      const run = { socket: createSocket('udp4'), listening: false, clients: new Map(), pending: 0, global: { tokens: globalBurst, at: now }, pruneAt: now };
      current = run;
      run.socket.on('error', () => { counters.socketErrors++; });
      run.socket.on('message', (packet, sender) => {
        if (current !== run || !run.listening) return;
        counters.packetsReceived++;
        const at = performance.now();
        if (!take(run.global, globalRate, globalBurst, at)) { counters.rateLimited++; return; }
        const parsed = parseRequest(packet);
        if (!parsed || !isIPv4(sender.address) || !sender.port) { counters.invalidPackets++; return; }
        if (at >= run.pruneAt) {
          for (const [ip, bucket] of run.clients) if (at - bucket.seen >= clientTtlMs) run.clients.delete(ip);
          run.pruneAt = at + Math.min(clientTtlMs, 1000);
        }
        let bucket = run.clients.get(sender.address);
        if (!bucket) {
          if (run.clients.size >= maxClients) { counters.capacityDropped++; return; }
          bucket = { tokens: perIpBurst, at, seen: at };
          run.clients.set(sender.address, bucket);
        }
        bucket.seen = at;
        if (!take(bucket, perIpRate, perIpBurst, at)) { counters.rateLimited++; return; }
        let reply;
        if (parsed.authentication) {
          // This anonymous usage cannot verify an integrity attribute. Reject
          // credential-bearing requests instead of claiming authenticated success.
          reply = errorResponse(packet, 400, 'Bad Request');
        } else if (parsed.unknown.length) reply = errorResponse(packet, 420, 'Unknown Attribute', parsed.unknown);
        else {
          const mapped = Buffer.alloc(8);
          mapped[1] = 1;
          mapped.writeUInt16BE(sender.port ^ (COOKIE >>> 16), 2);
          const ip = sender.address.split('.').reduce((value, octet) => ((value << 8) | Number(octet)) >>> 0, 0);
          mapped.writeUInt32BE((ip ^ COOKIE) >>> 0, 4);
          reply = response(packet, [attribute(0x0020, mapped)]);
        }
        // A tiny Binding request necessarily grows to include the mapped
        // endpoint. Large input is never reflected or amplified; no input
        // attribute values are echoed, and send queue memory is also bounded.
        if (reply.length > Math.max(96, packet.length) || run.pending >= maxPendingSends) { counters.capacityDropped++; return; }
        run.pending++;
        try {
          run.socket.send(reply, sender.port, sender.address, error => {
            run.pending--;
            if (error) counters.sendErrors++;
            else counters.responsesSent++;
          });
        } catch { run.pending--; counters.sendErrors++; }
      });
      try {
        await new Promise((resolve, reject) => {
          const onError = error => { run.socket.off('listening', onListening); reject(error); };
          const onListening = () => { run.socket.off('error', onError); resolve(); };
          run.socket.once('error', onError);
          run.socket.once('listening', onListening);
          try { run.socket.bind(port, host); }
          catch (error) { run.socket.off('error', onError); run.socket.off('listening', onListening); reject(error); }
        });
        run.listening = true;
        return address();
      } catch (error) {
        current = null;
        await closeSocket(run.socket);
        throw error;
      }
    });
  }

  async function stop() {
    return serialize(async () => {
      const run = current;
      current = null;
      if (!run) return;
      run.listening = false;
      run.clients.clear();
      await closeSocket(run.socket);
    });
  }

  return { start, stop, address, stats: () => ({ ...counters, running: Boolean(current?.listening), trackedClients: current?.clients.size ?? 0, pendingSends: current?.pending ?? 0 }) };
}
