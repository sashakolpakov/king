// Structural fixtures exercise the release gate; they are not native execution
// evidence. seal.cjs separately runs the actual platform's PHP + King binaries.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { inspectRuntime, resolvePhpRuntime, digest } = require('./runtime.cjs');
const lock = require('./runtime/lock.json');

function fixture(t, { arch = 'arm64', minimum = 13 } = {}) {
  const resources = fs.mkdtempSync(path.join(os.tmpdir(), 'kingrt-runtime-gate-'));
  t.after(() => fs.rmSync(resources, { recursive: true, force: true }));
  const directory = path.join(resources, 'php-runtime');
  fs.mkdirSync(path.join(directory, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(directory, 'ext'));
  fs.mkdirSync(path.join(directory, 'provenance'));
  fs.mkdirSync(path.join(resources, 'php-head'));
  fs.mkdirSync(path.join(resources, 'php-head', 'native'));
  fs.copyFileSync(path.join(__dirname, '..', 'server', 'php', 'native', 'provenance.json'), path.join(resources, 'php-head', 'native', 'provenance.json'));
  fs.writeFileSync(path.join(resources, 'php-head', 'head.php'), '<?php // fixture');
  const bytes = Buffer.alloc(56);
  bytes.writeUInt32LE(0xfeedfacf, 0);
  bytes.writeUInt32LE(arch === 'arm64' ? 0x0100000c : 0x01000007, 4);
  bytes.writeUInt32LE(1, 16);
  bytes.writeUInt32LE(0x32, 32); bytes.writeUInt32LE(24, 36);
  bytes.writeUInt32LE(minimum << 16, 44);
  for (const file of ['bin/php', 'ext/king.so']) fs.writeFileSync(path.join(directory, file), bytes, { mode: 0o755 });
  const patches = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'server', 'php', 'native', 'provenance.json'))).patches;
  for (const patch of patches) fs.copyFileSync(path.join(__dirname, '..', 'server', 'php', 'native', patch.file), path.join(directory, 'provenance', patch.file));
  const manifest = {
    schema: 1, platform: 'darwin', arch,
    php: { version: lock.sources.php.version, executable: 'bin/php' },
    king: { sourceCommit: lock.king.sourceCommit, extension: 'ext/king.so', patches },
    sources: lock.sources,
    probe: { phpVersion: lock.sources.php.version, phpSapi: 'cli', kingLoaded: true, sodiumLoaded: true, functions: Object.fromEntries(lock.king.requiredFunctions.map(name => [name, true])) },
    files: Object.fromEntries(['bin/php', 'ext/king.so', ...patches.map(patch => `provenance/${patch.file}`)].map(file => [file, digest(path.join(directory, file))])),
  };
  const save = () => fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify(manifest));
  save();
  return { resources, directory, manifest, save };
}

test('runtime gate requires matching target, complete native probe and macOS deployment target', t => {
  const f = fixture(t);
  assert.equal(inspectRuntime(f.directory, { platform: 'darwin', arch: 'arm64' }).manifest.probe.kingLoaded, true);
  assert.throws(() => inspectRuntime(f.directory, { platform: 'win32', arch: 'x64' }), /does not match/);
  f.manifest.probe.kingLoaded = false; f.save();
  assert.throws(() => inspectRuntime(f.directory, { platform: 'darwin', arch: 'arm64' }), /does not match/);
  f.manifest.probe.kingLoaded = true; f.manifest.king.patches = []; f.save();
  assert.throws(() => inspectRuntime(f.directory, { platform: 'darwin', arch: 'arm64' }), /provenance is stale/);
  const tooNew = fixture(t, { minimum: 26 });
  assert.throws(() => inspectRuntime(tooNew.directory, { platform: 'darwin', arch: 'arm64' }), /above the declared/);
});

test('runtime gate rejects changed bytes, extra files, symlinks and escaping paths', t => {
  const f = fixture(t);
  fs.appendFileSync(path.join(f.directory, 'ext/king.so'), 'changed');
  assert.throws(() => inspectRuntime(f.directory, { platform: 'darwin', arch: 'arm64' }), /checksum mismatch/);
  const extra = fixture(t);
  fs.writeFileSync(path.join(extra.directory, 'php.ini'), 'unmanifested');
  assert.throws(() => inspectRuntime(extra.directory, { platform: 'darwin', arch: 'arm64' }), /unmanifested/);
  const link = fixture(t);
  fs.symlinkSync('bin/php', path.join(link.directory, 'alias'));
  assert.throws(() => inspectRuntime(link.directory, { platform: 'darwin', arch: 'arm64' }), /symlink/);
  const escaped = fixture(t);
  escaped.manifest.king.extension = '../php-head/head.php'; escaped.save();
  assert.throws(() => inspectRuntime(escaped.directory, { platform: 'darwin', arch: 'arm64' }), /manifest path/);
});

test('packaged launch fails closed without a sealed native runtime or extracted PHP head', t => {
  const resources = fs.mkdtempSync(path.join(os.tmpdir(), 'kingrt-runtime-missing-'));
  t.after(() => fs.rmSync(resources, { recursive: true, force: true }));
  assert.throws(() => resolvePhpRuntime({ packaged: true, resourcesPath: resources }), /bundled PHP and King runtime is missing/);
  if (process.platform !== 'darwin' || process.arch !== 'arm64') return;
  const f = fixture(t);
  const result = resolvePhpRuntime({ packaged: true, resourcesPath: f.resources });
  assert.equal(result.phpBinary, path.join(f.directory, 'bin/php'));
  assert.equal(result.socketRuntime, 'king'); assert.equal(result.requireKingExtension, true);
  assert.deepEqual(result.phpArgs, ['-n', '-d', `extension=${path.join(f.directory, 'ext/king.so')}`]);
  fs.rmSync(path.join(f.resources, 'php-head', 'head.php'));
  assert.throws(() => resolvePhpRuntime({ packaged: true, resourcesPath: f.resources }), /extracted KingRT PHP head is missing/);
});

test('source launches require prepared native King unless streams is explicitly selected', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kingrt-source-runtime-'));
  const previous = Object.fromEntries(['KINGRT_RUNTIME_DIR', 'KINGRT_SOCKET_RUNTIME', 'KINGRT_PHP_BINARY'].map(name => [name, process.env[name]]));
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) value === undefined ? delete process.env[name] : process.env[name] = value;
    fs.rmSync(root, { recursive: true, force: true });
  });
  delete process.env.KINGRT_RUNTIME_DIR; delete process.env.KINGRT_SOCKET_RUNTIME;
  process.env.KINGRT_PHP_BINARY = '/a/php/on/PATH-is-not-a-native-runtime';
  assert.throws(() => resolvePhpRuntime({ packaged: false, root }), /prepared PHP \+ native King runtime is missing/);
  process.env.KINGRT_SOCKET_RUNTIME = 'streams';
  assert.deepEqual(resolvePhpRuntime({ packaged: false, root }), { phpBinary: process.env.KINGRT_PHP_BINARY, socketRuntime: 'streams', requireKingExtension: false });
  assert.throws(() => resolvePhpRuntime({ packaged: true, resourcesPath: root }), /bundled PHP and King runtime is missing/);
  process.env.KINGRT_SOCKET_RUNTIME = 'automatic';
  assert.throws(() => resolvePhpRuntime({ packaged: false, root }), /must be king or streams/);
});

test('packaged runtime reads native provenance beside extracted PHP when ASAR contains only the Node adapter', t => {
  const f = fixture(t);
  const desktop = path.join(f.resources, 'app.asar', 'desktop');
  fs.mkdirSync(path.join(desktop, 'runtime'), { recursive: true });
  fs.copyFileSync(path.join(__dirname, 'runtime.cjs'), path.join(desktop, 'runtime.cjs'));
  fs.copyFileSync(path.join(__dirname, 'runtime', 'lock.json'), path.join(desktop, 'runtime', 'lock.json'));
  // A directory named app.asar reproduces the Node module location without
  // requiring Electron: all PHP resources exist exclusively beside it.
  const packaged = require(path.join(desktop, 'runtime.cjs'));
  const result = packaged.inspectRuntime(f.directory, { platform: 'darwin', arch: 'arm64' });
  assert.equal(result.manifest.probe.kingLoaded, true);
  fs.rmSync(path.join(f.resources, 'php-head', 'native', 'provenance.json'));
  assert.throws(() => packaged.inspectRuntime(f.directory, { platform: 'darwin', arch: 'arm64' }), /extracted King native provenance is missing/);
});
