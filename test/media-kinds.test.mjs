import test from 'node:test';
import assert from 'node:assert/strict';
import { KIND, MAX_FRAME_BYTES, mediaKind, isAudioKind } from '../src/media-kinds.js';
import { KIND as packetKinds, isAudioKind as packetAudioKind, fragmentMessages,
  encodeGossipMessage, parsePacket } from '../src/packet.js';
import { MediaRuntime, VIDEO_PROFILE } from '../src/media.js';
import { OPUS_AUDIO_PROFILE, OPUS_MAX_PACKET_BYTES } from '../src/codecs/opus.js';
import { KING_AUDIO_CODEC_PROFILE } from '../src/codecs/king-audio-codec.js';
import { KING_VIDEO_PROFILE } from '../src/codecs/king-video.js';

// Fixed wire values are deliberate compatibility fixtures, independent of the
// descriptors used by production writers and readers.
const formats = [
  [1, 'audio', 'king_pcm16', 16000, 1280, 1280, true],
  [2, 'audio', 'opus', 48000, 1, 4096, true],
  [3, 'audio', 'king_kwa1', 48000, 1, 4096, false],
  [4, 'presence', 'king_presence', 16000, 1, 4096, false],
  [6, 'video', 'wlvc_wasm', 16000, 1, 524288, true],
  [7, 'security', 'king_security', 16000, 1, 8192, false],
  [8, 'chat', 'king_chat', 16000, 1, 4096, false],
];

test('shared media identities preserve every existing outer and authenticated codec identity', () => {
  assert.equal(packetKinds, KIND); assert.equal(packetAudioKind, isAudioKind);
  assert.equal(Object.isFrozen(KIND), true); assert.equal(MAX_FRAME_BYTES, 524288);
  assert.deepEqual(Object.values(KIND).sort((a, b) => a - b), formats.map(([kind]) => kind));
  for (const [kind, track, codecId, sampleRate, minPayloadBytes, maxPayloadBytes, playable] of formats) {
    const profile = mediaKind(kind);
    assert.deepEqual(profile, { track, codecId, sampleRate, minPayloadBytes, maxPayloadBytes, playable,
      protectedCodecId: kind === 7 ? null : kind === 6 ? 'wlvc_wasm' : 'wlvc_unknown' });
    assert.equal(Object.isFrozen(profile), true);
    assert.equal(isAudioKind(kind), track === 'audio');
  }
  for (const kind of [undefined, null, NaN, Infinity, 0, 5, 9, 1.5, '1', '__proto__', {}, []]) {
    assert.equal(mediaKind(kind), null); assert.equal(isAudioKind(kind), false);
  }
});

test('all shared kinds retain original routing metadata and reject mixed identities', () => {
  for (const [kind, track, codec, rate] of formats) {
    const [message] = fragmentMessages({ origin: '1', sequence: 2, kind, payload: new Uint8Array(4800),
      timestamp: 123456, ...(kind === 6 ? { width: 320, height: 192, key: true } : {}) });
    assert.equal(message.track_id, track); assert.equal(message.codec_id, codec); assert.equal(message.sample_rate, rate);
    assert.equal(message.frame_id, `1:${track}:1:172`);
    assert.equal(message.protection_mode, kind === 7 ? 'key_exchange' : 'protected');
    assert.ok(parsePacket(encodeGossipMessage(message)));
    for (const update of [{ king_media_kind: String(kind) }, { track_id: 'other' }, { codec_id: 'other' }, { sample_rate: rate + 1 }]) {
      assert.equal(parsePacket(encodeGossipMessage({ ...message, ...update })), null);
    }
  }
});

test('inherited numeric properties cannot introduce another media kind', () => {
  const previous = Object.getOwnPropertyDescriptor(Object.prototype, '9');
  try {
    Object.defineProperty(Object.prototype, '9', { configurable: true, writable: true, value: mediaKind(KIND.OPUS) });
    assert.equal(mediaKind(9), null); assert.equal(isAudioKind(9), false);
    assert.throws(() => fragmentMessages({ origin: '1', sequence: 0, kind: 9, payload: new Uint8Array(160) }), /Invalid KingRT media/);
    const [message] = fragmentMessages({ origin: '1', sequence: 0, kind: KIND.OPUS, payload: new Uint8Array(160) });
    assert.equal(parsePacket(encodeGossipMessage({ ...message, king_media_kind: 9 })), null);
  } finally {
    if (previous) Object.defineProperty(Object.prototype, '9', previous);
    else delete Object.prototype[9];
  }
});

test('fixed codec implementations and call profiles agree with the shared wire rates and bounds', () => {
  assert.equal(mediaKind(KIND.OPUS).sampleRate, OPUS_AUDIO_PROFILE.sampleRate);
  assert.equal(mediaKind(KIND.OPUS).maxPayloadBytes, OPUS_MAX_PACKET_BYTES);
  assert.equal(mediaKind(KIND.KWA1).sampleRate, KING_AUDIO_CODEC_PROFILE.sampleRate);
  assert.equal(mediaKind(KIND.KWA1).maxPayloadBytes, KING_AUDIO_CODEC_PROFILE.maxPacketBytes);
  assert.deepEqual(VIDEO_PROFILE, { ...KING_VIDEO_PROFILE, fps: 12 });
});

test('experimental KWA1 transport cannot create a live-call decoder or alter current capture selection', () => {
  let created = 0;
  const runtime = new MediaRuntime({ codecs: { createAudioDecoder: () => { created++; throw Error('Must not decode KWA1 as Opus'); } } });
  runtime.active = true; runtime.audioContext = { state: 'suspended' };
  runtime.receive({ origin: '1', kind: KIND.KWA1, sequence: 0, timestamp: 1, sampleRate: 48000, payload: new Uint8Array(160) });
  assert.equal(created, 0); assert.equal(runtime.audioPeers.size, 0); assert.equal(runtime.stats.decodedAudio, 0);
  assert.equal(runtime.stats.audioCodec, 'opus');
  assert.deepEqual(runtime.capabilities.audio, { opus: true, sampleRate: 48000 });
});
