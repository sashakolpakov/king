import test from 'node:test';
import assert from 'node:assert/strict';
import { AudioPacketEncoder, AudioPacketDecoder, AudioReorderBuffer, probeAudioCodecs, selectAudioCodec, OPUS_AUDIO, PCM_AUDIO } from '../src/codecs/opus.js';

// Controlled native callbacks reproduce teardown races without timing sleeps.
class FakeEncoder {
  static instances = [];
  constructor(callbacks) { this.callbacks = callbacks; this.state = 'unconfigured'; this.encodeQueueSize = 0; FakeEncoder.instances.push(this); }
  configure() { this.state = 'configured'; }
  encode() { if (this.failEncode) throw new Error('Codec failed'); }
  close() { this.state = 'closed'; }
}
class FakeDecoder {
  static instances = [];
  constructor(callbacks) { this.callbacks = callbacks; this.state = 'unconfigured'; this.decodeQueueSize = 0; FakeDecoder.instances.push(this); }
  configure() { this.state = 'configured'; }
  decode() {}
  close() { this.state = 'closed'; }
}
class FakeAudioData {
  constructor(values) { Object.assign(this, values); this.closed = false; }
  close() { this.closed = true; }
}
class FakeEncodedAudioChunk { constructor(values) { Object.assign(this, values); } }
const scope = { AudioEncoder: FakeEncoder, AudioDecoder: FakeDecoder, AudioData: FakeAudioData, EncodedAudioChunk: FakeEncodedAudioChunk };
const selection = { codec: OPUS_AUDIO, sampleRate: 16000, channels: 1, durationUs: 40000, bitrate: 24000 };
const chunk = { timestamp: 1000000, duration: 40000, byteLength: 120, copyTo: output => output.fill(12) };
const packet = (sequence = 0, timestampUs = 1000000) => ({ ...selection, sequence, timestampUs, payload: new Uint8Array(120) });
const audio = (timestamp = 0) => ({ numberOfChannels: 1, numberOfFrames: 640, sampleRate: 16000,
  timestamp, duration: 40000, closed: false, copyTo: output => output.fill(.1), close() { this.closed = true; } });

test('closing from configuration callback discards that queued encoder output', () => {
  const packets = [];
  const encoder = new AudioPacketEncoder(selection, { scope, onPacket: value => packets.push(value),
    onConfig: () => encoder.close() });
  const native = FakeEncoder.instances.at(-1);
  native.callbacks.output(chunk, { decoderConfig: { description: new Uint8Array(19) } });
  assert.equal(encoder.closed, true);
  assert.equal(packets.length, 0, 'a closed capture epoch must not send queued audio');
  assert.equal(encoder.stats.outputPackets, 0);
  native.callbacks.output(chunk, {});
  native.callbacks.error(new Error('late error'));
  assert.equal(packets.length, 0);
  assert.equal(encoder.stats.fallback, 0);
});

test('closing during an encode fallback prevents the synchronous PCM replacement', () => {
  const packets = [];
  const encoder = new AudioPacketEncoder(selection, { scope, onPacket: value => packets.push(value),
    onFallback: () => encoder.close() });
  FakeEncoder.instances.at(-1).failEncode = true;
  assert.equal(encoder.encode(new Int16Array(640), 1000000), false);
  assert.equal(encoder.stats.fallback, 1);
  assert.equal(encoder.closed, true);
  assert.equal(packets.length, 0);
});

test('reset and close suppress callbacks from an obsolete decoder generation', () => {
  const errors = [], received = [];
  const decoder = new AudioPacketDecoder({ scope, onAudio: value => received.push(value), onError: error => errors.push(error) });
  assert.equal(decoder.decode(packet()), true);
  const obsolete = FakeDecoder.instances.at(-1);
  decoder.reset();
  assert.equal(decoder.decode(packet(1, 1040000)), true);
  const current = FakeDecoder.instances.at(-1);
  obsolete.callbacks.error(new Error('obsolete decode error'));
  const staleAudio = audio(); obsolete.callbacks.output(staleAudio);
  assert.equal(staleAudio.closed, true);
  assert.equal(errors.length, 0);
  assert.equal(received.length, 0);
  assert.equal(decoder.stats.pending, 1, 'old output must not consume current metadata');
  current.callbacks.error(new Error('current decode error'));
  assert.equal(errors.length, 1);
  decoder.close();
  current.callbacks.error(new Error('late error after close'));
  const closedAudio = audio(); current.callbacks.output(closedAudio);
  assert.equal(closedAudio.closed, true);
  assert.equal(errors.length, 1);
  assert.equal(decoder.stats.errors, 1);
  assert.equal(decoder.stats.pending, 0);
});

test('FIFO metadata preserves capture timestamps across missing encoded packets', () => {
  const received = [];
  const decoder = new AudioPacketDecoder({ scope, onAudio: value => received.push(value) });
  decoder.decode(packet(40, 5000000)); decoder.decode(packet(43, 5120000));
  const native = FakeDecoder.instances.at(-1);
  native.callbacks.output(audio(5000000)); native.callbacks.output(audio(5040000));
  assert.deepEqual(received.map(value => [value.sequence, value.timestampUs, value.decoderTimestampUs]),
    [[40, 5000000, 5000000], [43, 5120000, 5040000]]);
  assert.equal(decoder.stats.pending, 0);
  decoder.close();
});

test('encoder FIFO retains capture gaps, drops unowned padding and bounds pending metadata', () => {
  const received = [];
  const encoder = new AudioPacketEncoder(selection, { scope, onPacket: value => received.push(value.timestampUs) });
  const native = FakeEncoder.instances.at(-1);
  for (const timestamp of [1000000, 1040000, 1160000]) encoder.encode(new Int16Array(640), timestamp);
  for (const timestamp of [1000000, 1040000, 1080000, 1120000]) native.callbacks.output({ ...chunk, timestamp }, {});
  assert.deepEqual(received, [1000000, 1040000, 1160000], 'native output clocks and shutdown padding do not own capture timestamps');
  assert.equal(encoder.stats.pending, 0);
  for (let index = 0; index < 8; index++) assert.equal(encoder.encode(new Int16Array(640), 2000000 + index * 40000), true);
  assert.equal(encoder.encode(new Int16Array(640), 2320000), false);
  assert.equal(encoder.stats.pending, 8);
  encoder.close();
  assert.equal(encoder.stats.pending, 0);
  native.callbacks.output(chunk, {});
  assert.equal(received.length, 3);
});

test('native framing that violates the one-packet-per-input profile falls back to PCM', () => {
  const received = [], fallback = [];
  const encoder = new AudioPacketEncoder(selection, { scope, onPacket: value => received.push(value), onFallback: value => fallback.push(value) });
  const native = FakeEncoder.instances.at(-1);
  encoder.encode(new Int16Array(640), 1000000);
  native.callbacks.output({ ...chunk, duration: 20000 }, {});
  assert.equal(received.length, 0);
  assert.equal(fallback[0].reason, 'opus-frame-duration');
  assert.equal(encoder.selection.codec, PCM_AUDIO);
  assert.equal(encoder.stats.pending, 0);
  encoder.encode(new Int16Array(640), 1040000);
  assert.equal(received[0].codec, PCM_AUDIO);
  encoder.close();
});

test('negotiation falls back for an unknown member and checks normalized Opus framing support', async () => {
  const capabilities = { pcm: true, opus: { encode: [16000, 48000], decode: [16000, 48000] } };
  assert.equal(selectAudioCodec(capabilities, [capabilities]).sampleRate, 16000);
  assert.equal(selectAudioCodec(capabilities, [capabilities, undefined]).codec, PCM_AUDIO);
  assert.equal(selectAudioCodec(capabilities, [{ pcm: true, opus: { decode: [48000] } }]).sampleRate, 48000);
  const encoder = { isConfigSupported: async config => ({ supported: true, config: { ...config, opus: { format: 'opus', frameDuration: 20000 } } }) };
  const decoder = { isConfigSupported: async () => ({ supported: true }) };
  const supported = await probeAudioCodecs({ ...scope, AudioEncoder: encoder, AudioDecoder: decoder });
  assert.deepEqual(supported.opus.encode, [], 'silently ignored 40 ms framing cannot be advertised');
  assert.deepEqual(supported.opus.decode, [16000, 48000]);
  assert.equal(selectAudioCodec(supported, [capabilities]).codec, PCM_AUDIO);
});

test('encoded reorder handles unsigned wrapping before touching decoder prediction state', () => {
  const received = [], resets = [];
  const reorder = new AudioReorderBuffer({ onPacket: value => received.push(value.sequence), onReset: () => resets.push(true) });
  reorder.push(packet(0xfffffffe), 0);
  reorder.push(packet(0), 20);
  reorder.push(packet(0xffffffff), 40);
  assert.deepEqual(received, []);
  reorder.tick(80);
  assert.deepEqual(received, [0xfffffffe, 0xffffffff, 0]);
  assert.equal(reorder.push(packet(0xffffffff), 90), false, 'an already-decoded packet stays late across wrap');
  assert.equal(reorder.stats.late, 1);
  assert.deepEqual(resets, []);
});

test('overflow and long gaps reset prediction while keeping the encoded queue bounded', () => {
  const received = [], resets = [];
  const reorder = new AudioReorderBuffer({ onPacket: value => received.push(value.sequence), onReset: () => resets.push(true) });
  for (let sequence = 0; sequence < 13; sequence++) reorder.push(packet(sequence), sequence);
  assert.equal(reorder.packets.size, 5);
  assert.equal(reorder.stats.overflow, 8);
  assert.equal(resets.length, 1);
  reorder.tick(80);
  assert.deepEqual(received, [8, 9, 10, 11, 12]);
  reorder.push(packet(50), 700);
  assert.equal(resets.length, 2);
  reorder.tick(780);
  assert.equal(received.at(-1), 50);
  reorder.clear(); reorder.tick(1000);
  assert.equal(reorder.packets.size, 0);
  assert.equal(reorder.expected, undefined);
});

test('an idle interval does not let delayed packets rewind the encoded sequence', () => {
  const received = [], resets = [];
  const reorder = new AudioReorderBuffer({ onPacket: value => received.push(value.sequence), onReset: () => resets.push(true) });
  reorder.push(packet(50), 0); reorder.tick(80);
  assert.equal(reorder.expected, 51);
  assert.equal(reorder.push(packet(49), 700), false, 'a late packet remains late after a long arrival gap');
  reorder.tick(780);
  assert.deepEqual(received, [50]);
  assert.equal(reorder.expected, 51);
  assert.equal(resets.length, 0);
  assert.equal(reorder.push(packet(60), 800), true);
  reorder.tick(880);
  assert.deepEqual(received, [50, 60]);
  assert.equal(resets.length, 1, 'a genuinely newer packet still starts a fresh prediction epoch');
  assert.ok(reorder.stats.gaps < 20);
});
