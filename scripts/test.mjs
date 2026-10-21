import { spawn } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { inspectRuntime } from '../desktop/runtime.cjs';

const root = fileURLToPath(new URL('../', import.meta.url));
// These suites bind TCP/UDP listeners or start a PHP host. Keep them in the
// default runtime suite; the unit suite is usable without local networking.
export const NETWORK_TESTS = Object.freeze([
  'host.test.mjs', 'native-head.test.mjs', 'php-head.test.mjs',
  'server.test.mjs', 'stun.test.mjs',
]);
const suites = new Set(['unit', 'runtime', 'network', 'browser', 'audio']);
function assertSuite(suite) {
  if (!suites.has(suite)) throw new Error(`Unknown test suite: ${suite}. Choose ${[...suites].join(', ')}.`);
}

export async function collectTests(suite) {
  assertSuite(suite);
  const files = (await readdir(new URL('../test/', import.meta.url))).sort();
  const selected = files.filter(file => {
    if (suite === 'browser') return file.endsWith('.spec.mjs');
    if (!file.endsWith('.test.mjs')) return false;
    if (suite === 'unit') return !NETWORK_TESTS.includes(file);
    if (suite === 'network') return NETWORK_TESTS.includes(file);
    if (suite === 'audio') return file.startsWith('king-audio-') || file === 'wavelet-audit.test.mjs';
    return true;
  }).map(file => `test/${file}`);
  if (suite === 'unit' || suite === 'runtime') selected.push('desktop/runtime.test.cjs');
  if (!selected.length) throw new Error(`No tests found for ${suite}.`);
  return selected;
}

// Native acceptance must use one complete, verified runtime. Independent PHP
// and extension overrides can mix builds or silently skip the native fixture.
export function selectTestEnvironment(suite, { env = process.env, projectRoot = root,
  platform = process.platform, arch = process.arch, inspect = inspectRuntime } = {}) {
  assertSuite(suite);
  const selected = { ...env };
  if (suite === 'unit' || suite === 'audio') return selected;
  if (env.KINGRT_SOCKET_RUNTIME !== undefined && env.KINGRT_SOCKET_RUNTIME !== 'king' ||
      suite === 'browser' && env.KINGRT_BROWSER_NATIVE === '0') {
    throw new Error(`The ${suite} command requires native King acceptance. Remove development runtime overrides; invoke an explicit development fixture directly with node when testing the streams adapter.`);
  }
  const directory = resolve(env.KINGRT_RUNTIME_DIR || join(projectRoot, '.kingrt', 'runtime', `${platform}-${arch}`, 'php-runtime'));
  let runtime;
  try { runtime = inspect(directory, { platform, arch }); }
  catch (error) {
    throw new Error(`The ${suite} suite requires a checksum-sealed PHP + native King runtime. Set KINGRT_RUNTIME_DIR to its php-runtime directory, or build it with the desktop/runtime scripts. ${error.message}`, { cause: error });
  }
  const artifacts = { KINGRT_PHP_BINARY: runtime.binary, KINGRT_NATIVE_PHP: runtime.binary, KINGRT_NATIVE_EXTENSION: runtime.extension };
  for (const [name, file] of Object.entries(artifacts)) {
    if (env[name] !== undefined && resolve(env[name]) !== resolve(file)) {
      throw new Error(`${name} conflicts with the verified runtime at ${directory}. Select a complete runtime with KINGRT_RUNTIME_DIR instead of separate PHP or extension paths.`);
    }
  }
  return { ...selected, KINGRT_RUNTIME_DIR: directory, KINGRT_SOCKET_RUNTIME: 'king',
    ...(suite === 'browser' ? { KINGRT_BROWSER_NATIVE: '1' } : {}), ...artifacts };
}

async function main() {
  const [suite = 'runtime', ...options] = process.argv.slice(2);
  const files = await collectTests(suite);
  const env = selectTestEnvironment(suite);
  // One browser fixture at a time, bounded unit/native concurrency on the same
  // computer that may also be running the user's other applications.
  const concurrency = suite === 'browser' ? 1 : 2;
  const child = spawn(process.execPath, ['--test', `--test-concurrency=${concurrency}`, ...options, ...files],
    { cwd: root, env, stdio: 'inherit', shell: false });
  const stop = signal => { if (child.exitCode === null) child.kill(signal); };
  const interrupt = () => stop('SIGINT'), terminate = () => stop('SIGTERM');
  process.once('SIGINT', interrupt); process.once('SIGTERM', terminate);
  try {
    const result = await new Promise((resolve, reject) => {
      child.once('error', reject); child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    process.exitCode = result.code ?? (result.signal === 'SIGINT' ? 130 : 1);
  } finally {
    process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', terminate);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
