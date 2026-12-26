import { mkdir, readFile, writeFile, rename, unlink, chmod, open, stat } from 'node:fs/promises';
import { networkInterfaces, hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { isIP } from 'node:net';
import { X509Certificate, createPrivateKey, randomUUID } from 'node:crypto';
import selfsigned from 'selfsigned';
import { createCoordinator } from './coordinator.mjs';
import { createStunServer } from './stun.mjs';
import { peerIceServers } from '../shared/ice.js';

const certificateTasks = new Map();
const DAY = 86_400_000;

export function localAddresses() {
  return [...new Set(Object.values(networkInterfaces()).flat().filter(x => x && !x.internal && x.family === 'IPv4').map(x => x.address))];
}

// Keep the dashboard, CLI and /api/config on the same set of reachable addresses.
// A specific bind cannot accept calls on every Wi-Fi, Ethernet and VPN interface.
export function inviteAddresses(host, addresses = localAddresses()) {
  if (host === '0.0.0.0' || host === '::') return { loopback: 'localhost', lanAddresses: [...new Set(addresses)] };
  const address = isIP(host) === 6 ? `[${host}]` : host;
  if (/^localhost\.?$/i.test(host) || host === '::1' || (isIP(host) === 4 && host.startsWith('127.'))) {
    return { loopback: address, lanAddresses: [] };
  }
  return { loopback: null, lanAddresses: [address] };
}

async function atomicWrite(path, text, mode) {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, text, { mode, flag: 'wx' });
    await rename(temporary, path);
    await chmod(path, mode);
  } finally { await unlink(temporary).catch(() => {}); }
}

// Coordinate separate app launches as well as concurrent calls in one process.
// Only the owning process removes a live lock; a dead owner's lock recovers.
async function withCertificateLock(directory, task) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  const path = join(directory, 'identity.lock');
  const owner = JSON.stringify({ pid: process.pid, nonce: randomUUID() });
  const deadline = Date.now() + 15_000;
  while (true) {
    try {
      const handle = await open(path, 'wx', 0o600);
      try { await handle.writeFile(owner); } finally { await handle.close(); }
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        const content = await readFile(path, 'utf8');
        const age = Date.now() - (await stat(path)).mtimeMs;
        let alive = true;
        try {
          const parsed = JSON.parse(content);
          if (!Number.isInteger(parsed.pid) || parsed.pid <= 0) alive = age < 30_000;
          else try { process.kill(parsed.pid, 0); } catch (failure) { if (failure.code === 'ESRCH') alive = false; }
        } catch { alive = age < 30_000; }
        if (!alive && (await readFile(path, 'utf8')) === content) { await unlink(path); continue; }
      } catch (failure) { if (failure.code !== 'ENOENT') throw failure; }
      if (Date.now() >= deadline) throw new Error('Another KingRT process is preparing this host certificate. Try again shortly.');
      await new Promise(done => setTimeout(done, 40));
    }
  }
  try { return await task(); }
  finally {
    if (await readFile(path, 'utf8').catch(() => '') === owner) await unlink(path).catch(() => {});
  }
}

const validDates = (certificate, renewalDays) => Date.parse(certificate.validFrom) <= Date.now() && Date.parse(certificate.validTo) > Date.now() + DAY * renewalDays;
const matches = (certificate, key) => certificate.checkPrivateKey(createPrivateKey(key));

async function readOptional(path) {
  try { return await readFile(path, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function prepareCertificates(directory, { host, addresses = localAddresses(), names = [hostname()] } = {}) {
  const ips = [...new Set(['127.0.0.1', '::1', ...addresses, ...(isIP(host || '') && !['0.0.0.0', '::'].includes(host) ? [host] : [])])];
  const dnsNames = [...new Set(['localhost', ...names, ...(host && !isIP(host) ? [host] : [])].map(value => value.toLowerCase().replace(/\.$/, '')))];
  if (!ips.every(value => typeof value === 'string' && isIP(value)) || !dnsNames.every(value => typeof value === 'string' && value.length > 0 && value.length <= 253 && /^[a-z0-9._-]+$/.test(value))) throw new Error('Host certificate addresses and names must be valid IP addresses or DNS names');
  let cached;
  let backup;
  const readBackup = async () => {
    if (!backup) {
      const [ca, caKey, key, cert] = await Promise.all(['ca.pem', 'ca-key.pem', 'key.pem', 'cert.pem'].map(name => readOptional(join(directory, name))));
      backup = { ca, caKey, key, cert };
    }
    return backup;
  };
  const bundle = await readOptional(join(directory, 'identity.json'));
  if (bundle) { try { cached = JSON.parse(bundle); } catch {} }
  if (!cached || typeof cached !== 'object') {
    cached = await readBackup();
  }
  let { ca, caKey, key, cert } = cached;
  const validTrust = value => {
    try {
      const x = new X509Certificate(value.ca);
      return x.ca && x.verify(x.publicKey) && matches(x, value.caKey) && validDates(x, 30) ? x : null;
    } catch { return null; }
  };
  let trust = validTrust(cached);
  if (!trust) {
    const recovery = await readBackup();
    trust = validTrust(recovery);
    if (trust) ({ ca, caKey, key, cert } = recovery);
  }
  if (!trust) {
    const root = await selfsigned.generate([{ name: 'commonName', value: 'KingRT local host' }], {
      algorithm: 'sha256', keySize: 2048, notAfterDate: new Date(Date.now() + DAY * 3650),
      extensions: [{ name: 'basicConstraints', cA: true, critical: true, pathLenConstraint: 0 },
        { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true }],
    });
    ca = root.cert; caKey = root.private;
    trust = new X509Certificate(ca);
  }
  const validLeaf = value => {
    try {
      const x = new X509Certificate(value.cert);
      return !x.ca && x.verify(trust.publicKey) && x.checkIssued(trust) && matches(x, value.key) && validDates(x, 7) && ips.every(ip => x.checkIP(ip)) && dnsNames.every(name => x.checkHost(name)) ? x : null;
    } catch { return null; }
  };
  let leaf = validLeaf({ key, cert });
  if (!leaf) {
    const recovery = await readBackup();
    leaf = validLeaf(recovery);
    if (leaf) ({ key, cert } = recovery);
  }
  if (!leaf) {
    const generated = await selfsigned.generate([{ name: 'commonName', value: 'localhost' }], {
      algorithm: 'sha256', keySize: 2048, ca: { key: caKey, cert: ca }, notAfterDate: new Date(Date.now() + DAY * 90),
      extensions: [{ name: 'basicConstraints', cA: false },
        { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
        { name: 'extKeyUsage', serverAuth: true },
        { name: 'subjectAltName', altNames: [...dnsNames.map(value => ({ type: 2, value })), ...ips.map(ip => ({ type: 7, ip }))] }],
    });
    key = generated.private; cert = generated.cert;
  }
  // One atomic bundle is authoritative, so interruption between the convenient
  // PEM exports cannot corrupt the next launch's certificate/key pairing.
  await atomicWrite(join(directory, 'identity.json'), JSON.stringify({ ca, caKey, key, cert }), 0o600);
  for (const [name, content, mode] of [['ca.pem', ca, 0o644], ['ca-key.pem', caKey, 0o600], ['cert.pem', cert, 0o644], ['key.pem', key, 0o600]]) await atomicWrite(join(directory, name), content, mode);
  return { key, cert, ca, fingerprint: trust.fingerprint256 };
}

export function loadCertificates(dataDir, options = {}) {
  const directory = resolve(dataDir);
  const pending = (certificateTasks.get(directory) ?? Promise.resolve()).catch(() => {}).then(() => withCertificateLock(directory, () => prepareCertificates(directory, options)));
  certificateTasks.set(directory, pending);
  const cleanup = () => { if (certificateTasks.get(directory) === pending) certificateTasks.delete(directory); };
  pending.then(cleanup, cleanup);
  return pending;
}

export async function createHost({ port = 8080, httpsPort = 8443, host = '0.0.0.0', dataDir = join(process.cwd(), '.kingrt', 'tls'), iceServers = [], stun = true, stunPort = 0, certFile, keyFile, ...options } = {}) {
  if (Boolean(certFile) !== Boolean(keyFile)) throw Error('Set both KINGRT_TLS_CERT and KINGRT_TLS_KEY.');
  iceServers = peerIceServers(iceServers);
  if (typeof stun !== 'boolean') throw new TypeError('Local STUN must be enabled or disabled explicitly.');
  const addresses = options.lanAddresses ?? localAddresses();
  const { loopback, lanAddresses } = inviteAddresses(host, addresses);
  const tls = certFile ? { cert: await readFile(certFile, 'utf8'), key: await readFile(keyFile, 'utf8') } : await loadCertificates(dataDir, { host, addresses });
  if (!new X509Certificate(tls.cert).checkPrivateKey(createPrivateKey(tls.key))) throw new Error('The configured TLS private key does not match its certificate');
  const advertisedIce = [...iceServers];
  const coordinator = createCoordinator({ ...options, port, host, lanAddresses, iceServers: advertisedIce,
    https: { ...tls, port: httpsPort, host }, publicCertificate: tls.ca || tls.cert,
    certificateFingerprint: tls.fingerprint || new X509Certificate(tls.cert).fingerprint256,
  });
  const stunHost = isIP(host) === 4 ? host : loopback && host !== '::' ? '127.0.0.1' : '0.0.0.0';
  const stunServer = stun ? createStunServer({ port: stunPort, host: stunHost }) : null;
  const startCoordinator = coordinator.start, stopCoordinator = coordinator.stop;
  let lifecycle = Promise.resolve(), started = false;
  const serialize = operation => {
    const result = lifecycle.then(operation, operation);
    lifecycle = result.catch(() => {});
    return result;
  };
  return Object.assign(coordinator, {
    loopback, lanAddresses,
    stunAddress: () => stunServer?.address() ?? null,
    start: () => serialize(async () => {
      if (started) return coordinator;
      try {
        await stunServer?.start();
        advertisedIce.splice(0, advertisedIce.length, ...iceServers);
        if (stunServer) {
          // A local Binding service supplies an IPv4 candidate even when a
          // browser's IP policy withholds its private host candidates. It
          // carries no call packets and contacts no external STUN service.
          const ipv4 = stunHost === '0.0.0.0' ? [...new Set(addresses.filter(address => isIP(address) === 4))] : [stunHost];
          if (!ipv4.length) ipv4.push('127.0.0.1');
          advertisedIce.push({ urls: ipv4.map(address => `stun:${address}:${stunServer.address().port}`) });
        }
        await startCoordinator();
        started = true;
        return coordinator;
      } catch (error) {
        await Promise.allSettled([stopCoordinator(), stunServer?.stop()]);
        advertisedIce.splice(0, advertisedIce.length, ...iceServers);
        throw error;
      }
    }),
    stop: () => serialize(async () => {
      try { await stopCoordinator(); }
      finally { started = false; await stunServer?.stop(); }
    }),
  });
}
