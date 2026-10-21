import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createMediaSecuritySession,
  decodeProtectedFrameEnvelope,
  MEDIA_SECURITY_SIGNAL_TYPES,
} from '../src/security/session.js';
import { bytesToBase64Url } from '../src/security/core.js';

const plaintext = new Uint8Array([21, 34, 55, 89, 144]);
const context = { runtimePath: 'wlvc_sfu', codecId: 'wlvc_wasm', trackKind: 'video', frameKind: 'keyframe', trackId: 'camera', timestamp: 123456 };

async function exchange(alice, bob) {
  const [aHello, bHello] = await Promise.all([alice.buildHelloSignal(bob.userId), bob.buildHelloSignal(alice.userId)]);
  await Promise.all([bob.handleHelloSignal(alice.userId, aHello.payload), alice.handleHelloSignal(bob.userId, bHello.payload)]);
  const [aKey, bKey] = await Promise.all([alice.buildSenderKeySignal(bob.userId), bob.buildSenderKeySignal(alice.userId)]);
  await Promise.all([bob.handleSenderKeySignal(alice.userId, aKey.payload), alice.handleSenderKeySignal(bob.userId, bKey.payload)]);
  return { aHello, bHello, aKey, bKey };
}

async function pair() {
  const alice = createMediaSecuritySession({ callId: 'king-test', roomId: 'room', userId: 11, deviceId: 'alice', policy: 'required' });
  const bob = createMediaSecuritySession({ callId: 'king-test', roomId: 'room', userId: 22, deviceId: 'bob', policy: 'required' });
  alice.markParticipantSet([22]);
  bob.markParticipantSet([11]);
  await exchange(alice, bob);
  return { alice, bob };
}

test('original King X25519/HKDF sender keys protect binary KPMF audio and WLVC frames', async () => {
  const { alice, bob } = await pair();
  assert.deepEqual(MEDIA_SECURITY_SIGNAL_TYPES, ['media-security/hello', 'media-security/sender-key']);
  assert.equal(alice.canProtectForTargets([22]), true);
  for (const frame of [context, { ...context, codecId: 'wlvc_unknown', trackKind: 'audio', frameKind: 'audio', trackId: 'microphone' }]) {
    const protectedFrame = await alice.protectFrame({ data: plaintext, ...frame });
    const decoded = decodeProtectedFrameEnvelope(protectedFrame.envelope);
    assert.equal(new TextDecoder().decode(new Uint8Array(protectedFrame.envelope, 0, 4)), 'KPMF');
    assert.equal(decoded.header.kex_suite, 'x25519_hkdf_sha256_v1');
    assert.equal(decoded.header.media_suite, 'aes_256_gcm_v1');
    assert.equal(decoded.header.track_kind, frame.trackKind);
    assert.equal(decoded.ciphertext.length, plaintext.length + 16);
    assert.notDeepEqual(decoded.ciphertext.slice(0, plaintext.length), plaintext);
    const decrypted = await bob.decryptProtectedFrameEnvelope({ envelope: protectedFrame.envelope, publisherUserId: 11, ...frame });
    assert.deepEqual(new Uint8Array(decrypted), plaintext);
  }
});

test('optional binary-only output preserves default fields and the exact original KPMF bytes', async t => {
  const { alice, bob } = await pair();
  // Fix the nonce and restore the sequence only inside this equivalence fixture
  // so both result representations encrypt the same input under the same state.
  const random = t.mock.method(globalThis.crypto, 'getRandomValues', target => { target.fill(37); return target; });
  try {
    const sequence = alice.sequence;
    const original = await alice.protectFrame({ data: plaintext, ...context });
    alice.sequence = sequence;
    const binary = await alice.protectFrame({ data: plaintext, ...context, binaryOnly: true });
    assert.deepEqual(Object.keys(original).sort(), ['data', 'envelope', 'protected', 'protectedFrame']);
    assert.deepEqual(Object.keys(binary), ['envelope']);
    assert.deepEqual(new Uint8Array(binary.envelope), new Uint8Array(original.envelope));
    assert.equal(original.protectedFrame, bytesToBase64Url(original.envelope));
    const decoded = decodeProtectedFrameEnvelope(original.envelope);
    assert.deepEqual(decoded.header, original.protected);
    assert.deepEqual(decoded.ciphertext, new Uint8Array(original.data));
    assert.deepEqual(new Uint8Array(await bob.decryptProtectedFrameEnvelope({ envelope: binary.envelope, publisherUserId: 11, ...context })), plaintext);
  } finally { random.mock.restore(); }
});

test('original protection rejects tampering, wrong context, replay and malformed envelopes', async () => {
  const { alice, bob } = await pair();
  const frame = await alice.protectFrame({ data: plaintext, ...context });
  const args = { envelope: frame.envelope, publisherUserId: 11, ...context };
  const damaged = frame.envelope.slice(0);
  new Uint8Array(damaged)[damaged.byteLength - 1] ^= 1;
  await assert.rejects(bob.decryptProtectedFrameEnvelope({ ...args, envelope: damaged }));
  await assert.rejects(bob.decryptProtectedFrameEnvelope({ ...args, timestamp: context.timestamp + 1 }));
  await assert.rejects(bob.decryptProtectedFrameEnvelope({ ...args, trackId: 'other-camera' }));
  await assert.rejects(bob.decryptProtectedFrameEnvelope({ ...args, publisherUserId: 99 }), /wrong_key_id/);
  await assert.rejects(bob.decryptProtectedFrameEnvelope({ ...args, codecId: 'wlvc_ts' }), /unsupported_capability/);
  assert.deepEqual(new Uint8Array(await bob.decryptProtectedFrameEnvelope(args)), plaintext, 'failed authentication must not consume the sequence');
  await assert.rejects(bob.decryptProtectedFrameEnvelope(args), /replay_detected/);
  const badLength = frame.envelope.slice(0);
  new DataView(badLength).setUint32(4, 4097, false);
  assert.throws(() => decodeProtectedFrameEnvelope(badLength), /malformed_protected_frame/);
  assert.throws(() => decodeProtectedFrameEnvelope(frame.envelope.slice(0, 8)), /malformed_protected_frame/);
});

test('original sender-key exchange rejects suite tampering and re-pins roster changes', async () => {
  const { alice, bob } = await pair();
  const wrapped = await alice.buildSenderKeySignal(22);
  assert.ok(wrapped.payload.encrypted_key.length > 20);
  assert.equal('raw_media_key' in wrapped.payload, false);
  await assert.rejects(bob.handleSenderKeySignal(11, { ...wrapped.payload, kex_suite: 'hybrid_x25519_mlkem768_hkdf_sha256_v1' }), /downgrade_attempt/);
  const damaged = { ...wrapped.payload, encrypted_key: wrapped.payload.encrypted_key.slice(0, -3) + 'AAA' };
  await assert.rejects(bob.handleSenderKeySignal(11, damaged));
  alice.markParticipantSet([22, 33]);
  bob.markParticipantSet([11, 33]);
  const previousEpoch = alice.epoch;
  await alice.forceRekey('participant_changed');
  assert.equal(alice.epoch, previousEpoch + 1);
  await assert.rejects(alice.buildSenderKeySignal(22), /participant_set_mismatch/);
  await exchange(alice, bob);
  const frame = await alice.protectFrame({ data: plaintext, ...context });
  assert.deepEqual(new Uint8Array(await bob.decryptProtectedFrameEnvelope({ envelope: frame.envelope, publisherUserId: 11, ...context })), plaintext);
  bob.markPeerRemoved(11);
  await assert.rejects(bob.decryptProtectedFrameEnvelope({ envelope: frame.envelope, publisherUserId: 11, ...context }), /wrong_key_id/);
});

test('original pending sender-key and unsupported-hybrid paths fail closed', async () => {
  const { alice } = await pair();
  const freshBob = createMediaSecuritySession({ callId: 'king-test', roomId: 'room', userId: 22, deviceId: 'fresh-bob' });
  freshBob.markParticipantSet([11]);
  const hello = await freshBob.buildHelloSignal(11);
  await alice.handleHelloSignal(22, hello.payload);
  const key = await alice.buildSenderKeySignal(22);
  assert.equal(await freshBob.handleSenderKeySignal(11, key.payload), false, 'key waits for its matching hello');
  await freshBob.handleHelloSignal(11, (await alice.buildHelloSignal(22)).payload);
  assert.equal(freshBob.peers.get(11).state, 'active');
  const hybrid = createMediaSecuritySession({ callId: 'king-test', roomId: 'room', userId: 44, kexPolicy: 'hybrid_required' });
  assert.equal(await hybrid.ensureReady(), false);
  await assert.rejects(hybrid.protectFrame({ data: plaintext, ...context }), /unsupported_capability/);
  const telemetry = alice.telemetrySnapshot();
  assert.equal(telemetry.kex_family, 'classical');
  for (const name of ['raw_media_key', 'private_key', 'shared_secret', 'plaintext_frame']) assert.equal(name in telemetry, false);
});
