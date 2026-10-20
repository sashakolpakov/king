import test from 'node:test';
import assert from 'node:assert/strict';
import { MeshClient } from '../src/mesh.js';

const LOW = '00000000-0000-4000-8000-000000000001';
const HIGH = '00000000-0000-4000-8000-000000000002';
const LINK = '00000000-0000-4000-8000-000000000003';
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

function receiver() {
  const mesh = new MeshClient();
  mesh.id = HIGH;
  mesh.neighbors.add(LOW);
  mesh.linkGenerations.set(LOW, LINK);
  const applied = [], sent = [], events = [];
  const pc = {
    remoteDescription: null,
    localDescription: null,
    async setRemoteDescription(description) { this.remoteDescription = description; },
    async addIceCandidate(candidate) { applied.push(candidate); },
    async createAnswer() { return { type: 'answer', sdp: 'test-answer' }; },
    async setLocalDescription(description) { this.localDescription = { ...description, toJSON: () => description }; },
  };
  const record = { id: LOW, pc, link: LINK, candidates: [], closed: false,
    ice: { generated: 0, sent: 0, gatherEndEvents: 0, gated: 0, serializationErrors: 0,
      received: 0, queued: 0, applied: 0, rejected: 0, stale: 0, localTypes: {}, remoteTypes: {} } };
  mesh.links.set(LOW, record);
  mesh.sendSignal = message => { sent.push(message); return true; };
  mesh.diagnostic = (event, details) => events.push({ event, ...details });
  const signal = payload => mesh.receiveSignal({ from: LOW, link: LINK, ...payload });
  return { mesh, pc, record, applied, sent, events, signal };
}

test('ICE before and during an asynchronous remote offer is applied once and the answer is sent', async () => {
  const { pc, record, applied, sent, signal } = receiver();
  const pending = deferred();
  pc.setRemoteDescription = async description => { await pending.promise; pc.remoteDescription = description; };
  await signal({ candidate: { candidate: 'before-offer' } });
  const offer = signal({ description: { type: 'offer', sdp: 'test-offer' } });
  await signal({ candidate: { candidate: 'during-offer' } });
  assert.equal(record.candidates.length, 2);
  assert.deepEqual(applied, []);
  pending.resolve();
  await offer;
  await signal({ candidate: { candidate: 'after-offer' } });
  assert.deepEqual(applied.map(candidate => candidate.candidate), ['before-offer', 'during-offer', 'after-offer']);
  assert.equal(record.candidates.length, 0);
  assert.deepEqual(sent, [{ type: 'signal', to: LOW, link: LINK, description: { type: 'answer', sdp: 'test-answer' } }]);
});

test('ICE arriving while queued candidates drain is retained without blocking answer negotiation', async () => {
  const { pc, applied, sent, signal } = receiver();
  const pending = deferred(), applying = deferred();
  await signal({ candidate: { candidate: 'queued' } });
  pc.addIceCandidate = async candidate => {
    applied.push(candidate);
    if (candidate.candidate === 'queued') { applying.resolve(); await pending.promise; }
  };
  const offer = signal({ description: { type: 'offer', sdp: 'test-offer' } });
  await applying.promise;
  await signal({ candidate: { candidate: 'while-draining' } });
  pending.resolve();
  await offer;
  assert.deepEqual(applied.map(candidate => candidate.candidate), ['queued', 'while-draining']);
  assert.equal(sent.length, 1);
});

test('an edge closed during setRemoteDescription cannot send an obsolete answer', async () => {
  const { pc, record, sent, signal } = receiver();
  const pending = deferred();
  pc.setRemoteDescription = async description => { await pending.promise; pc.remoteDescription = description; };
  const offer = signal({ description: { type: 'offer', sdp: 'test-offer' } });
  record.closed = true;
  pending.resolve();
  await offer;
  assert.deepEqual(sent, []);
});

test('stale generations cannot queue candidates or alter the current remote offer', async () => {
  const { mesh, pc, record, applied } = receiver();
  for (const payload of [{ candidate: { candidate: 'stale' } }, { description: { type: 'offer', sdp: 'stale' } }]) {
    await mesh.receiveSignal({ from: LOW, link: 'retired-generation', ...payload });
  }
  assert.deepEqual(applied, []);
  assert.deepEqual(record.candidates, []);
  assert.equal(pc.remoteDescription, null);
});

test('pre-description candidate storage is bounded even when ICE arrives in a burst', async () => {
  const { record, applied, signal } = receiver();
  await Promise.all(Array.from({ length: 100 }, (_, i) => signal({ candidate: { candidate: `candidate-${i}` } })));
  assert.equal(record.candidates.length, 64);
  await signal({ description: { type: 'offer', sdp: 'test-offer' } });
  assert.equal(applied.length, 64);
});
