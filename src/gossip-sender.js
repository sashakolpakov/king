import { KIND, MAX_PACKET_BYTES, isAudioKind } from './packet.js';

const MIB = 1024 * 1024;
const limits = { ops: 128 * 1024, audio: 128 * 1024, video: 2 * MIB };
const lifetime = { ops: 2000, audio: 250, video: 1500 };
const laneFor = kind => kind === KIND.WLVC ? 'video' : isAudioKind(kind) ? 'audio' : 'ops';
const newer = (a, b) => ((a - b) >>> 0) > 0 && ((a - b) >>> 0) < 0x80000000;
const frameFields = ['king_media_kind', 'media_generation', 'chunk_count', 'total_bytes', 'timestamp', 'width', 'height', 'sample_rate', 'frame_type', 'codec_id', 'protection_mode'];

// Queue KingRT's original fragments, without changing its forwarding decisions.
// Local admission reserves room for an entire encoded frame. Sending follows SCTP
// buffer drainage; a large frame is never truncated merely for crossing 64 KiB.
// A neighbor need not receive every fragment from us: original gossip excludes
// each fragment's previous hop, which can differ between fragments of one frame.
export class GossipSender {
  constructor(channel, { localId, onSent = () => {}, onDrop = () => {}, now = Date.now,
    schedule = (callback, ms) => setTimeout(callback, ms), cancel = timer => clearTimeout(timer) } = {}) {
    this.channel = channel; this.onSent = onSent; this.onDrop = onDrop;
    this.localId = localId;
    this.now = now; this.schedule = schedule; this.cancel = cancel;
    this.groups = new Map(); this.rejected = new Map(); this.needKey = new Set(); this.latestKey = new Map();
    this.reserved = { ops: 0, audio: 0, video: 0 }; this.queuedBytes = 0;
    this.closed = false; this.timer = null;
  }

  remove(key, reason) {
    const group = this.groups.get(key); if (!group) return;
    this.groups.delete(key); this.reserved[group.lane] -= group.reserve;
    for (const item of group.pending) this.queuedBytes -= item.buffer.byteLength;
    if (reason) this.reject(key, group, reason);
  }

  reject(key, meta, reason) {
    if (this.rejected.has(key)) return false;
    this.rejected.set(key, this.now() + lifetime[meta.lane]);
    while (this.rejected.size > 512) this.rejected.delete(this.rejected.keys().next().value);
    if (meta.lane === 'video') this.needKey.add(meta.origin);
    this.onDrop({ kind: meta.kind, origin: meta.origin, reason });
    return false;
  }

  enqueue(message, buffer) {
    if (this.closed || this.channel.readyState !== 'open') return false;
    this.prune();
    const lane = laneFor(message.king_media_kind), origin = message.publisher_id;
    const key = `${origin}:${message.track_id}:${message.media_frame_sequence}`;
    const meta = { lane, origin, kind: message.king_media_kind, sequence: message.media_frame_sequence,
      keyframe: message.frame_type === 'keyframe' };
    if (this.rejected.has(key)) return false;
    let group = this.groups.get(key);
    if (!group) {
      const lastKey = this.latestKey.get(origin);
      if (lane === 'video' && (this.needKey.has(origin) && !meta.keyframe ||
        lastKey !== undefined && meta.sequence !== lastKey && !newer(meta.sequence, lastKey))) return this.reject(key, meta, 'await-keyframe');
      if (lane === 'video' && meta.keyframe && (lastKey === undefined || newer(meta.sequence, lastKey))) {
        // A genuine keyframe supersedes only older queued video from this origin.
        for (const [oldKey, old] of this.groups) if (old.lane === 'video' && old.origin === origin && newer(meta.sequence, old.sequence)) this.remove(oldKey);
      }
      const local = origin === this.localId;
      // A forwarder may only be asked to send a subset of this frame. Reserve
      // its actual pending packets, rather than holding space for excluded hops.
      const reserve = local ? message.total_bytes + message.chunk_count * 2048 : 0;
      if (this.groups.size >= 512 || !Number.isSafeInteger(reserve) || reserve < 0 ||
        this.reserved[lane] + reserve > limits[lane]) return this.reject(key, meta, 'queue-capacity');
      if (lane === 'video' && meta.keyframe && (lastKey === undefined || newer(meta.sequence, lastKey))) {
        this.needKey.delete(origin); this.latestKey.set(origin, meta.sequence);
      }
      group = { ...meta, local, reserve, pendingBytes: 0, metadata: frameFields.map(field => message[field]),
        count: message.chunk_count, indices: new Set(), pending: [], started: this.now() };
      this.groups.set(key, group); this.reserved[lane] += reserve;
    }
    if (frameFields.some((field, index) => message[field] !== group.metadata[index])) { this.remove(key, 'inconsistent-frame'); return false; }
    if (group.indices.has(message.chunk_index)) return true;
    if (!(buffer instanceof ArrayBuffer) || buffer.byteLength > MAX_PACKET_BYTES ||
      group.local && group.pendingBytes + buffer.byteLength > group.reserve) { this.remove(key, 'packet-capacity'); return false; }
    if (!group.local) {
      if (this.reserved[lane] + buffer.byteLength > limits[lane]) { this.remove(key, 'queue-capacity'); return false; }
      group.reserve += buffer.byteLength; this.reserved[lane] += buffer.byteLength;
    }
    group.indices.add(message.chunk_index); group.pending.push({ buffer });
    this.queuedBytes += buffer.byteLength; group.pendingBytes += buffer.byteLength;
    this.pump();
    return !this.rejected.has(key);
  }

  prune() {
    const now = this.now();
    for (const [key, expires] of this.rejected) if (expires <= now) this.rejected.delete(key);
    for (const [key, group] of this.groups) if (now - group.started >= lifetime[group.lane]) this.remove(key, group.pending.length ? 'queue-expired' : undefined);
  }

  pump() {
    if (this.closed) return;
    if (this.timer !== null) { this.cancel(this.timer); this.timer = null; }
    this.prune();
    if (this.channel.readyState !== 'open') return;
    for (let sent = 0; sent < 32; sent++) {
      let selected;
      for (const lane of ['ops', 'audio', 'video']) {
        if (this.channel.bufferedAmount >= (lane === 'video' ? 128 * 1024 : 256 * 1024)) continue;
        for (const entry of this.groups) {
          const group = entry[1];
          if (group.lane === lane && group.pending.length) { selected = entry; break; }
        }
        if (selected) break;
      }
      if (!selected) break;
      const [key, group] = selected, item = group.pending[0];
      try { this.channel.send(item.buffer); }
      catch { this.remove(key, 'channel-send'); continue; }
      group.pending.shift(); this.queuedBytes -= item.buffer.byteLength; group.pendingBytes -= item.buffer.byteLength;
      group.reserve -= item.buffer.byteLength; this.reserved[group.lane] -= item.buffer.byteLength;
      this.onSent(item.buffer.byteLength, group.origin);
      if (!group.pending.length && group.indices.size === group.count) this.remove(key);
      else { this.groups.delete(key); this.groups.set(key, group); }
    }
    if (this.groups.size) {
      let pending = false;
      for (const group of this.groups.values()) if (group.pending.length) { pending = true; break; }
      this.timer = this.schedule(() => { this.timer = null; this.pump(); }, pending ? 25 : 200);
    }
  }

  diagnostics() {
    return { queuedBytes: this.queuedBytes, reservedBytes: Object.values(this.reserved).reduce((sum, n) => sum + n, 0),
      frames: this.groups.size, awaitingKeyframes: this.needKey.size };
  }

  removeOrigin(origin) {
    for (const [key, group] of this.groups) if (group.origin === origin) this.remove(key);
    for (const key of this.rejected.keys()) if (key.startsWith(`${origin}:`)) this.rejected.delete(key);
    this.needKey.delete(origin); this.latestKey.delete(origin);
  }

  close() {
    this.closed = true; if (this.timer !== null) this.cancel(this.timer); this.timer = null;
    this.groups.clear(); this.rejected.clear(); this.needKey.clear(); this.latestKey.clear();
    this.reserved = { ops: 0, audio: 0, video: 0 }; this.queuedBytes = 0;
  }
}
