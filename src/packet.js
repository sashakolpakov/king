// A small, bounded binary envelope shared by every gossip hop. Media never
// travels through the coordinator; only these packets travel over data channels.
export const HEADER_BYTES = 48;
export const MAX_PACKET_BYTES = 12 * 1024;
export const MAX_FRAME_BYTES = 512 * 1024;
export const MAX_CHUNKS = Math.ceil(MAX_FRAME_BYTES / (MAX_PACKET_BYTES - HEADER_BYTES));
export const DEFAULT_TTL = 8;
export const KIND = Object.freeze({ AUDIO: 1, VP8: 2, JPEG: 3, PRESENCE: 4, OPUS: 5 });
export const isAudioKind = kind => kind === KIND.AUDIO || kind === KIND.OPUS;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isPeerId(value) { return typeof value === 'string' && UUID.test(value); }

function writeId(bytes, id) {
  const hex = id.replaceAll('-', '');
  for (let index = 0; index < 16; index++) bytes[30 + index] = parseInt(hex.slice(index * 2, index * 2 + 2), 16);
}

function readId(bytes) {
  let hex = '';
  for (let index = 30; index < 46; index++) hex += bytes[index].toString(16).padStart(2, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function fragmentFrame({ origin, sequence, kind, payload, timestamp = 0, width = 0, height = 0, sampleRate = 16000, key = false, ttl = DEFAULT_TTL }) {
  if (!isPeerId(origin)) throw new TypeError('Invalid media origin');
  if (!Object.values(KIND).includes(kind)) throw new TypeError('Invalid media kind');
  const data = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  if (!data.byteLength || data.byteLength > MAX_FRAME_BYTES) throw new RangeError('Media frame exceeds limits');
  if (!Number.isFinite(timestamp) || timestamp < 0 || !Number.isInteger(ttl) || ttl < 1 || ttl > DEFAULT_TTL) throw new RangeError('Invalid media timing');
  const size = MAX_PACKET_BYTES - HEADER_BYTES;
  const count = Math.ceil(data.byteLength / size);
  const packets = [];
  for (let index = 0; index < count; index++) {
    const chunk = data.subarray(index * size, (index + 1) * size);
    const bytes = new Uint8Array(HEADER_BYTES + chunk.byteLength);
    const view = new DataView(bytes.buffer);
    view.setUint16(0, 0x4b52);
    bytes[2] = 1;
    bytes[3] = kind;
    bytes[4] = ttl;
    bytes[5] = key ? 1 : 0;
    view.setUint16(6, index);
    view.setUint16(8, count);
    view.setUint16(10, width);
    view.setUint16(12, height);
    view.setUint32(14, data.byteLength);
    view.setUint32(18, sequence >>> 0);
    view.setFloat64(22, timestamp);
    writeId(bytes, origin);
    view.setUint16(46, sampleRate);
    bytes.set(chunk, HEADER_BYTES);
    packets.push(bytes.buffer);
  }
  return packets;
}

export function parsePacket(buffer) {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength <= HEADER_BYTES || buffer.byteLength > MAX_PACKET_BYTES) return null;
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  if (view.getUint16(0) !== 0x4b52 || bytes[2] !== 1 || !Object.values(KIND).includes(bytes[3]) || bytes[4] > DEFAULT_TTL || bytes[5] > 1) return null;
  const index = view.getUint16(6);
  const count = view.getUint16(8);
  const total = view.getUint32(14);
  const size = MAX_PACKET_BYTES - HEADER_BYTES;
  if (!total || total > MAX_FRAME_BYTES || !count || count > MAX_CHUNKS || index >= count || count !== Math.ceil(total / size)) return null;
  const expected = index === count - 1 ? total - index * size : size;
  if (buffer.byteLength !== HEADER_BYTES + expected) return null;
  const timestamp = view.getFloat64(22);
  const width = view.getUint16(10);
  const height = view.getUint16(12);
  const kind = bytes[3];
  const sampleRate = view.getUint16(46);
  if (!Number.isFinite(timestamp) || timestamp < 0) return null;
  if ((kind === KIND.VP8 || kind === KIND.JPEG) && (!width || !height || width > 1920 || height > 1080)) return null;
  if (kind === KIND.AUDIO && (sampleRate !== 16000 || total > 6400 || total % 2)) return null;
  // One negotiated mono 40 ms Opus packet, never PCM bytes under this kind.
  if (kind === KIND.OPUS && (![16000, 48000].includes(sampleRate) || total > 1275 || width || height || count !== 1 || bytes[5])) return null;
  if (kind === KIND.PRESENCE && total > 4096) return null;
  const origin = readId(bytes);
  const sequence = view.getUint32(18);
  return { origin, sequence, kind, ttl: bytes[4], key: bytes[5] === 1, index, count, total, timestamp, width, height, sampleRate, payload: bytes.subarray(HEADER_BYTES), id: `${origin}:${kind}:${sequence}:${index}`, frameId: `${origin}:${kind}:${sequence}` };
}

export function forwardPacket(buffer) {
  const packet = parsePacket(buffer);
  if (!packet || packet.ttl < 1) return null;
  const copy = buffer.slice(0);
  new Uint8Array(copy)[4]--;
  return copy;
}

// Expiry and hard caps both matter: a live sender must not grow memory forever.
export class SeenPackets {
  constructor({ max = 32768, lifetime = 8000 } = {}) { this.max = max; this.lifetime = lifetime; this.entries = new Map(); }
  accept(id, now = Date.now()) {
    const previous = this.entries.get(id);
    if (previous !== undefined && now - previous < this.lifetime) return false;
    this.entries.delete(id);
    this.entries.set(id, now);
    while (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value);
    this.prune(now);
    return true;
  }
  prune(now = Date.now()) {
    for (const [key, time] of this.entries) { if (now - time < this.lifetime) break; this.entries.delete(key); }
  }
  clear() { this.entries.clear(); }
}

export class FrameAssembler {
  constructor({ maxFrames = 128, maxBytes = 4 * 1024 * 1024, lifetime = 2000 } = {}) {
    this.maxFrames = maxFrames; this.maxBytes = maxBytes; this.lifetime = lifetime;
    this.frames = new Map(); this.bytes = 0;
  }
  remove(id) { const frame = this.frames.get(id); if (frame) { this.bytes -= frame.receivedBytes; this.frames.delete(id); } }
  push(packet, now = Date.now()) {
    this.prune(now);
    let frame = this.frames.get(packet.frameId);
    if (frame && (frame.packet.total !== packet.total || frame.packet.count !== packet.count || frame.packet.timestamp !== packet.timestamp || frame.packet.width !== packet.width || frame.packet.height !== packet.height || frame.packet.key !== packet.key)) {
      this.remove(packet.frameId); return null;
    }
    if (!frame) {
      while (this.frames.size >= this.maxFrames) this.remove(this.frames.keys().next().value);
      frame = { packet, started: now, chunks: new Map(), receivedBytes: 0 };
      this.frames.set(packet.frameId, frame);
    }
    if (frame.chunks.has(packet.index)) return null;
    // Copy just the payload rather than retaining a whole transport buffer.
    frame.chunks.set(packet.index, packet.payload.slice());
    frame.receivedBytes += packet.payload.byteLength;
    this.bytes += packet.payload.byteLength;
    while (this.bytes > this.maxBytes && this.frames.size) this.remove(this.frames.keys().next().value);
    if (!this.frames.has(packet.frameId) || frame.chunks.size !== packet.count) return null;
    const data = new Uint8Array(packet.total);
    let offset = 0;
    for (let index = 0; index < packet.count; index++) { data.set(frame.chunks.get(index), offset); offset += frame.chunks.get(index).byteLength; }
    this.remove(packet.frameId);
    return { ...packet, payload: data };
  }
  prune(now = Date.now()) { for (const [id, frame] of this.frames) if (now - frame.started > this.lifetime) this.remove(id); }
  removeOrigin(origin) { for (const [id, frame] of this.frames) if (frame.packet.origin === origin) this.remove(id); }
  clear() { this.frames.clear(); this.bytes = 0; }
}
