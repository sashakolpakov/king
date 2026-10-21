import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { chromium } from '@playwright/test';

test('fixed native Opus preserves quiet and high-band generated audio with bounded lifetimes', { timeout: 45000 }, async t => {
  // This fixture exercises the actual codec adapter without cameras, microphones,
  // the app head, canvas capture, peer forwarding or physical audio output.
  const server = createServer(async (request, response) => {
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'");
    const path = new URL(request.url, 'http://localhost').pathname;
    if (path === '/') { response.setHeader('Content-Type', 'text/html'); response.end('<!doctype html><title>Generated Opus quality proof</title>'); return; }
    if (path !== '/src/codecs/opus.js') { response.writeHead(404); response.end(); return; }
    try {
      response.setHeader('Content-Type', 'text/javascript');
      response.end(await readFile(new URL('../src/codecs/opus.js', import.meta.url)));
    } catch { response.writeHead(500); response.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const browser = await chromium.launch({ ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}),
    headless: true, chromiumSandbox: true, args: ['--enable-automation', '--mute-audio'] });
  t.after(() => browser.close());
  const cdp = await browser.newBrowserCDPSession();
  const { arguments: browserArgs } = await cdp.send('Browser.getBrowserCommandLine');
  assert.ok(!browserArgs.includes('--no-sandbox'), 'the browser sandbox must stay enabled');
  await cdp.detach();
  const page = await browser.newPage(), pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto(`http://localhost:${server.address().port}/`);
  const proof = await page.evaluate(async () => {
    const rate = 48000, samplesPerFrame = 1920, frameUs = 40000;
    const native = { encoders: 0, decoders: 0, encodeCalls: 0, decodeCalls: 0, encoderOutputs: 0,
      decoderOutputs: 0, closedDecodedData: 0, encoderCloses: 0, decoderCloses: 0, encoderConfigs: [], decoderConfigs: [] };
    const NativeEncoder = globalThis.AudioEncoder, NativeDecoder = globalThis.AudioDecoder;
    if (!NativeEncoder || !NativeDecoder) throw Error('Native WebCodecs audio is unavailable');
    globalThis.AudioEncoder = class extends NativeEncoder {
      constructor(callbacks) { super({ ...callbacks, output(chunk, metadata) { native.encoderOutputs++; callbacks.output(chunk, metadata); } }); native.encoders++; }
      configure(config) { native.encoderConfigs.push({ ...config }); return super.configure(config); }
      encode(data) { native.encodeCalls++; return super.encode(data); }
      close() { native.encoderCloses++; return super.close(); }
    };
    globalThis.AudioDecoder = class extends NativeDecoder {
      constructor(callbacks) {
        super({ ...callbacks, output(audio) {
          native.decoderOutputs++;
          try { callbacks.output(audio); }
          finally { if (audio.format === null) native.closedDecodedData++; }
        } });
        native.decoders++;
      }
      configure(config) {
        native.decoderConfigs.push({ codec: config.codec, sampleRate: config.sampleRate, numberOfChannels: config.numberOfChannels,
          descriptionBytes: config.description?.byteLength || 0 });
        return super.configure(config);
      }
      decode(chunk) { native.decodeCalls++; return super.decode(chunk); }
      close() { native.decoderCloses++; return super.close(); }
    };
    const { createOpusAudioEncoder, OpusAudioDecoder } = await import('/src/codecs/opus.js');
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const waitFor = async (predicate, label, timeout = 2500) => {
      const until = performance.now() + timeout;
      while (!predicate()) {
        if (performance.now() > until) throw Error(`Timed out waiting for ${label}`);
        await wait(2);
      }
    };
    const percentile = (values, fraction) => [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * fraction) - 1)] ?? null;
    const tone = (frequency, amplitude, frame) => Float32Array.from({ length: samplesPerFrame }, (_, index) =>
      amplitude * Math.sin(2 * Math.PI * frequency * (frame * samplesPerFrame + index) / rate));
    const component = (samples, frequency) => {
      let sin = 0, cos = 0;
      for (let index = 0; index < samples.length; index++) {
        const phase = 2 * Math.PI * frequency * index / rate;
        sin += samples[index] * Math.sin(phase); cos += samples[index] * Math.cos(phase);
      }
      return 2 * Math.hypot(sin, cos) / samples.length;
    };
    const errors = [], phases = [], retained = [];
    const fail = error => errors.push(`${error.name || 'Error'}: ${error.message || error}`);
    async function stream({ label, frequency = 500, amplitude = .02, frames = 30, paced = false, discontinuities = false }) {
      const packets = [], decoded = [], inputTimestamps = [], inputAt = new Map(), latency = [], decodedAt = [];
      let accepted = 0, rejected = 0, sequence = 0, shapeValid = true;
      const decoder = new OpusAudioDecoder({ onError: fail, onAudio(audio) {
        shapeValid &&= audio.samples instanceof Float32Array && audio.samples.length === samplesPerFrame && audio.sampleRate === rate;
        decoded.push({ timestampUs: audio.timestampUs, sequence: audio.sequence, samples: audio.samples });
        const at = performance.now(); decodedAt.push(at);
        if (inputAt.has(audio.timestampUs)) latency.push(at - inputAt.get(audio.timestampUs));
      } });
      const encoder = await createOpusAudioEncoder({ onError: fail, onPacket(packet) {
        packets.push({ timestampUs: packet.timestampUs, bytes: packet.payload.byteLength,
          durationUs: packet.durationUs, sampleRate: packet.sampleRate, revision: packet.revision });
        if (retained.length < 6) retained.push({ ...packet, payload: packet.payload.slice(), sequence });
        decoder.decode({ ...packet, sequence: sequence++ });
      } });
      const started = performance.now();
      try {
        for (let frame = 0; frame < frames; frame++) {
          if (paced) await wait(Math.max(0, started + frame * 40 - performance.now()));
          const timestampUs = 1000000 + frame * frameUs + (discontinuities && frame >= 10 ? 120000 : 0) + (discontinuities && frame >= 20 ? 500000 : 0);
          inputTimestamps.push(timestampUs); inputAt.set(timestampUs, performance.now());
          if (encoder.encode(tone(frequency, amplitude, frame), timestampUs, { revision: 17 })) accepted++; else rejected++;
          // Yield for native codec callbacks without filling its bounded input queue.
          if (!paced) await wait(4);
        }
        await waitFor(() => errors.length || decoded.length >= accepted, `${label} output`);
        if (errors.length) throw Error(errors.join('; '));
        const steady = decoded.slice(8), joined = new Float32Array(steady.length * samplesPerFrame);
        steady.forEach((audio, index) => joined.set(audio.samples, index * samplesPerFrame));
        let energy = 0;
        for (const sample of joined) energy += sample * sample;
        const fundamental = component(joined, frequency);
        let harmonicEnergy = 0;
        for (let harmonic = 2; harmonic <= 6 && frequency * harmonic < rate / 2; harmonic++) harmonicEnergy += component(joined, frequency * harmonic) ** 2;
        const result = { label, frequency, amplitude, accepted, rejected, shapeValid, packetCount: packets.length, decodedFrames: decoded.length,
          inputTimestamps, packetTimestamps: packets.map(packet => packet.timestampUs), decodedTimestamps: decoded.map(audio => audio.timestampUs),
          revisionsPreserved: packets.every(packet => packet.revision === 17), fixedPacketShape: packets.every(packet => packet.durationUs === frameUs && packet.sampleRate === rate),
          minimumPacketBytes: Math.min(...packets.map(packet => packet.bytes)), maximumPacketBytes: Math.max(...packets.map(packet => packet.bytes)),
          payloadBytes: packets.reduce((sum, packet) => sum + packet.bytes, 0),
          payloadBitsPerSecond: packets.reduce((sum, packet) => sum + packet.bytes, 0) * 8 / (accepted * .04),
          rms: Math.sqrt(energy / joined.length), expectedRms: amplitude / Math.sqrt(2), fundamental,
          harmonicDistortion: Math.sqrt(harmonicEnergy) / fundamental, component10k: component(joined, 10000), component6k: component(joined, 6000),
          latencyMs: { median: percentile(latency, .5), p95: percentile(latency, .95), maximum: Math.max(...latency) },
          encoderStats: { ...encoder.stats }, decoderStats: { ...decoder.stats }, backend: encoder.backend };
        if (paced) {
          // Ignore the one-second startup, then count actual callbacks in a
          // five-second wall-clock window; no synthetic completion counters.
          const measurementStart = started + 1000, measurementEnd = started + 6000;
          result.steady = { intervalMs: measurementEnd - measurementStart,
            decodedBlocks: decodedAt.filter(at => at >= measurementStart && at < measurementEnd).length };
          result.steady.realDecodedBlocksPerSecond = result.steady.decodedBlocks / 5;
        }
        phases.push(result);
      } finally { encoder.close(); decoder.close(); }
    }
    try {
      for (const amplitude of [.005, .01, .02]) await stream({ label: `quiet-500Hz-${amplitude}`, amplitude });
      await stream({ label: 'high-band-10kHz', frequency: 10000, amplitude: .05 });
      await stream({ label: 'discontinuous-capture-clock', discontinuities: true });
      await stream({ label: 'real-time-steady', frames: 160, paced: true });

      const gapOutputs = [], gapDecoder = new OpusAudioDecoder({ onError: fail, onAudio: audio => gapOutputs.push({ sequence: audio.sequence, timestampUs: audio.timestampUs }) });
      const gapInput = [retained[0], retained[1], retained[3], retained[4]];
      try {
        for (let index = 0; index < gapInput.length; index++) {
          const packet = gapInput[index];
          gapDecoder.decode({ ...packet, timestampUs: 10000000 + packet.sequence * frameUs });
          await wait(5);
        }
        await waitFor(() => errors.length || gapOutputs.length === gapInput.length, 'decoder gap metadata');
      } finally { gapDecoder.close(); }

      let emitted = 0, staleDecoded = 0;
      const saturated = await createOpusAudioEncoder({ onPacket: () => emitted++, onError: fail });
      let saturationAccepted = 0;
      for (let index = 0; index < 64; index++) if (saturated.encode(tone(500, .01, index), index * frameUs)) saturationAccepted++;
      const pendingBeforeClose = saturated.stats.pending, saturationStats = { ...saturated.stats };
      saturated.close(); saturated.close();
      const emittedAtClose = emitted;
      const retiredDecoder = new OpusAudioDecoder({ onError: fail, onAudio: () => staleDecoded++ });
      for (const packet of retained) retiredDecoder.decode(packet);
      retiredDecoder.reset(); retiredDecoder.close(); retiredDecoder.close();
      await wait(120);
      const closedRejectsInput = saturated.encode(tone(500, .01, 0), 20000000) === false && retiredDecoder.decode(retained[0]) === false;
      return { scope: 'One sandboxed Chromium page, generated Float32 signals, actual native WebCodecs via the production Opus adapter; codec quality/timing only, no microphone, speaker, RTC mesh or multi-device claim',
        rate, samplesPerFrame, bitrate: 32000, frameUs, phases, native, errors, gapInput: gapInput.map(packet => ({ sequence: packet.sequence, timestampUs: 10000000 + packet.sequence * frameUs })), gapOutputs,
        lifecycle: { saturationAccepted, pendingBeforeClose, saturationStats, pendingAfterClose: saturated.stats.pending,
          emittedAfterClose: emitted - emittedAtClose, staleDecoded, decoderPendingAfterClose: retiredDecoder.stats.pending, closedRejectsInput } };
    } finally { globalThis.AudioEncoder = NativeEncoder; globalThis.AudioDecoder = NativeDecoder; }
  });
  await mkdir(new URL('../test-results/', import.meta.url), { recursive: true });
  const output = { ...proof, pageErrors, browser: browser.version(), sandbox: true, completed: new Date().toISOString(), passed: false };
  const proofPath = new URL('../test-results/king-opus-proof.json', import.meta.url);
  try {
    assert.deepEqual(proof.errors, []); assert.deepEqual(pageErrors, []);
    for (const phase of proof.phases) {
      assert.equal(phase.backend, 'browser-opus-webcodecs');
      assert.equal(phase.rejected, 0, `${phase.label}: normal capture must not overflow`);
      assert.equal(phase.decodedFrames, phase.accepted); assert.equal(phase.packetCount, phase.accepted);
      assert.equal(phase.shapeValid, true); assert.equal(phase.fixedPacketShape, true); assert.equal(phase.revisionsPreserved, true);
      assert.deepEqual(phase.packetTimestamps, phase.inputTimestamps, `${phase.label}: accepted capture clock must survive encoding`);
      assert.deepEqual(phase.decodedTimestamps, phase.inputTimestamps, `${phase.label}: decoding must retain capture timestamps`);
      assert.ok(phase.payloadBitsPerSecond >= 30000 && phase.payloadBitsPerSecond <= 34000, `${phase.label}: measured payload bitrate ${phase.payloadBitsPerSecond}`);
      assert.ok(phase.encoderStats.pending <= 8 && phase.encoderStats.maxQueue <= 4);
      assert.ok(phase.decoderStats.pending <= 12 && phase.decoderStats.maxQueue <= 8);
      assert.ok(phase.latencyMs.p95 < 100, `${phase.label}: codec-only p95 latency ${phase.latencyMs.p95}ms`);
    }
    for (const phase of proof.phases.filter(phase => phase.label.startsWith('quiet-'))) {
      const ratio = phase.rms / phase.expectedRms;
      assert.ok(ratio > .6 && ratio < 1.4, `${phase.label}: RMS ratio ${ratio}`);
      assert.ok(phase.harmonicDistortion < .12, `${phase.label}: measured harmonic distortion ${phase.harmonicDistortion}`);
    }
    const high = proof.phases.find(phase => phase.label === 'high-band-10kHz');
    assert.ok(high.component10k > high.amplitude * .2, `10kHz component attenuated to ${high.component10k}`);
    assert.ok(high.component6k < high.component10k * .1, `spurious 6kHz alias ${high.component6k}`);
    const steady = proof.phases.find(phase => phase.steady).steady;
    assert.ok(steady.realDecodedBlocksPerSecond >= 24 && steady.realDecodedBlocksPerSecond <= 26);
    assert.deepEqual(proof.gapOutputs, proof.gapInput);
    assert.ok(proof.native.encoders > 0 && proof.native.decoders > 0 && proof.native.encodeCalls > 0 && proof.native.decodeCalls > 0);
    assert.equal(proof.native.decoderOutputs, proof.native.closedDecodedData, 'every native decoded AudioData must close');
    assert.ok(proof.native.encoderConfigs.every(config => config.codec === 'opus' && config.sampleRate === 48000 && config.numberOfChannels === 1 && config.bitrate === 32000));
    assert.ok(proof.native.decoderConfigs.every(config => config.codec === 'opus' && config.sampleRate === 48000 && config.numberOfChannels === 1));
    assert.ok(proof.lifecycle.saturationAccepted <= 8 && proof.lifecycle.pendingBeforeClose <= 8);
    assert.equal(proof.lifecycle.pendingAfterClose, 0); assert.equal(proof.lifecycle.decoderPendingAfterClose, 0);
    assert.equal(proof.lifecycle.emittedAfterClose, 0); assert.equal(proof.lifecycle.staleDecoded, 0); assert.equal(proof.lifecycle.closedRejectsInput, true);
    output.passed = true;
  } catch (error) { output.failure = error.message; throw error; }
  finally { await writeFile(proofPath, `${JSON.stringify(output, null, 2)}\n`); }
  console.log('KING_OPUS_PROOF', JSON.stringify({ phases: proof.phases.map(({ label, rms, harmonicDistortion, component10k, component6k, payloadBitsPerSecond, latencyMs, steady }) =>
    ({ label, rms, harmonicDistortion, component10k, component6k, payloadBitsPerSecond, latencyMs, steady })), lifecycle: proof.lifecycle }));
});
