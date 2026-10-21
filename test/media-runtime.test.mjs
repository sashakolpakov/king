import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { KIND } from '../src/packet.js';
import { MeshClient, summarizeDescription } from '../src/mesh.js';
import { MediaRuntime } from '../src/media.js';
const origin = '2';
const make = (overrides = {}) => ({ origin, sequence: 17, kind: KIND.AUDIO, payload: new Uint8Array(1280), width: 0, height: 0, sampleRate: 16000, key: false, timestamp: 87654, ...overrides });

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


test('Opus worklet preserves 48 kHz Float32 samples and clears partial capture on mute', () => {
  const source = readFileSync(new URL('../src/audio-worklet.js', import.meta.url), 'utf8');
  let Processor; const messages = [];
  runInNewContext(source, { sampleRate: 48000,
    AudioWorkletProcessor: class { constructor() { this.port = { postMessage: data => messages.push(data) }; } },
    registerProcessor: (_name, implementation) => { Processor = implementation; },
  });
  const capture = new Processor();
  capture.port.onmessage({ data: { enabled: true, revision: 0, protocol: 3, clock: true } });
  const input = Float32Array.from({ length: 1920 }, (_, index) => .005 * Math.sin(2 * Math.PI * 10000 * index / 48000));
  for (let index = 0; index < input.length; index += 128) capture.process([[input.subarray(index, index + 128)]], [[new Float32Array(128)]]);
  const packet = messages.find(data => data.type === 'audio');
  assert.equal(packet.format, 'float32'); assert.equal(packet.sampleRate, 48000); assert.equal(packet.revision, 0);
  assert.deepEqual(new Float32Array(packet.buffer), input, 'no gate, quantization or aliasing resampler before Opus');
  capture.process([[new Float32Array(128).fill(.8)]], [[new Float32Array(128)]]);
  capture.port.onmessage({ data: { enabled: false, revision: 1 } });
  capture.port.onmessage({ data: { enabled: true, revision: 2 } });
  capture.process([[new Float32Array(1920)]], [[new Float32Array(1920)]]);
  const audio = messages.filter(data => data.type === 'audio');
  assert.equal(audio.length, 2); assert.equal(audio[1].revision, 2);
  assert.ok(new Float32Array(audio[1].buffer).every(value => value === 0));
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
  mesh.id = '9';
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
  const encoded = [];
  const modern = new MediaRuntime(); modern.active = true;
  modern.audioEncoder = { encode: samples => encoded.push(samples) };
  modern.receiveCapture(new ArrayBuffer(1280));
  modern.receiveCapture({ type: 'audio', buffer: new ArrayBuffer(1280), revision: 0 });
  modern.receiveCapture({ type: 'audio', format: 'float32', sampleRate: 48000, buffer: new ArrayBuffer(7680), revision: 0 });
  modern.captureRevision = 1;
  modern.receiveCapture({ type: 'audio', format: 'float32', sampleRate: 48000, buffer: new ArrayBuffer(7680), revision: 0 });
  assert.equal(encoded.length, 1, 'Opus capture requires Float32 at 48 kHz and rejects stale revisions without PCM fallback');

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


test('a quick mute and unmute discards partial ScriptProcessor capture even without an intervening callback', () => {
  const sent = [], runtime = new MediaRuntime();
  runtime.active = true; runtime.tick = () => {}; runtime.audioEncoder = { encode: samples => sent.push(samples.slice()), close() {} };
  let node;
  runtime.audioContext = { sampleRate: 48000, destination: {}, createScriptProcessor() { node = { connect() {}, disconnect() {} }; return node; } };
  runtime.useScriptCapture('test');
  const process = input => node.onaudioprocess({ inputBuffer: { getChannelData: () => input }, outputBuffer: { getChannelData: () => new Float32Array(input.length) } });
  process(new Float32Array(1200).fill(.5));
  runtime.setMicrophone(false); runtime.setMicrophone(true);
  process(new Float32Array(1200));
  assert.equal(sent.length, 0, 'pre-mute partial samples must not complete a new capture block');
  process(new Float32Array(720));
  assert.equal(sent.length, 1); assert.ok(sent[0].every(value => value === 0));
  runtime.audioEncoder.close();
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
      kind: KIND.AUDIO, missingSince: 50, lastReceiveMono: 100, received: 2, scheduled: 1, completed: 0, skipped: 0,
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


test('transport sampling bounds getStats overlap and ignores a retired media session', async () => {
  const mesh = new MeshClient(); let finish, calls = 0;
  const firstMedia = new MediaRuntime(); mesh.media = firstMedia;
  mesh.links.set(origin, { closed: false, pc: { connectionState: 'connected', getStats() { calls++; return new Promise(resolve => { finish = resolve; }); } }, channel: { readyState: 'open', bufferedAmount: 0 } });
  mesh.sampleTransportStats(); mesh.sampleTransportStats();
  assert.equal(calls, 1, 'only one bounded sampling batch is in flight');
  const secondMedia = new MediaRuntime(); mesh.media = secondMedia; mesh.session++;
  finish(new Map([
    ['pair', { id: 'pair', type: 'candidate-pair', state: 'succeeded', nominated: true, currentRoundTripTime: .08, timestamp: 1000, bytesSent: 100, bytesReceived: 100 }],
  ]));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(firstMedia.networkRttMs, 0); assert.equal(secondMedia.networkRttMs, 0, 'stale async metadata cannot tune a new media session');
  assert.equal(mesh.transportSample, null); assert.equal(mesh.latestTransportStats, null, 'retired samples cannot populate UI monitoring');
  mesh.sampleTransportStats(); assert.equal(calls, 2);
  finish(new Map([
    ['pair', { id: 'pair', type: 'candidate-pair', state: 'succeeded', nominated: true, currentRoundTripTime: .04, timestamp: 2000, bytesSent: 200, bytesReceived: 200 }],
  ]));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(mesh.latestTransportStats.links[0].rttMs, 40); assert.equal(secondMedia.networkRttMs, 40);
});
