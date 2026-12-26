import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect as connectTcp } from 'node:net';
import { readFile } from 'node:fs/promises';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { X509Certificate } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { createPhpHead } from './php/adapter.mjs';
import { peerIceServers } from '../shared/ice.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };
const controlPath = path => /^\/api\/(?:calls(?:\/|$)|call-access\/)/.test(path) || path === '/api/auth/session' || path === '/health';

// Node supplies local TLS/static files and proxies control traffic. The original
// PHP functions own admission, membership, signaling and topology. Browser data
// channels carry media/chat/security; neither process is a media relay.
export function createCoordinator(options = {}) {
  const { port = 8080, host = '0.0.0.0', maxPeers = 10, staticRoot = ROOT, iceServers = [] } = options;
  peerIceServers(iceServers);
  for (const value of [port, options.https?.port ?? 8443]) if (!Number.isInteger(value) || value < 0 || value > 65535) throw Error('Invalid listener port');
  if (!Number.isInteger(maxPeers) || maxPeers < 2 || maxPeers > 10) throw Error('maxPeers must be between 2 and 10');
  const sockets = new Set(), proxies = new Set(), pendingRequests = new Set();
  let httpsServer, started = false, stopping = false, lifecycle = Promise.resolve();
  const php = createPhpHead({ phpBinary: options.phpBinary, phpArgs: options.phpArgs, scriptPath: options.phpScriptPath,
    host: '127.0.0.1', port: 0, trustProxy: true, iceServers,
    maxPeers, maxRooms: options.maxRooms, maxConnections: options.maxConnections,
    heartbeatMs: options.heartbeatMs, repairCooldownMs: options.repairCooldownMs,
    sessionTtlSeconds: options.sessionTtlSeconds, socketRuntime: options.socketRuntime,
    requireKingExtension: options.requireKingExtension ?? process.env.KINGRT_REQUIRE_KING === '1', audit: options.audit });
  let fingerprint = options.certificateFingerprint;
  if (options.https && !fingerprint) fingerprint = new X509Certificate(options.publicCertificate ?? options.https.cert).fingerprint256;
  const json = (res, status, value) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(value)); };
  const forwardedHeaders = (req, websocket = false) => {
    const headers = { 'x-forwarded-proto': req.socket.encrypted ? 'https' : 'http' };
    const allowed = ['host', 'origin', 'authorization', 'content-type', 'user-agent', ...(websocket ? ['upgrade', 'connection', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol'] : [])];
    for (const name of allowed) if (req.headers[name] !== undefined) headers[name] = req.headers[name];
    return headers;
  };
  const validOrigin = req => {
    if (!req.headers.origin) return true;
    try {
      const origin = new URL(req.headers.origin);
      const own = new URL(`${req.socket.encrypted ? 'https' : 'http'}://${req.headers.host}`);
      return origin.href === `${origin.origin}/` && !origin.username && !origin.password
        && origin.origin === own.origin && (!options.allowedOrigins || options.allowedOrigins.includes(origin.origin));
    } catch { return false; }
  };
  const proxyHttp = (req, res) => {
    if (stopping || !started || !php.address()) return json(res, 503, { error: 'KingRT PHP head is not running' });
    if (!validOrigin(req)) return json(res, 403, { error: 'Origin is not allowed' });
    if (Number(req.headers['content-length'] || 0) > 8192) {
      res.setHeader('Connection', 'close'); req.resume();
      return json(res, 413, { error: 'Control request is too large' });
    }
    const chunks = [];
    let received = 0;
    let rejected = false;
    req.on('data', chunk => {
      if (rejected) return;
      received += chunk.length;
      if (received > 8192) {
        rejected = true; chunks.length = 0;
        res.setHeader('Connection', 'close');
        if (!res.headersSent) json(res, 413, { error: 'Control request is too large' });
      } else chunks.push(chunk);
    });
    req.once('end', () => {
      if (rejected || res.destroyed || res.writableEnded) return;
      const address = php.address();
      if (stopping || !started || !address) return json(res, 503, { error: 'KingRT PHP head is not running' });
      const upstream = httpRequest({ hostname: address.host, port: address.port, path: req.url, method: req.method,
        headers: { ...forwardedHeaders(req), 'content-length': received, connection: 'close' } }, response => {
        if (res.destroyed || res.writableEnded) { response.destroy(); return; }
        res.writeHead(response.statusCode, { 'Content-Type': response.headers['content-type'] || 'application/json', 'Cache-Control': 'no-store' });
        response.pipe(res);
      });
      pendingRequests.add(upstream); upstream.once('close', () => pendingRequests.delete(upstream));
      upstream.setTimeout(10_000, () => upstream.destroy(Error('PHP control request timed out')));
      upstream.on('error', () => {
        if (res.destroyed || res.writableEnded) return;
        if (!res.headersSent) json(res, 502, { error: 'KingRT PHP head is unavailable' }); else res.destroy();
      });
      res.once('close', () => upstream.destroy());
      upstream.end(Buffer.concat(chunks, received));
    });
  };
  const handler = async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), display-capture=(self)');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'");
    let pathname;
    try { pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname); } catch { return json(res, 400, { error: 'Invalid URL' }); }
    if (controlPath(pathname)) return proxyHttp(req, res);
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { Allow: 'GET, HEAD' }); res.end(); return; }
    if (pathname === '/api/config') {
      const lanAddresses = options.lanAddresses ?? [...new Set(Object.values(networkInterfaces()).flat().filter(value => value && value.family === 'IPv4' && !value.internal).map(value => value.address))];
      return json(res, 200, { protocolVersion: 3, protocol: 'kingrt-php-iibin', codecs: { video: 'wlvc_wasm', audio: 'opus' }, protectedMediaRequired: true,
        signalingPath: '/ws', iceServers: peerIceServers(iceServers), connectivityPolicy: 'peer-only', maxPeers, mediaRelay: false, lanAddresses, httpsPort: httpsServer?.address()?.port ?? null,
        ...(fingerprint ? { certificateFingerprint: fingerprint } : {}) });
    }
    if (['/certificate.pem', '/certificate.cer'].includes(pathname) && options.https) {
      const der = pathname.endsWith('.cer'), certificate = options.publicCertificate ?? options.https.cert;
      res.writeHead(200, { 'Content-Type': der ? 'application/pkix-cert' : 'application/x-pem-file', 'Content-Disposition': `attachment; filename="kingrt-certificate.${der ? 'cer' : 'pem'}"`, 'Cache-Control': 'no-store' });
      res.end(der ? new X509Certificate(certificate).raw : certificate); return;
    }
    let base, relative;
    if (pathname.startsWith('/src/')) { base = resolve(staticRoot, 'src'); relative = pathname.slice(5); }
    else if (pathname.startsWith('/shared/')) { base = resolve(staticRoot, 'shared'); relative = pathname.slice(8); }
    else if (['/codecs/wlvc.js', '/codecs/wlvc.wasm', '/codecs/audio/king-audio.wasm', '/codecs/iibin/iibin.wasm'].includes(pathname)) { base = resolve(staticRoot, 'codecs'); relative = pathname.slice(8); }
    else { base = resolve(staticRoot, 'public'); relative = pathname === '/' ? 'index.html' : pathname.slice(1); }
    const path = resolve(base, relative);
    if (!path.startsWith(base + sep) || relative.split('/').some(part => part.startsWith('.')) || pathname.includes('\\') || pathname.includes('\0')) return json(res, 404, { error: 'Not found' });
    try { const data = await readFile(path); res.writeHead(200, { 'Content-Type': MIME[extname(path)] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' }); res.end(req.method === 'HEAD' ? undefined : data); }
    catch { json(res, 404, { error: 'Not found' }); }
  };
  const server = createHttpServer(handler);
  if (options.https) httpsServer = createHttpsServer({ key: options.https.key, cert: options.https.cert }, handler);
  const track = socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); };
  const upgrade = (req, socket, head) => {
    track(socket);
    let path; try { path = new URL(req.url, 'http://localhost').pathname; } catch {}
    if (stopping || !started || !php.address()) { socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n'); return; }
    if (path !== '/ws') { socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'); return; }
    if (!validOrigin(req)) { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return; }
    const openWebsocket = () => {
      const address = php.address();
      if (stopping || !started || !address || socket.destroyed) { socket.destroy(); return; }
      const upstream = connectTcp({ host: address.host, port: address.websocketPort ?? address.port });
      proxies.add(upstream); upstream.once('close', () => { proxies.delete(upstream); socket.destroy(); });
      socket.once('close', () => upstream.destroy()); upstream.on('error', () => socket.destroy()); socket.on('error', () => upstream.destroy());
      upstream.setTimeout(5000, () => upstream.destroy());
      upstream.once('connect', () => {
        upstream.setTimeout(0);
        const lines = Object.entries(forwardedHeaders(req, true)).flatMap(([name, value]) => Array.isArray(value) ? value.map(item => `${name}: ${item}`) : [`${name}: ${value}`]);
        upstream.write(`GET ${req.url} HTTP/1.1\r\n${lines.join('\r\n')}\r\n\r\n`);
        if (head.length) upstream.write(head); socket.pipe(upstream).pipe(socket);
      });
    };
    const address = php.address();
    if (!address.websocketPort) { openWebsocket(); return; }
    // King\WebSocket\Server accepts before exposing headers to userland. Ask
    // the same PHP process to authenticate first; native admission rechecks
    // membership and capacity after its actual wire upgrade as well.
    const admission = httpRequest({ hostname: address.host, port: address.port,
      method: 'GET', path: req.url.replace(/^\/ws(?=\?|$)/, '/internal/ws-admission'),
      headers: { ...forwardedHeaders(req), connection: 'close', 'content-length': 0 } }, response => {
      response.resume();
      if (response.statusCode === 200) openWebsocket();
      else if (!socket.destroyed) {
        const status = [400, 401, 403, 409, 429, 503].includes(response.statusCode) ? response.statusCode : 502;
        socket.end(`HTTP/1.1 ${status} Admission Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      }
    });
    pendingRequests.add(admission); admission.once('close', () => pendingRequests.delete(admission));
    admission.setTimeout(5000, () => admission.destroy());
    admission.on('error', () => socket.destroy()); socket.once('close', () => admission.destroy());
    admission.end();
  };
  for (const listener of [server, httpsServer].filter(Boolean)) { listener.on('connection', track); listener.on('upgrade', upgrade); listener.requestTimeout = 15_000; listener.headersTimeout = 10_000; }
  const listen = (listener, listenPort) => new Promise((resolve, reject) => {
    const fail = error => { listener.off('listening', done); reject(error); }, done = () => { listener.off('error', fail); resolve(); };
    listener.once('error', fail); listener.once('listening', done); listener.listen(listenPort, host);
  });
  const close = listener => !listener?.listening ? Promise.resolve() : new Promise(resolve => { listener.close(resolve); listener.closeAllConnections?.(); });
  const shutdown = async () => {
    stopping = true; started = false;
    for (const request of pendingRequests) request.destroy(); pendingRequests.clear();
    for (const socket of proxies) socket.destroy(); for (const socket of sockets) socket.destroy();
    proxies.clear(); sockets.clear();
    await Promise.allSettled([close(server), close(httpsServer), php.stop()]);
  };
  const serialize = operation => { const result = lifecycle.then(operation, operation); lifecycle = result.catch(() => {}); return result; };
  const coordinator = {
    php,
    address: protocol => (protocol === 'https' ? httpsServer : server)?.address(),
    start: () => serialize(async () => {
      if (started) return coordinator;
      stopping = false;
      try { await php.start(); await listen(server, port); if (httpsServer) await listen(httpsServer, options.https.port ?? 8443); started = true; return coordinator; }
      catch (error) { await shutdown(); throw error; }
    }),
    stop: () => serialize(shutdown),
  };
  return coordinator;
}
