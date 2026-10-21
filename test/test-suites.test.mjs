import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectTests, NETWORK_TESTS, selectTestEnvironment } from '../scripts/test.mjs';

test('unit and network suites partition every runtime fixture without dropping coverage', async () => {
  const [unit, network, runtime] = await Promise.all(['unit', 'network', 'runtime'].map(collectTests));
  assert.deepEqual(network, NETWORK_TESTS.map(file => `test/${file}`).sort());
  assert.ok(unit.includes('desktop/runtime.test.cjs'));
  assert.ok(network.every(file => !unit.includes(file)), 'local listeners cannot enter the network-free suite');
  assert.deepEqual([...unit, ...network].sort(), runtime.toSorted());
  assert.equal(new Set(runtime).size, runtime.length);
});

test('browser and audio commands discover the current acceptance fixtures', async () => {
  const [browser, audio] = await Promise.all(['browser', 'audio'].map(collectTests));
  assert.ok(browser.includes('test/kingrt-browser.spec.mjs') && browser.includes('test/king-opus.spec.mjs'));
  assert.ok(browser.every(file => file.endsWith('.spec.mjs')));
  assert.ok(audio.includes('test/king-audio-transport.test.mjs') && audio.includes('test/king-audio-quality.test.mjs'));
  assert.ok(audio.includes('test/wavelet-audit.test.mjs'));
  assert.ok(!audio.includes('test/king-audio.test.mjs'), 'removed DSP self-tests cannot reappear as a codec suite');
});

test('misspelled suites fail instead of reporting success with no tests', async () => {
  await assert.rejects(collectTests('typo'), /Unknown test suite/);
  assert.throws(() => selectTestEnvironment('typo'), /Unknown test suite/);
});

test('unit and audio environment selection never loads or requires a native runtime', () => {
  const env = Object.freeze({ KINGRT_RUNTIME_DIR: '/missing-runtime', KINGRT_PHP_BINARY: '/system/php',
    KINGRT_SOCKET_RUNTIME: 'streams', KINGRT_BROWSER_NATIVE: '0', KEEP: 'value' });
  for (const suite of ['unit', 'audio']) {
    const selected = selectTestEnvironment(suite, { env, inspect() { throw Error('Native inspection must not run'); } });
    assert.deepEqual(selected, env); assert.notEqual(selected, env);
  }
});

test('native suites reject a missing or invalid sealed runtime instead of falling back to system PHP', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'kingrt-suite-runtime-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = { KINGRT_RUNTIME_DIR: directory, KINGRT_PHP_BINARY: '/system/php' };
  for (const suite of ['runtime', 'network', 'browser']) {
    assert.throws(() => selectTestEnvironment(suite, { env }), /checksum-sealed.*KINGRT_RUNTIME_DIR.*runtime is missing/);
  }
  await writeFile(join(directory, 'manifest.json'), '{}');
  assert.throws(() => selectTestEnvironment('runtime', { env }), /checksum-sealed.*does not match/);
});

test('native suite selection uses the inspected platform runtime and preserves unrelated environment', () => {
  const directory = '/kingrt-fixture/.kingrt/runtime/linux-x64/php-runtime';
  const runtime = { binary: `${directory}/bin/php`, extension: `${directory}/ext/king.so` };
  for (const suite of ['runtime', 'network', 'browser']) {
    const calls = [], env = Object.freeze({ KEEP: 'value' });
    const selected = selectTestEnvironment(suite, { env, projectRoot: '/kingrt-fixture', platform: 'linux', arch: 'x64',
      inspect(path, options) { calls.push({ path, options }); return runtime; } });
    assert.deepEqual(calls, [{ path: directory, options: { platform: 'linux', arch: 'x64' } }]);
    assert.deepEqual(selected, { KEEP: 'value', KINGRT_RUNTIME_DIR: directory, KINGRT_SOCKET_RUNTIME: 'king',
      ...(suite === 'browser' ? { KINGRT_BROWSER_NATIVE: '1' } : {}),
      KINGRT_PHP_BINARY: runtime.binary, KINGRT_NATIVE_PHP: runtime.binary, KINGRT_NATIVE_EXTENSION: runtime.extension });
  }
});

test('separate artifact overrides must match the same verified runtime', () => {
  const directory = '/kingrt-fixture/selected-runtime';
  const runtime = { binary: `${directory}/bin/php`, extension: `${directory}/ext/king.so` };
  const artifacts = { KINGRT_PHP_BINARY: runtime.binary, KINGRT_NATIVE_PHP: runtime.binary, KINGRT_NATIVE_EXTENSION: runtime.extension };
  const options = { inspect(path) { assert.equal(path, directory); return runtime; } };
  assert.deepEqual(selectTestEnvironment('runtime', { ...options, env: { KINGRT_RUNTIME_DIR: directory, ...artifacts } }),
    { KINGRT_RUNTIME_DIR: directory, KINGRT_SOCKET_RUNTIME: 'king', ...artifacts });
  for (const name of Object.keys(artifacts)) {
    assert.throws(() => selectTestEnvironment('runtime', { ...options,
      env: { KINGRT_RUNTIME_DIR: directory, ...artifacts, [name]: '/different-build/file' } }),
    error => error.message.includes(name) && error.message.includes('KINGRT_RUNTIME_DIR'));
  }
});

test('native acceptance commands reject development-mode overrides before inspecting a runtime', () => {
  const inspect = () => { throw Error('Mode conflict must be reported before inspection'); };
  for (const suite of ['runtime', 'network', 'browser']) {
    assert.throws(() => selectTestEnvironment(suite, { env: { KINGRT_SOCKET_RUNTIME: 'streams' }, inspect }), /requires native King acceptance.*directly with node/);
  }
  assert.throws(() => selectTestEnvironment('browser', { env: { KINGRT_BROWSER_NATIVE: '0' }, inspect }), /requires native King acceptance.*directly with node/);
});
