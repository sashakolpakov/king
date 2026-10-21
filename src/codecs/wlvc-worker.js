import { createKingVideoEncoder, createKingVideoDecoder } from './king-video.js';

const codecs = new Map();
const creating = new Set();
self.onmessage = async ({ data }) => {
  const { requestId, type, codecId } = data || {};
  try {
    let result;
    if (type === 'create') {
      if (codecs.size + creating.size >= 12 || codecs.has(codecId) || creating.has(codecId)) throw new Error('KingRT video worker capacity exceeded');
      const factory = data.kind === 'encoder' ? createKingVideoEncoder : data.kind === 'decoder' ? createKingVideoDecoder : null;
      if (!factory) throw new Error('Unknown KingRT video codec kind');
      creating.add(codecId);
      try {
        const codec = await factory({ ...data.config, worker: false });
        codecs.set(codecId, codec); result = { backend: codec.backend };
      } finally { creating.delete(codecId); }
    } else {
      const codec = codecs.get(codecId);
      if (!codec) throw new Error('KingRT video codec is closed');
      if (type === 'close') { codec.close(); codecs.delete(codecId); }
      else if (type === 'reset') await codec.reset();
      else if (type === 'encode') result = await codec.encode(new Uint8Array(data.buffer), { timestamp: data.timestamp, key: data.key });
      else if (type === 'decode') result = await codec.decode(new Uint8Array(data.buffer), { timestamp: data.timestamp });
      else throw new Error('Unknown KingRT video worker request');
    }
    if (requestId) self.postMessage({ requestId, result }, result?.payload ? [result.payload.buffer] : result?.rgba ? [result.rgba.buffer] : []);
  } catch (error) {
    if (requestId) self.postMessage({ requestId, error: { name: String(error.name || 'Error').slice(0, 60), message: String(error.message || 'Original KingRT video codec failed').slice(0, 240) } });
  }
};
