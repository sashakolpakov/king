// Browser bridge for the portable C IIBIN codec. Binary wire logic and input
// validation execute in WASM; there is no JavaScript codec fallback.
const BYTE_LIMIT = 524288, NODE_LIMIT = 2048;
const asset = new URL('../../codecs/iibin/iibin.wasm', import.meta.url);
asset.searchParams.set('v', 'king-iibin-native-v1');
let native;
try {
  const binary = asset.protocol === 'file:'
    ? await (await import('node:fs/promises')).readFile(asset)
    : await fetch(asset).then(response => { if (!response.ok) throw Error(`IIBIN WASM HTTP ${response.status}`); return response.arrayBuffer(); });
  const { instance } = await WebAssembly.instantiate(binary, {});
  native = instance.exports;
  if (native.iibin_abi_version?.() !== 1 || !(native.memory instanceof WebAssembly.Memory)
      || native.memory.buffer.byteLength !== 2097152) throw Error('Unsupported IIBIN native ABI');
} catch (cause) {
  if (typeof document !== 'undefined') {
    const error = document.getElementById('join-error'), join = document.getElementById('join');
    if (error) error.textContent = 'The call codec could not load. Reload this page to retry.';
    if (join) join.disabled = true;
  }
  throw new Error('KingRT IIBIN WebAssembly failed to initialize', { cause });
}
const inputPointer = native.iibin_input_pointer(), outputPointer = native.iibin_output_pointer();
const input = new Uint8Array(native.memory.buffer, inputPointer, BYTE_LIMIT);
const words = new Uint32Array(native.memory.buffer, native.iibin_nodes_pointer(), NODE_LIMIT * 8);
const numbers = new Float64Array(native.memory.buffer, native.iibin_nodes_pointer(), NODE_LIMIT * 4);
const header = new DataView(native.memory.buffer, native.iibin_header_pointer(), 40);
const textEncoder = new TextEncoder(), textDecoder = new TextDecoder();
const keyBytes = new Map();
let busy = false;
export const IIBIN_BACKEND = 'king-iibin-wasm';
const counts = { encodes: 0, decodes: 0, validations: 0, comparisons: 0 };
export const iibinDiagnostics = () => ({ backend: IIBIN_BACKEND, memoryBytes: native.memory.buffer.byteLength, ...counts });
const enumeration = entries => Object.freeze(Object.fromEntries(entries.flatMap(([key, value]) => [[key, value], [value, key]])));
export const MessageType = enumeration(Object.entries({ TEXT_MESSAGE: 1, VOICE_MESSAGE: 2, FILE_MESSAGE: 3, IMAGE_MESSAGE: 4, VIDEO_MESSAGE: 5,
  USER_JOIN: 16, USER_LEAVE: 17, USER_TYPING: 18, USER_PRESENCE: 19, MESSAGE_READ: 20, MESSAGE_DELIVERED: 21,
  CALL_OFFER: 32, CALL_ANSWER: 33, CALL_ICE_CANDIDATE: 34, CALL_HANGUP: 35, CALL_MUTE: 36, CALL_UNMUTE: 37,
  GROUP_CREATE: 48, GROUP_JOIN: 49, GROUP_LEAVE: 50, GROUP_UPDATE: 51, PING: 240, PONG: 241, METRICS: 242, ERROR: 255 }));

function exclusive(operation) {
  if (busy) throw Error('IIBIN native codec is already in use');
  busy = true;
  try { return operation(); } finally { busy = false; }
}
function checkLimit(limit) {
  if (!Number.isInteger(limit) || limit < 16 || limit > BYTE_LIMIT) throw RangeError('Invalid IIBIN byte limit');
}

export class IIBINEncoder {
  constructor({ maxBytes = BYTE_LIMIT } = {}) { checkLimit(maxBytes); this.maxBytes = maxBytes; this.backend = IIBIN_BACKEND; }
  encode(message) {
    return exclusive(() => {
      let byteCount = 0, nodeCount = 0;
      const store = value => {
        if (value.length > this.maxBytes - byteCount) throw RangeError('IIBIN input exceeds limits');
        const offset = byteCount; input.set(value, offset); byteCount += value.length; return offset;
      };
      const key = value => {
        let bytes = keyBytes.get(value);
        if (!bytes) { bytes = textEncoder.encode(value); if (keyBytes.size < 256 && bytes.length <= 128) keyBytes.set(value, bytes); }
        return bytes;
      };
      const add = (value, name, depth) => {
        if (depth > 12 || nodeCount >= NODE_LIMIT) throw RangeError('IIBIN value tree exceeds limits');
        const index = nodeCount++, base = index * 8;
        const nameBytes = name === undefined ? null : key(name);
        words[base + 1] = nameBytes ? store(nameBytes) : 0; words[base + 2] = nameBytes?.length || 0;
        words[base + 3] = 0; words[base + 4] = 0; numbers[index * 4 + 3] = 0;
        if (value === null || value === undefined) words[base] = 0;
        else if (typeof value === 'boolean') { words[base] = 1; numbers[index * 4 + 3] = Number(value); }
        else if (typeof value === 'number') {
          words[base] = Number.isInteger(value) ? value >= -128 && value <= 127 ? 2 : value >= -32768 && value <= 32767 ? 3
            : value >= -2147483648 && value <= 2147483647 ? 4 : 5 : 7;
          numbers[index * 4 + 3] = value;
        } else if (typeof value === 'string' || value instanceof Uint8Array) {
          const bytes = typeof value === 'string' ? textEncoder.encode(value) : value;
          words[base] = typeof value === 'string' ? 8 : 9; words[base + 3] = store(bytes); words[base + 4] = bytes.length;
        } else if (value instanceof Date) { words[base] = 12; numbers[index * 4 + 3] = value.getTime(); }
        else if (typeof value === 'object') {
          const array = Array.isArray(value), keys = array ? null : Object.keys(value), length = array ? value.length : keys.length;
          if (length > (array ? 128 : 64)) throw RangeError('IIBIN container exceeds limits');
          words[base] = array ? 10 : 11; words[base + 4] = length;
          if (array) for (let i = 0; i < length; i++) add(value[i], undefined, depth + 1);
          else for (const name of keys) add(value[name], name, depth + 1);
        } else throw TypeError(`Unsupported IIBIN value type: ${typeof value}`);
        words[base + 5] = nodeCount; return index;
      };
      const id = message.id ? textEncoder.encode(String(message.id)) : null;
      header.setUint32(0, message.type, true); header.setUint32(4, Number(Boolean(id)), true);
      header.setUint32(8, id ? store(id) : 0, true); header.setUint32(12, id?.length || 0, true);
      header.setFloat64(16, message.timestamp || Date.now(), true);
      header.setUint32(24, add(message.data, undefined, 0), true);
      header.setUint32(28, Number(Boolean(message.metadata)), true);
      header.setUint32(32, message.metadata ? add(message.metadata, undefined, 0) : 0, true);
      header.setUint32(36, nodeCount, true);
      const size = native.iibin_encode(byteCount, nodeCount, this.maxBytes);
      if (size < 0) throw RangeError('Invalid IIBIN value or packet exceeds limits');
      counts.encodes++;
      return native.memory.buffer.slice(outputPointer, outputPointer + size);
    });
  }
}

function decodeNative(buffer, { maxBytes = BYTE_LIMIT, maxDepth = 12, maxNodes = NODE_LIMIT } = {}) {
  checkLimit(maxBytes);
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 16 || buffer.byteLength > maxBytes
      || !Number.isInteger(maxDepth) || maxDepth < 0 || maxDepth > 12 || !Number.isInteger(maxNodes) || maxNodes < 1 || maxNodes > NODE_LIMIT) throw RangeError('Invalid IIBIN input or limits');
  input.set(new Uint8Array(buffer));
  if (native.iibin_decode(buffer.byteLength, maxBytes, maxDepth, maxNodes) < 0) throw Error('Invalid IIBIN binary message');
}
export function validateNativeIibin(buffer, options = {}) {
  try { return exclusive(() => { decodeNative(buffer, options); counts.validations++;
    return header.getUint32(0, true) === 5 && header.getUint32(28, true) === 1; }); }
  catch { return false; }
}
export class IIBINDecoder {
  constructor(buffer, options = {}) { this.buffer = buffer; this.options = options; this.backend = IIBIN_BACKEND; }
  decode() {
    return exclusive(() => {
      decodeNative(this.buffer, this.options); counts.decodes++;
      const text = (offset, length) => textDecoder.decode(input.subarray(offset, offset + length));
      const value = index => {
        const base = index * 8, type = words[base];
        if (type === 0) return null;
        if (type === 1) return Boolean(numbers[index * 4 + 3]);
        if (type === 8) return text(words[base + 3], words[base + 4]);
        if (type === 9) return new Uint8Array(this.buffer, words[base + 3], words[base + 4]);
        if (type === 12) return new Date(numbers[index * 4 + 3]);
        if (type !== 10 && type !== 11) return numbers[index * 4 + 3];
        const array = type === 10, result = array ? [] : {}, length = words[base + 4];
        let child = index + 1;
        for (let i = 0; i < length; i++) {
          if (array) result.push(value(child));
          else result[text(words[child * 8 + 1], words[child * 8 + 2])] = value(child);
          child = words[child * 8 + 5];
        }
        return result;
      };
      return { type: header.getUint32(0, true),
        id: header.getUint32(4, true) ? text(header.getUint32(8, true), header.getUint32(12, true)) : undefined,
        timestamp: header.getFloat64(16, true), data: value(header.getUint32(24, true)),
        metadata: header.getUint32(28, true) ? value(header.getUint32(32, true)) : undefined };
    });
  }
}

export function equalIibinBytes(first, second) {
  if (first.length !== second.length || first.length > BYTE_LIMIT / 2) return false;
  return exclusive(() => { input.set(first); input.set(second, first.length); counts.comparisons++;
    return native.iibin_equal(first.length) === 1; });
}
