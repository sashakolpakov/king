import test from 'node:test';
import assert from 'node:assert/strict';
import { get } from 'node:https';
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { createHost, loadCertificates } from '../server/host.mjs';

function secureGet(url, ca) {
  return new Promise((resolve, reject) => {
    const request = get(url, { ca, rejectUnauthorized: true }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, text: Buffer.concat(chunks).toString() }));
      response.on('error', reject);
    });
    request.on('error', reject);
  });
}

test('host creates stable local trust, verifies HTTPS, and exposes only the public certificate', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'kingrt-host-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const host = await createHost({ port: 0, httpsPort: 0, host: '127.0.0.1', dataDir });
  await host.start();
  t.after(() => host.stop());
  const [ca, cert] = await Promise.all(['ca.pem', 'cert.pem'].map(name => readFile(join(dataDir, name), 'utf8')));
  const trust = new X509Certificate(ca);
  const leaf = new X509Certificate(cert);
  assert.equal(trust.ca, true);
  assert.equal(leaf.ca, false);
  assert.ok(leaf.verify(trust.publicKey));
  assert.ok(leaf.checkIP('127.0.0.1'));
  assert.ok(leaf.checkHost('localhost'));
  const httpsUrl = `https://127.0.0.1:${host.address('https').port}`;
  const health = await secureGet(httpsUrl + '/health', ca);
  assert.equal(health.status, 200);
  assert.equal(JSON.parse(health.text).mediaRelay, false);
  const url = `http://127.0.0.1:${host.address().port}`;
  const downloaded = await fetch(url + '/certificate.pem');
  assert.equal(await downloaded.text(), ca);
  const windows = await fetch(url + '/certificate.cer');
  assert.match(windows.headers.get('content-disposition'), /kingrt-certificate\.cer/);
  assert.deepEqual(new X509Certificate(Buffer.from(await windows.arrayBuffer())).raw, trust.raw);
  const config = await (await fetch(url + '/api/config')).json();
  assert.equal(config.certificateFingerprint, trust.fingerprint256);
  assert.equal(config.httpsPort, host.address('https').port);
  assert.deepEqual(config.lanAddresses, [], 'a loopback-only host cannot offer LAN invites');
  assert.deepEqual(config.iceServers, [{ urls: [`stun:127.0.0.1:${host.stunAddress().port}`] }]);
  for (const path of ['/key.pem', '/ca-key.pem', '/.kingrt/tls/key.pem', '/server/host.mjs']) assert.equal((await fetch(url + path)).status, 404);
  const reused = await loadCertificates(dataDir);
  assert.equal(reused.ca, ca);
  assert.equal(reused.cert, cert);
  if (process.platform !== 'win32') {
    for (const name of ['ca-key.pem', 'key.pem', 'identity.json']) assert.equal((await stat(join(dataDir, name))).mode & 0o077, 0);
  }
});

test('a conflicting HTTPS port releases the primary listener before startup rejects', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'kingrt-port-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const first = await createHost({ port: 0, httpsPort: 0, host: '127.0.0.1', dataDir });
  await first.start();
  t.after(() => first.stop());
  const conflict = await createHost({ port: 0, httpsPort: first.address('https').port, host: '127.0.0.1', dataDir });
  t.after(() => conflict.stop());
  await assert.rejects(conflict.start(), error => error.code === 'EADDRINUSE');
  assert.equal(conflict.address(), null);
  assert.equal(conflict.address('https'), null);
  assert.equal(conflict.stunAddress(), null, 'failed HTTPS startup must also release UDP discovery');
});

test('local discovery follows host lifecycle, preserves configured ICE, and can be disabled', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'kingrt-discovery-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const iceServers = [{ urls: 'stun:configured.example.invalid:3478' }];
  const host = await createHost({ port: 0, httpsPort: 0, host: '127.0.0.1', dataDir, iceServers });
  t.after(() => host.stop());
  const config = async () => (await fetch(`http://127.0.0.1:${host.address().port}/api/config`)).json();
  assert.deepEqual(await Promise.all([host.start(), host.start()]), [host, host]);
  const first = await config();
  assert.equal(first.iceServers.length, 2);
  assert.deepEqual(first.iceServers[0], iceServers[0]);
  assert.deepEqual(first.iceServers[1], { urls: [`stun:127.0.0.1:${host.stunAddress().port}`] });
  await Promise.all([host.stop(), host.stop()]);
  assert.equal(host.address(), null);
  assert.equal(host.stunAddress(), null);
  await host.start();
  assert.equal((await config()).iceServers.length, 2, 'restart must replace the local discovery entry');
  await host.stop();
  const disabled = await createHost({ port: 0, httpsPort: 0, host: '127.0.0.1', dataDir, iceServers, stun: false });
  t.after(() => disabled.stop());
  await disabled.start();
  assert.equal(disabled.stunAddress(), null);
  assert.deepEqual((await (await fetch(`http://127.0.0.1:${disabled.address().port}/api/config`)).json()).iceServers, iceServers);
});

test('a conflicting discovery port leaves no HTTP listeners and permits a clean retry', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'kingrt-discovery-port-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const occupied = createSocket('udp4');
  occupied.bind(0, '127.0.0.1'); await once(occupied, 'listening');
  let occupiedOpen = true;
  t.after(() => { if (occupiedOpen) occupied.close(); });
  const host = await createHost({ port: 0, httpsPort: 0, host: '127.0.0.1', dataDir, stunPort: occupied.address().port });
  t.after(() => host.stop());
  await assert.rejects(host.start(), error => error.code === 'EADDRINUSE');
  assert.equal(host.address(), null);
  assert.equal(host.address('https'), null);
  assert.equal(host.stunAddress(), null);
  const closed = once(occupied, 'close'); occupied.close(); occupiedOpen = false; await closed;
  await host.start();
  assert.ok(host.address().port > 0);
  assert.ok(host.stunAddress().port > 0);
});

test('cached TLS certificates never reuse a mismatched CA or leaf private key', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kingrt-pairing-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const a = join(root, 'a'), b = join(root, 'b');
  const [first, other] = await Promise.all([loadCertificates(a), loadCertificates(b)]);
  const leafBundle = JSON.parse(await readFile(join(a, 'identity.json'), 'utf8'));
  leafBundle.key = other.key;
  await writeFile(join(a, 'identity.json'), JSON.stringify(leafBundle));
  await writeFile(join(a, 'key.pem'), other.key);
  const renewed = await loadCertificates(a);
  assert.ok(new X509Certificate(renewed.cert).checkPrivateKey(createPrivateKey(renewed.key)), 'renewed leaf must match its private key');
  assert.equal(renewed.ca, first.ca, 'leaf renewal preserves trusted CA');
  const caBundle = JSON.parse(await readFile(join(a, 'identity.json'), 'utf8'));
  caBundle.caKey = await readFile(join(b, 'ca-key.pem'), 'utf8');
  await writeFile(join(a, 'identity.json'), JSON.stringify(caBundle));
  await writeFile(join(a, 'ca-key.pem'), caBundle.caKey);
  const repaired = await loadCertificates(a);
  assert.ok(new X509Certificate(repaired.ca).checkPrivateKey(createPrivateKey(await readFile(join(a, 'ca-key.pem')))), 'cached CA must match its signing key');
  assert.ok(new X509Certificate(repaired.cert).verify(new X509Certificate(repaired.ca).publicKey));
  assert.notEqual(repaired.fingerprint, first.fingerprint, 'an unusable CA signing key requires a new local identity');
});

test('simultaneous certificate loads preserve one stable host identity', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'kingrt-concurrent-ca-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const identities = await Promise.all(Array.from({ length: 6 }, () => loadCertificates(dataDir)));
  assert.equal(new Set(identities.map(value => value.fingerprint)).size, 1);
  assert.equal(new Set(identities.map(value => value.cert)).size, 1);
  const final = await loadCertificates(dataDir);
  assert.equal(final.fingerprint, identities[0].fingerprint);
});

test('interrupted PEM exports recover from the atomic identity without changing trust', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'kingrt-interrupted-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const original = await loadCertificates(dataDir);
  await Promise.all(['ca.pem', 'ca-key.pem', 'key.pem', 'cert.pem'].map(name => writeFile(join(dataDir, name), 'interrupted export')));
  const recovered = await loadCertificates(dataDir);
  assert.equal(recovered.fingerprint, original.fingerprint);
  assert.equal(recovered.cert, original.cert);
  assert.equal(await readFile(join(dataDir, 'key.pem'), 'utf8'), original.key);
});

test('a damaged identity bundle recovers a valid PEM backup without replacing trust', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'kingrt-bundle-recovery-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const original = await loadCertificates(dataDir);
  await writeFile(join(dataDir, 'identity.json'), '{}');
  const recovered = await loadCertificates(dataDir);
  assert.equal(recovered.fingerprint, original.fingerprint);
  assert.equal(recovered.cert, original.cert);
});

test('network address and host name changes renew only the leaf identity', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'kingrt-san-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const original = await loadCertificates(dataDir, { addresses: ['192.0.2.1'], names: ['first.example'] });
  const changed = await loadCertificates(dataDir, { addresses: ['192.0.2.2'], names: ['second.example'], host: 'kingrt.local' });
  assert.equal(changed.ca, original.ca);
  assert.notEqual(changed.cert, original.cert);
  const leaf = new X509Certificate(changed.cert);
  assert.ok(leaf.checkIP('192.0.2.2'));
  assert.ok(leaf.checkHost('second.example'));
  assert.ok(leaf.checkHost('kingrt.local'));
  assert.ok(leaf.checkPrivateKey(createPrivateKey(changed.key)));
});

test('separate processes share one initial certificate identity', { skip: Boolean(globalThis.Bun), timeout: 10_000 }, async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'kingrt-process-ca-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const code = `import {loadCertificates} from ${JSON.stringify(new URL('../server/host.mjs', import.meta.url).href)};const value=await loadCertificates(${JSON.stringify(dataDir)});process.stdout.write(value.fingerprint);`;
  const fingerprints = await Promise.all(Array.from({ length: 4 }, () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [], errors = [];
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => errors.push(chunk));
    child.on('error', reject);
    child.on('exit', status => status === 0 ? resolve(Buffer.concat(out).toString()) : reject(new Error(`Certificate subprocess failed: ${Buffer.concat(errors).toString()}`)));
  })));
  assert.equal(new Set(fingerprints).size, 1);
  assert.equal((await loadCertificates(dataDir)).fingerprint, fingerprints[0]);
});
