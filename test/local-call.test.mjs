import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { setImmediate as turn } from 'node:timers/promises';
import { createLocalCall } from '../scripts/local-call.mjs';

function harness(options = {}) {
  const children = [], signals = [], controls = [], writes = [], output = [];
  const call = createLocalCall({ root: '/kingrt-fixture', env: {}, platform: 'darwin', startupTimeoutMs: 1000, stopTimeoutMs: 10,
    spawn(executable, args, settings) {
      const child = new EventEmitter();
      Object.assign(child, { pid: 40000 + children.length, stdout: new PassThrough(), stderr: new PassThrough(), executable, args, settings });
      child.finish = (code = 0) => { if (!child.exited) { child.exited = true; child.emit('exit', code, null); } };
      children.push(child); return child;
    },
    signal(child, value) { signals.push({ pid: child.pid, value }); if (value === 'SIGKILL' || !options.ignoreTerm) child.finish(); },
    control: async (path, value) => controls.push({ path, value }),
    persist: async (path, value) => writes.push({ path, value }), output: line => output.push(line),
    ...options,
  });
  return { call, children, signals, controls, writes, output };
}
const info = { room: 'sputnik-local', local: 'http://localhost:8080/?room=sputnik-local', lan: [],
  directory: '/kingrt-fixture/test-results/session', controlPath: '/kingrt-fixture/test-results/session/control.jsonl' };
function headReady(child, visible = true) {
  const line = `KINGRT_LIVE_READY ${JSON.stringify(info)}\n`;
  child.stdout.write(line.slice(0, 20)); child.stdout.write(line.slice(20));
  if (visible) child.stdout.write('The real-device browser session is open and stays open. Join when ready.\n');
}
function botReady(child, name) {
  child.stdout.write(`SPUTNIK_READY ${JSON.stringify({ name, url: info.local, controlPath: `${info.directory}/${name.toLowerCase()}-control.jsonl` })}\n`);
}

test('local command waits for the visible window and both Sputniks, then writes shared-PID metadata', async () => {
  const state = harness(), { call, children } = state;
  assert.equal(children.length, 1); headReady(children[0], false); await turn();
  assert.equal(children.length, 1, 'head HTTP readiness alone must not claim a visible window');
  children[0].stdout.write('The real-device browser session is open and stays open. Join when ready.\n'); await turn();
  assert.equal(children.length, 2);
  assert.equal(children[0].settings.env.KINGRT_LIVE_BROWSER, '1');
  assert.equal(children[1].settings.env.KINGRT_SPUTNIK_NAMES, 'Sputnik1,Sputnik2');
  assert.equal(children[1].settings.env.KINGRT_SPUTNIK_TONE, '1');
  assert.equal(children[1].settings.env.KINGRT_SPUTNIK_URL, info.local);
  assert.ok(children.every(child => child.settings.detached && child.settings.shell === false));
  botReady(children[1], 'Sputnik1'); botReady(children[1], 'Sputnik1'); await turn();
  assert.equal(state.writes.length, 0, 'duplicate first-peer readiness cannot substitute for the second peer');
  botReady(children[1], 'Sputnik2'); const metadata = await call.ready;
  assert.equal(metadata.status, 'ready'); assert.equal(metadata.headPid, children[0].pid);
  assert.deepEqual(metadata.bots.map(bot => bot.pid), [children[1].pid, children[1].pid]);
  assert.equal(metadata.sharedSputnikBrowser, true);
  assert.equal(state.controls.length, 0, 'the launcher must never autojoin the human or start capture through a control command');
  await call.stop(); assert.deepEqual(await call.closed, { exitCode: 0 });
  assert.ok(children.every(child => child.exited));
  assert.deepEqual(state.controls.map(({ value }) => value.action).sort(), ['stop', 'stop-all']);
  assert.equal(state.writes.at(-1).value.status, 'stopped');
  await call.stop(); assert.equal(state.signals.length, 2, 'cleanup is idempotent');
});

test('host failure rejects startup and never launches Sputniks', async () => {
  const state = harness();
  state.children[0].stderr.write('Required native runtime missing\n'); state.children[0].finish(1);
  await assert.rejects(state.call.ready, /Required native runtime missing/);
  assert.deepEqual(await state.call.closed, { exitCode: 1 });
  assert.equal(state.children.length, 1); assert.equal(state.writes.length, 0);
});

test('a Sputnik exit after readiness shuts down the host and marks only this session stopped', async () => {
  const state = harness(); headReady(state.children[0]); await turn();
  botReady(state.children[1], 'Sputnik1'); botReady(state.children[1], 'Sputnik2'); await state.call.ready;
  state.children[1].finish(2); assert.deepEqual(await state.call.closed, { exitCode: 1 });
  assert.ok(state.children.every(child => child.exited));
  assert.equal(state.writes.at(-1).value.status, 'stopped');
});

test('startup timeout terminates the owned child instead of leaving an idle launcher', async () => {
  const state = harness({ startupTimeoutMs: 15 });
  await assert.rejects(state.call.ready, /startup did not complete/);
  assert.deepEqual(await state.call.closed, { exitCode: 1 });
  assert.ok(state.children.every(child => child.exited));
});

test('cleanup escalates only its own unresponsive child after the grace period', async () => {
  const state = harness({ ignoreTerm: true });
  const rejected = assert.rejects(state.call.ready, /Canceled before browser readiness/);
  await state.call.stop('Canceled before browser readiness'); await rejected;
  assert.deepEqual(state.signals, [{ pid: state.children[0].pid, value: 'SIGTERM' }, { pid: state.children[0].pid, value: 'SIGKILL' }]);
  assert.ok(state.children[0].exited);
});

test('malformed Sputnik readiness fails closed and closes both created child groups', async () => {
  const state = harness(); headReady(state.children[0]); await turn();
  state.children[1].stdout.write('SPUTNIK_READY {"name":"Unexpected","url":"http://elsewhere","controlPath":"/other/file"}\n');
  await assert.rejects(state.call.ready, /Invalid Sputnik readiness/);
  assert.deepEqual(await state.call.closed, { exitCode: 1 });
  assert.ok(state.children.every(child => child.exited)); assert.equal(state.writes.length, 0);
});

test('routine metrics and oversized child messages cannot grow launcher console output indefinitely', async () => {
  const state = harness();
  for (let index = 0; index < 100; index++) {
    state.children[0].stdout.write(`LIVE_METRICS ${'x'.repeat(1000)}\n`);
    state.children[0].stderr.write(`${'x'.repeat(2000)}\n`);
  }
  assert.equal(state.output.length, 17); assert.ok(state.output.every(line => line.length <= 1010));
  const rejected = assert.rejects(state.call.ready, /Fixture complete/);
  await state.call.stop('Fixture complete'); await rejected;
});

test('an unconfirmed process exit is reported as cleanup failure', async () => {
  const state = harness({ stopTimeoutMs: 5, signal() {} });
  const rejected = assert.rejects(state.call.ready, /Fixture complete/);
  await state.call.stop('Fixture complete'); await rejected;
  assert.deepEqual(await state.call.closed, { exitCode: 1 });
  assert.ok(state.output.some(line => line.includes('owned process did not exit')));
});
