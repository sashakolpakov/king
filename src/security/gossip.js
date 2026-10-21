// Original King media-security sessions over a caller-owned gossip transport.
// AES/X25519/HKDF and KPMF framing remain in the restored session/core modules.
import { IIBINDecoder, IIBINEncoder, MessageType } from '../kingrt/iibin.js';
import { KIND, MAX_FRAME_BYTES } from '../packet.js';
import { createMediaSecuritySession, decodeProtectedFrameEnvelope } from './session.js';

const tracks = new Map([[KIND.AUDIO, 'audio'], [KIND.OPUS, 'audio'], [KIND.KWA1, 'audio'], [KIND.WLVC, 'video'], [KIND.PRESENCE, 'presence'], [KIND.CHAT, 'chat']]);
const messageTypes = { audio: MessageType.VOICE_MESSAGE, video: MessageType.VIDEO_MESSAGE, presence: MessageType.USER_PRESENCE, chat: MessageType.TEXT_MESSAGE };
const innerFields = new Set(['origin', 'kind', 'sequence', 'timestamp', 'width', 'height', 'sampleRate', 'key', 'payload']);
const codecForKind = kind => kind === KIND.WLVC ? 'wlvc_wasm' : 'wlvc_unknown';
const retryDelays = [1000, 3000, 6000];
const MAX_QUEUED_BYTES = 4 * 1024 * 1024;
const MAX_REORDER = 12;
const REORDER_MS = 50;
const innerKeyDecoder = new TextDecoder('utf-8', { fatal: true });
const keyIdentityFields = ['contract_name', 'contract_version', 'device_id', 'epoch', 'sender_key_id', 'kex_suite', 'media_suite', 'kex_transcript_hash', 'participant_set_hash', 'rekey_reason'];

function rememberSignal(cache, sender, identity, value = true) {
  let entries = cache.get(sender);
  if (!entries) { entries = new Map(); cache.set(sender, entries); }
  entries.set(identity, value);
  while (entries.size > 2) entries.delete(entries.keys().next().value);
}

function failure(code) { return new Error(code); }
function numericId(value) {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0 || !/^[1-9][0-9]{0,14}$/.test(String(value))) throw failure('invalid_security_identity');
  return id;
}
function bytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw failure('invalid_security_payload');
}
function validTimestamp(value) { return Number.isSafeInteger(value) && value >= 0; }
function trackFor(kind) {
  const track = tracks.get(kind);
  if (!track) throw failure('invalid_security_track');
  return track;
}
function validateInner(value, ownId) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== innerFields.size || Object.keys(value).some(key => !innerFields.has(key))) throw failure('invalid_authenticated_frame');
  if (typeof value.origin !== 'string' || numericId(value.origin) !== ownId) throw failure('authenticated_origin_mismatch');
  const track = trackFor(value.kind);
  if (!Number.isInteger(value.sequence) || value.sequence < 0 || value.sequence > 0xffffffff || !validTimestamp(value.timestamp)) throw failure('invalid_authenticated_timing');
  if (typeof value.key !== 'boolean' || value.sampleRate !== ((value.kind === KIND.OPUS || value.kind === KIND.KWA1) ? 48000 : 16000) || !(value.payload instanceof Uint8Array) || !value.payload.length || value.payload.length > MAX_FRAME_BYTES) throw failure('invalid_authenticated_frame');
  if (track === 'video') {
    if (!Number.isInteger(value.width) || !Number.isInteger(value.height) || value.width < 1 || value.height < 1 || value.width > 320 || value.height > 192) throw failure('invalid_authenticated_dimensions');
  } else if (value.width !== 0 || value.height !== 0 || value.key) throw failure('invalid_authenticated_dimensions');
  if (track === 'audio' && ((value.kind === KIND.OPUS || value.kind === KIND.KWA1) ? value.payload.length > 4096 : value.payload.length !== 1280)) throw failure('invalid_authenticated_audio');
  if ((track === 'presence' || track === 'chat') && value.payload.length > 4096) throw failure('invalid_authenticated_control');
  return track;
}

// Only the flat, nine-field original-IIBIN message is admitted before calling
// its unchanged generic decoder. Nested arrays/objects and unsafe object keys
// can never reach that decoder through this adapter.
function decodeInner(buffer) {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 20 || buffer.byteLength > MAX_FRAME_BYTES) throw failure('invalid_authenticated_frame');
  const view = new DataView(buffer), data = new Uint8Array(buffer);
  let at = 0;
  const need = count => { if (count < 0 || at + count > data.length) throw failure('invalid_authenticated_frame'); };
  const u8 = () => { need(1); return data[at++]; };
  const u32 = () => { need(4); const value = view.getUint32(at, true); at += 4; return value; };
  const skip = count => { need(count); at += count; };
  if (u8() !== 73 || u8() !== 73 || u8() !== 66 || u8() !== 1) throw failure('invalid_authenticated_frame');
  const type = u8();
  if (!Object.values(messageTypes).includes(type) || u8() !== 0) throw failure('invalid_authenticated_frame');
  skip(8);
  if (u8() !== 11 || u32() !== innerFields.size) throw failure('invalid_authenticated_frame');
  const seen = new Set();
  for (let index = 0; index < innerFields.size; index += 1) {
    const length = u32();
    if (length < 1 || length > 16) throw failure('invalid_authenticated_frame');
    need(length);
    const key = innerKeyDecoder.decode(data.subarray(at, at + length));
    at += length;
    if (!innerFields.has(key) || seen.has(key)) throw failure('invalid_authenticated_frame');
    seen.add(key);
    const valueType = u8();
    if (key === 'payload') {
      if (valueType !== 9) throw failure('invalid_authenticated_frame');
      const size = u32(); if (size < 1 || size > MAX_FRAME_BYTES) throw failure('invalid_authenticated_frame'); skip(size);
    } else if (key === 'origin') {
      if (valueType !== 8) throw failure('invalid_authenticated_frame');
      const size = u32(); if (size < 1 || size > 15) throw failure('invalid_authenticated_frame'); skip(size);
    } else if (key === 'key') {
      if (valueType !== 1 || u8() > 1) throw failure('invalid_authenticated_frame');
    } else {
      const width = ({ 2: 1, 3: 2, 4: 4, 5: 8, 7: 8 })[valueType];
      if (!width) throw failure('invalid_authenticated_frame');
      skip(width);
    }
  }
  if (u8() !== 0 || at !== data.length) throw failure('invalid_authenticated_frame');
  const decoded = new IIBINDecoder(buffer).decode();
  if (decoded.type !== messageTypes[trackFor(decoded.data.kind)]) throw failure('invalid_authenticated_frame');
  return decoded.data;
}

export class KingGossipSecurity {
  constructor({ onSignal, now = () => performance.now() } = {}) {
    if (typeof onSignal !== 'function') throw new TypeError('King security requires an onSignal transport callback.');
    this.onSignal = onSignal;
    this.now = now;
    this.generation = 0;
    this.revision = 0;
    this.session = null;
    this.started = false;
    this.targets = new Set();
    this.controlTail = Promise.resolve();
    this.controlPending = 0;
    this.encryptTail = Promise.resolve();
    this.encryptPending = 0;
    this.innerEncoder = new IIBINEncoder();
    this.queuedBytes = 0;
    this.reorder = new Map();
    this.acceptedHellos = new Map();
    this.acceptedSenderKeys = new Map();
    this.highestAuthenticatedEpoch = new Map();
    this.senderKeySentAt = new Map();
    this.retryTimer = null;
    this.retryAttempt = 0;
    this.refreshPromise = null;
    this.membershipEstablished = false;
    this.membershipReadyRevision = -1;
    this.counts = { signalsSent: 0, signalsReceived: 0, duplicateSignals: 0, rejectedSignals: 0, handshakeFailures: 0, encryptedFrames: 0, decryptedFrames: 0, rejectedFrames: 0, queueDrops: 0, rekeys: 0 };
  }

  assertCurrent(generation = this.generation, revision = this.revision) {
    if (!this.started || !this.session || generation !== this.generation || revision !== this.revision) throw failure('security_context_changed');
  }

  async start({ callId, roomId, userId } = {}) {
    const id = numericId(userId);
    if (typeof callId !== 'string' || typeof roomId !== 'string' || !callId || !roomId || callId.length > 128 || roomId.length > 128) throw failure('invalid_security_context');
    this.close();
    const generation = this.generation;
    const session = createMediaSecuritySession({ callId, roomId, userId: id, policy: 'required', kexPolicy: 'classical_required' });
    this.session = session;
    const ready = await session.ensureReady();
    if (generation !== this.generation || this.session !== session) throw failure('security_context_changed');
    if (!ready) { this.close(); throw failure('unsupported_capability'); }
    this.started = true;
    return this;
  }

  control(operation) {
    const generation = this.generation, revision = this.revision;
    if (this.controlPending >= 64) { this.counts.queueDrops += 1; return Promise.reject(failure('security_queue_full')); }
    this.controlPending += 1;
    const result = this.controlTail.then(async () => {
      this.assertCurrent(generation, revision);
      const value = await operation();
      this.assertCurrent(generation, revision);
      return value;
    });
    this.controlTail = result.catch(() => {});
    return result.finally(() => { if (generation === this.generation) this.controlPending -= 1; });
  }

  updateParticipants(ids) {
    if (!Array.isArray(ids)) return Promise.reject(failure('invalid_security_participants'));
    let normalized;
    try { normalized = [...new Set(ids.map(numericId))].filter(id => id !== this.session?.userId).sort((a, b) => a - b); }
    catch (error) { return Promise.reject(error); }
    if (normalized.length > 9) return Promise.reject(failure('too_many_security_participants'));
    const signature = normalized.join(',');
    if (signature === [...this.targets].sort((a, b) => a - b).join(',')) return this.controlTail;
    this.targets = new Set(normalized);
    for (const sender of this.highestAuthenticatedEpoch.keys()) if (!this.targets.has(sender)) this.highestAuthenticatedEpoch.delete(sender);
    this.revision += 1;
    this.membershipReadyRevision = -1;
    this.clearReorder();
    this.acceptedHellos.clear(); this.acceptedSenderKeys.clear();
    this.senderKeySentAt.clear();
    this.clearRetry();
    this.retryAttempt = 0;
    const generation = this.generation, revision = this.revision;
    return this.control(async () => {
      this.session.markParticipantSet(normalized);
      if (this.membershipEstablished) { await this.session.forceRekey('participant_changed'); this.counts.rekeys += 1; }
      this.assertCurrent(generation, revision);
      this.membershipEstablished = true;
      await this.sendCurrentToAll();
      this.assertCurrent(generation, revision);
      this.membershipReadyRevision = revision;
      this.scheduleRetry();
    });
  }

  emit(target, signal, generation, revision) {
    this.assertCurrent(generation, revision);
    if (!signal || !this.targets.has(target) || !this.started) return false;
    try {
      const returned = this.onSignal(target, signal);
      if (returned === false) return false;
      this.counts.signalsSent += 1;
      // A transport must not hold our mutation queue while a remote peer's
      // callback returns a reply to this same queue.
      if (returned && typeof returned.then === 'function') returned.catch(() => { if (generation === this.generation) this.counts.handshakeFailures += 1; });
      return true;
    } catch { this.counts.handshakeFailures += 1; return false; }
  }

  async sendCurrent(target) {
    const generation = this.generation, revision = this.revision, session = this.session;
    this.emit(target, await session.buildHelloSignal(target, 'wlvc_sfu'), generation, revision);
    await this.sendSenderKey(target);
  }

  async sendSenderKey(target, rateLimited = false) {
    const generation = this.generation, revision = this.revision, session = this.session;
    const identity = `${session.epoch}:${session.senderKeyId}`, previous = this.senderKeySentAt.get(target);
    if (rateLimited && previous?.identity === identity && this.now() - previous.at < 1000) return false;
    try {
      const signal = await session.buildSenderKeySignal(target);
      if (!this.emit(target, signal, generation, revision)) return false;
      this.senderKeySentAt.set(target, { identity, at: this.now() });
      return true;
    }
    catch (error) { this.assertCurrent(generation, revision); this.counts.handshakeFailures += 1; }
    return false;
  }

  authenticatedEpoch(sender) {
    // The original core sets highestEpoch only after successful sender-key AES
    // authentication, including pending keys imported while handling a hello.
    const installed = this.session?.peers.get(sender)?.highestEpoch;
    const previous = this.highestAuthenticatedEpoch.get(sender) || 0;
    const highest = Number.isSafeInteger(installed) && installed > previous ? installed : previous;
    if (highest) this.highestAuthenticatedEpoch.set(sender, highest);
    return highest;
  }
  async sendCurrentToAll() {
    const generation = this.generation, revision = this.revision;
    for (const id of this.targets) { this.assertCurrent(generation, revision); await this.sendCurrent(id); }
  }

  refresh() {
    if (this.refreshPromise) return this.refreshPromise;
    const result = this.control(async () => { await this.sendCurrentToAll(); this.scheduleRetry(); });
    this.refreshPromise = result;
    result.finally(() => { if (this.refreshPromise === result) this.refreshPromise = null; }).catch(() => {});
    return result;
  }

  handleSignal(from, signal) {
    let sender, signature, normalized;
    try {
      sender = numericId(from);
      if (!this.targets.has(sender) || sender === this.session?.userId || !signal || signal.target_user_id !== this.session?.userId || !['media-security/hello', 'media-security/sender-key'].includes(signal.type)) throw failure('invalid_security_signal');
      const raw = JSON.stringify(signal);
      if (new TextEncoder().encode(raw).length > 8192) throw failure('invalid_security_signal');
      normalized = JSON.parse(raw);
      const payload = normalized.payload;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !Number.isSafeInteger(payload.epoch) || payload.epoch < 1 || typeof payload.device_id !== 'string' || payload.device_id.length > 128 || typeof payload.sender_key_id !== 'string' || payload.sender_key_id.length > 128) throw failure('invalid_security_signal');
      if (normalized.type === 'media-security/hello' && (typeof payload.public_key !== 'string' || payload.public_key.length > 64)) throw failure('invalid_security_signal');
      signature = `${sender}:${raw}`;
    } catch { this.counts.rejectedSignals += 1; return Promise.resolve(false); }
    const generation = this.generation, revision = this.revision;
    return this.control(async () => {
      if (!this.targets.has(sender)) return false;
      const peer = this.session.peers.get(sender), payload = normalized.payload;
      // Only authenticated sender keys establish this floor. A hello alone
      // cannot advance it and prevent a legitimate key exchange.
      const authenticatedEpoch = this.authenticatedEpoch(sender);
      if (payload.epoch < authenticatedEpoch) { this.counts.rejectedSignals += 1; return false; }
      const hello = normalized.type === 'media-security/hello';
      const previousHello = hello ? this.acceptedHellos.get(sender)?.get(signature) : null;
      const keyIdentity = hello ? null : JSON.stringify(keyIdentityFields.map(field => payload[field]));
      const previousKey = hello ? null : this.acceptedSenderKeys.get(sender)?.get(keyIdentity);
      if (previousHello && peer?.wrappingKey === previousHello.wrappingKey) {
        this.counts.duplicateSignals += 1;
        // An unreliable ops hop may have lost our first sender key even when
        // we already received theirs. Reply with the current key only, bounded
        // to once per second; repeating hellos would create a reply loop.
        await this.sendSenderKey(sender, true);
        return false;
      }
      if (previousKey && peer?.state === 'active' && peer.wrappingKey === previousKey.wrappingKey &&
          peer.receiverKeys?.get(previousKey.recordKey) === previousKey.receiverKey) {
        this.counts.duplicateSignals += 1; return false;
      }
      this.counts.signalsReceived += 1;
      try {
        let accepted;
        if (hello) {
          try { accepted = await this.session.handleHelloSignal(sender, normalized.payload); }
          finally {
            this.assertCurrent(generation, revision);
            // A rejected capability hello can replace the original core peer.
            // Keep its independent authenticated high-water and restore the
            // previous verified context unless a pending key advanced it.
            const highest = this.authenticatedEpoch(sender);
            if (!accepted && peer?.receiverKeys?.size && highest <= authenticatedEpoch) this.session.peers.set(sender, peer);
          }
          if (accepted) await this.sendCurrent(sender);
        } else {
          // One pending key per admitted sender bounds key-before-hello input.
          for (const key of this.session.pendingSenderKeys.keys()) if (key.startsWith(`${sender}:`)) this.session.pendingSenderKeys.delete(key);
          accepted = await this.session.handleSenderKeySignal(sender, normalized.payload);
          this.assertCurrent(generation, revision);
          this.authenticatedEpoch(sender);
        }
        if (accepted) {
          if (hello) {
            const wrappingKey = this.session.peers.get(sender)?.wrappingKey;
            if (wrappingKey) rememberSignal(this.acceptedHellos, sender, signature, { wrappingKey });
          }
          else {
            const recordKey = `${payload.epoch}:${payload.sender_key_id}`;
            const receiverKey = this.session.peers.get(sender)?.receiverKeys?.get(recordKey);
            // Cache only after the original AES authentication/import succeeds.
            // A changed nonce may retransmit the same installed sender key.
            if (receiverKey) rememberSignal(this.acceptedSenderKeys, sender, keyIdentity, {
              recordKey, receiverKey, wrappingKey: this.session.peers.get(sender).wrappingKey,
            });
          }
          const peer = this.session.peers.get(sender);
          for (const field of ['devices', 'receiverKeys']) {
            const map = peer?.[field];
            while (map instanceof Map && map.size > 2) map.delete(map.keys().next().value);
          }
        }
        if (this.readyForTargets()) this.clearRetry(); else this.scheduleRetry();
        return accepted;
      } catch { this.assertCurrent(generation, revision); this.counts.handshakeFailures += 1; this.scheduleRetry(); return false; }
    });
  }

  readyForTargets(ids = [...this.targets]) {
    if (!this.started || !this.session || this.membershipReadyRevision !== this.revision) return false;
    try {
      const normalized = [...new Set(ids.map(numericId))].filter(id => id !== this.session.userId);
      return normalized.length > 0 && normalized.every(id => this.targets.has(id)) && this.session.canProtectForTargets(normalized);
    } catch { return false; }
  }

  scheduleRetry() {
    if (this.retryTimer || !this.started || !this.targets.size || this.readyForTargets() || this.retryAttempt >= retryDelays.length) return;
    const generation = this.generation;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (generation !== this.generation) return;
      this.retryAttempt += 1;
      this.refresh().catch(() => {});
    }, retryDelays[this.retryAttempt]);
    this.retryTimer.unref?.();
  }
  clearRetry() { if (this.retryTimer) clearTimeout(this.retryTimer); this.retryTimer = null; }

  protect(frame) {
    let inner, track;
    const generation = this.generation, revision = this.revision;
    try {
      this.assertCurrent();
      inner = { origin: String(frame.origin), kind: frame.kind, sequence: frame.sequence, timestamp: frame.timestamp, width: frame.width ?? 0, height: frame.height ?? 0, sampleRate: frame.sampleRate ?? 16000, key: frame.key ?? false, payload: bytes(frame.payload ?? frame.data).slice() };
      track = validateInner(inner, this.session.userId);
      if (!this.readyForTargets()) throw failure('security_keys_not_ready');
      if (this.encryptPending >= 8) { this.counts.queueDrops += 1; throw failure('security_queue_full'); }
    } catch (error) { this.counts.rejectedFrames += 1; return Promise.reject(error); }
    this.encryptPending += 1;
    const session = this.session;
    const operation = this.encryptTail.then(async () => {
      this.assertCurrent(generation, revision);
      // Original encode() returns an independent slice. Its scratch buffer can
      // be reused without changing or retaining an in-flight frame's bytes.
      const data = this.innerEncoder.encode({ type: messageTypes[track], timestamp: inner.timestamp || 1, data: inner });
      if (data.byteLength > MAX_FRAME_BYTES) throw failure('security_frame_too_large');
      const protectedFrame = await session.protectFrame({ data, runtimePath: 'wlvc_sfu', codecId: codecForKind(inner.kind), trackKind: track === 'audio' || track === 'video' ? track : 'data', frameKind: track === 'video' ? (inner.key ? 'keyframe' : 'delta') : track === 'audio' ? 'audio' : 'control', trackId: track, timestamp: inner.timestamp, binaryOnly: true });
      this.assertCurrent(generation, revision);
      if (protectedFrame.envelope.byteLength > MAX_FRAME_BYTES) throw failure('security_frame_too_large');
      this.counts.encryptedFrames += 1;
      return new Uint8Array(protectedFrame.envelope).slice();
    });
    this.encryptTail = operation.catch(() => {});
    return operation.catch(error => { this.counts.rejectedFrames += 1; throw error; }).finally(() => { if (generation === this.generation) this.encryptPending -= 1; });
  }

  decrypt(frame) {
    let envelope, decoded, publisher, track;
    try {
      this.assertCurrent();
      publisher = numericId(frame.publisherUserId ?? frame.origin);
      if (!this.targets.has(publisher) || publisher === this.session.userId) throw failure('unadmitted_security_origin');
      track = trackFor(frame.kind);
      if (frame.trackId && frame.trackId !== track) throw failure('invalid_security_track');
      if (!validTimestamp(frame.timestamp)) throw failure('invalid_authenticated_timing');
      envelope = bytes(frame.envelope ?? frame.data ?? frame.payload).slice();
      if (envelope.length > MAX_FRAME_BYTES) throw failure('security_frame_too_large');
      decoded = decodeProtectedFrameEnvelope(envelope);
      const header = decoded.header;
      if (!Number.isSafeInteger(header.sequence) || header.sequence < 1 || header.runtime_path !== 'wlvc_sfu' || header.codec_id !== codecForKind(frame.kind) || header.track_kind !== (track === 'audio' || track === 'video' ? track : 'data')) throw failure('invalid_authenticated_frame');
      if (this.queuedBytes + envelope.length > MAX_QUEUED_BYTES) throw failure('security_queue_full');
    } catch (error) { this.counts.rejectedFrames += 1; return Promise.reject(error); }
    const key = `${publisher}:${track}`;
    let state = this.reorder.get(key);
    if (!state) { state = { pending: [], timer: null, processing: false, stopped: false, activeEntry: null }; this.reorder.set(key, state); }
    if (state.pending.length + Number(state.processing) >= MAX_REORDER) { this.counts.queueDrops += 1; return Promise.reject(failure('security_queue_full')); }
    this.queuedBytes += envelope.length;
    const result = new Promise((resolve, reject) => {
      state.pending.push({ envelope, decoded, publisher, track, kind: frame.kind, timestamp: frame.timestamp, generation: this.generation, revision: this.revision, resolve, reject, cancelled: false });
    });
    if (!state.processing && !state.timer) state.timer = setTimeout(() => { state.timer = null; this.drain(state); }, REORDER_MS);
    return result;
  }

  async drain(state) {
    if (state.processing || state.stopped) return;
    state.processing = true;
    while (state.pending.length && !state.stopped) {
      state.pending.sort((a, b) => a.decoded.header.sequence - b.decoded.header.sequence);
      const entry = state.pending.shift();
      state.activeEntry = entry;
      try {
        this.assertCurrent(entry.generation, entry.revision);
        const data = await this.session.decryptFrame({ data: entry.decoded.ciphertext, protected: entry.decoded.header, publisherUserId: entry.publisher, runtimePath: 'wlvc_sfu', codecId: codecForKind(entry.kind), trackId: entry.track, timestamp: entry.timestamp });
        this.assertCurrent(entry.generation, entry.revision);
        const inner = decodeInner(data);
        validateInner(inner, entry.publisher);
        if (inner.kind !== entry.kind || inner.timestamp !== entry.timestamp || inner.key !== (entry.decoded.header.frame_kind === 'keyframe')) throw failure('authenticated_metadata_mismatch');
        this.counts.decryptedFrames += 1;
        entry.resolve({ ...inner, payload: inner.payload.slice() });
      } catch (error) {
        if (!entry.cancelled) this.counts.rejectedFrames += 1;
        entry.reject(error);
      } finally {
        if (entry.generation === this.generation && entry.revision === this.revision) this.queuedBytes = Math.max(0, this.queuedBytes - entry.envelope.length);
        state.activeEntry = null;
      }
    }
    state.processing = false;
  }

  clearReorder() {
    for (const state of this.reorder.values()) {
      state.stopped = true;
      if (state.timer) clearTimeout(state.timer);
      for (const entry of [...state.pending, ...(state.activeEntry ? [state.activeEntry] : [])]) {
        entry.cancelled = true;
        entry.reject(failure('security_context_changed'));
      }
      state.pending.length = 0;
    }
    this.reorder.clear();
    this.queuedBytes = 0;
  }

  diagnostics() {
    return { ...this.counts, state: !this.started ? 'closed' : this.readyForTargets() ? 'ready' : 'waiting_for_keys', participants: this.targets.size, queuedEncrypt: this.encryptPending, queuedDecryptBytes: this.queuedBytes, reorderStreams: this.reorder.size, handshakeRetry: this.retryAttempt };
  }

  close() {
    this.generation += 1;
    this.revision += 1;
    this.started = false;
    this.clearRetry();
    this.clearReorder();
    this.targets.clear();
    this.acceptedHellos.clear(); this.acceptedSenderKeys.clear();
    this.highestAuthenticatedEpoch.clear(); this.senderKeySentAt.clear();
    this.membershipEstablished = false;
    this.membershipReadyRevision = -1;
    this.retryAttempt = 0;
    this.refreshPromise = null;
    this.session = null;
    this.controlTail = Promise.resolve();
    this.controlPending = 0;
    this.encryptTail = Promise.resolve();
    this.encryptPending = 0;
    this.innerEncoder = new IIBINEncoder();
  }
}

export const createKingGossipSecurity = options => new KingGossipSecurity(options);
