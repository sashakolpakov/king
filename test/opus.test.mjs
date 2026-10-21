import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createOpusAudioEncoder, OpusAudioDecoder, AudioReorderBuffer, opusEncoderConfig,
  OPUS_FRAME_SAMPLES, OPUS_SAMPLE_RATE, OPUS_FRAME_DURATION_US,
} from '../src/codecs/opus.js';

function nativeScope() {
  const encoders = [], decoders = [], data = [];
  const controls = { encoderSupport: true, decoderSupport: true };
  class AudioData {
    constructor(init) { Object.assign(this, init); this.closed = false; data.push(this); }
    close() { this.closed = true; this.format = null; }
  }
  class AudioEncoder {
    static async isConfigSupported(config) { return { supported: controls.encoderSupport, config: controls.encoderConfig || config }; }
    constructor(callbacks) { this.callbacks = callbacks; this.state = 'unconfigured'; this.encodeQueueSize = 0; encoders.push(this); }
    configure(config) { this.config = config; if (controls.encoderConfigureError) throw controls.encoderConfigureError; this.state = 'configured'; }
    encode(input) { this.inputs ??= []; this.inputs.push(input); if (controls.encodeError) throw controls.encodeError; }
    close() { this.state = 'closed'; this.closes = (this.closes || 0) + 1; }
  }
  class AudioDecoder {
    static async isConfigSupported(config) { return { supported: controls.decoderSupport, config }; }
    constructor(callbacks) { if (controls.decoderConstructorError) throw controls.decoderConstructorError; this.callbacks = callbacks; this.state = 'unconfigured'; this.decodeQueueSize = 0; decoders.push(this); }
    configure(config) { this.config = config; if (controls.decoderConfigureError) throw controls.decoderConfigureError; this.state = 'configured'; }
    decode(chunk) { this.inputs ??= []; this.inputs.push(chunk); if (controls.decodeError) throw controls.decodeError; }
    close() { this.state = 'closed'; this.closes = (this.closes || 0) + 1; }
  }
  class EncodedAudioChunk { constructor(init) { Object.assign(this, init); } }
  return { AudioData, AudioEncoder, AudioDecoder, EncodedAudioChunk, controls, encoders, decoders, data };
}
const samples = () => new Float32Array(OPUS_FRAME_SAMPLES).fill(0.02);
const packet = (sequence, timestampUs = sequence * OPUS_FRAME_DURATION_US) => ({ sequence, timestampUs,
  durationUs: OPUS_FRAME_DURATION_US, sampleRate: OPUS_SAMPLE_RATE, payload: new Uint8Array([1, 2, 3]) });
function chunk({ duration = 40000, timestamp = 0, bytes = [9, 8, 7] } = {}) {
  return { duration, timestamp, byteLength: bytes.length, copyTo: target => target.set(bytes) };
}
function audio(shape = {}) {
  return { numberOfChannels: 1, sampleRate: 48000, numberOfFrames: 1920, timestamp: 0, ...shape,
    copyTo(target) { target.fill(.125); }, close() { this.closed = true; } };
}

test('fixed Opus profile probes encode and decode, with no alternate codec', async () => {
  const scope = nativeScope();
  const encoder = await createOpusAudioEncoder({ scope, onPacket() {} });
  assert.deepEqual(scope.encoders[0].config, opusEncoderConfig());
  assert.equal(scope.encoders[0].config.sampleRate, 48000);
  assert.equal(scope.encoders[0].config.bitrate, 32000);
  assert.equal(scope.encoders[0].config.opus.complexity, 5);
  assert.equal(scope.encoders[0].config.opus.application, 'voip');
  encoder.close();
  scope.controls.encoderConfig = { ...opusEncoderConfig(), opus: { ...opusEncoderConfig().opus, frameDuration: 20000 } };
  await assert.rejects(createOpusAudioEncoder({ scope, onPacket() {} }), { name: 'NotSupportedError' });
  scope.controls.encoderConfig = undefined; scope.controls.decoderSupport = false;
  await assert.rejects(createOpusAudioEncoder({ scope, onPacket() {} }), { name: 'NotSupportedError' });
  assert.equal(scope.encoders.length, 1);
});

test('accepted-input FIFO preserves capture gaps and mute revision despite synthesized native timestamps', async () => {
  const scope = nativeScope(), output = [];
  const encoder = await createOpusAudioEncoder({ scope, onPacket: item => output.push(item) });
  const times = [1000000, 1040000, 1160000, 1210000, 1400000];
  for (const time of times) assert.equal(encoder.encode(samples(), time, { revision: 17 }), true);
  times.forEach((_, index) => scope.encoders[0].callbacks.output(chunk({ timestamp: 1000000 + index * 40000 })));
  assert.deepEqual(output.map(item => item.timestampUs), times);
  assert.ok(output.every(item => item.revision === 17 && item.durationUs === 40000 && item.sampleRate === 48000));
  assert.deepEqual([...output[0].payload], [9, 8, 7]);
  output[0].payload[0] = 99; assert.equal(output[1].payload[0], 9);
  scope.encoders[0].callbacks.output(chunk());
  assert.equal(output.length, 5); assert.equal(encoder.stats.unownedOutputs, 1);
  assert.equal(encoder.stats.pending, 0); assert.ok(scope.data.every(item => item.closed));
  encoder.close();
});

test('encoder bounds native queue and accepted metadata without retaining rejected input', async () => {
  const scope = nativeScope();
  const encoder = await createOpusAudioEncoder({ scope, onPacket() {} });
  scope.encoders[0].encodeQueueSize = 4;
  assert.equal(encoder.encode(samples(), 0), false); assert.equal(encoder.stats.pending, 0);
  scope.encoders[0].encodeQueueSize = 0;
  for (let index = 0; index < 8; index++) assert.equal(encoder.encode(samples(), index * 40000), true);
  assert.equal(encoder.encode(samples(), 320000), false); assert.equal(encoder.stats.pending, 8);
  assert.equal(scope.data.length, 8); assert.equal(encoder.stats.dropped, 2);
  encoder.close(); assert.equal(encoder.stats.pending, 0);
});

test('encoder rejects malformed PCM and fails closed on native errors without flushing', async () => {
  const scope = nativeScope(), errors = [], output = [];
  const encoder = await createOpusAudioEncoder({ scope, onPacket: item => output.push(item), onError: error => errors.push(error) });
  assert.throws(() => encoder.encode(new Float32Array(640), 0), TypeError);
  const invalid = samples(); invalid[12] = NaN;
  assert.throws(() => encoder.encode(invalid, 0), RangeError);
  assert.throws(() => encoder.encode(samples(), -1), TypeError);
  scope.controls.encodeError = new Error('native encode failed');
  assert.equal(encoder.encode(samples(), 0), false);
  assert.equal(errors.length, 1); assert.equal(encoder.closed, true);
  assert.equal(scope.encoders[0].state, 'closed'); assert.equal(scope.data[0].closed, true);
  scope.encoders[0].callbacks.output(chunk()); scope.encoders[0].callbacks.error(new Error('late'));
  assert.equal(output.length, 0); assert.equal(errors.length, 1);
});

test('encoder validates actual packet duration and guards reentrant/late callbacks', async () => {
  const scope = nativeScope(), errors = [], outputs = [];
  let encoder = await createOpusAudioEncoder({ scope, onPacket(item) { outputs.push(item); encoder.close(); }, onError: error => errors.push(error) });
  encoder.encode(samples(), 0); encoder.encode(samples(), 40000);
  scope.encoders[0].callbacks.output(chunk()); scope.encoders[0].callbacks.output(chunk());
  scope.encoders[0].callbacks.error(new Error('late'));
  assert.equal(outputs.length, 1); assert.equal(errors.length, 0); assert.equal(encoder.stats.pending, 0);
  encoder = await createOpusAudioEncoder({ scope, onPacket() {}, onError: error => errors.push(error) });
  encoder.encode(samples(), 0); scope.encoders[1].callbacks.output(chunk({ duration: 20000 }));
  assert.equal(encoder.closed, true); assert.equal(errors.length, 1);
});

test('decoder FIFO preserves packet sequence and capture gaps rather than native output clocks', () => {
  const scope = nativeScope(), output = [];
  const decoder = new OpusAudioDecoder({ scope, onAudio: item => output.push(item) });
  const input = [packet(10, 1000000), packet(12, 1160000), packet(13, 1400000)];
  for (const item of input) assert.equal(decoder.decode(item), true);
  const native = scope.decoders[0]; assert.equal(native.config.description, undefined);
  const frames = input.map(() => audio()); frames.forEach(frame => native.callbacks.output(frame));
  assert.deepEqual(output.map(item => [item.sequence, item.timestampUs]), input.map(item => [item.sequence, item.timestampUs]));
  assert.ok(output.every(item => item.samples.length === 1920 && item.sampleRate === 48000));
  assert.ok(frames.every(frame => frame.closed)); assert.equal(decoder.stats.pending, 0);
  decoder.close();
});

test('decoder resets retire pending metadata and ignore stale native output/errors', () => {
  const scope = nativeScope(), output = [], errors = [];
  const decoder = new OpusAudioDecoder({ scope, onAudio: item => output.push(item), onError: error => errors.push(error) });
  decoder.decode(packet(50)); const old = scope.decoders[0];
  assert.equal(decoder.reset(), true); assert.equal(old.state, 'closed'); assert.equal(decoder.stats.pending, 0);
  const retired = audio(); old.callbacks.output(retired); old.callbacks.error(new Error('retired'));
  assert.equal(retired.closed, true); assert.equal(errors.length, 0);
  assert.equal(decoder.decode(packet(1)), true); scope.decoders[1].callbacks.output(audio());
  assert.deepEqual(output.map(item => item.sequence), [1]);
  decoder.close(); const late = audio(); scope.decoders[1].callbacks.output(late);
  assert.equal(late.closed, true); assert.equal(decoder.reset(), false); assert.equal(decoder.decode(packet(2)), false);
});

test('decoder validates framing, uint32 order and queue bounds', () => {
  const scope = nativeScope(), decoder = new OpusAudioDecoder({ scope, onAudio() {} });
  assert.equal(decoder.decode({ ...packet(0), sampleRate: 16000 }), false);
  assert.equal(decoder.decode({ ...packet(0), payload: new Uint8Array(4097) }), false);
  assert.equal(decoder.decode(packet(0xffffffff)), true); scope.decoders[0].callbacks.output(audio());
  assert.equal(decoder.decode(packet(0)), true); scope.decoders[0].callbacks.output(audio());
  assert.equal(decoder.decode(packet(0xffffffff)), false); assert.equal(decoder.decode(packet(0)), false);
  scope.decoders[0].decodeQueueSize = 8;
  assert.equal(decoder.decode(packet(1)), false); assert.equal(decoder.stats.pending, 0);
  scope.decoders[0].decodeQueueSize = 0;
  for (let index = 1; index <= 12; index++) assert.equal(decoder.decode(packet(index)), true);
  assert.equal(decoder.decode(packet(13)), false); assert.equal(decoder.stats.pending, 12);
  decoder.close();
});

test('decoder configure failures close the failed native generation and report one error', () => {
  for (const failure of ['decoderConfigureError', 'decoderConstructorError']) {
    const scope = nativeScope(), errors = [];
    scope.controls[failure] = new Error(failure);
    const decoder = new OpusAudioDecoder({ scope, onAudio() {}, onError: error => errors.push(error) });
    assert.equal(decoder.decode(packet(0)), false);
    assert.equal(errors.length, 1); assert.equal(decoder.closed, true); assert.equal(decoder.stats.pending, 0);
    assert.ok(scope.decoders.every(item => item.state === 'closed'));
  }
});

test('decoder closes malformed decoded AudioData and fails closed', () => {
  const scope = nativeScope(), errors = [], output = [];
  const decoder = new OpusAudioDecoder({ scope, onAudio: item => output.push(item), onError: error => errors.push(error) });
  decoder.decode(packet(0)); const frame = audio({ numberOfFrames: 960 });
  scope.decoders[0].callbacks.output(frame);
  assert.equal(frame.closed, true); assert.equal(output.length, 0); assert.equal(errors.length, 1); assert.equal(decoder.closed, true);
});

test('reorder holds startup, accepts small startup reordering and wraps uint32 sequences', () => {
  const output = [], reorder = new AudioReorderBuffer({ onPacket: item => output.push(item.sequence) });
  reorder.push(packet(0), 0); reorder.push(packet(0xfffffffe), 10); reorder.push(packet(0xffffffff), 20);
  reorder.tick(79); assert.deepEqual(output, []);
  reorder.tick(80); assert.deepEqual(output, [0xfffffffe, 0xffffffff, 0]);
  assert.equal(reorder.push(packet(0xffffffff), 100), false);
  assert.equal(reorder.push(packet(0x80000001), 100), false);
  assert.equal(reorder.stats.gaps, 0);
});

test('reorder waits once for a short gap, expires stale packets, and cannot rewind after idle', () => {
  const output = [], resets = [], reorder = new AudioReorderBuffer({ onPacket: item => output.push(item.sequence), onReset: () => resets.push(1) });
  reorder.push(packet(50), 0); reorder.tick(80);
  assert.equal(reorder.push(packet(49), 700), false); assert.equal(resets.length, 0);
  reorder.push(packet(52), 120); reorder.tick(164); assert.deepEqual(output, [50]);
  reorder.tick(165); assert.deepEqual(output, [50, 52]); assert.equal(reorder.stats.gaps, 1);
  reorder.push(packet(53), 800); assert.equal(resets.length, 1);
  reorder.tick(1100); assert.deepEqual(output, [50, 52]); assert.equal(reorder.stats.late, 2);
});

test('reorder overflow stays bounded and resets prediction before emitting its trimmed tail', () => {
  const output = [], events = [], reorder = new AudioReorderBuffer({ onPacket: item => { events.push('packet'); output.push(item.sequence); }, onReset: () => events.push('reset') });
  for (let index = 0; index < 13; index++) reorder.push(packet(index), index);
  assert.equal(reorder.packets.size, 5); assert.equal(reorder.stats.overflow, 8);
  reorder.tick(80); assert.deepEqual(output, [8, 9, 10, 11, 12]);
  assert.equal(events[0], 'reset'); assert.ok(reorder.stats.maxQueued <= 12);
});

test('reentrant reorder clear/repush cannot create unsigned negative gap counters', () => {
  const output = []; let reorder;
  reorder = new AudioReorderBuffer({ holdMs: 0, gapWaitMs: 0, onPacket(item) {
    output.push(item.sequence);
    if (item.sequence === 100) { reorder.clear(); reorder.push(packet(1), 1); }
  } });
  reorder.push(packet(100), 0); reorder.tick(1);
  assert.deepEqual(output, [100, 1]); assert.equal(reorder.stats.gaps, 0);
  assert.equal(reorder.push(packet(0), 1000), false); assert.equal(reorder.stats.gaps, 0);
  assert.equal(reorder.packets.size, 0);
});
