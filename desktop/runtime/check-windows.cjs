// The original King extension has no config.w32 or audited Windows socket port.
// A PHP ZIP alone cannot satisfy the runtime requirement. Keep Windows releases
// blocked until an actual native, checksum-sealed target runtime is supplied.
const path = require('node:path');
const { inspectRuntime } = require('../runtime.cjs');

if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Windows runtime verification requires an actual Windows x64 runner.');
const directory = path.resolve(process.env.KINGRT_RUNTIME_DIR || path.join(__dirname, '..', '..', '.kingrt', 'runtime', 'win32-x64', 'php-runtime'));
try {
  const runtime = inspectRuntime(directory);
  const { spawnSync } = require('node:child_process');
  const code = 'if (PHP_SAPI !== "cli" || !extension_loaded("king") || !extension_loaded("sodium") || !function_exists("king_server_listen")) exit(1); echo "Actual Windows King+sodium ready\\n";';
  const probe = spawnSync(runtime.binary, [...runtime.phpArgs, '-r', code], { encoding: 'utf8', timeout: 15000, windowsHide: true });
  if (probe.error || probe.status !== 0) throw new Error(probe.error?.message || probe.stderr || `PHP exited ${probe.status}`);
  console.log(probe.stdout.trim());
} catch (error) {
  throw new Error(`Windows original-King release is blocked: ${error.message} Build and verify the real Windows King extension, PHP+sodium and app-local VC runtime first. An Electron/Node-only or PHP-streams installer is not a substitute.`);
}
