import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { readFile } from 'node:fs/promises';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, X509Certificate } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { WebSocketServer, WebSocket } from 'ws';
import { buildTopology, edgeKey, isConnected } from '../shared/topology.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json', '.json': 'application/json' };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const only = (value, keys) => object(value) && Object.keys(value).every(key => keys.includes(key));
const audioRates = value => Array.isArray(value) && value.length <= 2 &&
  value.every(rate => rate === 16000 || rate === 48000) && new Set(value).size === value.length;
const validCapabilities = value => only(value, ['vp8', 'audio']) && typeof value.vp8 === 'boolean' &&
  only(value.audio, ['pcm', 'opus']) && value.audio.pcm === true &&
  only(value.audio.opus, ['encode', 'decode']) && audioRates(value.audio.opus.encode) && audioRates(value.audio.opus.decode);
const copyCapabilities = value => ({ vp8: value.vp8, audio: { pcm: true, opus: {
  encode: [16000, 48000].filter(rate => value.audio.opus.encode.includes(rate)),
  decode: [16000, 48000].filter(rate => value.audio.opus.decode.includes(rate)),
} } });
const DIAGNOSTIC_PLAYOUT_NUMBERS = ['completedAudio', 'concealedAudio', 'completedConcealedAudio', 'audioUnderruns', 'audioSkipped'];
const DIAGNOSTIC_NUMBERS = ['receivedAudio', 'receivedVideo', 'forwarded', 'sentBytes', 'receivedBytes', 'dropped', 'neighbors', 'channels', 'participants', 'decodedAudio', 'decodedVideo', 'audioPackets', 'videoFrames', 'playedAudio', 'audioLevel', 'epoch', 'reassemblyBytes', 'seenPackets', ...DIAGNOSTIC_PLAYOUT_NUMBERS];
const DIAGNOSTIC_RUNTIMES = ['core-v2', 'core-v3-opus'];
const finiteCounter = value => Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;

/** A signaling/topology head. Audio and video never travel through this server. */
export function createCoordinator(options = {}) {
  const { port = 8080, host = '0.0.0.0', maxPeers = 10, maxRooms = 100, maxConnections = 1200, iceServers = [], heartbeatMs = 15_000, joinTimeoutMs = 10_000, repairCooldownMs = 5_000, staticRoot = ROOT } = options;
  if (!Number.isInteger(maxPeers) || maxPeers < 2 || maxPeers > 10) throw new Error('maxPeers must be between 2 and 10');
  for (const [name, value] of Object.entries({ maxRooms, maxConnections, heartbeatMs, joinTimeoutMs, repairCooldownMs })) if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) throw new Error(`${name} must be a positive integer no greater than 2147483647`);
  for (const [name, value] of [['port', port], ['https.port', options.https?.port ?? 8443]]) if (!Number.isInteger(value) || value < 0 || value > 65535) throw new Error(`${name} must be a port between 0 and 65535`);
  const rooms = new Map();
  const clients = new Set();
  const sockets = new Set();
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, perMessageDeflate: false });
  let heartbeat;
  let started = false;
  let stopping = false;
  let lifecycle = Promise.resolve();
  let httpsServer = null;
  let fingerprint = options.certificateFingerprint;
  if (options.https && !fingerprint) fingerprint = new X509Certificate(options.publicCertificate ?? options.https.cert).fingerprint256;

  const audit = (callback, record) => {
    try { Promise.resolve(callback?.({ timestamp: new Date().toISOString(), ...record })).catch(() => {}); } catch {}
  };
  const auditEvent = (event, details = {}, member) => audit(options.audit?.onEvent, { event, ...(member ? { room: member.room.name, id: member.id, name: member.name } : {}), ...details });

  const send = (ws, message) => {
    if (ws.readyState !== WebSocket.OPEN) return false;
    if (ws.bufferedAmount > 256 * 1024) { ws.close(1013, 'Signaling connection is too slow'); return false; }
    ws.send(JSON.stringify(message));
    return true;
  };
  const fail = (ws, code, message, close = false) => {
    if (['invalid_signal', 'not_neighbor', 'stale_signal'].includes(code)) auditEvent('signal_rejected', { code }, ws.member);
    send(ws, { type: 'error', code, message });
    if (close) ws.close(1008, message.slice(0, 100));
  };
  const peers = room => [...room.members.values()].map(member => ({ id: member.id, name: member.name,
    ...(member.capabilities ? { capabilities: member.capabilities } : {}) }));
  const waitForJoin = ws => {
    clearTimeout(ws.joinTimer);
    ws.joinTimer = setTimeout(() => ws.close(1008, 'Join a room before sending signaling'), joinTimeoutMs).unref();
  };
  const neighborLinks = (room, id) => Object.fromEntries([...room.topology.get(id)].map(peer => [peer, room.links.get(edgeKey(id, peer))]));
  const rebuild = room => {
    room.topology = buildTopology(room.members.keys(), { failedEdges: room.failedEdges, maxDegree: 4,
      targetDegree: room.members.size >= 7 ? 3 : 4,
      preferredChordDistance: room.members.size >= 7 ? Math.floor(room.members.size / 2) : 2 });
    const edges = new Set([...room.topology].flatMap(([id, neighbors]) => [...neighbors].map(peer => edgeKey(id, peer))));
    for (const edge of room.links.keys()) if (!edges.has(edge)) room.links.delete(edge);
    for (const edge of edges) if (!room.links.has(edge)) room.links.set(edge, randomUUID());
    auditEvent('topology', { room: room.name, epoch: room.epoch, adjacency: Object.fromEntries([...room.topology].map(([id, neighbors]) => [id, [...neighbors]])), connected: isConnected(room.topology) });
  };
  const update = room => {
    room.epoch++;
    rebuild(room);
    const snapshot = peers(room);
    const connected = isConnected(room.topology);
    for (const member of room.members.values()) send(member.ws, { type: 'topology', peers: snapshot, neighbors: [...room.topology.get(member.id)], links: neighborLinks(room, member.id), epoch: room.epoch, connected });
  };
  const leave = ws => {
    const member = ws.member;
    if (!member) return;
    ws.member = null;
    const room = member.room;
    auditEvent('leave', {}, member);
    if (!stopping && ws.readyState === WebSocket.OPEN) waitForJoin(ws);
    room.members.delete(member.id);
    for (const edge of room.failedEdges) if (JSON.parse(edge).includes(member.id)) {
      room.failedEdges.delete(edge);
      clearTimeout(room.repairTimers.get(edge));
      room.repairTimers.delete(edge);
    }
    if (rooms.get(room.name) !== room) return;
    if (room.members.size) update(room);
    else rooms.delete(room.name);
  };
  const join = (ws, message) => {
    if (message.protocol !== 2) return fail(ws, 'reload_app', 'This app version is outdated. Reload this page before joining the call.', true);
    if (!only(message, ['type', 'protocol', 'room', 'name', 'capabilities']) || typeof message.room !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(message.room) || typeof message.name !== 'string' || message.name.trim().length < 1 || message.name.trim().length > 40 || /[\x00-\x1f\x7f]/.test(message.name)) return fail(ws, 'invalid_join', 'Use a room of 1–80 letters, numbers, hyphens or underscores and a name of 1–40 characters');
    if (Object.hasOwn(message, 'capabilities') && !validCapabilities(message.capabilities)) return fail(ws, 'invalid_capabilities', 'Invalid codec capability metadata');
    if (ws.member) return fail(ws, 'already_joined', 'Leave the current room before joining another');
    let room = rooms.get(message.room);
    if (room?.members.size >= maxPeers) return fail(ws, 'room_full', `This room already has ${maxPeers} people`);
    if (!room) {
      if (rooms.size >= maxRooms) return fail(ws, 'server_full', 'The coordinator has reached its room limit');
      room = { name: message.room, members: new Map(), topology: new Map(), links: new Map(), failedEdges: new Set(), repairTimers: new Map(), epoch: 0 };
      rooms.set(room.name, room);
    }
    clearTimeout(ws.joinTimer);
    const member = { id: randomUUID(), name: message.name.trim(), ws, room,
      ...(message.capabilities ? { capabilities: copyCapabilities(message.capabilities) } : {}) };
    ws.member = member;
    room.members.set(member.id, member);
    room.epoch++;
    auditEvent('join', {}, member);
    rebuild(room);
    send(ws, { type: 'welcome', protocol: 2, joinCapabilities: true, id: member.id, room: room.name, peers: peers(room), neighbors: [...room.topology.get(member.id)], links: neighborLinks(room, member.id), epoch: room.epoch, iceServers });
    for (const peer of room.members.values()) {
      if (peer.id !== member.id) send(peer.ws, { type: 'topology', peers: peers(room), neighbors: [...room.topology.get(peer.id)], links: neighborLinks(room, peer.id), epoch: room.epoch, connected: isConnected(room.topology) });
    }
  };
  const updateCapabilities = (ws, message) => {
    if (!only(message, ['type', 'capabilities']) || !validCapabilities(message.capabilities)) return fail(ws, 'invalid_capabilities', 'Invalid codec capability metadata');
    const capabilities = copyCapabilities(message.capabilities);
    const member = ws.member;
    if (JSON.stringify(member.capabilities) === JSON.stringify(capabilities)) return;
    member.capabilities = capabilities;
    // Codec support is admission metadata, independent of edge assignment.
    // Never rebuild topology or rotate link generations for a codec update.
    for (const peer of member.room.members.values()) send(peer.ws, { type: 'capabilities', id: member.id, capabilities });
    auditEvent('capabilities', {}, member);
  };
  const signal = (ws, message) => {
    auditEvent('signal_received', { from: ws.member.id, ...(ws.member.room.members.has(message.to) ? { to: message.to } : {}), kind: message.description?.type === 'offer' ? 'offer' : message.description?.type === 'answer' ? 'answer' : Object.hasOwn(message, 'candidate') ? 'candidate' : 'unknown' }, ws.member);
    if (!only(message, ['type', 'to', 'description', 'candidate', 'link']) || typeof message.to !== 'string' || (message.link !== undefined && (typeof message.link !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(message.link))) || (Object.hasOwn(message, 'description') === Object.hasOwn(message, 'candidate'))) return fail(ws, 'invalid_signal', 'A signal must contain a recipient and exactly one SDP description or ICE candidate');
    const member = ws.member;
    if (!member.room.topology.get(member.id)?.has(message.to)) return fail(ws, 'not_neighbor', 'Signaling is allowed only between assigned neighbors');
    if (typeof message.link !== 'string' || message.link !== member.room.links.get(edgeKey(member.id, message.to))) return fail(ws, 'stale_signal', 'This signaling generation is no longer assigned');
    const outgoing = { type: 'signal', from: member.id };
    if (message.link !== undefined) outgoing.link = message.link;
    if (Object.hasOwn(message, 'description')) {
      const value = message.description;
      if (!only(value, ['type', 'sdp']) || !['offer', 'answer'].includes(value.type) || typeof value.sdp !== 'string' || Buffer.byteLength(value.sdp) > 60 * 1024) return fail(ws, 'invalid_signal', 'Invalid SDP description');
      outgoing.description = { type: value.type, sdp: value.sdp };
    } else {
      const value = message.candidate;
      if (value !== null && (!only(value, ['candidate', 'sdpMid', 'sdpMLineIndex', 'usernameFragment']) || typeof value.candidate !== 'string' || Buffer.byteLength(value.candidate) > 2048 || (value.sdpMid !== undefined && value.sdpMid !== null && (typeof value.sdpMid !== 'string' || Buffer.byteLength(value.sdpMid) > 256)) || (value.sdpMLineIndex !== undefined && value.sdpMLineIndex !== null && (!Number.isInteger(value.sdpMLineIndex) || value.sdpMLineIndex < 0 || value.sdpMLineIndex > 255)) || (value.usernameFragment !== undefined && value.usernameFragment !== null && (typeof value.usernameFragment !== 'string' || Buffer.byteLength(value.usernameFragment) > 256)))) return fail(ws, 'invalid_signal', 'Invalid ICE candidate');
      outgoing.candidate = value;
    }
    const recipient = member.room.members.get(message.to);
    if (recipient && send(recipient.ws, outgoing)) auditEvent('signal_forwarded', { from: member.id, to: recipient.id, kind: outgoing.description?.type ?? 'candidate' }, member);
  };
  const diagnostic = (ws, message, bytes) => {
    if (!options.audit) return fail(ws, 'unsupported_message', 'Diagnostics are disabled');
    const sample = message.sample;
    if (bytes > 12 * 1024 || !only(message, ['type', 'sample']) || !only(sample, ['state', 'stats', 'links', 'local', 'runtime', 'runtimeVersion']) || !['idle', 'connecting', 'joined', 'reconnecting', 'error', 'disconnected', 'leaving', 'left'].includes(sample.state) || !only(sample.stats, [...DIAGNOSTIC_NUMBERS, 'audioState', 'videoCodec', 'audioSuspended']) || !Array.isArray(sample.links) || sample.links.length > 4 || (sample.runtime !== undefined && !DIAGNOSTIC_RUNTIMES.includes(sample.runtime)) || (sample.runtimeVersion !== undefined && !DIAGNOSTIC_RUNTIMES.includes(sample.runtimeVersion))) return fail(ws, 'invalid_diagnostic', 'Invalid diagnostic schema');
    if (sample.local !== undefined) {
      if (!only(sample.local, ['microphone', 'camera', 'captureMode', 'audioSampleRate', 'lastAudioCaptureAt', 'capabilitiesVp8', 'audioTracks', 'videoTracks', 'audioState'])) return fail(ws, 'invalid_diagnostic', 'Invalid local diagnostic fields');
      for (const [key, value] of Object.entries(sample.local)) {
        if (['microphone', 'camera', 'capabilitiesVp8'].includes(key) ? typeof value !== 'boolean' : key === 'captureMode' ? value !== null && !['worklet', 'script'].includes(value) : key === 'audioState' ? value !== null && !['closed', 'running', 'suspended', 'interrupted'].includes(value) : value !== null && !finiteCounter(value)) return fail(ws, 'invalid_diagnostic', 'Invalid local diagnostic value');
      }
    }
    for (const [key, value] of Object.entries(sample.stats)) {
      if (DIAGNOSTIC_NUMBERS.includes(key) ? !finiteCounter(value) : key === 'audioState' ? !['closed', 'running', 'suspended', 'interrupted'].includes(value) : key === 'videoCodec' ? !['jpeg', 'vp8'].includes(value) : typeof value !== 'boolean') return fail(ws, 'invalid_diagnostic', 'Invalid diagnostic statistics');
    }
    const member = ws.member;
    const ids = new Set();
    for (const link of sample.links) {
      if (!only(link, ['peer', 'connection', 'ice', 'channel', 'buffered', 'signalingState', 'iceGatheringState', 'localDescriptionType', 'remoteDescriptionType', 'signaling', 'gathering', 'localDescription', 'remoteDescription']) || !member.room.members.has(link.peer) || link.peer === member.id || ids.has(link.peer) || !['new', 'connecting', 'connected', 'disconnected', 'failed', 'closed'].includes(link.connection) || !['new', 'checking', 'connected', 'completed', 'failed', 'disconnected', 'closed'].includes(link.ice) || (link.channel !== null && !['connecting', 'open', 'closing', 'closed'].includes(link.channel)) || !finiteCounter(link.buffered)) return fail(ws, 'invalid_diagnostic', 'Invalid diagnostic link');
      for (const key of ['signalingState', 'signaling']) if (link[key] !== undefined && !['stable', 'have-local-offer', 'have-remote-offer', 'have-local-pranswer', 'have-remote-pranswer', 'closed'].includes(link[key])) return fail(ws, 'invalid_diagnostic', 'Invalid signaling diagnostic state');
      for (const key of ['iceGatheringState', 'gathering']) if (link[key] !== undefined && !['new', 'gathering', 'complete'].includes(link[key])) return fail(ws, 'invalid_diagnostic', 'Invalid ICE gathering diagnostic state');
      for (const key of ['localDescriptionType', 'remoteDescriptionType', 'localDescription', 'remoteDescription']) if (link[key] !== undefined && link[key] !== null && !['offer', 'answer', 'pranswer', 'rollback'].includes(link[key])) return fail(ws, 'invalid_diagnostic', 'Invalid description diagnostic type');
      ids.add(link.peer);
    }
    const now = performance.now();
    if (ws.lastDiagnostic !== undefined && now - ws.lastDiagnostic < 1000) return fail(ws, 'diagnostic_rate_limit', 'Send diagnostics no more than once per second');
    ws.lastDiagnostic = now;
    audit(options.audit.onSample, { room: member.room.name, id: member.id, name: member.name, sample: structuredClone(sample) });
  };

  wss.on('connection', ws => {
    ws.alive = true;
    ws.member = null;
    ws.windowStart = performance.now();
    ws.messageCount = 0;
    clients.add(ws);
    waitForJoin(ws);
    ws.on('pong', () => { ws.alive = true; });
    ws.on('error', () => {});
    ws.on('close', () => { clearTimeout(ws.joinTimer); leave(ws); clients.delete(ws); });
    ws.on('message', (data, binary) => {
      if (ws.readyState !== WebSocket.OPEN || stopping) return;
      if (binary) return fail(ws, 'media_not_supported', 'The coordinator accepts signaling JSON only', true);
      const now = performance.now();
      if (now - ws.windowStart >= 10_000) { ws.windowStart = now; ws.messageCount = 0; }
      if (++ws.messageCount > 300) return fail(ws, 'rate_limit', 'Too many signaling messages', true);
      let message;
      try { message = JSON.parse(data.toString()); } catch { return fail(ws, 'invalid_json', 'Expected a JSON signaling message'); }
      if (!object(message) || typeof message.type !== 'string') return fail(ws, 'invalid_message', 'Expected a signaling message object');
      if (message.type === 'join') return join(ws, message);
      if (!ws.member) return fail(ws, 'not_joined', 'Join a room first');
      if (message.type === 'capabilities') return updateCapabilities(ws, message);
      if (message.type === 'diagnostic') return diagnostic(ws, message, data.length);
      if (message.type === 'signal') return signal(ws, message);
      if (message.type === 'leave' && only(message, ['type'])) { leave(ws); send(ws, { type: 'left' }); return; }
      if (message.type === 'repair' && only(message, ['type', 'peer']) && typeof message.peer === 'string') {
        const member = ws.member;
        const edge = edgeKey(member.id, message.peer);
        // Both endpoints may report the same failure before receiving the new
        // assignment. A duplicate must not restart cooldown or surface an error.
        if (member.room.failedEdges.has(edge)) return;
        if (!member.room.topology.get(member.id)?.has(message.peer)) return fail(ws, 'not_neighbor', 'Repair reports must name an assigned neighbor');
        auditEvent('repair', { peer: message.peer, epoch: member.room.epoch }, member);
        member.room.failedEdges.add(edge);
        member.room.repairTimers.set(edge, setTimeout(() => {
          member.room.failedEdges.delete(edge);
          member.room.repairTimers.delete(edge);
          if (rooms.get(member.room.name) === member.room) update(member.room);
        }, repairCooldownMs).unref());
        update(member.room);
        return;
      }
      fail(ws, 'unsupported_message', 'Only join, leave, signal, repair and capability metadata messages are accepted');
    });
  });

  const json = (res, status, value) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(value)); };
  const handler = async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), display-capture=(self)');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'");
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { Allow: 'GET, HEAD' }); res.end(); return; }
    let pathname;
    try { pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname); } catch { json(res, 400, { error: 'Invalid URL' }); return; }
    if (pathname === '/health') { json(res, 200, { status: 'ok', rooms: rooms.size, participants: [...rooms.values()].reduce((n, room) => n + room.members.size, 0), mediaRelay: false }); return; }
    if (pathname === '/api/config') {
      const lanAddresses = options.lanAddresses ?? [...new Set(Object.values(networkInterfaces()).flat().filter(value => value && value.family === 'IPv4' && !value.internal).map(value => value.address))];
      json(res, 200, { protocolVersion: 2, joinCapabilities: true, iceServers, maxPeers, lanAddresses, httpsPort: httpsServer?.address()?.port ?? null, ...(fingerprint ? { certificateFingerprint: fingerprint } : {}), ...(options.audit ? { auditEnabled: true, auditRuntimeVersions: DIAGNOSTIC_RUNTIMES, auditFields: DIAGNOSTIC_PLAYOUT_NUMBERS } : {}) });
      return;
    }
    if (['/certificate.pem', '/certificate.cer'].includes(pathname) && options.https) {
      const der = pathname.endsWith('.cer');
      const certificate = options.publicCertificate ?? options.https.cert;
      res.writeHead(200, { 'Content-Type': der ? 'application/pkix-cert' : 'application/x-pem-file', 'Content-Disposition': `attachment; filename="kingrt-certificate.${der ? 'cer' : 'pem'}"`, 'Cache-Control': 'no-store' });
      res.end(der ? new X509Certificate(certificate).raw : certificate);
      return;
    }
    let base;
    let relative;
    if (pathname.startsWith('/src/')) { base = resolve(staticRoot, 'src'); relative = pathname.slice(5); }
    else if (pathname.startsWith('/shared/')) { base = resolve(staticRoot, 'shared'); relative = pathname.slice(8); }
    else { base = resolve(staticRoot, 'public'); relative = pathname === '/' ? 'index.html' : pathname.slice(1); }
    const path = resolve(base, relative);
    if (!path.startsWith(base + sep) || relative.split('/').some(part => part.startsWith('.')) || pathname.includes('\\') || pathname.includes('\0')) { json(res, 404, { error: 'Not found' }); return; }
    try {
      const data = await readFile(path);
      res.writeHead(200, { 'Content-Type': MIME[extname(path)] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(req.method === 'HEAD' ? undefined : data);
    } catch { json(res, 404, { error: 'Not found' }); }
  };
  const server = createHttpServer(handler);
  if (options.https) httpsServer = createHttpsServer({ key: options.https.key, cert: options.https.cert }, handler);
  const upgrade = (req, socket, head) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    if (stopping || req.url !== '/signal' || clients.size >= maxConnections) { socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n'); return; }
    if (req.headers.origin) {
      let valid = false;
      try {
        const origin = new URL(req.headers.origin);
        const requested = new URL(`http://${req.headers.host}`);
        valid = options.allowedOrigins ? options.allowedOrigins.includes(origin.origin) : ['http:', 'https:'].includes(origin.protocol) && origin.hostname === requested.hostname;
      } catch {}
      if (!valid) { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return; }
    }
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
  };
  server.on('upgrade', upgrade);
  httpsServer?.on('upgrade', upgrade);
  const trackSocket = socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  };
  server.on('connection', trackSocket);
  httpsServer?.on('connection', trackSocket);
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  if (httpsServer) { httpsServer.requestTimeout = 15_000; httpsServer.headersTimeout = 10_000; }
  const listen = (listener, listenPort, listenHost) => new Promise((resolvePromise, reject) => {
    const cleanup = () => { listener.off('error', onError); listener.off('listening', onListening); };
    const onError = error => { cleanup(); reject(error); };
    const onListening = () => { cleanup(); resolvePromise(); };
    listener.once('error', onError);
    listener.once('listening', onListening);
    try { listener.listen(listenPort, listenHost); } catch (error) { onError(error); }
  });
  const close = listener => !listener?.listening ? Promise.resolve() : new Promise(resolvePromise => {
    listener.close(resolvePromise);
    listener.closeAllConnections?.();
    // Socket destruction above is synchronous. Some Node-compatible runtimes
    // omit the close callback after upgrades even after releasing the listener.
    if (!listener.listening) queueMicrotask(resolvePromise);
  });
  const serialize = task => {
    const pending = lifecycle.then(task);
    lifecycle = pending.catch(() => {});
    return pending;
  };
  const shutdown = async () => {
    stopping = true;
    clearInterval(heartbeat);
    for (const room of rooms.values()) for (const timer of room.repairTimers.values()) clearTimeout(timer);
    rooms.clear();
    for (const ws of clients) {
      clearTimeout(ws.joinTimer);
      leave(ws);
      ws.terminate();
    }
    clients.clear();
    // Upgraded WebSockets are not covered by closeAllConnections(). Destroy
    // their underlying sockets too so shutdown cannot wait on a dead client.
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    await Promise.all([close(server), close(httpsServer)]);
    started = false;
  };
  const coordinator = {
    server,
    httpsServer,
    rooms,
    address: protocol => protocol === 'https' ? httpsServer?.address() ?? null : server.address(),
    start() {
      return serialize(async () => {
        if (started) return coordinator;
        stopping = false;
        try {
          await listen(server, port, host);
          if (httpsServer) await listen(httpsServer, options.https.port ?? 8443, options.https.host ?? host);
        } catch (error) { await shutdown(); throw error; }
        started = true;
        heartbeat = setInterval(() => {
          for (const ws of clients) {
            if (ws.readyState !== WebSocket.OPEN) continue;
            if (!ws.alive) { auditEvent('heartbeat_lost', {}, ws.member); ws.terminate(); continue; }
            ws.alive = false;
            ws.ping();
          }
        }, heartbeatMs).unref();
        return coordinator;
      });
    },
    stop() {
      return serialize(shutdown);
    },
  };
  return coordinator;
}
