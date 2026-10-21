// Generated signals only. These measurements are engineering diagnostics, not
// a listening test, a speech intelligibility score, or an Opus comparison.
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import { cpus, availableParallelism } from 'node:os';

const root = fileURLToPath(new URL('../', import.meta.url));
const TAU = Math.PI * 2;

export function seededNoise(seed = 0x51415731) {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    return (state >>> 0) / 0x80000000 - 1;
  };
}

export function makeTone({ sampleRate = 48000, length = 960 * 16, frequency = 1000, amplitude = 0.1, phase = 0 } = {}) {
  return Float32Array.from({ length }, (_, index) => amplitude * Math.sin(TAU * frequency * index / sampleRate + phase));
}

function normalize(samples, peak) {
  let maximum = 0;
  for (const value of samples) maximum = Math.max(maximum, Math.abs(value));
  if (maximum) for (let index = 0; index < samples.length; index++) samples[index] *= peak / maximum;
  return samples;
}

// Voiced harmonics, a moving spectral envelope, aspiration noise and changing
// amplitude exercise quiet passages without pretending to be recorded speech.
function syntheticVoiced(length, sampleRate, amplitude) {
  const noise = seededNoise(0x53504545), values = new Float32Array(length);
  let phase = 0;
  for (let index = 0; index < length; index++) {
    const time = index / sampleRate, fundamental = 125 + 18 * Math.sin(TAU * 2.1 * time);
    phase += TAU * fundamental / sampleRate;
    let sample = 0;
    for (let harmonic = 1; harmonic <= 36; harmonic++) {
      const frequency = fundamental * harmonic;
      const formants = Math.exp(-(((frequency - 650) / 300) ** 2))
        + 0.7 * Math.exp(-(((frequency - 1700) / 550) ** 2))
        + 0.3 * Math.exp(-(((frequency - 2900) / 700) ** 2));
      sample += Math.sin(phase * harmonic) * (0.08 + formants) / harmonic;
    }
    const envelope = 0.08 + 0.92 * Math.sin(Math.PI * index / Math.max(1, length - 1)) ** 2;
    values[index] = envelope * (sample + 0.025 * noise());
  }
  return normalize(values, amplitude);
}

export function createAudioCorpus({ sampleRate = 48000, frameSamples = 960, frames = 16 } = {}) {
  if (!Number.isInteger(sampleRate) || sampleRate < 32000 || !Number.isInteger(frameSamples) || frameSamples < 32 || !Number.isInteger(frames) || frames < 8) {
    throw new RangeError('The audit requires a full-band profile and at least eight complete frames.');
  }
  const length = frameSamples * frames, corpus = [];
  for (const frequency of [500, 1000, 6000, 10000, 14000]) {
    for (const amplitude of [0.001, 0.01, 0.1, 0.5]) {
      corpus.push({ name: `tone-${frequency}Hz-${amplitude}`, type: 'tone', frequency, amplitude,
        samples: makeTone({ sampleRate, length, frequency, amplitude }) });
    }
  }
  for (const amplitude of [0.001, 0.01, 0.1, 0.5]) {
    corpus.push({ name: `synthetic-voiced-${amplitude}`, type: 'voiced-synthetic', amplitude,
      samples: syntheticVoiced(length, sampleRate, amplitude) });
  }
  for (const amplitude of [0.01, 0.5]) {
    const random = seededNoise(0x4e4f4953), samples = Float32Array.from({ length }, () => amplitude * random());
    corpus.push({ name: `full-band-noise-${amplitude}`, type: 'noise', amplitude, samples });
  }
  const chirp = new Float32Array(length), duration = length / sampleRate;
  for (let index = 0; index < length; index++) {
    const time = index / sampleRate;
    chirp[index] = 0.3 * Math.sin(TAU * (300 * time + (18000 - 300) * time * time / (2 * duration)));
  }
  corpus.push({ name: 'chirp-300Hz-to-18kHz', type: 'chirp', samples: chirp });
  const impulses = new Float32Array(length);
  for (const [index, amplitude] of [[0, 0.7], [frameSamples - 1, -0.7], [frameSamples, 0.5], [frameSamples + 1, -0.5], [3 * frameSamples + 7, 0.001], [7 * frameSamples - 1, 1], [length - 1, -1]]) impulses[index] = amplitude;
  corpus.push({ name: 'impulses-including-frame-boundaries', type: 'impulse', samples: impulses });
  const transitions = makeTone({ sampleRate, length, frequency: 1379, amplitude: 0.5, phase: 0.37 });
  for (let index = 0; index < length; index++) {
    const frame = Math.floor(index / frameSamples);
    if (frame < 2 || frame >= 6 && frame < 8 || frame >= 12) transitions[index] = 0;
    else if (frame >= 8 && frame < 10) transitions[index] *= 0.002;
  }
  corpus.push({ name: 'silence-voice-quiet-transitions', type: 'transitions', samples: transitions });
  const clipped = makeTone({ sampleRate, length, frequency: 997, amplitude: 1 });
  for (let index = 0; index < length; index++) clipped[index] = Math.max(-1, Math.min(1, clipped[index] * 2.5));
  corpus.push({ name: 'already-clipped-source', type: 'clipped', samples: clipped });
  corpus.push({ name: 'dc-step', type: 'dc', samples: Float32Array.from({ length }, (_, index) => index < length / 2 ? 0.125 : -0.125) });
  corpus.push({ name: 'silence', type: 'silence', samples: new Float32Array(length) });
  return corpus;
}

export function rms(samples) {
  let power = 0;
  for (const value of samples) power += value * value;
  return Math.sqrt(power / Math.max(1, samples.length));
}

export function toneProjection(samples, frequency, sampleRate = 48000) {
  let real = 0, imaginary = 0;
  for (let index = 0; index < samples.length; index++) {
    const phase = TAU * frequency * index / sampleRate;
    real += samples[index] * Math.cos(phase); imaginary += samples[index] * Math.sin(phase);
  }
  const scale = frequency === 0 || frequency === sampleRate / 2 ? 1 : 2;
  return { cosine: scale * real / samples.length, sine: scale * imaginary / samples.length,
    amplitude: scale * Math.hypot(real, imaginary) / samples.length };
}

export function compareAudio(input, output, { frameSamples = 960, sampleRate = 48000, frequency } = {}) {
  if (!(input instanceof Float32Array) || !(output instanceof Float32Array) || input.length !== output.length || !input.length) {
    throw new RangeError('Fidelity comparison requires equally sized, nonempty Float32Array signals.');
  }
  let inputPower = 0, errorPower = 0, dot = 0, outputPower = 0, bias = 0, peak = 0, zeros = 0;
  let maximumError = 0, maximumBoundaryResidualJump = 0, maximumInputBoundaryJump = 0, nonfinite = 0, outOfRange = 0;
  for (let index = 0; index < input.length; index++) {
    const expected = input[index], actual = output[index], error = actual - expected;
    if (!Number.isFinite(actual)) nonfinite++;
    if (Math.abs(actual) > 1.000001) outOfRange++;
    inputPower += expected * expected; outputPower += actual * actual; errorPower += error * error; dot += expected * actual;
    bias += error; peak = Math.max(peak, Math.abs(actual)); maximumError = Math.max(maximumError, Math.abs(error));
    if (actual === 0) zeros++;
    if (index && index % frameSamples === 0) {
      const sourceJump = expected - input[index - 1], reconstructedJump = actual - output[index - 1];
      maximumInputBoundaryJump = Math.max(maximumInputBoundaryJump, Math.abs(sourceJump));
      maximumBoundaryResidualJump = Math.max(maximumBoundaryResidualJump, Math.abs(reconstructedJump - sourceJump));
    }
  }
  const inputRms = Math.sqrt(inputPower / input.length), outputRms = Math.sqrt(outputPower / input.length);
  const result = { samples: input.length, durationSeconds: input.length / sampleRate, inputRms, outputRms,
    rmsRatio: inputRms ? outputRms / inputRms : null, snrDb: errorPower ? 10 * Math.log10(inputPower / errorPower) : inputPower ? Infinity : null,
    errorRms: Math.sqrt(errorPower / input.length), maximumError, errorBias: bias / input.length,
    linearGain: inputPower ? dot / inputPower : null, outputPeak: peak, zeroFraction: zeros / input.length,
    maximumInputBoundaryJump, maximumBoundaryResidualJump, nonfinite, outOfRange };
  if (frequency) {
    const inputFundamental = toneProjection(input, frequency, sampleRate), fundamental = toneProjection(output, frequency, sampleRate);
    let residualPower = 0, dc = 0;
    for (const value of output) dc += value / output.length;
    for (let index = 0; index < output.length; index++) {
      const phase = TAU * frequency * index / sampleRate;
      const reconstructed = fundamental.cosine * Math.cos(phase) + fundamental.sine * Math.sin(phase);
      residualPower += (output[index] - reconstructed - dc) ** 2;
    }
    result.fundamentalHz = frequency;
    result.fundamentalAmplitude = fundamental.amplitude;
    result.fundamentalGainDb = fundamental.amplitude && inputFundamental.amplitude ? 20 * Math.log10(fundamental.amplitude / inputFundamental.amplitude) : -Infinity;
    result.thdPlusNoisePercent = fundamental.amplitude ? 100 * Math.sqrt(residualPower / output.length) / (fundamental.amplitude / Math.SQRT2) : null;
    // These frequencies caught the prior 48 -> 16 kHz resampler aliases. They
    // are also reported for the new full-band codec without downsampling it.
    result.aliasProbes = [2000, 6000, 10000, 14000].filter(hz => hz !== frequency).map(hz => ({ hz,
      relativeDb: fundamental.amplitude ? 20 * Math.log10(Math.max(Number.MIN_VALUE, toneProjection(output, hz, sampleRate).amplitude) / fundamental.amplitude) : null }));
  }
  return result;
}

function summary(values) {
  const sorted = [...values].sort((left, right) => left - right);
  return { min: sorted[0] ?? 0, mean: sorted.reduce((total, value) => total + value, 0) / Math.max(1, sorted.length),
    p95: sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] ?? 0, max: sorted.at(-1) ?? 0 };
}

export async function loadCodecForAudit(options = {}) {
  const module = await import('../src/codecs/king-audio-codec.js');
  const wasmBinary = options.wasmBinary ?? new Uint8Array(await readFile(new URL('../codecs/audio/king-audio.wasm', import.meta.url)));
  const wasmModule = await WebAssembly.compile(wasmBinary);
  const profile = module.KING_AUDIO_CODEC_PROFILE;
  if (!profile || typeof module.createKingAudioCodec !== 'function') throw Error('The King audio prototype API is unavailable.');
  const source = await readFile(new URL('../codecs/audio/native/king_audio.c', import.meta.url));
  const adapter = await readFile(new URL('../src/codecs/king-audio-codec.js', import.meta.url));
  return { profile, provenance: { wasmSha256: createHash('sha256').update(wasmBinary).digest('hex'),
    nativeSourceSha256: createHash('sha256').update(source).digest('hex'), adapterSha256: createHash('sha256').update(adapter).digest('hex') },
  create: () => module.createKingAudioCodec({ wasmModule, precisionBits: options.precisionBits ?? profile.precisionBits }) };
}

function encodedPayload(result) {
  const payload = result?.payload ?? result;
  if (!(payload instanceof Uint8Array) || !payload.length) throw Error('Audio encoder must return owned packet bytes.');
  return payload;
}
function decodedSamples(result) {
  const samples = result?.samples ?? result;
  if (!(samples instanceof Float32Array)) throw Error('Audio decoder must return Float32Array PCM.');
  return samples;
}

export async function auditFidelity({ profile, create }, { frames = 16 } = {}) {
  const corpus = createAudioCorpus({ ...profile, frames }), reports = [], packetsForWire = [];
  for (const signal of corpus) {
    const encoder = await create(), decoder = await create(), output = new Float32Array(signal.samples.length), sizes = [];
    try {
      for (let start = 0; start < signal.samples.length; start += profile.frameSamples) {
        const input = signal.samples.slice(start, start + profile.frameSamples);
        const packet = encodedPayload(encoder.encode(input));
        const decoded = decodedSamples(decoder.decode(packet));
        if (decoded.length !== profile.frameSamples) throw Error(`${signal.name}: decoder returned a partial frame.`);
        output.set(decoded, start); sizes.push(packet.length);
        if (start === 0 || start === profile.frameSamples * 3) packetsForWire.push({ signal: signal.name, payload: packet.slice() });
      }
      const metrics = compareAudio(signal.samples, output, { ...profile, frequency: signal.frequency });
      reports.push({ name: signal.name, type: signal.type, amplitude: signal.amplitude, ...metrics,
        packetBytes: summary(sizes), codecBitrateBps: sizes.reduce((total, value) => total + value, 0) * 8 / metrics.durationSeconds,
        encoder: { ...encoder.stats }, decoder: { ...decoder.stats } });
    } finally { encoder.close(); decoder.close(); }
  }
  return { cases: reports, packetsForWire };
}

export async function auditLossRecovery({ profile, create }) {
  const encoder = await create(), reference = await create(), lossy = await create();
  const input = makeTone({ sampleRate: profile.sampleRate, length: profile.frameSamples * 24, frequency: 911, amplitude: 0.1 });
  const lostFrames = new Set([0, 7, 8, 9, 18]), concealment = [], recovery = [];
  try {
    for (let frame = 0; frame < 24; frame++) {
      const packet = encodedPayload(encoder.encode(input.slice(frame * profile.frameSamples, (frame + 1) * profile.frameSamples)));
      const expected = decodedSamples(reference.decode(packet));
      if (lostFrames.has(frame)) {
        const samples = decodedSamples(lossy.conceal());
        let peak = 0, nonfinite = 0;
        for (const sample of samples) { peak = Math.max(peak, Math.abs(sample)); if (!Number.isFinite(sample)) nonfinite++; }
        concealment.push({ frame, samples: samples.length, rms: rms(samples), peak, nonfinite });
      } else {
        const actual = decodedSamples(lossy.decode(packet));
        let maximumDifference = 0;
        for (let index = 0; index < actual.length; index++) maximumDifference = Math.max(maximumDifference, Math.abs(actual[index] - expected[index]));
        recovery.push({ frame, maximumDifferenceFromNoLossDecoder: maximumDifference });
      }
    }
    return { lossPattern: [...lostFrames], concealment, recovery,
      allDeliveredFramesIndependentOfLossHistory: recovery.every(item => item.maximumDifferenceFromNoLossDecoder === 0),
      note: 'Synthetic packet omissions and native concealment only; no network, jitter buffer or perceptual loss score.' };
  } finally { encoder.close(); reference.close(); lossy.close(); }
}

export async function auditResources({ profile, create }, { frames = 600, wallTimeCapMs = 900 } = {}) {
  const results = [];
  for (const participants of [1, 3, 10]) {
    const encoder = await create(), decoders = await Promise.all(Array.from({ length: participants - 1 }, () => create()));
    const input = makeTone({ sampleRate: profile.sampleRate, length: profile.frameSamples, frequency: 1439, amplitude: 0.2 });
    try {
      // Warm module code before the measured loop; frame counts report the
      // timed workload separately. Only the current packet is retained.
      for (let frame = 0; frame < 12; frame++) {
        const packet = encodedPayload(encoder.encode(input));
        for (const decoder of decoders) decoder.decode(packet);
      }
      const codecs = [encoder, ...decoders], heapBefore = codecs.map(codec => codec.stats.heapBytes);
      const memoryBefore = process.memoryUsage(), cpuBefore = process.cpuUsage(), started = performance.now();
      let completed = 0, payloadBytes = 0, checksum = 0;
      for (; completed < frames; completed++) {
        const packet = encodedPayload(encoder.encode(input)); payloadBytes += packet.length;
        for (const decoder of decoders) checksum += decodedSamples(decoder.decode(packet))[completed % profile.frameSamples];
        if (performance.now() - started >= wallTimeCapMs) { completed++; break; }
      }
      const wallMs = performance.now() - started, cpu = process.cpuUsage(cpuBefore), cpuMs = (cpu.user + cpu.system) / 1000;
      const memoryAfter = process.memoryUsage(), heapAfter = codecs.map(codec => codec.stats.heapBytes);
      const audioMs = completed * profile.frameSamples / profile.sampleRate * 1000;
      results.push({ participants, encoders: 1, decoders: decoders.length, frames: completed, requestedFrames: frames,
        wallTimeCapReached: completed < frames, logicalAudioSeconds: audioMs / 1000, wallMs, processCpuMs: cpuMs,
        cpuPercentOfOneCoreAtRealTime: cpuMs / audioMs * 100, wallPercentOfRealTime: wallMs / audioMs * 100,
        codecPayloadBitrateBps: payloadBytes * 8 / (audioMs / 1000), wasmHeapBytesBefore: heapBefore, wasmHeapBytesAfter: heapAfter,
        wasmHeapBytesTotal: heapAfter.reduce((total, value) => total + value, 0),
        wasmHeapStable: heapBefore.every((size, index) => Number.isFinite(size) && size === heapAfter[index]),
        processRssBefore: memoryBefore.rss, processRssAfter: memoryAfter.rss,
        processJsHeapUsedBefore: memoryBefore.heapUsed, processJsHeapUsedAfter: memoryAfter.heapUsed, checksum });
    } finally { encoder.close(); for (const decoder of decoders) decoder.close(); }
    // Let other processes run between sequential load levels.
    await new Promise(resolveYield => setImmediate(resolveYield));
  }
  return { scope: 'One process, synchronous native WASM only, one encoder plus zero/two/nine independent decoders. Excludes capture, playout, crypto, gossip, video, browser overhead and other participants encoding. This is not a ten-person call capacity result.',
    wallTimeCapMsPerLevel: wallTimeCapMs, cases: results };
}

// Uses the actual KWA1 kind, original serializers and encrypted gossip adapter.
// Key exchange and packet delivery stay inside this process; no sockets/server.
export async function auditWireCost(packets, profile) {
  const [{ IIBINEncoder, MessageType }, { createKingGossipSecurity }, { KIND, fragmentFrame, parsePacket, FrameAssembler }] = await Promise.all([
    import('../src/kingrt/iibin.js'), import('../src/security/gossip.js'), import('../src/packet.js')]);
  if (!Number.isInteger(KIND.KWA1)) throw Error('KWA1 packet admission is unavailable; the audit will not substitute another codec kind.');
  const signals = [], nodes = new Map(), kind = KIND.KWA1;
  const encoder = new IIBINEncoder(), reports = [], pending = [];
  let authenticatedRoundTrips = 0;
  try {
    for (const id of [1, 2]) {
      const node = createKingGossipSecurity({ onSignal(target, signal) { signals.push({ from: id, target, signal }); return true; } });
      await node.start({ callId: 'generated-king-audio-audit', roomId: 'audit', userId: id });
      nodes.set(id, node);
    }
    await nodes.get(1).updateParticipants([2]); await nodes.get(2).updateParticipants([1]);
    let budget = 100;
    while (signals.length) {
      if (--budget < 0) throw Error('Generated audio audit key exchange did not converge.');
      const message = signals.shift(); await nodes.get(message.target).handleSignal(message.from, message.signal);
    }
    if (![...nodes.values()].every(node => node.readyForTargets())) throw Error('Generated audio audit encrypted sessions are not ready.');
    for (let index = 0; index < packets.length; index++) {
      const item = packets[index], timestamp = 1_000_000 + index * profile.frameDurationUs;
      const inner = { origin: '1', kind, sequence: index, timestamp, width: 0, height: 0,
        sampleRate: profile.sampleRate, key: false, payload: item.payload };
      const bytes = encoder.encode({ type: MessageType.VOICE_MESSAGE, timestamp, data: inner });
      const encrypted = await nodes.get(1).protect(inner);
      const fragments = fragmentFrame({ ...inner, payload: encrypted }), assembler = new FrameAssembler();
      let assembled;
      for (const fragment of fragments) {
        const packet = parsePacket(fragment);
        if (!packet) throw Error('Actual KWA1 IIBIN fragment did not pass the runtime parser.');
        assembled = assembler.push(packet) ?? assembled;
      }
      if (!assembled) throw Error('Actual KWA1 fragments did not assemble.');
      pending.push(nodes.get(2).decrypt(assembled).then(frame => {
        if (frame.kind !== kind || frame.sequence !== inner.sequence || frame.sampleRate !== profile.sampleRate ||
          frame.payload.length !== item.payload.length || frame.payload.some((byte, at) => byte !== item.payload[at])) {
          throw Error('Actual KWA1 authenticated round trip changed codec bytes or metadata.');
        }
        authenticatedRoundTrips++;
      }));
      if (pending.length === 8) { await Promise.all(pending); pending.length = 0; }
      const applicationBytes = fragments.reduce((total, fragment) => total + fragment.byteLength, 0), packetsPerSecond = profile.sampleRate / profile.frameSamples;
      reports.push({ signal: item.signal, codecPayloadBytes: item.payload.length, authenticatedInnerBytes: bytes.byteLength,
        encryptedFrameBytes: encrypted.byteLength, fragments: fragments.length, applicationBytes,
        originCodecBitrateBps: item.payload.length * 8 * packetsPerSecond,
        originApplicationBitrateBps: applicationBytes * 8 * packetsPerSecond,
        modeledTenPeerAverageUploadMbps: applicationBytes * 8 * packetsPerSecond * 21 / 1e6 });
    }
    await Promise.all(pending);
    return { scope: 'Actual KWA1 admission, original IIBIN serialization, AES-GCM KPMF envelopes, outer IIBIN fragments and authenticated receive adapter, generated codec packets only. Two admitted sessions inside this process, without sockets. Ten-peer rate is a topology calculation with 21 transmissions per origin packet across the ten-peer flood, averaged over ten peers and ten origins. Excludes video, headers, Wi-Fi airtime, loss, repair and heterogeneous paths.',
      runtimeDiscriminator: kind, discriminatorIsStandIn: false, authenticatedRoundTrips,
      runtimeAdmissionTested: true, networkDeliveryTested: false, cases: reports };
  } finally { for (const node of nodes.values()) node.close(); }
}

function jsonNumber(_key, value) {
  return typeof value === 'number' && !Number.isFinite(value) ? String(value) : value;
}

export async function runAudioAudit({ precisionBits, frames = 16, benchmarkFrames = 600, wallTimeCapMs = 900 } = {}) {
  const implementation = await loadCodecForAudit({ precisionBits }), started = performance.now();
  const fidelity = await auditFidelity(implementation, { frames });
  const loss = await auditLossRecovery(implementation);
  const resources = await auditResources(implementation, { frames: benchmarkFrames, wallTimeCapMs });
  const wire = await auditWireCost(fidelity.packetsForWire, implementation.profile);
  return { scope: 'Generated deterministic audio only; actual King audio prototype WASM. No human recording, microphone, browser, server or network. Reported engineering fidelity is not a listening test and does not establish Opus parity.',
    environment: { node: process.version, platform: process.platform, architecture: process.arch,
      cpuModel: cpus()[0]?.model, availableParallelism: availableParallelism() },
    profile: { ...implementation.profile, precisionBits: precisionBits ?? implementation.profile.precisionBits }, provenance: implementation.provenance,
    latency: { captureAccumulationMs: implementation.profile.frameSamples / implementation.profile.sampleRate * 1000,
      algorithmicLookaheadSamples: implementation.profile.algorithmicLookaheadSamples,
      excludes: 'Capture device, AudioWorklet scheduling, encoder execution, encryption, transport, jitter buffering, decoder execution and speaker latency.' },
    fidelity: fidelity.cases, loss, resources, wire, elapsedMs: performance.now() - started,
    completed: new Date().toISOString() };
}

async function main() {
  const outputArgument = process.argv.find(argument => argument.startsWith('--output='));
  const precisionArgument = process.argv.find(argument => argument.startsWith('--precision-bits='));
  const report = await runAudioAudit({ precisionBits: precisionArgument ? Number(precisionArgument.split('=')[1]) : undefined });
  const destination = outputArgument ? resolve(outputArgument.slice('--output='.length)) : resolve(root, 'test-results/king-audio-prototype-audit.json');
  await mkdir(dirname(destination), { recursive: true });
  await writeFile(destination, `${JSON.stringify(report, jsonNumber, 2)}\n`);
  const tones = report.fidelity.filter(item => item.type === 'tone');
  console.log(JSON.stringify({ report: destination, cases: report.fidelity.length, minimumToneSnrDb: Math.min(...tones.map(item => item.snrDb)),
    bitrateBps: summary(report.fidelity.map(item => item.codecBitrateBps)),
    nativeOnlyCpuPercentAtRealTime: report.resources.cases.map(item => ({ participants: item.participants, percentOfOneCore: item.cpuPercentOfOneCoreAtRealTime })),
    lossRecoveryIndependent: report.loss.allDeliveredFramesIndependentOfLossHistory }, jsonNumber));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
