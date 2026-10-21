import { GOSSIP_IIBIN_CODEC } from './kingrt/gossip.js';
import { IIBINDecoder, IIBINEncoder } from './kingrt/iibin.js';

// Original KingRT IIBIN VIDEO_MESSAGE framing, with bounded binary chunks.
export const KIND = Object.freeze({ AUDIO: 1, OPUS: 2, KWA1: 3, PRESENCE: 4, WLVC: 6, CONTROL: 7, CHAT: 8 });
export const MAX_PACKET_BYTES = 12 * 1024;
export const MAX_FRAME_BYTES = 512 * 1024;
export const CHUNK_BYTES = 6 * 1024;
export const MAX_CHUNKS = Math.ceil(MAX_FRAME_BYTES / CHUNK_BYTES);
export const DEFAULT_TTL = 6;
// Ten supervised peers can temporarily form a path after link failures.
export const MAX_TTL = 9;
export const isAudioKind = kind => kind === KIND.AUDIO || kind === KIND.OPUS || kind === KIND.KWA1;
export const isPeerId = value => typeof value === 'string' && /^[1-9][0-9]{0,14}$/.test(value) && Number.isSafeInteger(Number(value));
const kinds = new Set(Object.values(KIND));
const tracks = { [KIND.AUDIO]: 'audio', [KIND.OPUS]: 'audio', [KIND.KWA1]: 'audio', [KIND.WLVC]: 'video', [KIND.PRESENCE]: 'presence', [KIND.CONTROL]: 'security', [KIND.CHAT]: 'chat' };
const codecs = { [KIND.AUDIO]: 'king_pcm16', [KIND.OPUS]: 'opus', [KIND.KWA1]: 'king_kwa1', [KIND.WLVC]: 'wlvc_wasm', [KIND.PRESENCE]: 'king_presence', [KIND.CONTROL]: 'king_security', [KIND.CHAT]: 'king_chat' };
const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

// Guard the unchanged upstream generic decoder before it can recurse or allocate
// from untrusted lengths. The parser still comes from KingRT, not a replacement.
export function validateIibin(buffer) {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 16 || buffer.byteLength > MAX_PACKET_BYTES) return false;
  const view = new DataView(buffer), bytes = new Uint8Array(buffer);
  let at = 0, remaining = 2048;
  const need = count => { if (count < 0 || at + count > bytes.length) throw Error('truncated_iibin'); };
  const u8 = () => { need(1); return bytes[at++]; };
  const u32 = () => { need(4); const n = view.getUint32(at, true); at += 4; return n; };
  const skip = count => { need(count); at += count; };
  const string = key => {
    const count = u32(); need(count);
    if (key && count > 128) throw Error('oversize_iibin_key');
    const text = strictUtf8.decode(bytes.subarray(at, at + count)); at += count;
    if (key && ['__proto__', 'prototype', 'constructor'].includes(text)) throw Error('unsafe_iibin_key');
    return text;
  };
  const value = depth => {
    if (depth > 12 || --remaining < 0) throw Error('complex_iibin');
    switch (u8()) {
      case 0: return;
      case 1: if (u8() > 1) throw Error('invalid_boolean'); return;
      case 2: skip(1); return;
      case 3: skip(2); return;
      case 4: skip(4); return;
      case 5: case 7: case 12:
        need(8); if (!Number.isFinite(view.getFloat64(at, true))) throw Error('nonfinite_iibin'); skip(8); return;
      case 8: string(false); return;
      case 9: skip(u32()); return;
      case 10: case 11: {
        const object = bytes[at - 1] === 11, count = u32();
        if (count > (object ? 64 : 128)) throw Error('complex_iibin');
        const keys = new Set();
        for (let index = 0; index < count; index++) {
          if (object) { const key = string(true); if (keys.has(key)) throw Error('duplicate_iibin_key'); keys.add(key); }
          value(depth + 1);
        }
        return;
      }
      default: throw Error('unknown_iibin_value');
    }
  };
  try {
    if (u8() !== 73 || u8() !== 73 || u8() !== 66 || u8() !== 1 || u8() !== 5) return false;
    const id = u8(); if (id > 1) return false; if (id) string(false);
    need(8); if (!Number.isFinite(view.getFloat64(at, true))) return false; skip(8);
    value(0);
    if (u8() !== 1) return false; value(0);
    return at === bytes.length;
  } catch { return false; }
}

export function encodeGossipMessage(message) {
  const buffer = GOSSIP_IIBIN_CODEC.encode(message);
  if (buffer.byteLength > MAX_PACKET_BYTES) throw new RangeError('IIBIN packet exceeds limits');
  return buffer;
}
export function decodeGossipMessage(buffer) {
  if (!validateIibin(buffer)) return null;
  try { return GOSSIP_IIBIN_CODEC.decode(buffer); } catch { return null; }
}

// Original forwarding sends identical bytes to several neighbors. Retain only
// the last serialization, validate all fields/bytes, and return an owned copy.
// The original IIBIN encoder creates every cache miss; its wrapper defines the
// wire format and metadata used below.
let originalEnvelope;
function originalGossipEnvelope() {
  if (!originalEnvelope) {
    // Obtain the unchanged original wrapper's type/metadata from a small,
    // trusted reference message, instead of inventing another wire contract.
    const { type, metadata } = new IIBINDecoder(GOSSIP_IIBIN_CODEC.encode({ timestamp: 1 })).decode();
    originalEnvelope = { type, metadata };
  }
  return originalEnvelope;
}

export class GossipPacketEncoder {
  constructor() { this.encoder = new IIBINEncoder(); }

  encode(message) {
    const keys = Object.keys(message), payload = message.protected_frame_bytes, previous = this.previous;
    let cacheable = message.timestamp > 0 && payload instanceof Uint8Array;
    for (const key of keys) if (key !== 'protected_frame_bytes' && message[key] !== null && typeof message[key] === 'object') { cacheable = false; break; }
    let matches = Boolean(cacheable && previous && keys.length === previous.keys.length && payload.length === previous.payload.length);
    if (matches) for (let index = 0; index < keys.length; index++) {
      const key = keys[index];
      if (key !== previous.keys[index] || key !== 'protected_frame_bytes' && message[key] !== previous.values[index]) { matches = false; break; }
    }
    if (matches) for (let index = 0; index < payload.length; index++) {
      if (payload[index] !== previous.payload[index]) { matches = false; break; }
    }
    if (matches) {
      this.hits = (this.hits || 0) + 1; return previous.buffer.slice(0);
    }
    const { type, metadata } = originalGossipEnvelope();
    // Original IIBINEncoder.encode() resets its position and returns an owned
    // slice. Only its private scratch allocation is retained between packets.
    const buffer = this.encoder.encode({ type, id: String(message?.frame_id || message?.frameId || message?.route_id || ''),
      timestamp: Number(message?.timestamp || Date.now()), data: message, metadata });
    if (buffer.byteLength > MAX_PACKET_BYTES) throw new RangeError('IIBIN packet exceeds limits');
    this.misses = (this.misses || 0) + 1;
    this.previous = cacheable ? { keys, values: keys.map(key => message[key]), payload: payload.slice(), buffer } : null;
    return cacheable ? buffer.slice(0) : buffer;
  }
  clear() { this.previous = null; this.encoder = new IIBINEncoder(); }
}

export function fragmentMessages({ origin, sequence, kind, payload, timestamp = 0, width = 0, height = 0, sampleRate = isAudioKind(kind) && kind !== KIND.AUDIO ? 48000 : 16000, key = false, ttl = DEFAULT_TTL }) {
  if (!isPeerId(origin) || !kinds.has(kind)) throw new TypeError('Invalid KingRT media origin or kind');
  const data = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  if (!data.byteLength || data.byteLength > MAX_FRAME_BYTES) throw new RangeError('Media frame exceeds limits');
  if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence > 0xffffffff || !Number.isFinite(timestamp) || timestamp < 0 || !Number.isInteger(ttl) || ttl < 1 || ttl > MAX_TTL) throw new RangeError('Invalid media sequence or timing');
  const count = Math.ceil(data.byteLength / CHUNK_BYTES);
  return Array.from({ length: count }, (_, index) => ({
    // The historical wire type is retained; no SFU or head receives these data.
    type: 'sfu/frame', lane: kind === KIND.CONTROL ? 'ops' : 'data', protocol_version: 2,
    publisher_id: origin, publisher_user_id: origin, track_id: tracks[kind],
    media_generation: 1, frame_sequence: sequence * MAX_CHUNKS + index,
    frame_id: `${origin}:${tracks[kind]}:1:${sequence * MAX_CHUNKS + index}`,
    ttl, timestamp, frame_type: key ? 'keyframe' : 'delta', codec_id: codecs[kind],
    protection_mode: kind === KIND.CONTROL ? 'key_exchange' : 'protected',
    king_media_kind: kind, media_frame_sequence: sequence,
    chunk_index: index, chunk_count: count, total_bytes: data.byteLength,
    width, height, sample_rate: sampleRate,
    protected_frame_bytes: data.slice(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES),
  }));
}
export function fragmentFrame(frame) { return fragmentMessages(frame).map(encodeGossipMessage); }

export function packetFromMessage(message) {
  if (!message || message.type !== 'sfu/frame' || message.protocol_version !== 2 || !isPeerId(message.publisher_id) || message.publisher_user_id !== message.publisher_id) return null;
  const kind = message.king_media_kind, sequence = message.media_frame_sequence;
  const index = message.chunk_index, count = message.chunk_count, total = message.total_bytes, payload = message.protected_frame_bytes;
  if (!kinds.has(kind) || message.track_id !== tracks[kind] || message.codec_id !== codecs[kind] || message.media_generation !== 1) return null;
  if (!Number.isInteger(sequence) || sequence < 0 || sequence > 0xffffffff || !Number.isInteger(index) || !Number.isInteger(count) || !Number.isInteger(total) || total <= 0 || total > MAX_FRAME_BYTES) return null;
  if (count !== Math.ceil(total / CHUNK_BYTES) || index < 0 || index >= count || message.frame_sequence !== sequence * MAX_CHUNKS + index) return null;
  if (!(payload instanceof Uint8Array) || payload.length !== Math.min(CHUNK_BYTES, total - index * CHUNK_BYTES)) return null;
  if (!Number.isInteger(message.ttl) || message.ttl < 0 || message.ttl > MAX_TTL || !Number.isFinite(message.timestamp) || message.timestamp < 0) return null;
  const width = message.width, height = message.height, sampleRate = message.sample_rate;
  if (![width, height, sampleRate].every(Number.isInteger) || width < 0 || height < 0 || width > 320 || height > 192 || sampleRate !== (isAudioKind(kind) && kind !== KIND.AUDIO ? 48000 : 16000)) return null;
  if (kind === KIND.WLVC ? !width || !height : width || height) return null;
  if (!['keyframe', 'delta'].includes(message.frame_type) || message.protection_mode !== (kind === KIND.CONTROL ? 'key_exchange' : 'protected')) return null;
  const origin = message.publisher_id, frameId = `${origin}:${kind}:${sequence}`;
  return { origin, sequence, kind, ttl: message.ttl, key: message.frame_type === 'keyframe', index, count, total,
    timestamp: message.timestamp, width, height, sampleRate, payload, id: `${frameId}:${index}`, frameId, message };
}
export function parsePacket(buffer) { return packetFromMessage(decodeGossipMessage(buffer)); }
export function forwardPacket(buffer) {
  const packet = parsePacket(buffer);
  return packet && packet.ttl > 0 ? encodeGossipMessage({ ...packet.message, ttl: packet.ttl - 1 }) : null;
}

export class SeenPackets {
  // A congested SCTP path can deliver an old duplicate after eight seconds.
  // Keep that forwarding guard longer than the controller's 512-entry history;
  // the independent entry cap still bounds memory in a busy room.
  constructor({ max = 32768, lifetime = 30000 } = {}) { this.max = max; this.lifetime = lifetime; this.entries = new Map(); }
  accept(id, now = Date.now()) {
    const previous = this.entries.get(id);
    if (previous !== undefined && now - previous < this.lifetime) return false;
    this.entries.delete(id); this.entries.set(id, now);
    while (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value);
    this.prune(now); return true;
  }
  prune(now = Date.now()) { for (const [key, time] of this.entries) { if (now - time < this.lifetime) break; this.entries.delete(key); } }
  clear() { this.entries.clear(); }
}
export class FrameAssembler {
  constructor({ maxFrames = 128, maxBytes = 4 * 1024 * 1024, lifetime = 2000 } = {}) {
    this.maxFrames = maxFrames; this.maxBytes = maxBytes; this.lifetime = lifetime; this.frames = new Map(); this.bytes = 0;
  }
  remove(id) { const frame = this.frames.get(id); if (frame) { this.bytes -= frame.receivedBytes; this.frames.delete(id); } }
  push(packet, now = Date.now()) {
    this.prune(now);
    let frame = this.frames.get(packet.frameId);
    if (frame && ['total', 'count', 'timestamp', 'width', 'height', 'key', 'sampleRate'].some(key => frame.packet[key] !== packet[key])) { this.remove(packet.frameId); return null; }
    if (!frame) {
      while (this.frames.size >= this.maxFrames) this.remove(this.frames.keys().next().value);
      const { message, payload, ...metadata } = packet;
      frame = { packet: metadata, started: now, chunks: new Map(), receivedBytes: 0 }; this.frames.set(packet.frameId, frame);
    }
    if (frame.chunks.has(packet.index)) return null;
    frame.chunks.set(packet.index, packet.payload.slice()); frame.receivedBytes += packet.payload.byteLength; this.bytes += packet.payload.byteLength;
    while (this.bytes > this.maxBytes && this.frames.size) this.remove(this.frames.keys().next().value);
    if (!this.frames.has(packet.frameId) || frame.chunks.size !== packet.count) return null;
    const data = new Uint8Array(packet.total);
    for (let index = 0; index < packet.count; index++) data.set(frame.chunks.get(index), index * CHUNK_BYTES);
    this.remove(packet.frameId); return { ...frame.packet, payload: data };
  }
  prune(now = Date.now()) { for (const [id, frame] of this.frames) if (now - frame.started > this.lifetime) this.remove(id); }
  removeOrigin(origin) { for (const [id, frame] of this.frames) if (frame.packet.origin === origin) this.remove(id); }
  clear() { this.frames.clear(); this.bytes = 0; }
}
