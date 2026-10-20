// Opt-in integration check: KINGRT_TEST_DESKTOP=1 bun test desktop/smoke.test.cjs
const { test } = require('node:test');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

test('Electron host starts, exposes the dashboard API and quits cleanly', {
  skip: process.env.KINGRT_TEST_DESKTOP !== '1', timeout: 90000,
}, () => {
  const args = [path.join(__dirname, 'smoke.cjs')];
  if (process.env.KINGRT_TEST_PACKAGED === '1') args.push('--packaged');
  const result = spawnSync('node', args, { encoding: 'utf8', timeout: 75000, env: process.env });
  process.stdout.write(result.stdout || '');
  process.stderr.write(result.stderr || '');
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Desktop smoke exited with status ${result.status}.`);
});
