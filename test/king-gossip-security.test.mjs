import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IIBINEncoder, MessageType } from '../src/kingrt/iibin-wasm.js';
import { KIND } from '../src/packet.js';
import { createKingGossipSecurity } from '../src/security/gossip.js';

const frame = (origin = 1, sequence = 0, options = {}) => ({ origin: String(origin), kind: KIND.AUDIO, sequence, timestamp: 1_000_000 + sequence * 40_000, width: 0, height: 0, sampleRate: 16000, key: false, payload: new Uint8Array(1280).fill(sequence % 251), ...options });

async function network(ids = [1, 2], contexts = {}, { now, drop = () => false } = {}) {
  const nodes = new Map(), messages = [], sent = [];
  const add = async id => {
    const node = createKingGossipSecurity({ now, onSignal: (target, signal) => {
      const message = { from: id, target, signal }; sent.push(message);
      if (!drop(message)) messages.push(message);
      return true;
    } });
    await node.start({ callId: 'call', roomId: contexts[id] || 'room', userId: id });
    nodes.set(id, node);
    return node;
  };
  const pump = async () => {
    let budget = 500;
    while (messages.length) {
      assert.ok(--budget > 0, 'hello replies must converge without an echo loop');
      const message = messages.shift();
      await nodes.get(message.target)?.handleSignal(message.from, message.signal);
    }
  };
  for (const id of ids) await add(id);
  for (const id of ids) await nodes.get(id).updateParticipants(ids.filter(peer => peer !== id));
  await pump();
  return { nodes, messages, sent, pump, add, close: () => { for (const node of nodes.values()) node.close(); } };
}

test('original sessions converge over directed gossip and return only authenticated inner metadata', async () => {
  const net = await network([1, 2, 3]);
  try {
    for (const node of net.nodes.values()) assert.equal(node.readyForTargets(), true);
    const input = frame(1, 7);
    const envelope = await net.nodes.get(1).protect(input);
    assert.equal(envelope instanceof Uint8Array, true);
    const received = await net.nodes.get(2).decrypt({ ...input, sequence: 0xffffffff, width: 320, sampleRate: 48000, payload: envelope });
    assert.deepEqual(received, input, 'unauthenticated routing hints cannot change the delivered sequence/dimensions/sample rate');
    const diagnostics = net.nodes.get(2).diagnostics();
    assert.equal(diagnostics.state, 'ready');
    assert.equal(diagnostics.decryptedFrames, 1);
    assert.equal('senderKey' in diagnostics, false);
    assert.equal(await net.nodes.get(2).handleSignal(999, { type: 'media-security/hello', target_user_id: 2, payload: {} }), false);
    await Promise.all([...net.nodes.values()].map(node => node.refresh()));
    await net.pump();
    assert.ok([...net.nodes.values()].every(node => node.readyForTargets()), 'refresh must not regress an active session or echo endlessly');
  } finally { net.close(); }
});

test('raw Opus uses original encrypted sessions with authenticated kind and 48 kHz metadata', async () => {
  const net = await network();
  try {
    const alice = net.nodes.get(1), bob = net.nodes.get(2);
    const input = frame(1, 10, { kind: KIND.OPUS, sampleRate: 48000, payload: new Uint8Array(160).fill(37) });
    const envelope = await alice.protect(input);
    assert.equal(String.fromCharCode(...envelope.subarray(0, 4)), 'KPMF');
    assert.deepEqual(await bob.decrypt({ ...input, payload: envelope }), input);
    for (const overrides of [{ sampleRate: 16000 }, { payload: new Uint8Array(4097) }, { payload: new Uint8Array(0) }])
      await assert.rejects(alice.protect({ ...input, ...overrides }));
    const changed = { ...input, sequence: 11, timestamp: input.timestamp + 40000 };
    const ciphertext = await alice.protect(changed);
    await assert.rejects(bob.decrypt({ ...changed, kind: KIND.AUDIO, payload: ciphertext }), /authenticated_metadata_mismatch/);
  } finally { net.close(); }
});

test('gossip uses binary-only results without scratch-buffer aliasing across queued frame sizes', async () => {
  const net = await network();
  try {
    const alice = net.nodes.get(1), bob = net.nodes.get(2), options = [];
    const protect = alice.session.protectFrame.bind(alice.session);
    alice.session.protectFrame = input => { options.push(input.binaryOnly); return protect(input); };
    const inputs = [frame(1, 60), frame(1, 61), frame(1, 62, { kind: KIND.WLVC, width: 320, height: 192, key: true, payload: new Uint8Array(200000).fill(91) })];
    const encrypted = await Promise.all(inputs.map(input => alice.protect(input)));
    assert.deepEqual(options, [true, true, true]);
    const copies = encrypted.map(envelope => envelope.slice());
    await alice.protect(frame(1, 63));
    assert.deepEqual(encrypted, copies, 'later encoder reuse cannot mutate previously returned ciphertext');
    const received = await Promise.all(inputs.map((input, index) => bob.decrypt({ ...input, payload: encrypted[index] })));
    assert.deepEqual(received, inputs);
  } finally { net.close(); }
});

test('fatal inner-key validation recovers after malformed UTF-8 before a valid frame', async () => {
  const net = await network();
  try {
    const alice = net.nodes.get(1), bob = net.nodes.get(2), input = frame(1, 70);
    const inner = new Uint8Array(new IIBINEncoder().encode({ type: MessageType.VOICE_MESSAGE, timestamp: input.timestamp, data: input }));
    const key = new TextEncoder().encode('origin');
    const offset = inner.findIndex((_, index) => key.every((byte, subindex) => inner[index + subindex] === byte));
    assert.ok(offset > 0); inner[offset] = 0xff;
    const malformed = await alice.session.protectFrame({ data: inner, runtimePath: 'wlvc_sfu', codecId: 'wlvc_unknown', trackKind: 'audio', frameKind: 'audio', trackId: 'audio', timestamp: input.timestamp, binaryOnly: true });
    await assert.rejects(bob.decrypt({ ...input, payload: new Uint8Array(malformed.envelope) }));
    const next = frame(1, 71), encrypted = await alice.protect(next);
    assert.deepEqual(await bob.decrypt({ ...next, payload: encrypted }), next);
  } finally { net.close(); }
});

test('bounded reorder decrypts a reversed pair and serializes concurrent replay attempts', async () => {
  const net = await network();
  try {
    const [alice, bob] = [net.nodes.get(1), net.nodes.get(2)];
    const older = frame(1, 10), newer = frame(1, 11);
    const a = await alice.protect(older), b = await alice.protect(newer);
    const delivered = [];
    await Promise.all([
      bob.decrypt({ ...newer, payload: b }).then(value => delivered.push(value.sequence)),
      bob.decrypt({ ...older, payload: a }).then(value => delivered.push(value.sequence)),
    ]);
    assert.deepEqual(delivered, [10, 11]);
    const next = frame(1, 12), encrypted = await alice.protect(next);
    const replay = await Promise.allSettled([bob.decrypt({ ...next, payload: encrypted }), bob.decrypt({ ...next, payload: encrypted })]);
    assert.equal(replay.filter(result => result.status === 'fulfilled').length, 1, 'parallel AES operations must not both pass the original replay guard');
    assert.match(replay.find(result => result.status === 'rejected').reason.message, /replay_detected/);
  } finally { net.close(); }
});

test('fresh-nonce key retransmissions cannot evict accepted hellos or redo key exchange and imports', async () => {
  let now = 0;
  const net = await network([1, 2], {}, { now: () => now });
  try {
    const alice = net.nodes.get(1), bob = net.nodes.get(2);
    const input = frame(1, 80), encrypted = await alice.protect(input);
    await bob.decrypt({ ...input, payload: encrypted });
    const peer = bob.session.peers.get(1), installed = peer.receiverKeys.get(`${alice.session.epoch}:${alice.session.senderKeyId}`);
    const replay = new Map(bob.session.replayBySenderEpoch);
    let hellos = 0, imports = 0;
    const hello = bob.session.handleHelloSignal.bind(bob.session), key = bob.session.handleSenderKeySignal.bind(bob.session);
    bob.session.handleHelloSignal = (...args) => { hellos++; return hello(...args); };
    bob.session.handleSenderKeySignal = (...args) => { imports++; return key(...args); };
    const nonces = new Set();
    for (let index = 0; index < 100; index++) {
      const resend = await alice.session.buildSenderKeySignal(2);
      nonces.add(resend.payload.nonce);
      assert.equal(await bob.handleSignal(1, resend), false);
    }
    assert.equal(nonces.size, 100, 'exercise distinct authenticated wraps, not just byte-identical duplicates');
    assert.equal(await bob.handleSignal(1, await alice.session.buildHelloSignal(2)), false);
    assert.equal(hellos, 0, 'a stable hello cannot trigger another X25519/HKDF exchange');
    assert.equal(imports, 0, 'an already authenticated installed sender key needs no repeated AES/import');
    assert.equal(net.messages.length, 0, 'rapid duplicate hellos cannot create reply traffic');
    const stableHello = await alice.session.buildHelloSignal(2);
    now = 1001;
    for (let index = 0; index < 100; index++) assert.equal(await bob.handleSignal(1, stableHello), false);
    assert.equal(net.messages.length, 1, 'a bounded key-only reply permits lost-key recovery');
    assert.equal(net.messages[0].signal.type, 'media-security/sender-key');
    assert.equal(hellos, 0); assert.equal(imports, 0);
    await net.pump();
    assert.equal(net.messages.length, 0, 'duplicate keys never produce replies');
    const tampered = await alice.session.buildSenderKeySignal(2);
    tampered.payload.encrypted_key = 'AAAA'; tampered.payload.nonce = 'AAAA';
    assert.equal(await bob.handleSignal(1, tampered), false);
    assert.equal(bob.session.peers.get(1).state, 'active');
    assert.equal(bob.session.peers.get(1).receiverKeys.get(`${alice.session.epoch}:${alice.session.senderKeyId}`), installed);
    assert.deepEqual(bob.session.replayBySenderEpoch, replay, 'key retransmissions must not reset frame replay detection');
    bob.session.peers.get(1).receiverKeys.delete(`${alice.session.epoch}:${alice.session.senderKeyId}`);
    assert.equal(await bob.handleSignal(1, await alice.session.buildSenderKeySignal(2)), true, 'a missing installed key must be authenticated again');
    assert.equal(imports, 1);
    assert.notEqual(bob.session.peers.get(1).receiverKeys.get(`${alice.session.epoch}:${alice.session.senderKeyId}`), installed);
    assert.deepEqual(bob.session.replayBySenderEpoch, replay);
    await assert.rejects(bob.decrypt({ ...input, payload: encrypted }), /replay_detected/);
  } finally { net.close(); }
});

test('only authenticated installed keys are cached, and stale epochs cannot roll back an active receiver', async () => {
  const net = await network();
  try {
    const alice = net.nodes.get(1), bob = net.nodes.get(2);
    const oldHello = await alice.session.buildHelloSignal(2), oldKey = await alice.session.buildSenderKeySignal(2);
    const oldFrame = frame(1, 90), oldEnvelope = await alice.protect(oldFrame);
    await bob.decrypt({ ...oldFrame, payload: oldEnvelope });
    const replay = new Map(bob.session.replayBySenderEpoch);
    await alice.session.forceRekey('test_new_epoch');
    assert.equal(await bob.handleSignal(1, await alice.session.buildHelloSignal(2)), true);
    const valid = await alice.session.buildSenderKeySignal(2);
    const forged = structuredClone(valid); forged.payload.encrypted_key = 'AAAA';
    assert.equal(await bob.handleSignal(1, forged), false);
    assert.equal(bob.session.peers.get(1).receiverKeys.has(`${valid.payload.epoch}:${valid.payload.sender_key_id}`), false);
    assert.equal(await bob.handleSignal(1, valid), true, 'a failed authentication cannot poison the semantic key cache');
    const peer = bob.session.peers.get(1), installed = peer.receiverKeys.get(`${valid.payload.epoch}:${valid.payload.sender_key_id}`);
    assert.equal(peer.state, 'active'); assert.equal(peer.highestEpoch, valid.payload.epoch);
    assert.equal(await bob.handleSignal(1, oldHello), false);
    assert.equal(await bob.handleSignal(1, oldKey), false);
    assert.equal(bob.session.peers.get(1).state, 'active');
    assert.equal(bob.session.peers.get(1).highestEpoch, valid.payload.epoch);
    assert.equal(bob.session.peers.get(1).receiverKeys.get(`${valid.payload.epoch}:${valid.payload.sender_key_id}`), installed);
    assert.deepEqual(bob.session.replayBySenderEpoch, replay, 'stale or fresh key signals cannot change frame replay counters');
    const next = frame(1, 91);
    const envelope = await alice.session.protectFrame({ data: new IIBINEncoder().encode({ type: MessageType.VOICE_MESSAGE, timestamp: next.timestamp, data: next }), runtimePath: 'wlvc_sfu', codecId: 'wlvc_unknown', trackKind: 'audio', frameKind: 'audio', trackId: 'audio', timestamp: next.timestamp, binaryOnly: true });
    assert.deepEqual(await bob.decrypt({ ...next, payload: new Uint8Array(envelope.envelope) }), next);
    await assert.rejects(bob.decrypt({ ...oldFrame, payload: oldEnvelope }), /replay_detected/);
    for (let round = 0; round < 3; round++) {
      await alice.session.forceRekey(`bounded_${round}`);
      await bob.handleSignal(1, await alice.session.buildHelloSignal(2));
      await bob.handleSignal(1, await alice.session.buildSenderKeySignal(2));
    }
    assert.ok(bob.acceptedHellos.get(1).size <= 2);
    assert.ok(bob.acceptedSenderKeys.get(1).size <= 2);
    await bob.updateParticipants([]);
    assert.equal(bob.acceptedHellos.size, 0); assert.equal(bob.acceptedSenderKeys.size, 0);
    assert.equal(bob.highestAuthenticatedEpoch.size, 0);
    bob.close();
    assert.equal(bob.acceptedHellos.size, 0); assert.equal(bob.acceptedSenderKeys.size, 0);
    assert.equal(bob.highestAuthenticatedEpoch.size, 0); assert.equal(bob.senderKeySentAt.size, 0);
  } finally { net.close(); }
});

test('a lost first sender key recovers from an identical hello without new ECDH or a hello reply loop', async () => {
  let now = 0, dropped = false;
  const net = await network([1, 2], {}, { now: () => now, drop: message => {
    if (!dropped && message.from === 1 && message.target === 2 && message.signal.type === 'media-security/sender-key') { dropped = true; return true; }
    return false;
  } });
  try {
    const alice = net.nodes.get(1), bob = net.nodes.get(2);
    assert.equal(dropped, true); assert.equal(alice.readyForTargets(), true); assert.equal(bob.readyForTargets(), false);
    assert.equal(alice.retryTimer, null, 'the ready sender no longer retries on its own');
    let exchanges = 0, imports = 0;
    const hello = alice.session.handleHelloSignal.bind(alice.session), key = alice.session.handleSenderKeySignal.bind(alice.session);
    alice.session.handleHelloSignal = (...args) => { exchanges++; return hello(...args); };
    alice.session.handleSenderKeySignal = (...args) => { imports++; return key(...args); };
    const baseline = net.sent.length;
    now = 1001; await bob.refresh(); await net.pump();
    assert.equal(alice.readyForTargets(), true); assert.equal(bob.readyForTargets(), true);
    assert.equal(exchanges, 0); assert.equal(imports, 0);
    assert.deepEqual(net.sent.slice(baseline).filter(message => message.from === 1).map(message => message.signal.type), ['media-security/sender-key']);
    const input = frame(1, 100), encrypted = await alice.protect(input);
    assert.deepEqual(await bob.decrypt({ ...input, payload: encrypted }), input);
  } finally { net.close(); }
});

test('authenticated epoch floors survive malformed peer replacement and retained-member roster changes', async () => {
  const net = await network();
  try {
    const alice = net.nodes.get(1), bob = net.nodes.get(2);
    const oldHello = await alice.session.buildHelloSignal(2), oldKey = await alice.session.buildSenderKeySignal(2);
    const input = frame(1, 110), encrypted = await alice.protect(input);
    await bob.decrypt({ ...input, payload: encrypted });
    await alice.session.forceRekey('current_epoch');
    const currentHello = await alice.session.buildHelloSignal(2), currentKey = await alice.session.buildSenderKeySignal(2);
    await bob.handleSignal(1, currentHello); await bob.handleSignal(1, currentKey);
    const installed = bob.session.peers.get(1), replay = new Map(bob.session.replayBySenderEpoch);
    const malformed = structuredClone(currentHello); malformed.payload.capability = {};
    assert.equal(await bob.handleSignal(1, malformed), false);
    assert.equal(bob.session.peers.get(1), installed, 'a rejected hello preserves the previously authenticated context');
    assert.equal(bob.highestAuthenticatedEpoch.get(1), currentKey.payload.epoch);
    // Exercise the original core's destructive capability rejection directly:
    // the adapter's floor and context pins must also survive a missing peer.
    assert.equal(await bob.session.handleHelloSignal(1, malformed.payload), false);
    assert.equal(bob.session.peers.get(1).highestEpoch, undefined);
    const variedOld = structuredClone(oldHello); variedOld.payload.ignored = 'not part of the original transcript';
    assert.equal(await bob.handleSignal(1, variedOld), false);
    assert.equal(await bob.handleSignal(1, oldKey), false);
    assert.equal(bob.session.peers.get(1).wrappingKey, undefined);
    assert.deepEqual(bob.session.replayBySenderEpoch, replay);
    assert.equal(await bob.handleSignal(1, currentHello), true, 'a cached hello must rebuild a lost wrapping context');
    assert.equal(await bob.handleSignal(1, currentKey), true, 'a cached key must authenticate again when its installed object is gone');
    assert.equal(bob.session.peers.get(1).state, 'active');
    assert.equal(bob.highestAuthenticatedEpoch.get(1), currentKey.payload.epoch);
    assert.deepEqual(bob.session.replayBySenderEpoch, replay);
    await bob.updateParticipants([1, 3]);
    assert.equal(bob.highestAuthenticatedEpoch.get(1), currentKey.payload.epoch, 'an unrelated roster change cannot reset a retained sender floor');
    await bob.session.handleHelloSignal(1, malformed.payload);
    assert.equal(await bob.handleSignal(1, variedOld), false);
    assert.equal(await bob.handleSignal(1, oldKey), false);
    assert.deepEqual(bob.session.replayBySenderEpoch, replay);
    await bob.updateParticipants([3]);
    assert.equal(bob.highestAuthenticatedEpoch.has(1), false, 'departure removes that unique guest identity floor');
  } finally { net.close(); }
});

test('a pending key authenticated inside hello handling advances the independent epoch floor', async () => {
  const net = await network();
  try {
    const alice = net.nodes.get(1), bob = net.nodes.get(2);
    const oldHello = await alice.session.buildHelloSignal(2), oldKey = await alice.session.buildSenderKeySignal(2);
    await alice.session.forceRekey('pending_epoch');
    const hello = await alice.session.buildHelloSignal(2), key = await alice.session.buildSenderKeySignal(2);
    const invalid = structuredClone(hello.payload); invalid.capability = {};
    await bob.session.handleHelloSignal(1, invalid);
    assert.equal(await bob.handleSignal(1, key), false);
    assert.equal(bob.highestAuthenticatedEpoch.get(1), oldKey.payload.epoch, 'an unauthenticated pending key cannot advance the floor');
    assert.equal(await bob.handleSignal(1, hello), true);
    assert.equal(bob.session.peers.get(1).state, 'active');
    assert.equal(bob.highestAuthenticatedEpoch.get(1), key.payload.epoch, 'the original pending-key AES import establishes the new floor');
    const unbackedHello = structuredClone(hello); unbackedHello.payload.epoch += 100;
    assert.equal(await bob.handleSignal(1, unbackedHello), true);
    assert.equal(bob.highestAuthenticatedEpoch.get(1), key.payload.epoch, 'an accepted hello alone cannot raise the authenticated floor');
    assert.equal(await bob.handleSignal(1, key), true);
    assert.equal(bob.session.peers.get(1).state, 'active', 'a repeated key must authenticate after its wrapping context changes');
    const changedHello = structuredClone(hello); changedHello.payload.ignored = 'same transcript, different outer signature';
    const installed = bob.session.peers.get(1).receiverKeys.get(`${key.payload.epoch}:${key.payload.sender_key_id}`);
    assert.equal(await bob.handleSignal(1, changedHello), true);
    assert.equal(bob.session.peers.get(1).state, 'capability_ready');
    assert.equal(bob.session.peers.get(1).receiverKeys.get(`${key.payload.epoch}:${key.payload.sender_key_id}`), installed);
    assert.equal(await bob.handleSignal(1, key), true, 'an installed receiver key alone cannot satisfy a new capability context');
    assert.equal(bob.session.peers.get(1).state, 'active');
    await bob.session.handleHelloSignal(1, invalid);
    const variedOld = structuredClone(oldHello); variedOld.payload.extra = true;
    assert.equal(await bob.handleSignal(1, variedOld), false); assert.equal(await bob.handleSignal(1, oldKey), false);
    assert.equal(bob.highestAuthenticatedEpoch.get(1), key.payload.epoch);
  } finally { net.close(); }
});

test('roster changes block readiness and encryption during actual key generation, then recover a lost fresh hello', async t => {
  let now = 0, loseFreshHello = false, dropped = 0;
  const net = await network([1, 2, 3], {}, { now: () => now, drop: message => {
    if (loseFreshHello && message.from === 2 && message.target === 1 && message.signal.type === 'media-security/hello' && message.signal.payload.epoch > 1) { dropped++; return true; }
    return false;
  } });
  let release = () => {}, pending;
  try {
    const alice = net.nodes.get(1), bob = net.nodes.get(2);
    let entered, pause = true;
    const reached = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const generate = globalThis.crypto.subtle.generateKey.bind(globalThis.crypto.subtle);
    const mock = t.mock.method(globalThis.crypto.subtle, 'generateKey', async (...args) => {
      if (pause && args[0]?.name === 'AES-GCM') { pause = false; entered(); await gate; }
      return generate(...args);
    });
    try {
      loseFreshHello = true; pending = alice.updateParticipants([2]);
      assert.equal(alice.readyForTargets(), false, 'readiness closes synchronously with the new roster');
      await reached;
      assert.equal(alice.session.canProtectForTargets([2]), true, 'the original retained peer is still active while AES generation awaits');
      assert.equal(alice.readyForTargets(), false);
      await assert.rejects(alice.protect(frame(1, 120)), /security_keys_not_ready/);
      release(); await pending;
    } finally { release(); mock.mock.restore(); }
    assert.equal(alice.readyForTargets(), false, 'fresh participant context is still required after local rotation');
    await bob.updateParticipants([1]); net.nodes.get(3).close();
    await net.pump();
    assert.ok(dropped > 0); assert.equal(alice.readyForTargets(), false);
    loseFreshHello = false; now = 1001;
    await bob.refresh(); await net.pump();
    assert.equal(alice.readyForTargets(), true); assert.equal(bob.readyForTargets(), true);
    const input = frame(1, 121), encrypted = await alice.protect(input);
    assert.deepEqual(await bob.decrypt({ ...input, payload: encrypted }), input);
  } finally { release(); await pending?.catch(() => {}); net.close(); }
});

test('forged ciphertext or kind cannot consume a legitimate frame or poison ordering', async () => {
  const net = await network();
  try {
    const input = frame(1, 20), envelope = await net.nodes.get(1).protect(input), bob = net.nodes.get(2);
    await assert.rejects(bob.decrypt({ ...input, kind: KIND.WLVC, payload: envelope }), /invalid_authenticated_frame/);
    const damaged = envelope.slice(); damaged[damaged.length - 1] ^= 1;
    const results = await Promise.allSettled([
      bob.decrypt({ ...input, sequence: 0xffffffff, payload: damaged }),
      bob.decrypt({ ...input, payload: envelope }),
    ]);
    assert.equal(results[0].status, 'rejected');
    assert.equal(results[1].status, 'fulfilled');
    assert.equal(results[1].value.sequence, 20);
  } finally { net.close(); }
});

test('leave rotates sender keys, excludes the leaver, and fresh rejoin exchanges new keys', async () => {
  const net = await network([1, 2, 3]);
  try {
    const [alice, bob, carol] = [net.nodes.get(1), net.nodes.get(2), net.nodes.get(3)];
    await alice.updateParticipants([2]);
    await bob.updateParticipants([1]);
    await net.pump();
    assert.equal(alice.readyForTargets([2]), true);
    assert.equal(alice.readyForTargets([3]), false);
    const input = frame(1, 30), encrypted = await alice.protect(input);
    assert.deepEqual(await bob.decrypt({ ...input, payload: encrypted }), input);
    await assert.rejects(carol.decrypt({ ...input, payload: encrypted }), /wrong_key_id|wrong_epoch/);
    const oldCarolFrame = frame(3, 31), oldCarolEnvelope = await carol.protect(oldCarolFrame);
    await assert.rejects(alice.decrypt({ ...oldCarolFrame, payload: oldCarolEnvelope }), /unadmitted_security_origin/);
    carol.close();
    const freshCarol = await net.add(3);
    await alice.updateParticipants([2, 3]);
    await bob.updateParticipants([1, 3]);
    await freshCarol.updateParticipants([1, 2]);
    await net.pump();
    assert.ok([...net.nodes.values()].every(node => node.readyForTargets()));
    const rejoined = frame(3, 0), rejoinedEnvelope = await freshCarol.protect(rejoined);
    assert.deepEqual(await alice.decrypt({ ...rejoined, payload: rejoinedEnvelope }), rejoined);
  } finally { net.close(); }
});

test('a different room cannot unwrap keys or enable plaintext fallback', async () => {
  const net = await network([1, 2], { 2: 'other-room' });
  try {
    assert.equal(net.nodes.get(1).readyForTargets(), false);
    assert.equal(net.nodes.get(2).readyForTargets(), false);
    await assert.rejects(net.nodes.get(1).protect(frame()), /security_keys_not_ready/);
    await assert.rejects(net.nodes.get(2).decrypt(frame()), /malformed_protected_frame/);
  } finally { net.close(); }
});

test('close cancels pending decrypt and prevents old asynchronous encryption/signals escaping after restart', async () => {
  const net = await network();
  try {
    const alice = net.nodes.get(1), bob = net.nodes.get(2), input = frame(1, 40);
    const encrypted = await alice.protect(input);
    const pending = bob.decrypt({ ...input, payload: encrypted });
    const cancelled = assert.rejects(pending, /security_context_changed/);
    bob.close();
    await cancelled;
    assert.equal(bob.diagnostics().queuedDecryptBytes, 0);
    let release, entered;
    const gate = new Promise(resolve => { release = resolve; });
    const started = new Promise(resolve => { entered = resolve; });
    const original = alice.session.protectFrame.bind(alice.session);
    alice.session.protectFrame = async options => { entered(); await gate; return original(options); };
    const stale = alice.protect(frame(1, 41));
    const rejected = assert.rejects(stale, /security_context_changed/);
    await started;
    alice.close();
    await alice.start({ callId: 'new-call', roomId: 'new-room', userId: 1 });
    release();
    await rejected;
    assert.equal(alice.diagnostics().encryptedFrames, 1, 'stale encryption must not count as a delivered new frame');
    assert.equal(alice.diagnostics().queuedEncrypt, 0);
    assert.equal(alice.readyForTargets(), false);
  } finally { net.close(); }
});

test('authenticated but malformed inner IIBIN and a replay flood remain bounded', async () => {
  const net = await network();
  try {
    const alice = net.nodes.get(1), bob = net.nodes.get(2), input = frame(1, 50);
    const malformed = new IIBINEncoder().encode({ type: MessageType.VOICE_MESSAGE, timestamp: input.timestamp, data: { ...input, payload: [1, [2, [3]]] } });
    const protectedFrame = await alice.session.protectFrame({ data: malformed, runtimePath: 'wlvc_sfu', codecId: 'wlvc_unknown', trackKind: 'audio', frameKind: 'audio', trackId: 'audio', timestamp: input.timestamp });
    await assert.rejects(bob.decrypt({ ...input, payload: new Uint8Array(protectedFrame.envelope) }), /invalid_authenticated_frame/);
    const next = frame(1, 51), encrypted = await alice.protect(next);
    const results = await Promise.allSettled(Array.from({ length: 13 }, () => bob.decrypt({ ...next, payload: encrypted })));
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.ok(results.some(result => result.status === 'rejected' && /security_queue_full/.test(result.reason.message)));
    assert.equal(bob.diagnostics().queuedDecryptBytes, 0);
    assert.equal(bob.diagnostics().reorderStreams, 1);
  } finally { net.close(); }
});

test('an old asynchronous hello cannot escape into a restarted call', async () => {
  const net = await network();
  try {
    const alice = net.nodes.get(1);
    let release, entered;
    const gate = new Promise(resolve => { release = resolve; });
    const started = new Promise(resolve => { entered = resolve; });
    const original = alice.session.buildHelloSignal.bind(alice.session);
    alice.session.buildHelloSignal = async (...args) => { entered(); await gate; return original(...args); };
    const refresh = alice.refresh();
    const rejected = assert.rejects(refresh, /security_context_changed/);
    await started;
    alice.close();
    await alice.start({ callId: 'new-call', roomId: 'new-room', userId: 1 });
    release();
    await rejected;
    assert.equal(net.messages.length, 0);
    assert.equal(alice.diagnostics().queuedEncrypt, 0);
  } finally { net.close(); }
});
