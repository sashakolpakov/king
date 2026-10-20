import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createCoordinator } from '../server/coordinator.mjs';

const modern = { vp8: true, audio: { pcm: true, opus: { encode: [16000, 48000], decode: [16000, 48000] } } };
const pcm = { vp8: false, audio: { pcm: true, opus: { encode: [], decode: [] } } };
const clone = value => JSON.parse(JSON.stringify(value));

async function fixture(t) {
  const coordinator = createCoordinator({ port: 0, host: '127.0.0.1' });
  await coordinator.start(); t.after(() => coordinator.stop());
  const url = `http://127.0.0.1:${coordinator.address().port}`;
  async function connect() {
    const ws = new WebSocket(url.replace('http:', 'ws:') + '/signal');
    const pending = [], waiters = new Set(); ws.received = [];
    ws.on('message', bytes => {
      const message = JSON.parse(bytes.toString()); ws.received.push(message);
      for (const waiter of waiters) if (waiter.predicate(message)) {
        waiters.delete(waiter); clearTimeout(waiter.timer); waiter.resolve(message); return;
      }
      pending.push(message);
    });
    ws.next = predicate => {
      const index = pending.findIndex(predicate);
      if (index >= 0) return Promise.resolve(pending.splice(index, 1)[0]);
      return new Promise((resolve, reject) => {
        const waiter = { predicate, resolve };
        waiter.timer = setTimeout(() => { waiters.delete(waiter); reject(new Error('Missing coordinator message')); }, 2000);
        waiters.add(waiter);
      });
    };
    ws.json = value => ws.send(JSON.stringify(value));
    await once(ws, 'open');
    t.after(() => { for (const waiter of waiters) clearTimeout(waiter.timer); ws.terminate(); });
    return ws;
  }
  async function join(name, capabilities, room = 'caps') {
    const ws = await connect();
    ws.json({ type: 'join', protocol: 2, room, name, ...(capabilities === undefined ? {} : { capabilities }) });
    ws.welcome = await ws.next(message => message.type === 'welcome');
    return ws;
  }
  return { coordinator, url, connect, join };
}

test('admission advertises capability support while preserving joins without metadata', async t => {
  const { url, join } = await fixture(t);
  const config = await (await fetch(url + '/api/config')).json();
  assert.equal(config.joinCapabilities, true); assert.equal(config.protocolVersion, 2);
  const legacy = await join('Legacy');
  assert.equal(legacy.welcome.joinCapabilities, true);
  assert.equal(Object.hasOwn(legacy.welcome.peers[0], 'capabilities'), false);
  const member = await join('Modern', modern);
  assert.deepEqual(member.welcome.peers.find(peer => peer.id === member.welcome.id).capabilities, modern);
  assert.equal(Object.hasOwn(member.welcome.peers.find(peer => peer.id === legacy.welcome.id), 'capabilities'), false);
  const roster = await legacy.next(message => message.type === 'topology' && message.peers.length === 2);
  assert.deepEqual(roster.peers.find(peer => peer.id === member.welcome.id).capabilities, modern);
});

test('strict malformed capability metadata cannot create rooms or mutate admitted membership', async t => {
  const { coordinator, connect } = await fixture(t);
  const ws = await connect();
  const invalid = [null, [], {}, { ...modern, vp8: 'yes' }, { ...modern, extra: true },
    { vp8: true, audio: { ...modern.audio, pcm: false } },
    { vp8: true, audio: { ...modern.audio, extra: 1 } },
    { vp8: true, audio: { pcm: true, opus: { encode: [16000, 16000], decode: [] } } },
    { vp8: true, audio: { pcm: true, opus: { encode: [44100], decode: [] } } },
    { vp8: true, audio: { pcm: true, opus: { encode: [16000, 48000, 16000], decode: [] } } },
    { vp8: true, audio: { pcm: true, opus: { encode: '16000', decode: [] } } },
    { vp8: true, audio: { pcm: true, opus: { encode: [], decode: [], extra: true } } },
    { vp8: true, audio: { pcm: true, opus: { encode: [] } } }];
  for (const capabilities of invalid) {
    ws.json({ type: 'join', protocol: 2, room: 'bad', name: 'Invalid', capabilities });
    assert.equal((await ws.next(message => message.type === 'error')).code, 'invalid_capabilities');
    assert.equal(coordinator.rooms.size, 0);
  }
  ws.json({ type: 'capabilities', capabilities: modern });
  assert.equal((await ws.next(message => message.type === 'error')).code, 'not_joined');
  ws.json({ type: 'join', protocol: 2, room: 'valid', name: 'Valid', capabilities: modern });
  const welcome = await ws.next(message => message.type === 'welcome');
  const room = coordinator.rooms.get('valid'), epoch = room.epoch;
  for (const capabilities of invalid) {
    ws.json({ type: 'capabilities', capabilities });
    assert.equal((await ws.next(message => message.type === 'error')).code, 'invalid_capabilities');
    assert.deepEqual(room.members.get(welcome.id).capabilities, modern);
    assert.equal(room.epoch, epoch);
  }
  ws.json({ type: 'capabilities', capabilities: pcm, id: 'forged-other-member' });
  assert.equal((await ws.next(message => message.type === 'error')).code, 'invalid_capabilities');
  assert.deepEqual(room.members.get(welcome.id).capabilities, modern);
  ws.json({ type: 'join', protocol: 2, room: 'another', name: 'Invalid rejoin', capabilities: null });
  assert.equal((await ws.next(message => message.type === 'error')).code, 'invalid_capabilities');
  assert.equal(coordinator.rooms.size, 1); assert.equal(room.members.size, 1);
});

test('codec updates broadcast within one room without topology churn and persist in future rosters', async t => {
  const { coordinator, join } = await fixture(t);
  const first = await join('Modern', modern), second = await join('Observer'), outside = await join('Other room', modern, 'outside');
  await first.next(message => message.type === 'topology' && message.peers.length === 2);
  const room = coordinator.rooms.get('caps'), epoch = room.epoch;
  const topology = room.topology, links = room.links, linkSnapshot = [...links];
  const beforeTopologies = first.received.filter(message => message.type === 'topology').length;
  first.json({ type: 'capabilities', capabilities: pcm });
  for (const ws of [first, second]) {
    const message = await ws.next(value => value.type === 'capabilities');
    assert.deepEqual(message, { type: 'capabilities', id: first.welcome.id, capabilities: pcm });
  }
  assert.equal(room.epoch, epoch); assert.equal(room.topology, topology); assert.equal(room.links, links);
  assert.deepEqual([...room.links], linkSnapshot);
  assert.equal(first.received.filter(message => message.type === 'topology').length, beforeTopologies);
  // A later invalid message is an ordered barrier after the duplicate update.
  first.json({ type: 'capabilities', capabilities: clone(pcm) });
  first.json({ type: 'capabilities', capabilities: { ...pcm, forbidden: true } });
  await first.next(message => message.type === 'error');
  assert.equal(first.received.filter(message => message.type === 'capabilities').length, 1);
  assert.deepEqual(room.members.get(first.welcome.id).capabilities, pcm);
  outside.json({ type: 'capabilities', capabilities: null });
  await outside.next(message => message.type === 'error');
  assert.equal(outside.received.some(message => message.type === 'capabilities'), false);
  const newcomer = await join('Newcomer', modern);
  assert.deepEqual(newcomer.welcome.peers.find(peer => peer.id === first.welcome.id).capabilities, pcm);
  const later = await second.next(message => message.type === 'topology' && message.peers.length === 3);
  assert.deepEqual(later.peers.find(peer => peer.id === first.welcome.id).capabilities, pcm);
});
