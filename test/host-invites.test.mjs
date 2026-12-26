import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { inviteAddresses } from '../server/host.mjs';

test('invite addresses respect the host binding and cover only reachable interfaces', () => {
  const interfaces = ['192.0.2.2', '192.0.2.3'];
  assert.deepEqual(inviteAddresses('0.0.0.0', interfaces), { loopback: 'localhost', lanAddresses: interfaces });
  for (const host of ['localhost', '127.0.0.1', '127.0.0.2', '::1']) {
    const { loopback, lanAddresses } = inviteAddresses(host, interfaces);
    assert.equal(new URL(`http://${loopback}:8080/`).hostname, host === '::1' ? '[::1]' : host);
    assert.deepEqual(lanAddresses, []);
  }
  for (const host of ['192.0.2.3', 'host.example']) {
    assert.deepEqual(inviteAddresses(host, interfaces), { loopback: null, lanAddresses: [host] });
  }
  assert.deepEqual(inviteAddresses('2001:db8::1', interfaces), { loopback: null, lanAddresses: ['[2001:db8::1]'] });
});

test('dashboard uses fresh room names, validates input and opens the same room it copies', async () => {
  const read = file => readFile(new URL('../desktop/dashboard.' + file, import.meta.url), 'utf8');
  const [html, script] = await Promise.all([read('html'), read('js')]);
  const pattern = new RegExp('^(?:' + html.match(/id="room"[^>]+pattern="([^"]+)"/)[1] + ')$', 'v');
  class Element extends EventTarget {
    children = [];
    get validity() { return { valid: pattern.test(this.value) }; }
    select() {}
    replaceChildren() { this.children.length = 0; }
    append(...items) { this.children.push(...items); }
  }
  const elements = new Map([...html.matchAll(/ id="([^"]+)"/g)].map(([, id]) => [id, new Element()]));
  const get = id => elements.get(id);
  const actions = [];
  let retries = 0;
  let render;
  const state = { status: 'running', settings: { port: 8080, httpsPort: 8443 }, lanURLs: ['https://192.0.2.2:8443/'] };
  const kingrtHost = {
    onState(callback) { render = callback; }, state: async () => state,
    open(payload) { actions.push(payload); },
    useFreePorts() { retries++; },
    copy(payload) { actions.push(payload); return { copied: true }; },
  };
  runInNewContext(script, {
    window: { kingrtHost }, URL, crypto,
    document: { getElementById: get, createElement: () => new Element() },
  });
  await Promise.resolve();
  const room = get('room'), links = get('lan-links');
  const initial = room.value;
  assert.match(initial, /^room-[0-9a-f]{16}$/);
  get('new-room').dispatchEvent(new Event('click'));
  assert.notEqual(room.value, initial);
  for (const name of ['', 'two words', 'room?other', 'a'.repeat(81)]) {
    room.value = name;
    room.dispatchEvent(new Event('input'));
    assert.equal(get('open-call').disabled, true);
    assert.equal(links.children.length, 0);
  }
  room.value = 'Ab_1-'.repeat(16);
  room.dispatchEvent(new Event('input'));
  assert.equal(get('open-call').disabled, false);
  const [link, copy] = links.children[0].children;
  assert.equal(new URL(link.textContent).searchParams.get('room'), room.value.toLowerCase());
  copy.dispatchEvent(new Event('click'));
  get('room-form').dispatchEvent(new Event('submit'));
  get('copy-local').dispatchEvent(new Event('click'));
  assert.deepEqual(actions.map(({ kind, room }) => [kind, room]), [['lan', 'ab_1-'.repeat(16)], ['local', 'ab_1-'.repeat(16)], ['local', 'ab_1-'.repeat(16)]]);
  render({ ...state, status: 'stopped', lanURLs: [] });
  assert.equal(get('open-call').disabled, true);
  const retry = get('free-ports');
  render({ ...state, status: 'error', lanURLs: [] });
  assert.equal(retry.hidden, true);
  render({ ...state, status: 'error', portConflict: true, lanURLs: [] });
  assert.equal(retry.hidden, false);
  assert.equal(retries, 0);
  retry.dispatchEvent(new Event('click'));
  assert.equal(retries, 1);
  render(state);
  assert.equal(retry.hidden, true);
});

test('temporary listener recovery uses the assigned ports and preserves explicit settings and active calls', async () => {
  const script = await readFile(new URL('../desktop/main.cjs', import.meta.url), 'utf8');
  const require = createRequire(import.meta.url);
  const saved = [], requests = [];
  const app = { requestSingleInstanceLock: () => false, quit() {}, on() {}, getPath: () => '/fixture' };
  const context = {
    __dirname: '/fixture/desktop', process: { env: {} },
    require(name) {
      if (name === 'electron') return { app };
      if (name === './runtime.cjs') return { resolvePhpRuntime: () => ({}) };
      if (name === 'node:fs/promises') return { readFile: async () => '', writeFile: async (_, data) => saved.push(JSON.parse(data)) };
      if (name === 'node:crypto') return { X509Certificate: class { fingerprint256 = 'test'; } };
      return require(name);
    },
  };
  runInNewContext(script, context);
  let failure, stops = 0;
  context.createDesktopHost = async ports => {
    requests.push({ ...ports });
    return {
      lanAddresses: ['192.0.2.2'], address: protocol => ({ port: protocol === 'https' ? 50002 : 50001 }),
      async start() { if (failure) throw failure; },
      async stop() { stops++; },
    };
  };
  const configured = { port: 8100, httpsPort: 8500 };
  const retry = () => context.startHost(undefined, true);
  for (const details of [{ code: 'EADDRINUSE', syscall: 'bind', port: 3478 }, { code: 'EACCES', syscall: 'listen' }]) {
    failure = Object.assign(new Error('startup failed'), details);
    const failed = await context.startHost(configured);
    assert.equal(failed.portConflict, false);
    await assert.rejects(retry(), /only after a port conflict/);
  }
  failure = Object.assign(new Error('port in use'), { code: 'EADDRINUSE', syscall: 'listen', port: 8500 });
  const conflict = await context.startHost(configured);
  assert.equal(conflict.portConflict, true);
  assert.match(conflict.message, /8500/);
  assert.deepEqual(requests.at(-1), configured);
  const writesBeforeRetry = saved.length;
  failure = null;
  const running = await retry();
  assert.deepEqual(requests.at(-1), { port: 0, httpsPort: 0 });
  assert.equal(running.localURL, 'http://localhost:50001/');
  assert.equal(running.lanURLs[0], 'https://192.0.2.2:50002/');
  assert.equal(saved.length, writesBeforeRetry);
  assert.deepEqual({ ...running.settings }, configured);
  const stopsBeforeRetry = stops;
  await assert.rejects(retry(), /only after a port conflict/);
  assert.equal(stops, stopsBeforeRetry);
});
