import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAuditStats, installAudit } from '../src/audit.js';

const fields = ['completedAudio', 'concealedAudio', 'completedConcealedAudio', 'audioUnderruns', 'audioSkipped'];
const stats = { decodedAudio: 30, playedAudio: 25, completedAudio: 23, concealedAudio: 4,
  completedConcealedAudio: 3, audioUnderruns: 2, audioSkipped: 1, audioLevel: 0.1,
  audioState: 'running', videoCodec: 'vp8', audioSuspended: false, media: 'PRIVATE_MEDIA' };

test('old heads retain the original audit schema and optional fields require explicit advertisement', () => {
  const legacy = buildAuditStats(stats);
  assert.deepEqual(legacy, { decodedAudio: 30, playedAudio: 25, audioLevel: 0.1, audioState: 'running', videoCodec: 'vp8', audioSuspended: false });
  for (const advertisement of [null, 'completedAudio', {}, []]) assert.deepEqual(buildAuditStats(stats, advertisement), legacy);
  assert.deepEqual(buildAuditStats(stats, ['completedAudio', 'media']), { ...legacy, completedAudio: 23 });
  const modern = buildAuditStats(stats, fields);
  for (const key of fields) assert.equal(modern[key], stats[key]);
  assert.ok(!JSON.stringify(modern).includes('PRIVATE_MEDIA'));
});

test('playout counters preserve zero and the safe bound while rejecting invalid numeric content', () => {
  for (const key of fields) {
    assert.deepEqual(buildAuditStats({ [key]: 0 }, fields), { [key]: 0 });
    assert.deepEqual(buildAuditStats({ [key]: Number.MAX_SAFE_INTEGER }, fields), { [key]: Number.MAX_SAFE_INTEGER });
    for (const value of [-1, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, '5', null, { media: 'private' }]) assert.deepEqual(buildAuditStats({ [key]: value }, fields), {});
  }
});

async function fixture(t, config) {
  const originals = new Map(['fetch', 'document', 'window', 'setInterval', 'clearInterval'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const restore = () => {
    for (const [key, descriptor] of originals) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key]; }
  };
  t.after(restore);
  const messages = [], notices = [];
  let tick, pagehide, cleared = false;
  Object.assign(globalThis, {
    fetch: async () => ({ json: async () => config }),
    document: { createElement: () => ({}), querySelector: () => ({ append: notice => notices.push(notice) }) },
    window: { addEventListener: (event, callback) => { if (event === 'pagehide') pagehide = callback; } },
    setInterval: callback => { tick = callback; return 42; },
    clearInterval: id => { if (id === 42) cleared = true; },
  });
  const mesh = { id: 'participant', state: 'joined', runtimeVersion: 'core-v3-opus', stats, links: new Map(), sendSignal: message => messages.push(message) };
  await installAudit(mesh);
  return { messages, notices, tick: () => tick?.(), pagehide: () => pagehide?.(), cleared: () => cleared };
}

test('installed audit negotiates playout counters and runtime version independently', async t => {
  const audit = await fixture(t, { auditEnabled: true, auditRuntimeVersions: ['core-v3-opus'], auditFields: fields });
  audit.tick();
  assert.equal(audit.messages.length, 1);
  assert.equal(audit.messages[0].sample.runtimeVersion, 'core-v3-opus');
  for (const key of fields) assert.equal(audit.messages[0].sample.stats[key], stats[key]);
  assert.equal(audit.notices.length, 1);
  audit.pagehide(); assert.equal(audit.cleared(), true);
});

test('installed audit against an old head omits new fields and an unadvertised runtime tag', async t => {
  const audit = await fixture(t, { auditEnabled: true });
  audit.tick();
  assert.equal(audit.messages.length, 1);
  assert.equal(Object.hasOwn(audit.messages[0].sample, 'runtimeVersion'), false);
  for (const key of fields) assert.equal(Object.hasOwn(audit.messages[0].sample.stats, key), false);
});

test('audit remains disabled without explicit opt-in', async t => {
  const audit = await fixture(t, { auditFields: fields, auditRuntimeVersions: ['core-v3-opus'] });
  audit.tick();
  assert.equal(audit.messages.length, 0);
  assert.equal(audit.notices.length, 0);
});
