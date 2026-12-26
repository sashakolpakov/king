import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import { newRoom, readRoom, roomLinks } from '../src/rooms.js';
import { MediaRuntime } from '../src/media.js';
import { MeshClient } from '../src/mesh.js';
import { KIND } from '../src/media-kinds.js';

test('room input matches the PHP scope, rejecting invalid and cross-host invites', () => {
  const origin = 'https://host.example';
  assert.match(newRoom(), /^room-[a-f0-9]{16}$/);
  assert.equal(readRoom(' Team_AB-1 ', origin), 'team_ab-1');
  assert.equal(readRoom(origin + '/?room=Team_AB-1', origin), 'team_ab-1');
  for (const text of ['', 'two words', 'a'.repeat(81), 'https://', 'https://host.example:8443/?room=a',
    'https://elsewhere.example/?room=foo', origin + '/?room=x&room=y', origin + '/?room=',
    origin + '/connection-test.html?room=abc']) assert.throws(() => readRoom(text, origin));
});

test('invite URLs exclude unrelated query data and separate local and LAN addresses', () => {
  const config = { httpsPort: 4443, lanAddresses: ['192.0.2.1', '192.0.2.2', '192.0.2.2', '127.0.0.1'] };
  const location = new URL('http://localhost:8000/?room=abc&probe=true#debug');
  assert.deepEqual(roomLinks(location, 'room-a', config).map(link => link.url.href), [
    'https://192.0.2.1:4443/?room=room-a', 'https://192.0.2.2:4443/?room=room-a', 'http://localhost:8000/?room=room-a',
  ]);
  assert.equal(roomLinks(location, 'room-a')[0].label, 'This computer only');
  const publicHost = new URL('https://host.example/?token=secret');
  assert.deepEqual(roomLinks(publicHost, 'abc', config).map(link => link.url.href), ['https://host.example/?room=abc']);
});

test('chat does not report a successful enqueue when the last channel closes during encryption', async t => {
  const mesh = new MeshClient();
  Object.assign(mesh, { id: '1', room: 'room', callId: 'call', wantConnected: true });
  mesh.setupGossip();
  mesh.ensureLink = () => {};
  mesh.applyRoster({ room_id: 'room', participants: [{ user: { id: '2' } }] });
  mesh.reconcile({ type: 'topology_hint', lane: 'ops', room_id: 'room', call_id: 'call', peer_id: '1',
    topology_epoch: 1, ttl: 2, neighbors: [{ peer_id: '2', transport: 'rtc_datachannel', codec: 'iibin', link_generation: '1' }] });
  const channel = { readyState: 'open', close() {} };
  mesh.links.set('2', { channel, pc: { close() {} }, sender: { enqueue: () => true, close() {} } });
  t.after(() => mesh.leave());
  const encrypted = Promise.withResolvers();
  mesh.security = { protect: () => encrypted.promise, close() {} };
  const frame = { kind: KIND.CHAT, payload: new TextEncoder().encode('hello') };
  const send = mesh.publish(frame);
  channel.readyState = 'closed';
  encrypted.resolve(new Uint8Array(128));
  assert.equal(await send, false);
  channel.readyState = 'open';
  assert.equal(await mesh.publish(frame), true);
});

// Exercise the actual lobby handlers and mesh lifecycle without opening sockets.
// Browser acceptance separately covers layout, permissions and real RTC channels.
test('preview cancellation, listener join, chat, invites and teardown share the same room', async t => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  class Element extends EventTarget {
    children = [];
    elements = [];
    value = '';
    textContent = '';
    dataset = {};
    classes = new Set();
    classList = {
      add: key => this.classes.add(key),
      remove: key => this.classes.delete(key),
      toggle: (key, active) => active ? this.classes.add(key) : this.classes.delete(key),
    };
    setAttribute(key, value) { this[key] = value; }
    select() {}
    focus() {}
    reportValidity() { return true; }
    requestSubmit() { this.onsubmit(new Event('submit')); }
    showModal() { this.open = true; }
    close() { this.open = false; }
    append(...children) { this.children.push(...children); }
    remove() {}
    replaceChildren(...children) {
      this.children = children;
      this.options = children;
      this.value = children[0]?.value || '';
    }
  }
  const elements = new Map([...html.matchAll(/<[^>]+\bid="([^"]+)"[^>]*>/g)].map(([tag, id]) => [id,
    Object.assign(new Element(), { hidden: tag.includes(' hidden'), checked: tag.includes(' checked') })]));
  const $ = id => elements.get(id);
  $('join-form').elements = ['name', 'room', 'new-room', 'join', 'listen', 'cancel'].map($);
  $('preview').parentElement = new Element();
  const grant = Promise.withResolvers();
  const window = Object.assign(new EventTarget(), { isSecureContext: true });
  class Stream {
    constructor(tracks = []) { this.tracks = tracks; }
    getTracks() { return this.tracks; }
    getAudioTracks() { return []; }
    getVideoTracks() { return []; }
  }
  const capture = t.mock.fn(() => grant.promise);
  const globals = {
    window, document: Object.assign(new EventTarget(), { getElementById: $, createElement: () => new Element(),
      querySelector: selector => selector === 'dialog[open]' && [...elements.values()].find(element => element.open) }),
    location: new URL('https://example.org/?room=MyRoom'), navigator: { mediaDevices: { getUserMedia: capture } },
    MediaStream: Stream, Option: class { constructor(label, value) { this.value = value; } },
    cancelAnimationFrame() {}, localStorage: { getItem() {}, setItem() {} },
  };
  t.after(async () => { if (window.__kingrt?.mesh.wantConnected) await window.__kingrt.mesh.leave(); });
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]);
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  t.mock.method(MediaRuntime.prototype, 'startAudio', async () => {});
  await import('../src/app.js');
  const app = window.__kingrt, { mesh } = app;
  mesh.bootstrapSession = async () => {};
  mesh.connect = () => {
    clearTimeout(mesh.joinTimeout); mesh.id = '1'; mesh.setState('joined');
    mesh.initialJoin.resolve(); mesh.initialJoin = null;
  };
  assert.equal($('room').value, 'myroom');
  const preview = $('preview-button').onclick();
  assert.equal($('join').disabled, true);
  await $('cancel').onclick();
  $('name').value = 'Guest';
  $('listen').onclick();
  await setImmediate();
  assert.equal($('join-error').textContent, '');
  assert.equal(app.joined, true);
  assert.equal(capture.mock.callCount(), 1, 'listen-only join did not request devices');
  const stale = { stop: t.mock.fn() };
  grant.resolve(new Stream([stale]));
  await preview;
  assert.equal(stale.stop.mock.callCount(), 1);
  assert.deepEqual(app.stream.getTracks(), []);
  assert.equal($('toggle-mic')['aria-pressed'], 'false');
  assert.equal($('toggle-camera')['aria-pressed'], 'false');
  await $('invite').onclick();
  assert.equal($('invite-url').value, 'https://example.org/?room=myroom');
  $('invite-dialog').close();
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  mesh.peers.set('2', { id: '2', name: 'Peer', microphone: true });
  mesh.emitPeers();
  const tile = $('tiles').children[0], pin = tile.children.find(child => child.className === 'peer-pin');
  const mute = tile.children.find(child => child.className === 'peer-mute');
  const audio = { level: .2, lastReceivedAt: Date.now() };
  mesh.media.audioPeers.set('2', audio);
  t.mock.timers.tick(125);
  assert.ok(tile.classes.has('audio-active'), 'fresh decoded audio highlights the speaker');
  mute.dispatchEvent(new Event('click'));
  t.mock.timers.tick(125);
  assert.ok(!tile.classes.has('audio-active'), 'muted playback clears the highlight');
  mute.dispatchEvent(new Event('click'));
  audio.lastReceivedAt = Date.now();
  t.mock.timers.tick(125);
  assert.ok(tile.classes.has('audio-active'));
  t.mock.timers.tick(1000);
  assert.ok(!tile.classes.has('audio-active'), 'stale audio cannot leave a participant highlighted');
  mesh.media.audioPeers.clear();
  pin.onclick();
  assert.ok(tile.classes.has('pinned'));
  assert.ok($('tiles').classes.has('focused'));
  assert.equal(pin['aria-pressed'], 'true');
  const escape = () => window.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' }));
  $('invite-dialog').showModal();
  escape();
  assert.equal(pin['aria-pressed'], 'true', 'Escape belongs to the open dialog');
  $('invite-dialog').close();
  escape();
  assert.equal(pin['aria-pressed'], 'false');
  pin.onclick();
  mesh.emit('chat', { peerId: '2', text: '<b>hello</b>' });
  assert.equal($('unread').textContent, '1');
  assert.equal($('messages').children[0].children[1], '<b>hello</b>');
  $('toggle-chat').onclick();
  $('message').value = 'draft';
  await $('chat-form').onsubmit(new Event('submit'));
  assert.equal($('message').value, 'draft');
  $('details').onclick();
  assert.equal($('peer-list').children.length, 1);
  mesh.peers.clear();
  mesh.emitPeers();
  assert.ok(!$('tiles').classes.has('focused'), 'losing the pinned guest restores the grid');
  // Restore real timers before leaving so the media and mesh intervals
  // started before the mock clock can be cleared.
  t.mock.timers.reset();
  await $('leave').onclick();
  assert.equal(app.joined, false);
  assert.equal($('messages').children.length, 0);
  assert.equal($('message').value, '');
  assert.equal($('lobby').hidden, false);
  assert.equal($('mesh-dialog').open, false);
  assert.equal(mesh.media, null);
});
