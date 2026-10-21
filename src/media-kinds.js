// Shared identities for the current KingRT media wire. These bounds describe
// authenticated inner payloads; an encrypted transport envelope is larger.
// Keep these IDs stable for pages that are already connected during an update.
export const KIND = Object.freeze({ AUDIO: 1, OPUS: 2, KWA1: 3, PRESENCE: 4, WLVC: 6, CONTROL: 7, CHAT: 8 });
export const MAX_FRAME_BYTES = 512 * 1024;

const descriptor = (track, codecId, sampleRate, minPayloadBytes, maxPayloadBytes, playable = false) => Object.freeze({
  track, codecId, sampleRate, minPayloadBytes, maxPayloadBytes, playable,
  // This is the existing protected-header identity, distinct from codecId in
  // the outer routing envelope. Changing it would change authenticated bytes.
  protectedCodecId: track === 'security' ? null : track === 'video' ? 'wlvc_wasm' : 'wlvc_unknown',
});
const kinds = Object.freeze({
  [KIND.AUDIO]: descriptor('audio', 'king_pcm16', 16000, 1280, 1280, true),
  [KIND.OPUS]: descriptor('audio', 'opus', 48000, 1, 4096, true),
  // KWA1 can be transported and audited, but is not enabled in live calls.
  [KIND.KWA1]: descriptor('audio', 'king_kwa1', 48000, 1, 4096),
  [KIND.PRESENCE]: descriptor('presence', 'king_presence', 16000, 1, 4096),
  [KIND.WLVC]: descriptor('video', 'wlvc_wasm', 16000, 1, MAX_FRAME_BYTES, true),
  [KIND.CONTROL]: descriptor('security', 'king_security', 16000, 1, 8192),
  [KIND.CHAT]: descriptor('chat', 'king_chat', 16000, 1, 4096),
});

export const mediaKind = kind => typeof kind === 'number' && Object.hasOwn(kinds, kind) ? kinds[kind] : null;
export const isAudioKind = kind => mediaKind(kind)?.track === 'audio';
