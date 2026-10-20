import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { HEADER_BYTES, MAX_PACKET_BYTES, MAX_FRAME_BYTES, DEFAULT_TTL, KIND, SeenPackets, FrameAssembler, fragmentFrame, parsePacket, forwardPacket } from '../src/packet.js';
import { MeshClient, summarizeDescription, normalizeCapabilities } from '../src/mesh.js';
import { MediaRuntime, jpegDimensions, videoBudget } from '../src/media.js';

const origin = '81caa0e4-310f-4d57-b8eb-c354a47cab17';
const make = (overrides = {}) => ({ origin, sequence: 17, kind: KIND.JPEG, payload: new Uint8Array(28000).map((_, index) => index % 251), width: 320, height: 180, key: true, timestamp: 87654, ...overrides });

test('binary chunks carry encoded media through reordered gossip paths', () => {
  const input = make();
  const buffers = fragmentFrame(input);
  assert.equal(buffers.length, 3);
  assert.ok(buffers.every(buffer => buffer.byteLength <= MAX_PACKET_BYTES));
  const assembler = new FrameAssembler();
  assert.equal(assembler.push(parsePacket(buffers[2])), null);
  assert.equal(assembler.push(parsePacket(buffers[0])), null);
  assert.equal(assembler.push(parsePacket(buffers[0])), null);
  const output = assembler.push(parsePacket(buffers[1]));
  assert.deepEqual(output.payload, input.payload);
  assert.equal(output.origin, origin);
  assert.equal(output.timestamp, input.timestamp);
  assert.equal(output.width, 320);
  assert.equal(output.key, true);
  assert.equal(assembler.frames.size, 0);
  assert.equal(assembler.bytes, 0);
});

test('forwarding decrements the hop limit without mutating transport input', () => {
  let buffer = fragmentFrame(make({ payload: new Uint8Array([8, 9]) }))[0];
  const original = buffer.slice(0);
  for (let remaining = DEFAULT_TTL - 1; remaining >= 0; remaining--) {
    buffer = forwardPacket(buffer);
    assert.equal(parsePacket(buffer).ttl, remaining);
  }
  assert.equal(forwardPacket(buffer), null);
  assert.equal(parsePacket(original).ttl, DEFAULT_TTL);
});

test('invalid headers, truncated chunks, invalid audio, and oversized frames are rejected', () => {
  const good = fragmentFrame(make())[0];
  const badMagic = good.slice(0); new DataView(badMagic).setUint16(0, 0);
  const badCount = good.slice(0); new DataView(badCount).setUint16(8, 50);
  const badSize = good.slice(0); new DataView(badSize).setUint32(14, MAX_FRAME_BYTES + 1);
  const badDimensions = good.slice(0); new DataView(badDimensions).setUint16(10, 64000);
  const badTiming = good.slice(0); new DataView(badTiming).setFloat64(22, NaN);
  const badTtl = good.slice(0); new Uint8Array(badTtl)[4] = 255;
  for (const buffer of [new ArrayBuffer(HEADER_BYTES), good.slice(0, -1), badMagic, badCount, badSize, badDimensions, badTiming, badTtl]) assert.equal(parsePacket(buffer), null);
  assert.equal(parsePacket(new Uint8Array(good)), null);
  const audio = fragmentFrame(make({ kind: KIND.AUDIO, payload: new Uint8Array(1280) }))[0];
  assert.equal(parsePacket(audio).sampleRate, 16000);
  new DataView(audio).setUint16(46, 48000);
  assert.equal(parsePacket(audio), null);
  assert.throws(() => fragmentFrame(make({ payload: new Uint8Array(MAX_FRAME_BYTES + 1) })), RangeError);
  assert.throws(() => fragmentFrame(make({ origin: '../untrusted' })), TypeError);
});

test('duplicate suppression is bounded and expires even while the room stays busy', () => {
  const seen = new SeenPackets({ max: 3, lifetime: 100 });
  assert.equal(seen.accept('a', 0), true);
  assert.equal(seen.accept('a', 1), false);
  seen.accept('b', 2); seen.accept('c', 3); seen.accept('d', 4);
  assert.equal(seen.entries.size, 3);
  assert.equal(seen.accept('a', 5), true);
  seen.prune(106);
  assert.equal(seen.entries.size, 0);
  assert.equal(seen.accept('a', 107), true);
});

test('reassembly bounds incomplete traffic by bytes, frame count, and time', () => {
  const assembler = new FrameAssembler({ maxFrames: 2, maxBytes: 13000, lifetime: 100 });
  for (let sequence = 0; sequence < 20; sequence++) assembler.push(parsePacket(fragmentFrame(make({ sequence }))[0]), sequence);
  assert.ok(assembler.frames.size <= 2);
  assert.ok(assembler.bytes <= 13000);
  assembler.prune(200);
  assert.equal(assembler.frames.size, 0);
  assert.equal(assembler.bytes, 0);
});

test('conflicting fragments cannot combine into a frame or retain memory', () => {
  const buffers = fragmentFrame(make());
  const assembler = new FrameAssembler();
  assembler.push(parsePacket(buffers[0]));
  const conflict = buffers[1].slice(0);
  new DataView(conflict).setFloat64(22, 44);
  assert.equal(assembler.push(parsePacket(conflict)), null);
  assert.equal(assembler.frames.size, 0);
  assert.equal(assembler.bytes, 0);
  assembler.push(parsePacket(buffers[0]));
  assembler.removeOrigin(origin);
  assert.equal(assembler.bytes, 0);
});

test('ten peers deliver actual encoded audio and fragmented video across four-neighbor gossip', () => {
  const deliveries = [];
  const nodes = Array.from({ length: 10 }, (_, index) => {
    const mesh = new MeshClient();
    mesh.id = `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`;
    mesh.wantConnected = true;
    mesh.received = [];
    mesh.media = { receive: packet => mesh.received.push(packet) };
    return mesh;
  });
  for (const [index, mesh] of nodes.entries()) {
    mesh.peers = new Map(nodes.filter(other => other !== mesh).map(other => [other.id, { id: other.id }]));
    for (const offset of [-2, -1, 1, 2]) {
      const remote = nodes[(index + offset + nodes.length) % nodes.length];
      mesh.neighbors.add(remote.id);
      mesh.links.set(remote.id, { channel: { readyState: 'open', bufferedAmount: 0, send: buffer => deliveries.push({ from: mesh.id, remote, buffer: buffer.slice(0) }) } });
    }
    assert.equal(mesh.links.size, 4);
  }
  for (const mesh of nodes) {
    mesh.publish(make({ kind: KIND.JPEG }));
    mesh.publish(make({ kind: KIND.AUDIO, payload: new Uint8Array(1280), width: 0, height: 0 }));
  }
  for (let index = 0; index < deliveries.length; index++) {
    assert.ok(index < 5000, 'duplicate suppression must stop gossip loops');
    const { from, remote, buffer } = deliveries[index];
    remote.receivePacket(from, buffer);
  }
  for (const mesh of nodes) {
    assert.equal(mesh.received.length, 18);
    assert.equal(new Set(mesh.received.map(packet => packet.origin)).size, 9);
    assert.equal(mesh.stats.receivedVideo, 9);
    assert.equal(mesh.stats.receivedAudio, 9);
    assert.ok(mesh.stats.forwarded > 0);
    assert.equal(mesh.assembler.bytes, 0);
    for (const frame of mesh.received) assert.deepEqual(frame.payload, frame.kind === KIND.AUDIO ? new Uint8Array(1280) : make().payload);
  }
});

test('gossip rejects origins outside coordinator membership before forwarding', () => {
  const mesh = new MeshClient();
  mesh.id = '00000000-0000-4000-8000-000000000001';
  mesh.receivePacket('untrusted-link', fragmentFrame(make())[0]);
  assert.equal(mesh.stats.forwarded, 0);
  assert.equal(mesh.seen.entries.size, 0);
  assert.equal(mesh.assembler.frames.size, 0);
});

test('microphone worklet produces portable 40 ms PCM at both common hardware rates and mutes capture', () => {
  const source = readFileSync(new URL('../src/audio-worklet.js', import.meta.url), 'utf8');
  for (const rate of [44100, 48000]) {
    let Processor;
    const packets = [];
    runInNewContext(source, {
      sampleRate: rate,
      AudioWorkletProcessor: class { constructor() { this.port = { postMessage: data => packets.push(data) }; } },
      registerProcessor: (_name, implementation) => { Processor = implementation; },
    });
    const capture = new Processor();
    capture.port.onmessage({ data: { enabled: true, revision: 0, protocol: 2, clock: true } });
    let remaining = Math.round(rate * 0.04);
    while (remaining) {
      const length = Math.min(128, remaining);
      const output = new Float32Array(length).fill(1);
      capture.process([[new Float32Array(length).fill(0.25)]], [[output]]);
      assert.ok(output.every(value => value === 0), 'local microphone must not echo directly into speakers');
      remaining -= length;
    }
    const audio = packets.filter(packet => packet.type === 'audio');
    assert.equal(audio.length, 1);
    assert.ok(packets.some(packet => packet.type === 'tick'), 'audio render clock must wake hidden-tab capture and playback');
    assert.equal(audio[0].buffer.byteLength, 1280);
    const samples = new DataView(audio[0].buffer);
    for (let index = 0; index < 640; index++) assert.equal(samples.getInt16(index * 2, true), 8192);
    capture.port.onmessage({ data: { enabled: false } });
    capture.process([[new Float32Array(rate).fill(0.5)]], [[new Float32Array(rate)]]);
    assert.equal(packets.filter(packet => packet.type === 'audio').length, 1, 'muted input must not emit media');
  }
});

test('out-of-order gossip presence cannot undo a newer microphone/camera toggle', () => {
  const mesh = new MeshClient();
  mesh.id = '00000000-0000-4000-8000-000000000001';
  mesh.peers.set(origin, { id: origin });
  const received = [];
  mesh.media = { setRemotePresence: (_id, state) => received.push(state), setVideoCodec() {} };
  const presence = (sequence, microphone, camera) => fragmentFrame(make({ kind: KIND.PRESENCE, sequence, payload: new TextEncoder().encode(JSON.stringify({ microphone, camera, vp8: false })) }))[0];
  mesh.receivePacket('neighbor', presence(10, true, true));
  mesh.receivePacket('neighbor', presence(12, false, false));
  mesh.receivePacket('neighbor', presence(11, true, true));
  assert.equal(mesh.peers.get(origin).microphone, false);
  assert.equal(mesh.peers.get(origin).camera, false);
  assert.equal(received.length, 2);
});

test('JPEG dimensions are checked in the compressed image rather than trusting its envelope', () => {
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 8, 8, 0, 180, 1, 64, 1, 0xff, 0xd9]);
  assert.deepEqual(jpegDimensions(jpeg), { width: 320, height: 180 });
  assert.equal(jpegDimensions(jpeg.slice(0, 14)), null);
  assert.equal(jpegDimensions(new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 0])), null);
  const runtime = new MediaRuntime(); runtime.active = true;
  runtime.receiveVideo(make({ origin, payload: jpeg, width: 640 }));
  assert.equal(runtime.stats.videoErrors, 1);
  assert.equal(runtime.stats.decodedVideo, 0);
});

test('mute watermarks discard delayed pre-mute media without discarding later valid audio', () => {
  const runtime = new MediaRuntime(); runtime.active = true;
  runtime.audioContext = { state: 'suspended' };
  runtime.setRemotePresence(origin, { microphone: false, camera: false }, 1000);
  runtime.receiveAudio(make({ timestamp: 900, payload: new Uint8Array(1280) }));
  assert.equal(runtime.audioPeers.size, 0);
  runtime.receiveAudio(make({ timestamp: 1100, payload: new Uint8Array(1280) }));
  assert.equal(runtime.audioPeers.size, 1);
  assert.equal(runtime.audioPeers.get(origin).received, 1);
});

test('authoritative edge generations discard old offers before changing active RTC state', async () => {
  const mesh = new MeshClient();
  mesh.id = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  mesh.neighbors.add(origin); mesh.linkGenerations.set(origin, 'current-generation');
  let touched = false;
  mesh.links.set(origin, { link: 'current-generation', pc: { setRemoteDescription() { touched = true; } } });
  await mesh.receiveSignal({ from: origin, link: 'old-generation', description: { type: 'offer', sdp: 'stale' } });
  assert.equal(touched, false);
  assert.equal(mesh.links.get(origin).link, 'current-generation');
  assert.equal(mesh.diagnosticCounts['signal-rejected'], 1);
});

test('a loaded legacy page receives only bare audio from a lazily updated worklet', () => {
  const source = readFileSync(new URL('../src/audio-worklet.js', import.meta.url), 'utf8');
  let Processor;
  const messages = [];
  runInNewContext(source, { sampleRate: 48000,
    AudioWorkletProcessor: class { constructor() { this.port = { postMessage: data => messages.push(data) }; } },
    registerProcessor: (_name, implementation) => { Processor = implementation; },
  });
  const capture = new Processor();
  capture.port.onmessage({ data: { enabled: true } });
  capture.process([[new Float32Array(4800).fill(0.25)]], [[new Float32Array(4800)]]);
  assert.equal(messages.length, 2);
  assert.ok(messages.every(message => Object.prototype.toString.call(message) === '[object ArrayBuffer]' && message.byteLength === 1280));
  const sent = [];
  const modern = new MediaRuntime({ onEncoded: frame => sent.push(frame) }); modern.active = true;
  modern.receiveCapture(new ArrayBuffer(1280));
  modern.receiveCapture({ type: 'audio', buffer: new ArrayBuffer(1280), revision: 0 });
  modern.captureRevision = 1;
  modern.receiveCapture({ type: 'audio', buffer: new ArrayBuffer(1280), revision: 0 });
  assert.equal(sent.length, 2, 'modern pages accept legacy capture but reject stale typed revisions');
});

test('two-minute audio jitter, loss, reordering, and clock drift stay bounded and schedule real samples', () => {
  const realPerformance = globalThis.performance;
  let clock = 0;
  Object.defineProperty(globalThis, 'performance', { configurable: true, value: { now: () => clock } });
  try {
    const runtime = new MediaRuntime(); runtime.active = true;
    const sources = [];
    const scheduled = [];
    const context = { state: 'running', currentTime: 0, destination: {},
      createBuffer: (_channels, count, rate) => ({ duration: count / rate, copyToChannel(samples) { this.samples = samples.slice(); } }),
      createGain: () => ({ gain: { value: 1 }, connect: node => node, disconnect() {} }),
      createBufferSource: () => ({ connect: node => node, disconnect() {}, start(time) {
        this.end = time + this.buffer.duration; sources.push(this); scheduled.push({ time, value: this.buffer.samples[0], concealed: this.kingConcealed });
      } }),
    };
    runtime.audioContext = context;
    const arrivals = [];
    for (let sequence = 0; sequence < 3000; sequence++) {
      if (sequence % 53 === 12 || sequence >= 1500 && sequence < 1525) continue;
      const jitter = ((sequence * 37) % 71) - 35;
      arrivals.push({ at: 100 + sequence * 40 * 1.0002 + jitter, sequence });
    }
    arrivals.sort((a, b) => a.at - b.at);
    let index = 0, maxQueue = 0, maxSources = 0;
    for (clock = 0; clock < 121000; clock += 10) {
      context.currentTime = clock / 1000;
      for (const source of sources) if (!source.done && source.end <= context.currentTime) { source.done = true; source.onended(); }
      while (arrivals[index]?.at <= clock) {
        const { sequence } = arrivals[index++];
        const payload = new Uint8Array(1280);
        const view = new DataView(payload.buffer);
        for (let sample = 0; sample < 640; sample++) view.setInt16(sample * 2, sequence + 1, true);
        runtime.receiveAudio(make({ kind: KIND.AUDIO, payload, sequence, timestamp: sequence * 40000 }));
      }
      runtime.playAudio();
      const peer = runtime.audioPeers.get(origin);
      if (peer) { maxQueue = Math.max(maxQueue, peer.packets.size); maxSources = Math.max(maxSources, peer.sources.size); }
    }
    assert.ok(scheduled.length > 2700);
    assert.ok(maxQueue <= 12);
    assert.ok(maxSources <= 6);
    assert.ok(runtime.stats.audioSkipped > 20, 'loss is observed and skipped instead of blocking later speech');
    for (let index = 1; index < scheduled.length; index++) {
      assert.ok(scheduled[index].time >= scheduled[index - 1].time + 0.04 - 1e-6, 'per-speaker buffers must never overlap');
    }
    const real = scheduled.filter(source => !source.concealed);
    for (let index = 1; index < real.length; index++) assert.ok(real[index].value > real[index - 1].value, 'actual decoded sample values remain ordered');
    assert.equal(runtime.audioPeers.get(origin).sources.size, 0);
    assert.equal(runtime.stats.completedAudio, real.length, 'concealment never increases real delivery counts');
    assert.equal(runtime.stats.completedConcealedAudio, scheduled.length - real.length);
    assert.ok(runtime.stats.completedConcealedAudio > 0);
  } finally { Object.defineProperty(globalThis, 'performance', { configurable: true, value: realPerformance }); }
});

test('VP8 deltas reorder before decode and an old pending JPEG cannot cross a codec transition', async () => {
  const originals = { VideoDecoder: globalThis.VideoDecoder, EncodedVideoChunk: globalThis.EncodedVideoChunk, createImageBitmap: globalThis.createImageBitmap };
  const decoded = [], rendered = [];
  let finishJPEG;
  globalThis.VideoDecoder = class {
    constructor(callbacks) { this.callbacks = callbacks; this.state = 'unconfigured'; this.decodeQueueSize = 0; }
    configure() { this.state = 'configured'; }
    close() { this.state = 'closed'; }
    decode(chunk) {
      decoded.push(chunk.timestamp);
      this.callbacks.output({ displayWidth: 320, displayHeight: 180, timestamp: chunk.timestamp, close() {} });
    }
  };
  globalThis.EncodedVideoChunk = class { constructor(options) { Object.assign(this, options); } };
  globalThis.createImageBitmap = () => new Promise(resolve => { finishJPEG = resolve; });
  try {
    const runtime = new MediaRuntime({ onFrame: (_id, frame) => rendered.push(frame.timestamp) });
    runtime.active = true; runtime.capabilities.vp8 = true;
    const key = new Uint8Array([0, 0, 0, 0x9d, 1, 0x2a, 64, 1, 180, 0]);
    const packet = (sequence, keyFrame = false) => make({ kind: KIND.VP8, sequence, timestamp: sequence * 40000, payload: keyFrame ? key : new Uint8Array([1]), key: keyFrame });
    await runtime.receiveVideo(packet(0, true));
    await runtime.receiveVideo(packet(2));
    assert.deepEqual(decoded, [0]);
    await runtime.receiveVideo(packet(1));
    assert.deepEqual(decoded, [0, 40000, 80000]);
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 8, 8, 0, 180, 1, 64, 1, 0xff, 0xd9]);
    const pending = runtime.receiveVideo(make({ kind: KIND.JPEG, sequence: 3, timestamp: 120000, payload: jpeg }));
    await runtime.receiveVideo(packet(4, true));
    let closed = false;
    finishJPEG({ timestamp: 120000, close() { closed = true; } });
    await pending;
    assert.equal(closed, true);
    assert.deepEqual(rendered, [0, 40000, 80000, 160000]);
    assert.equal(runtime.videoPeers.get(origin).queue.size, 0);
  } finally {
    for (const [key, value] of Object.entries(originals)) {
      if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
    }
  }
});

test('SDP diagnostics report SCTP and ICE structure without recording SDP or credentials', () => {
  const sdp = ['v=0', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'a=sctp-port:5000', 'a=ice-ufrag:secret-user',
    'a=ice-pwd:secret-password', 'a=ice-options:trickle', 'a=candidate:123 1 udp 1 10.0.0.1 12345 typ host', ''].join('\r\n');
  const summary = summarizeDescription({ type: 'offer', sdp });
  assert.deepEqual(summary, { type: 'offer', applicationSections: 1, rejectedApplications: 0, activeApplications: 1,
    hasSctpPort: true, hasSctpMap: false, embeddedCandidates: 1, hasIceCredentials: true, trickle: true });
  assert.doesNotMatch(JSON.stringify(summary), /secret|10\.0\.0\.1|12345/);
  assert.equal(summarizeDescription({ type: 'answer', sdp: sdp.replace('application 9 ', 'application 0 ') }).rejectedApplications, 1);
});

test('ICE application failures remain observable without leaking candidate addresses', async () => {
  const mesh = new MeshClient();
  const record = { id: origin, closed: false, ice: { rejected: 0, applied: 0 },
    pc: { addIceCandidate: async () => { throw new DOMException('Error processing ICE candidate: 10.0.0.1 12345', 'OperationError'); } } };
  await mesh.applyCandidate(record, { candidate: 'candidate:123 1 udp 1 10.0.0.1 12345 typ host' });
  assert.equal(record.ice.rejected, 1);
  assert.equal(mesh.diagnosticHistory.at(-1).reason, 'OperationError');
  assert.doesNotMatch(JSON.stringify(mesh.diagnosticHistory), /10\.0\.0\.1|12345/);
  record.pc.addIceCandidate = async () => {};
  await mesh.applyCandidate(record, { candidate: 'candidate:123 1 udp 1 10.0.0.1 12345 typ host' });
  assert.equal(record.ice.applied, 1);
  assert.equal(mesh.diagnosticHistory.at(-1).candidateType, 'host');
});

test('local peer mute changes the shared output gain for playing and future audio without dropping reception', () => {
  const realPerformance = globalThis.performance;
  let clock = 0;
  Object.defineProperty(globalThis, 'performance', { configurable: true, value: { now: () => clock } });
  try {
    const runtime = new MediaRuntime(); runtime.active = true;
    const gains = [], sources = [];
    const context = { state: 'running', currentTime: 0, destination: {},
      createBuffer: (_channels, count, rate) => ({ duration: count / rate, copyToChannel() {} }),
      createGain: () => { const gain = { gain: { value: 1 }, connect: node => node, disconnect() { this.disconnected = true; } }; gains.push(gain); return gain; },
      createBufferSource: () => ({ connect(node) { this.output = node; return node; }, disconnect() {}, stop() {}, start() { sources.push(this); } }),
    };
    runtime.audioContext = context;
    const audio = sequence => make({ kind: KIND.AUDIO, payload: new Uint8Array(1280), sequence, timestamp: sequence * 40000 });
    runtime.receiveAudio(audio(0));
    clock = 100; context.currentTime = 0.1; runtime.receiveAudio(audio(1));
    assert.equal(gains.length, 1);
    assert.equal(gains[0].gain.value, 0.7);
    assert.equal(sources.length, 2);
    runtime.setPeerMuted(origin, true);
    assert.equal(gains[0].gain.value, 0);
    assert.ok(sources.every(source => source.output.gain.value === 0), 'already scheduled sources share the muted gain');
    clock = 140; context.currentTime = 0.14; runtime.receiveAudio(audio(2));
    assert.equal(runtime.stats.decodedAudio, 3);
    assert.equal(sources.length, 3);
    assert.equal(gains.length, 1);
    assert.equal(sources.at(-1).output.gain.value, 0, 'new audio stays muted');
    runtime.setPeerMuted(origin, false);
    assert.equal(gains[0].gain.value, 0.7);
    clock = 180; context.currentTime = 0.18; runtime.receiveAudio(audio(3));
    assert.equal(runtime.stats.decodedAudio, 4);
    assert.equal(sources.at(-1).output.gain.value, 0.7);
    const mesh = new MeshClient(); mesh.media = runtime; mesh.peers.set(origin, { id: origin });
    assert.equal(mesh.setPeerMuted('missing', true), false);
    assert.equal(mesh.setPeerMuted(origin, true), true);
    assert.equal(mesh.isPeerMuted(origin), true);
    runtime.removePeer(origin);
    assert.equal(runtime.isPeerMuted(origin), false);
    assert.equal(gains[0].disconnected, true);
  } finally { Object.defineProperty(globalThis, 'performance', { configurable: true, value: realPerformance }); }
});

test('selected transport statistics report actual rates and reset their baseline on a candidate-pair change', async () => {
  const mesh = new MeshClient();
  let timestamp = 1000, bytesSent = 1000, bytesReceived = 2000, pairId = 'pair-1';
  const pc = { connectionState: 'connected', async getStats() { return new Map([
    ['transport', { type: 'transport', selectedCandidatePairId: pairId }],
    [pairId, { id: pairId, type: 'candidate-pair', state: 'succeeded', timestamp, bytesSent, bytesReceived, currentRoundTripTime: 0.025, localCandidateId: 'local', remoteCandidateId: 'remote' }],
    ['local', { type: 'local-candidate', candidateType: 'host', protocol: 'UDP', address: '10.0.0.1' }],
    ['remote', { type: 'remote-candidate', candidateType: 'srflx', protocol: 'udp', address: '198.51.100.10' }],
  ]); } };
  mesh.links.set(origin, { id: origin, pc, closed: false });
  const first = (await mesh.getTransportStats()).links[0];
  assert.equal(first.selected, true);
  assert.equal(first.rttMs, 25);
  assert.equal(first.sendBitsPerSecond, null);
  assert.equal(first.protocol, 'udp');
  timestamp = 2000; bytesSent = 2000; bytesReceived = 2500;
  const next = (await mesh.getTransportStats()).links[0];
  assert.equal(next.intervalMs, 1000);
  assert.equal(next.sendBytesPerSecond, 1000);
  assert.equal(next.receiveBitsPerSecond, 4000);
  assert.doesNotMatch(JSON.stringify(next), /10\.0\.0\.1|198\.51\.100\.10/);
  pairId = 'pair-2'; timestamp = 3000; bytesSent = 100; bytesReceived = 100;
  assert.equal((await mesh.getTransportStats()).links[0].sendBitsPerSecond, null);
});

test('Opus has a distinct bounded envelope and shares the PCM sequence group', () => {
  const opus = { kind: KIND.OPUS, payload: new Uint8Array(120), width: 0, height: 0, key: false, sampleRate: 16000, timestamp: 40000 };
  const packet = fragmentFrame(make(opus))[0];
  assert.equal(parsePacket(packet).kind, KIND.OPUS);
  for (const change of [view => view.setUint16(46, 8000), view => view.setUint16(10, 320), view => view.setUint8(5, 1)]) {
    const malformed = packet.slice(0); change(new DataView(malformed)); assert.equal(parsePacket(malformed), null);
  }
  assert.equal(parsePacket(fragmentFrame(make({ ...opus, payload: new Uint8Array(1276) }))[0]), null);
  const mesh = new MeshClient(), sent = [];
  mesh.id = origin; mesh.wantConnected = true; mesh.sendPacket = buffer => sent.push(parsePacket(buffer));
  mesh.publish({ kind: KIND.AUDIO, payload: new Uint8Array(1280), timestamp: 0 });
  mesh.publish(opus);
  mesh.publish({ kind: KIND.AUDIO, payload: new Uint8Array(1280), timestamp: 80000 });
  assert.deepEqual(sent.map(value => [value.kind, value.sequence]), [[KIND.AUDIO, 0], [KIND.OPUS, 1], [KIND.AUDIO, 2]]);
});

test('an unknown or incapable room member forces PCM before it advertises Opus support', () => {
  const mesh = new MeshClient(), runtime = new MediaRuntime(); mesh.media = runtime;
  runtime.capabilities.audio = { pcm: true, opus: { encode: [16000], decode: [16000] } };
  mesh.peers.set(origin, { id: origin }); mesh.chooseAudioCodec();
  assert.equal(runtime.audioSelection.codec, 'pcm-s16le');
  mesh.peers.get(origin).audio = { pcm: true, opus: { encode: [16000], decode: [16000] } }; mesh.chooseAudioCodec();
  assert.equal(runtime.audioSelection.codec, 'opus');
  mesh.peers.set('legacy', { id: 'legacy' }); mesh.chooseAudioCodec();
  assert.equal(runtime.audioSelection.codec, 'pcm-s16le');
  mesh.peers.get('legacy').audio = { pcm: true, opus: { encode: [], decode: [] } }; mesh.chooseAudioCodec();
  assert.equal(runtime.audioSelection.codec, 'pcm-s16le');
});

test('video capture budgets remain bounded as membership grows', () => {
  assert.deepEqual(videoBudget(2), { bitrate: 160000, fps: 12 });
  assert.deepEqual(videoBudget(6), { bitrate: 120000, fps: 10 });
  assert.deepEqual(videoBudget(10), { bitrate: 80000, fps: 8 });
  const runtime = new MediaRuntime(); let closed = false;
  runtime.encoder = { state: 'configured', close() { closed = true; } };
  runtime.setRoomSize(10);
  assert.ok(closed); assert.equal(runtime.encoder, null); assert.equal(runtime.forceKeyFrame, true);
  assert.deepEqual(runtime.videoBudget, videoBudget(10));
});

test('a quick mute and unmute discards partial ScriptProcessor capture even without an intervening callback', () => {
  const sent = [], runtime = new MediaRuntime({ onEncoded: frame => sent.push(frame.payload.slice()) });
  runtime.active = true; runtime.tick = () => {};
  let node;
  runtime.audioContext = { sampleRate: 16000, destination: {}, createScriptProcessor() { node = { connect() {}, disconnect() {} }; return node; } };
  runtime.useScriptCapture('test');
  const process = input => node.onaudioprocess({ inputBuffer: { getChannelData: () => input }, outputBuffer: { getChannelData: () => new Float32Array(input.length) } });
  process(new Float32Array(400).fill(.5));
  runtime.setMicrophone(false); runtime.setMicrophone(true);
  process(new Float32Array(400));
  assert.equal(sent.length, 0, 'pre-mute partial samples must not complete a new capture block');
  process(new Float32Array(240));
  assert.equal(sent.length, 1); assert.ok(sent[0].every(value => value === 0));
  runtime.audioPacketEncoder.close();
});

test('codec transitions and mute retire pending Opus output and reject late packets from the older codec', () => {
  const realPerformance = globalThis.performance, oldDecoder = globalThis.AudioDecoder, oldChunk = globalThis.EncodedAudioChunk;
  let clock = 0, closedFrames = 0;
  const decoders = [];
  Object.defineProperty(globalThis, 'performance', { configurable: true, value: { now: () => clock } });
  globalThis.AudioDecoder = class {
    constructor(callbacks) { this.callbacks = callbacks; this.state = 'unconfigured'; this.decodeQueueSize = 0; decoders.push(this); }
    configure() { this.state = 'configured'; } decode(chunk) { (this.chunks ||= []).push(chunk); } close() { this.state = 'closed'; }
  };
  globalThis.EncodedAudioChunk = class { constructor(config) { Object.assign(this, config); } };
  try {
    const runtime = new MediaRuntime(); runtime.active = true; runtime.capabilities.audio.opus.decode = [16000];
    runtime.audioContext = { state: 'running', currentTime: 0 };
    const packet = (kind, sequence, timestamp = sequence * 40000) => make({ kind, sequence, timestamp, payload: new Uint8Array(kind === KIND.OPUS ? 120 : 1280), sampleRate: 16000 });
    runtime.receiveAudio(packet(KIND.OPUS, 1));
    clock = 10; runtime.receiveAudio(packet(KIND.OPUS, 0));
    clock = 90; runtime.playAudio();
    assert.deepEqual(decoders[0].chunks.map(value => value.timestamp), [0, 40000], 'prediction input is ordered before decode');
    runtime.receiveAudio(packet(KIND.AUDIO, 2));
    const staleFrame = () => ({ numberOfChannels: 1, numberOfFrames: 640, sampleRate: 16000, timestamp: 0,
      copyTo(samples) { samples.fill(.1); }, close() { closedFrames++; } });
    decoders[0].callbacks.output(staleFrame());
    assert.equal(runtime.stats.decodedAudio, 1, 'retired native output cannot enter the new PCM queue');
    runtime.receiveAudio(packet(KIND.OPUS, 1));
    assert.equal(runtime.audioPeers.get(origin).kind, KIND.AUDIO, 'late Opus cannot revert the PCM transition');
    clock = 100; runtime.receiveAudio(packet(KIND.OPUS, 3));
    clock = 190; runtime.playAudio();
    assert.equal(decoders.length, 2);
    runtime.setRemotePresence(origin, { microphone: false, camera: true }, 200000);
    decoders[1].callbacks.output(staleFrame());
    assert.equal(runtime.stats.decodedAudio, 1, 'pending native audio cannot escape the microphone watermark');
    assert.equal(closedFrames, 2, 'all discarded native audio is closed');
    assert.equal(runtime.audioPeers.get(origin).packets.size, 0);
  } finally {
    Object.defineProperty(globalThis, 'performance', { configurable: true, value: realPerformance });
    if (oldDecoder === undefined) delete globalThis.AudioDecoder; else globalThis.AudioDecoder = oldDecoder;
    if (oldChunk === undefined) delete globalThis.EncodedAudioChunk; else globalThis.EncodedAudioChunk = oldChunk;
  }
});

test('deep startup reordering and delayed packets after an idle gap cannot rewind audio or wrap skip counters', () => {
  const originalPerformance = globalThis.performance;
  let clock = 0;
  Object.defineProperty(globalThis, 'performance', { configurable: true, value: { now: () => clock } });
  try {
    const played = [], runtime = new MediaRuntime(); runtime.active = true;
    const context = { state: 'running', currentTime: 0, destination: {},
      createGain: () => ({ gain: { value: .7 }, connect() {}, disconnect() {} }),
      createBuffer: (_channels, count, rate) => ({ duration: count / rate, copyToChannel(samples) { this.firstSample = samples[0]; } }),
      createBufferSource: () => ({ connect() {}, disconnect() {}, stop() {}, start() { played.push(this.buffer.firstSample); } }),
    };
    runtime.audioContext = context;
    const audio = sequence => {
      const payload = new Uint8Array(1280); new DataView(payload.buffer).setInt16(0, sequence, true);
      return make({ kind: KIND.AUDIO, sequence, timestamp: sequence * 40000, payload });
    };
    runtime.receiveAudio(audio(100)); clock = 10; runtime.receiveAudio(audio(95));
    assert.deepEqual([...runtime.audioPeers.get(origin).packets.keys()], [100], 'a packet behind the startup window is discarded');
    clock = 100; context.currentTime = .1; runtime.playAudio();
    assert.deepEqual(played, [100 / 32768]);
    assert.equal(runtime.stats.audioSkipped, 0);
    clock = 800; context.currentTime = .8; runtime.receiveAudio(audio(94));
    assert.equal(runtime.audioPeers.get(origin).received, 1, 'an idle gap never grants an old packet a fresh playback epoch');
    runtime.receiveAudio(audio(101)); clock = 900; context.currentTime = .9; runtime.playAudio();
    assert.deepEqual(played, [100 / 32768, 101 / 32768]);
    assert.equal(runtime.stats.audioSkipped, 0);
  } finally { Object.defineProperty(globalThis, 'performance', { configurable: true, value: originalPerformance }); }
});

test('audio overflow during suspension resumes in order across uint32 wrap with finite forward-only gaps', () => {
  const originalPerformance = globalThis.performance;
  let clock = 0;
  Object.defineProperty(globalThis, 'performance', { configurable: true, value: { now: () => clock } });
  try {
    const played = [], runtime = new MediaRuntime(); runtime.active = true;
    const context = { state: 'suspended', currentTime: 0, destination: {},
      createGain: () => ({ gain: { value: .7 }, connect() {}, disconnect() {} }),
      createBuffer: (_channels, count, rate) => ({ duration: count / rate, copyToChannel(samples) { this.firstSample = samples[0]; } }),
      createBufferSource: () => ({ connect() {}, disconnect() {}, stop() {}, start() { played.push(this.buffer.firstSample); } }),
    };
    runtime.audioContext = context;
    const start = 0xfffffff8;
    for (let index = 0; index < 22; index++) {
      const sequence = (start + index) >>> 0, payload = new Uint8Array(1280);
      new DataView(payload.buffer).setInt16(0, index + 1, true);
      clock += 10; runtime.receiveAudio(make({ kind: KIND.AUDIO, sequence, payload, timestamp: index * 40000 }));
    }
    const peer = runtime.audioPeers.get(origin), cutoff = peer.expected;
    const late = (cutoff - 8) >>> 0;
    runtime.receiveAudio(make({ kind: KIND.AUDIO, sequence: late, payload: new Uint8Array(1280), timestamp: 0 }));
    assert.ok(!peer.packets.has(late), 'late native/network output cannot reenter a trimmed queue');
    context.state = 'running';
    for (let index = 0; index < 30; index++) { clock += 40; context.currentTime += .04; runtime.playAudio(); }
    assert.ok(played.length > 0);
    assert.ok(played.every((value, index) => !index || value > played[index - 1]), 'source samples remain in sequence across wrap');
    assert.ok(runtime.stats.audioSkipped < 22, 'only actual forward gaps are counted');
    assert.equal(peer.packets.size, 0);
  } finally { Object.defineProperty(globalThis, 'performance', { configurable: true, value: originalPerformance }); }
});

test('admitted capabilities select codecs before gossip and updates do not replace live topology', () => {
  const mesh = new MeshClient(), runtime = new MediaRuntime(); mesh.media = runtime;
  mesh.id = '00000000-0000-4000-8000-000000000001';
  const capabilities = { vp8: true, audio: { pcm: true, opus: { encode: [16000], decode: [16000] } } };
  runtime.capabilities = structuredClone(capabilities);
  mesh.reconcile({ epoch: 5, peers: [{ id: origin, name: 'Known browser', capabilities }], neighbors: [], links: {} });
  assert.equal(runtime.audioSelection.codec, 'opus'); assert.equal(runtime.videoCodec, 'vp8');
  const presence = new TextEncoder().encode(JSON.stringify({ microphone: false, camera: true, vp8: false }));
  mesh.receivePacket(origin, fragmentFrame({ origin, sequence: 0, kind: KIND.PRESENCE, payload: presence, timestamp: 100 })[0]);
  assert.equal(mesh.peers.get(origin).microphone, false, 'gossip still updates microphone presence');
  assert.equal(runtime.audioSelection.codec, 'opus', 'old presence cannot overwrite admitted codec metadata');
  assert.equal(runtime.videoCodec, 'vp8');
  mesh.handleMessage({ type: 'capabilities', id: origin, capabilities: { vp8: false, audio: { pcm: true, opus: { encode: [], decode: [] } } } });
  assert.equal(runtime.audioSelection.codec, 'pcm-s16le'); assert.equal(runtime.videoCodec, 'jpeg');
  assert.equal(mesh.epoch, 5); assert.equal(mesh.links.size, 0);
  assert.equal(normalizeCapabilities({ ...capabilities, audio: { pcm: true, opus: { encode: ['16000'], decode: [] } } }), null);
});

test('capability support discovery is optional and profile updates are deduplicated', async () => {
  const originalFetch = globalThis.fetch;
  try {
    const mesh = new MeshClient(); mesh.url = 'wss://example.invalid/signal'; mesh.session = 3; mesh.wantConnected = true;
    globalThis.fetch = async (url, options) => {
      assert.equal(url.href, 'https://example.invalid/api/config'); assert.equal(options.cache, 'no-store');
      return { ok: true, json: async () => ({ joinCapabilities: true }) };
    };
    await mesh.discoverCapabilities(3); assert.equal(mesh.joinCapabilities, true);
    globalThis.fetch = async () => { throw new Error('Older or unreachable head'); };
    await mesh.discoverCapabilities(3); assert.equal(mesh.joinCapabilities, false);
    mesh.media = new MediaRuntime(); mesh.id = origin;
    const sent = []; mesh.sendSignal = message => { sent.push(message); return true; };
    mesh.publishCapabilities(); assert.equal(sent.length, 0);
    mesh.joinCapabilities = true; mesh.publishCapabilities(); mesh.publishCapabilities();
    assert.equal(sent.length, 1);
    mesh.media.capabilities.vp8 = true; mesh.publishCapabilities(); assert.equal(sent.length, 2);
    assert.equal(sent[1].type, 'capabilities');
  } finally { globalThis.fetch = originalFetch; }
});

test('forced VP8 keyframes coalesce over250ms including a replacement encoder', async () => {
  const originalPerformance = globalThis.performance, oldEncoder = globalThis.VideoEncoder, oldFrame = globalThis.VideoFrame;
  let clock = 0; const encoded = [], encoders = [];
  Object.defineProperty(globalThis, 'performance', { configurable: true, value: { now: () => clock } });
  globalThis.VideoFrame = class { close() {} };
  globalThis.VideoEncoder = class {
    constructor() { this.state = 'configured'; this.encodeQueueSize = 0; encoders.push(this); }
    configure(config) { this.config = config; } close() { this.state = 'closed'; }
    encode(_frame, options) { encoded.push({ at: clock, key: options.keyFrame }); }
  };
  const runtime = new MediaRuntime(); runtime.active = true; runtime.videoCodec = 'vp8'; runtime.video = { readyState: 2 }; runtime.canvas = {}; runtime.context = { drawImage() {} };
  try {
    for (const at of [0, 83, 166, 249, 250]) { clock = at; runtime.requestKeyFrame(); await runtime.captureVideo(); clearTimeout(runtime.videoTimer); }
    clock = 260; runtime.setRoomSize(10);
    for (const at of [333, 500, 1500]) { clock = at; await runtime.captureVideo(); clearTimeout(runtime.videoTimer); }
    assert.deepEqual(encoded.filter(frame => frame.key).map(frame => frame.at), [0, 250, 500, 1500]);
    assert.ok(!encoded.some(frame => frame.at === 333), 'replacement encoder waits for its first allowed keyframe');
    assert.equal(encoders[1].config.bitrate, 80000);
  } finally {
    runtime.active = false; clearTimeout(runtime.videoTimer);
    Object.defineProperty(globalThis, 'performance', { configurable: true, value: originalPerformance });
    if (oldEncoder === undefined) delete globalThis.VideoEncoder; else globalThis.VideoEncoder = oldEncoder;
    if (oldFrame === undefined) delete globalThis.VideoFrame; else globalThis.VideoFrame = oldFrame;
  }
});

test('runtime stalls grant connection recovery time and repeated repair requests back off', () => {
  const originalNow = Date.now; let now = 6000; Date.now = () => now;
  try {
    const mesh = new MeshClient(), sent = [];
    mesh.wantConnected = true; mesh.neighbors.add(origin); mesh.lastConnectionCheck = 1000;
    mesh.sendSignal = message => { sent.push(message); return true; };
    mesh.requestRepair(origin); assert.equal(sent.length, 0); assert.equal(mesh.repairGraceUntil, 16000);
    for (now = 7000; now <= 16000; now += 1000) mesh.checkConnections();
    now = 16000; mesh.requestRepair(origin); assert.equal(sent.length, 1);
    for (now = 17000; now <= 23000; now += 1000) { mesh.checkConnections(); mesh.requestRepair(origin); }
    assert.equal(sent.length, 1, 'a repeatedly failed edge has an eight-second second-attempt interval');
    now = 24000; mesh.checkConnections(); mesh.requestRepair(origin); assert.equal(sent.length, 2);
  } finally { Date.now = originalNow; }
});

test('a new VP8 gap starts its own RTT-sized timer after a previously drained prediction chain', async () => {
  const originalPerformance = globalThis.performance, oldDecoder = globalThis.VideoDecoder, oldChunk = globalThis.EncodedVideoChunk;
  let clock = 0; const decoded = [];
  Object.defineProperty(globalThis, 'performance', { configurable: true, value: { now: () => clock } });
  globalThis.VideoDecoder = class { constructor() { this.state = 'configured'; this.decodeQueueSize = 0; } configure() {} close() { this.state = 'closed'; } decode(chunk) { decoded.push(chunk.timestamp); } };
  globalThis.EncodedVideoChunk = class { constructor(value) { Object.assign(this, value); } };
  try {
    const runtime = new MediaRuntime(); runtime.active = true; runtime.capabilities.vp8 = true; runtime.videoReorderWaitMs = 240;
    const key = new Uint8Array([0, 0, 0, 0x9d, 1, 0x2a, 64, 1, 180, 0]);
    const packet = (sequence, isKey = false) => make({ kind: KIND.VP8, sequence, timestamp: sequence * 125000, payload: isKey ? key : new Uint8Array([1]), key: isKey });
    await runtime.receiveVideo(packet(0, true)); clock = 125; await runtime.receiveVideo(packet(1));
    clock = 375; await runtime.receiveVideo(packet(3));
    assert.equal(runtime.videoPeers.get(origin).waitingKey, false, 'a prior decoded-frame timestamp cannot expire the new gap immediately');
    clock = 535; await runtime.receiveVideo(packet(2));
    assert.deepEqual(decoded, [0, 125000, 250000, 375000], 'a160ms alternative-path delay preserves ordered prediction');
    clock = 750; await runtime.receiveVideo(packet(5));
    clock = 1000; runtime.drainVideos();
    assert.equal(runtime.videoPeers.get(origin).waitingKey, true, 'an actually missing delta still expires within the bounded wait');
    assert.equal(runtime.videoPeers.get(origin).queue.size, 0);
  } finally {
    Object.defineProperty(globalThis, 'performance', { configurable: true, value: originalPerformance });
    if (oldDecoder === undefined) delete globalThis.VideoDecoder; else globalThis.VideoDecoder = oldDecoder;
    if (oldChunk === undefined) delete globalThis.EncodedVideoChunk; else globalThis.EncodedVideoChunk = oldChunk;
  }
});

test('a confirmed short audio gap occupies its clock slot without inflating real delivery', () => {
  const originalPerformance = globalThis.performance;
  let clock = 0;
  Object.defineProperty(globalThis, 'performance', { configurable: true, value: { now: () => clock } });
  try {
    const scheduled = [], runtime = new MediaRuntime(); runtime.active = true; runtime.setPeerMuted(origin, true);
    const context = { state: 'running', currentTime: 0, destination: {},
      createGain: () => ({ gain: { value: .7 }, connect() {}, disconnect() {} }),
      createBuffer: (_channels, count, rate) => ({ duration: count / rate, copyToChannel(samples) { this.samples = samples.slice(); } }),
      createBufferSource: () => ({ connect(node) { this.output = node; }, disconnect() {}, stop() {}, start(at) { this.at = at; scheduled.push(this); } }),
    };
    runtime.audioContext = context;
    const audio = sequence => make({ kind: KIND.AUDIO, sequence, timestamp: sequence * 40000, payload: new Uint8Array(1280).fill(24) });
    runtime.receiveAudio(audio(0)); clock = 10; runtime.receiveAudio(audio(2));
    clock = 100; context.currentTime = .1; runtime.playAudio();
    clock = 150; context.currentTime = .15; runtime.playAudio();
    assert.equal(scheduled.length, 3, 'the missing40ms slot has bounded concealment rather than shortening the sender clock');
    assert.ok(Math.abs(scheduled[2].at - scheduled[0].at - .08) < 1e-8);
    assert.equal(scheduled.filter(source => source.kingConcealed).length, 1);
    assert.ok(scheduled.every(source => source.output.gain.value === 0), 'local mute also silences concealment');
    scheduled.forEach(source => source.onended());
    assert.equal(runtime.stats.decodedAudio, 2); assert.equal(runtime.stats.playedAudio, 2); assert.equal(runtime.stats.completedAudio, 2);
    assert.equal(runtime.stats.concealedAudio, 1); assert.equal(runtime.stats.completedConcealedAudio, 1);
    assert.equal(runtime.audioPeers.get(origin).received, 2);
    runtime.setRemotePresence(origin, { microphone: false, camera: true }, 1000000);
    assert.equal(runtime.audioPeers.get(origin).lastGoodAudio, null, 'mute retires the waveform tail as well as pending native output');
  } finally { Object.defineProperty(globalThis, 'performance', { configurable: true, value: originalPerformance }); }
});

test('video pressure requires sustained samples, stays above the floor, and recovers only after ten quiet seconds', () => {
  const runtime = new MediaRuntime(); runtime.setRoomSize(10);
  runtime.updateSendPressure({ videoDropped: 10 }, 1000);
  assert.deepEqual(runtime.videoBudget, { bitrate: 80000, fps: 8 });
  runtime.updateSendPressure({ videoDropped: 10 }, 2000);
  assert.deepEqual(runtime.videoBudget, { bitrate: 40000, fps: 5 });
  for (let at = 3000; at <= 12000; at += 1000) runtime.updateSendPressure({ maxBufferedAmount: 90000 }, at);
  assert.deepEqual(runtime.videoBudget, { bitrate: 40000, fps: 5 }, 'persistent pressure cannot force an unbounded quality collapse');
  runtime.updateSendPressure({}, 21000);
  assert.deepEqual(runtime.videoBudget, { bitrate: 40000, fps: 5 });
  runtime.updateSendPressure({}, 22000);
  assert.deepEqual(runtime.videoBudget, { bitrate: 48000, fps: 5 });
  runtime.updateSendPressure({}, 23000);
  assert.equal(runtime.videoBudget.bitrate, 48000, 'recovery does not increase on each heartbeat');
  for (let at = 32000; at <= 72000; at += 10000) runtime.updateSendPressure({}, at);
  assert.deepEqual(runtime.videoBudget, { bitrate: 80000, fps: 8 }, 'recovery caps at the room-size nominal budget');
  runtime.setNetworkRtt(85);
  assert.equal(runtime.videoReorderWaitMs, 210); assert.equal(runtime.audioLeadSeconds, .08);
  assert.ok(runtime.audioReorderOptions.holdMs <= 120 && runtime.audioReorderOptions.gapWaitMs <= 100);
  runtime.setNetworkRtt(10000); assert.equal(runtime.videoReorderWaitMs, 400);
});

test('audio concealment is at most80ms, never fills a long gap, and preserves48k sample timing', () => {
  const originalPerformance = globalThis.performance; let clock = 100;
  Object.defineProperty(globalThis, 'performance', { configurable: true, value: { now: () => clock } });
  try {
    const runtime = new MediaRuntime(); runtime.active = true;
    const scheduled = [];
    runtime.audioContext = { state: 'running', currentTime: .1, destination: {},
      createGain: () => ({ gain: { value: .7 }, connect() {}, disconnect() {} }),
      createBuffer: (_channels, count, rate) => ({ duration: count / rate, rate, copyToChannel(samples) { this.samples = samples.slice(); } }),
      createBufferSource: () => ({ connect() {}, disconnect() {}, stop() {}, start(at) { this.at = at; scheduled.push(this); } }),
    };
    const peer = { packets: new Map(), expected: 1, arrival: 0, nextTime: .14, started: true, sources: new Set(),
      kind: KIND.OPUS, lastReceiveMono: 100, received: 2, scheduled: 1, completed: 0, skipped: 0,
      lastGoodAudio: { samples: new Float32Array(1920).fill(.2), sampleRate: 48000 } };
    runtime.audioPeers.set(origin, peer); peer.packets.set(3, { samples: new Float32Array(1920).fill(.3), sampleRate: 48000 });
    runtime.playAudio();
    assert.equal(scheduled.filter(source => source.kingConcealed).length, 2);
    assert.ok(scheduled.every(source => source.buffer.rate === 48000 && Math.abs(source.buffer.duration - .04) < 1e-9));
    assert.equal(scheduled[1].buffer.samples.at(-1), 0, 'the second concealed block fades completely to zero');
    assert.equal(runtime.stats.playedAudio, 1); assert.equal(runtime.stats.concealedAudio, 2);
    peer.packets.set(20, { samples: new Float32Array(1920).fill(.4), sampleRate: 48000 });
    clock = 140; runtime.audioContext.currentTime = .14; runtime.playAudio();
    assert.equal(runtime.stats.concealedAudio, 2, 'a known long gap does not generate a long fill');
    runtime.setRemotePresence(origin, { microphone: false, camera: true }, 1000000);
    assert.equal(peer.lastGoodAudio, null);
    for (const source of scheduled) source.onended();
    assert.equal(runtime.stats.completedAudio, 0, 'mute-canceled real and concealed buffers count neither completion');
    assert.equal(runtime.stats.completedConcealedAudio, 0);
  } finally { Object.defineProperty(globalThis, 'performance', { configurable: true, value: originalPerformance }); }
});

test('quality sampling bounds getStats overlap and ignores a retired media session', async () => {
  const mesh = new MeshClient(); let finish, calls = 0;
  const firstMedia = new MediaRuntime(); mesh.media = firstMedia;
  mesh.links.set(origin, { closed: false, pc: { connectionState: 'connected', getStats() { calls++; return new Promise(resolve => { finish = resolve; }); } }, channel: { readyState: 'open', bufferedAmount: 0 } });
  mesh.sampleSendQuality(); mesh.sampleSendQuality();
  assert.equal(calls, 1, 'only one bounded sampling batch is in flight');
  const secondMedia = new MediaRuntime(); mesh.media = secondMedia; mesh.session++;
  finish(new Map([
    ['pair', { id: 'pair', type: 'candidate-pair', state: 'succeeded', nominated: true, currentRoundTripTime: .08, timestamp: 1000, bytesSent: 100, bytesReceived: 100 }],
  ]));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(firstMedia.networkRttMs, 0); assert.equal(secondMedia.networkRttMs, 0, 'stale async metadata cannot tune a new media session');
  assert.equal(mesh.qualitySample, null);
});
