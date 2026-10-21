import { loadWlvcModule } from './wlvc-module.js';

export const KING_VIDEO_PROFILE = Object.freeze({ width: 320, height: 192, quality: 60, levels: 3, keyFrameInterval: 8 });
export const WLVC_HEADER_BYTES = 33;
export const WLVC_MAX_FRAME_BYTES = 512 * 1024;
export const WLVC_MAX_PIXELS = 320 * 192;

function bytesOf(value) {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (value instanceof Uint8Array || value instanceof Uint8ClampedArray) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw new TypeError('WLVC requires an unsigned byte array');
}

function geometry(width, height, levels) {
  if (!Number.isInteger(levels) || levels < 1 || levels > 4) throw new RangeError('Unsupported WLVC DWT depth');
  const alignment = 2 ** (levels + 1); // Chroma uses half-size planes.
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < alignment || height < alignment ||
      width > 640 || height > 480 || width * height > WLVC_MAX_PIXELS || width % alignment || height % alignment) {
    throw new RangeError('WLVC dimensions must align both luma and chroma DWT planes within the frame budget');
  }
}

// Cheap metadata preflight for the page side of a worker call. The actual
// native boundary still validates every RLE run with parseKingVideoFrame().
export function parseKingVideoHeader(payload) {
  const bytes = bytesOf(payload);
  if (bytes.byteLength < WLVC_HEADER_BYTES || bytes.byteLength > WLVC_MAX_FRAME_BYTES) throw new RangeError('Invalid WLVC frame length');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, false) !== 0x574c5643 || view.getUint8(4) !== 2) throw new Error('Unsupported original WLVC frame version');
  const type = view.getUint8(5), quality = view.getUint8(6), levels = view.getUint8(7);
  const width = view.getUint16(8, false), height = view.getUint16(10, false);
  geometry(width, height, levels);
  // The archived native quantizer has a zero step at quality=100. Do not emit
  // or decode that broken profile, or advertise unimplemented native modes.
  if (type > 1 || quality < 1 || quality > 99) throw new Error('Unsupported WLVC frame quality or type');
  const uvWidth = view.getUint16(24, false), uvHeight = view.getUint16(26, false);
  if (uvWidth !== width / 2 || uvHeight !== height / 2) throw new Error('Invalid WLVC chroma geometry');
  if (view.getUint8(28) !== 0 || view.getUint8(29) !== 0 || view.getUint8(30) !== 0 || view.getUint8(32) !== 0) {
    throw new Error('Only the original native Haar/YUV/RLE profile is supported');
  }
  const flags = view.getUint8(31), key = type === 0;
  if (key ? flags !== 0 && flags !== 1 : flags !== 5) throw new Error('Invalid WLVC temporal flags');
  const lengths = [view.getUint32(12, false), view.getUint32(16, false), view.getUint32(20, false)];
  if (WLVC_HEADER_BYTES + lengths.reduce((sum, value) => sum + value, 0) !== bytes.length) throw new Error('WLVC payload length mismatch');
  return { version: 2, width, height, quality, levels, key, flags, uvWidth, uvHeight, lengths, byteLength: bytes.length };
}

export function parseKingVideoFrame(payload) {
  const bytes = bytesOf(payload), header = parseKingVideoHeader(bytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const { width, height, uvWidth, uvHeight, lengths } = header;
  let offset = WLVC_HEADER_BYTES;
  const counts = [width * height, uvWidth * uvHeight, uvWidth * uvHeight];
  for (let plane = 0; plane < 3; plane++) {
    const length = lengths[plane], count = counts[plane];
    if (length < 12 || length > 8 + count * 4 || (length - 8) % 4) throw new Error('Invalid WLVC RLE plane length');
    // The outer WLVC header is big endian; the archived RLE substream is LE.
    const values = view.getUint32(offset, true), pairs = view.getUint32(offset + 4, true);
    if (values !== count || pairs !== (length - 8) / 4) throw new Error('Invalid WLVC RLE plane counts');
    let total = 0;
    for (let pair = 0; pair < pairs; pair++) {
      const run = view.getUint16(offset + 8 + pair * 4 + 2, true);
      if (!run || total + run > count) throw new Error('Invalid WLVC RLE run');
      total += run;
    }
    if (total !== count) throw new Error('Incomplete WLVC RLE plane');
    offset += length;
  }
  return header;
}

function configOf(options) {
  const config = Object.fromEntries(Object.entries(KING_VIDEO_PROFILE).map(([key, value]) => [key, options[key] ?? value]));
  geometry(config.width, config.height, config.levels);
  if (!Number.isInteger(config.quality) || config.quality < 1 || config.quality > 99) throw new RangeError('WLVC quality must be 1–99');
  if (!Number.isInteger(config.keyFrameInterval) || config.keyFrameInterval < 1 || config.keyFrameInterval > 120) throw new RangeError('Invalid WLVC keyframe interval');
  return config;
}

function abort() { const error = new Error('KingRT video codec was closed or reset'); error.name = 'AbortError'; return error; }
function busy() { const error = new Error('KingRT video codec already has a frame in flight'); error.name = 'CodecBusyError'; return error; }
function timestampOf(value = 0) { if (!Number.isSafeInteger(value) || value < 0) throw new RangeError('WLVC timestamp must be nonnegative integer microseconds'); return value; }

let sharedWorker = null;
let codecId = 0;
class WorkerConnection {
  constructor() {
    this.worker = new Worker(new URL('./wlvc-worker.js', import.meta.url), { type: 'module', name: 'kingrt-original-wlvc' });
    this.pending = new Map(); this.next = 0; this.references = 0; this.closed = false;
    this.worker.onmessage = ({ data }) => {
      const pending = this.pending.get(data?.requestId);
      if (!pending) return;
      this.pending.delete(data.requestId); clearTimeout(pending.timer);
      if (data.error) { const error = new Error(data.error.message); error.name = data.error.name; pending.reject(error); }
      else pending.resolve(data.result);
    };
    this.worker.onerror = () => this.dispose(new Error('The original KingRT video worker failed'));
    this.worker.onmessageerror = () => this.dispose(new Error('Invalid original KingRT video worker message'));
  }
  request(type, id, data = {}, transfers = []) {
    if (this.closed) return Promise.reject(abort());
    if (this.pending.size >= 24) return Promise.reject(busy());
    const requestId = ++this.next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.dispose(new Error('The original KingRT video codec timed out')), 10000);
      this.pending.set(requestId, { resolve, reject, timer });
      try { this.worker.postMessage({ requestId, type, codecId: id, ...data }, transfers); }
      catch (error) { this.pending.delete(requestId); clearTimeout(timer); reject(error); }
    });
  }
  release(id) {
    if (!this.closed) {
      try { this.worker.postMessage({ requestId: 0, type: 'close', codecId: id }); }
      catch (error) { this.dispose(error); }
    }
    this.references--;
    if (!this.references) this.dispose(abort());
  }
  dispose(error) {
    if (this.closed) return;
    this.closed = true; this.worker.terminate();
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.pending.clear(); if (sharedWorker === this) sharedWorker = null;
  }
}

async function backend(kind, config, options) {
  if (options.worker !== false && typeof Worker === 'function') {
    const connection = sharedWorker && !sharedWorker.closed ? sharedWorker : sharedWorker = new WorkerConnection();
    const id = ++codecId; connection.references++;
    try { await connection.request('create', id, { kind, config }); }
    catch (error) { connection.release(id); throw error; }
    return { name: 'king-wlvc-wasm-worker', validatesFrames: true,
      encode: (rgba, timestamp, key) => { const buffer = rgba.slice().buffer; return connection.request('encode', id, { buffer, timestamp, key }, [buffer]); },
      decode: (payload, timestamp) => { const buffer = payload.slice().buffer; return connection.request('decode', id, { buffer, timestamp }, [buffer]); },
      reset: () => connection.request('reset', id), close: () => connection.release(id) };
  }
  const module = await (options.moduleLoader || loadWlvcModule)();
  const native = kind === 'encoder' ? new module.Encoder(config.width, config.height, config.quality, config.keyFrameInterval, config.levels, 0, 0, 0, true) :
    new module.Decoder(config.width, config.height, config.quality, config.levels, 0, 0, 0);
  return { name: 'king-wlvc-wasm',
    encode(rgba, timestamp, key) {
      if (key) native.reset();
      const view = native.encode(rgba, timestamp);
      if (!view) throw new Error('The original KingRT WLVC encoder rejected the frame');
      return { payload: view.slice() };
    },
    decode(payload) {
      const view = native.decode(payload);
      if (!view) throw new Error('The original KingRT WLVC decoder rejected the frame');
      return { rgba: new Uint8ClampedArray(view) };
    }, reset: () => native.reset(), close: () => native.delete() };
}

class KingVideoCodec {
  constructor(kind, config, implementation) {
    this.kind = kind; this.config = config; this.implementation = implementation; this.backend = implementation.name;
    this.closed = false; this.revision = 0; this.keyRevision = 0; this.waitingKey = kind === 'decoder';
    this.stats = { frames: 0, errors: 0, busy: 0, inFlight: 0 };
  }
  async run(operation) {
    if (this.closed) throw abort();
    if (this.stats.inFlight) {
      this.stats.busy++;
      // Dropping an encoded frame breaks temporal prediction. The in-flight
      // predecessor may still render, but cannot clear this newer key demand.
      if (this.kind === 'decoder') { this.keyRevision++; this.waitingKey = true; }
      throw busy();
    }
    const revision = this.revision; this.stats.inFlight++;
    try {
      const result = await operation();
      if (this.closed || revision !== this.revision) throw abort();
      this.stats.frames++; return result;
    } catch (error) { this.stats.errors++; throw error; }
    finally { this.stats.inFlight--; }
  }
  encode(rgba, { timestamp = 0, key = false } = {}) {
    return this.run(async () => {
      const bytes = bytesOf(rgba); timestampOf(timestamp);
      if (bytes.length !== this.config.width * this.config.height * 4) throw new RangeError('Invalid WLVC RGBA frame length');
      const result = await this.implementation.encode(bytes, timestamp, Boolean(key));
      const header = this.implementation.validatesFrames ? parseKingVideoHeader(result.payload) : parseKingVideoFrame(result.payload);
      return { payload: bytesOf(result.payload), width: header.width, height: header.height, key: header.key, timestamp };
    });
  }
  decode(payload, { timestamp = 0 } = {}) {
    return this.run(async () => {
      const revision = this.revision, keyRevision = this.keyRevision;
      try {
        const bytes = bytesOf(payload), header = this.implementation.validatesFrames ? parseKingVideoHeader(bytes) : parseKingVideoFrame(bytes); timestampOf(timestamp);
        if (header.width !== this.config.width || header.height !== this.config.height || header.levels !== this.config.levels) throw new Error('WLVC frame does not match its decoder allocation');
        if (this.waitingKey && !header.key) throw new Error('A KingRT WLVC keyframe is required');
        const result = await this.implementation.decode(bytes, timestamp);
        if (this.closed || revision !== this.revision) throw abort();
        if (result.rgba.length !== header.width * header.height * 4) throw new Error('Invalid WLVC decoded RGBA length');
        this.waitingKey = keyRevision !== this.keyRevision;
        return { rgba: result.rgba, width: header.width, height: header.height, key: header.key, timestamp };
      } catch (error) { if (!this.closed && revision === this.revision) this.waitingKey = true; throw error; }
    });
  }
  async reset() {
    if (this.closed) throw abort();
    this.revision++; this.waitingKey = this.kind === 'decoder';
    await this.implementation.reset();
  }
  close() { if (this.closed) return; this.closed = true; this.revision++; this.implementation.close(); }
}

export async function createKingVideoEncoder(options = {}) {
  const config = configOf(options);
  return new KingVideoCodec('encoder', config, await backend('encoder', config, options));
}

export async function createKingVideoDecoder(options = {}) {
  const config = configOf(options);
  return new KingVideoCodec('decoder', config, await backend('decoder', config, options));
}
