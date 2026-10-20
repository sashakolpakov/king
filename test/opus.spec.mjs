import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { chromium } from '@playwright/test';

test('sandboxed Chrome compresses 30 seconds of synthetic audio and bounds jitter queues', { timeout: 85_000 }, async t => {
  const server = createServer(async (request, response) => {
    if (request.url === '/src/codecs/opus.js') {
      try { response.setHeader('Content-Type', 'text/javascript'); response.end(await readFile(new URL('../src/codecs/opus.js', import.meta.url))); }
      catch { response.writeHead(404); response.end(); }
    } else response.end('<!doctype html><title>KingRT codec experiment</title>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch({ ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}),
    headless: true, chromiumSandbox: true, args: ['--enable-automation'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(`http://localhost:${server.address().port}`);
  const session = await browser.newBrowserCDPSession();
  const command = await session.send('Browser.getBrowserCommandLine');
  assert.ok(!command.arguments.includes('--no-sandbox'), 'Chrome sandbox must stay enabled');
  const profiles = await page.evaluate(async () => {
    const module = await import('/src/codecs/opus.js');
    const capabilities = await module.probeAudioCodecs();
    const results = [];
    for (const sampleRate of [16000, 48000]) {
      const encoded = [], decoded = [], withHeader = [], errors = [];
      let header;
      const decoder = new AudioDecoder({ output: data => { decoded.push({ timestamp: data.timestamp, sampleRate: data.sampleRate, frames: data.numberOfFrames, channels: data.numberOfChannels }); data.close(); }, error: error => errors.push(error.message) });
      decoder.configure({ codec: 'opus', sampleRate, numberOfChannels: 1 });
      const trimmed = new AudioDecoder({ output: data => { withHeader.push({ timestamp: data.timestamp, sampleRate: data.sampleRate, frames: data.numberOfFrames }); data.close(); }, error: error => errors.push(error.message) });
      const encoder = new AudioEncoder({ output: (chunk, metadata) => {
        if (metadata.decoderConfig) {
          header = metadata.decoderConfig.description ? new Uint8Array(metadata.decoderConfig.description) : null;
          trimmed.configure(metadata.decoderConfig);
        }
        encoded.push({ timestamp: chunk.timestamp, duration: chunk.duration, bytes: chunk.byteLength });
        decoder.decode(chunk); trimmed.decode(chunk);
      }, error: error => errors.push(error.message) });
      encoder.configure(module.opusEncoderConfig(sampleRate));
      for (let index = 0; index < 4; index++) {
        const samples = new Float32Array(sampleRate * .04);
        for (let frame = 0; frame < samples.length; frame++) samples[frame] = .2 * Math.sin(2 * Math.PI * 440 * (index * samples.length + frame) / sampleRate);
        const audio = new AudioData({ format: 'f32-planar', sampleRate, numberOfChannels: 1, numberOfFrames: samples.length, timestamp: index * 40000, data: samples });
        encoder.encode(audio); audio.close();
      }
      await encoder.flush(); await decoder.flush(); await trimmed.flush();
      encoder.close(); decoder.close(); trimmed.close();
      const preSkipHeaderSamples = header?.length >= 12 ? new DataView(header.buffer, header.byteOffset, header.byteLength).getUint16(10, true) : null;
      results.push({ sampleRate, encoded, decoded, withHeader, descriptionBytes: header?.length ?? 0,
        preSkipHeaderSamples, observedPreSkipMs: (decoded.reduce((sum, value) => sum + value.frames, 0) - withHeader.reduce((sum, value) => sum + value.frames, 0)) / sampleRate * 1000,
        rawFrames: decoded.reduce((sum, value) => sum + value.frames, 0),
        withHeaderFrames: withHeader.reduce((sum, value) => sum + value.frames, 0), errors });
    }
    const selection = module.selectAudioCodec(capabilities, [capabilities]);
    const legacy = module.selectAudioCodec(capabilities, [capabilities, {}]);
    const unavailable = await module.probeAudioCodecs({});
    const packets = [], fallbackEvents = [], pcmDecoded = [];
    const fallback = new module.AudioPacketEncoder(selection, { scope: {}, onPacket: packet => packets.push(packet), onFallback: event => fallbackEvents.push(event.reason) });
    fallback.encode(new Int16Array(640).fill(1234), 1000); fallback.close();
    const pcm = new module.AudioPacketDecoder({ scope: {}, onAudio: audio => pcmDecoded.push({ rate: audio.sampleRate, frames: audio.samples.length, first: audio.samples[0] }) });
    pcm.decode(packets[0]); pcm.close();
    return { capabilities, selection, legacy, unavailable, profiles: results,
      fallback: { events: fallbackEvents, codec: packets[0]?.codec, bytes: packets[0]?.payload.byteLength, pcmDecoded } };
  });
  const before = await session.send('SystemInfo.getProcessInfo');
  const started = performance.now();
  const measured = await page.evaluate(async () => {
    const { AudioPacketEncoder, AudioPacketDecoder, AudioReorderBuffer, selectAudioCodec, probeAudioCodecs } = await import('/src/codecs/opus.js');
    const capabilities = await probeAudioCodecs();
    const percentile = (values, p) => values.length ? [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))] : null;
    const summarize = values => ({ count: values.length, min: Math.min(...values), p50: percentile(values, .5), p95: percentile(values, .95), max: Math.max(...values) });
    const errors = [], streams = [], scheduled = new Set();
    const baseUs = 1000000, durationSeconds = 30, count = durationSeconds * 25;
    let random = 0x71ab35;
    const synthesize = index => {
      const pcm = new Int16Array(640);
      for (let sample = 0; sample < pcm.length; sample++) {
        const t = (index * 640 + sample) / 16000;
        random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
        const noise = random / 0x100000000 * 2 - 1;
        const envelope = .55 + .4 * Math.sin(2 * Math.PI * 3.1 * t);
        const voiced = Math.sin(2 * Math.PI * .73 * t) > -.2;
        const signal = voiced ? envelope * (.2 * Math.sin(2 * Math.PI * 131 * t) + .08 * Math.sin(2 * Math.PI * 397 * t) + .035 * Math.sin(2 * Math.PI * 1103 * t)) : noise * .07;
        pcm[sample] = Math.round(Math.max(-1, Math.min(1, signal + .04 * Math.sin(2 * Math.PI * 440 * t))) * 32767);
      }
      return pcm;
    };
    for (const bitrate of [24000, 32000]) {
      const state = { bitrate, submitted: new Map(), sizes: [], encodeMs: [], decodeMs: [], jitterMs: [],
        actualRates: new Set(), actualFrames: new Set(), decodedSamples: 0, energy: 0,
        fanout: bitrate === 24000 ? 9 : 1 };
      const primary = new AudioPacketDecoder({ onAudio: audio => {
        const index = Math.round((audio.timestampUs - baseUs) / 40000);
        const submitted = state.submitted.get(index);
        if (submitted !== undefined) state.decodeMs.push(performance.now() - submitted);
        state.actualRates.add(audio.sampleRate); state.actualFrames.add(audio.samples.length);
        for (const sample of audio.samples) state.energy += sample * sample;
        state.decodedSamples += audio.samples.length;
      }, onError: error => errors.push(error.message) });
      state.decoders = [primary, ...Array.from({ length: state.fanout - 1 }, () => new AudioPacketDecoder({ onAudio: () => {}, onError: error => errors.push(error.message) }))];
      const jitterDecoder = new AudioPacketDecoder({ onAudio: audio => {
        const submitted = state.submitted.get(Math.round((audio.timestampUs - baseUs) / 40000));
        if (submitted !== undefined) state.jitterMs.push(performance.now() - submitted);
      }, onError: error => errors.push(error.message) });
      state.jitterDecoder = jitterDecoder;
      state.jitter = new AudioReorderBuffer({ onPacket: packet => jitterDecoder.decode(packet), onReset: () => jitterDecoder.reset() });
      state.sender = new AudioPacketEncoder(selectAudioCodec(capabilities, [capabilities], bitrate), {
        onPacket: packet => {
          const index = Math.round((packet.timestampUs - baseUs) / 40000), submitted = state.submitted.get(index);
          if (submitted !== undefined) state.encodeMs.push(performance.now() - submitted);
          state.sizes.push(packet.payload.length);
          for (const decoder of state.decoders) decoder.decode(packet);
          if (index % 113 === 80) return;
          const phase = index % 250;
          const delay = (index * 37) % 100 + (phase >= 100 && phase < 110 ? 650 : 0);
          const timer = setTimeout(() => { scheduled.delete(timer); state.jitter.push(packet); }, delay);
          scheduled.add(timer);
        }, onFallback: event => errors.push(`Unexpected fallback: ${event.reason}`),
      });
      streams.push(state);
    }
    const tick = setInterval(() => { for (const state of streams) state.jitter.tick(); }, 10);
    const started = performance.now();
    for (let index = 0; index < count; index++) {
      const target = started + index * 40;
      if (target > performance.now()) await new Promise(resolve => setTimeout(resolve, target - performance.now()));
      const pcm = synthesize(index);
      for (const state of streams) {
        state.submitted.set(index, performance.now());
        if (!state.sender.encode(pcm, baseUs + index * 40000)) errors.push('Encoder queue dropped an input frame');
      }
    }
    await Promise.all(streams.map(state => state.sender.flush()));
    await new Promise(resolve => setTimeout(resolve, 1000));
    clearInterval(tick);
    for (const timer of scheduled) clearTimeout(timer);
    await Promise.all(streams.flatMap(state => [...state.decoders, state.jitterDecoder]).map(decoder => decoder.flush()));
    const result = streams.map(state => {
      const bytes = state.sizes.reduce((sum, value) => sum + value, 0);
      const packetRate = state.sizes.length / durationSeconds;
      const bps = bytes * 8 / durationSeconds;
      const wireBpsWith48ByteEnvelope = bps + packetRate * 48 * 8;
      const item = { bitrate: state.bitrate, secondsOfInput: durationSeconds, inputBlocks: count, inputPCMBytes: count * 1280,
        encodedBytes: bytes, encodedPackets: state.sizes.length, payloadBps: bps, wireBpsWith48ByteEnvelope,
        payloadReduction: count * 1280 / bytes, packetBytes: summarize(state.sizes), encodeDelayMs: summarize(state.encodeMs),
        encodeAndDecodeDelayMs: summarize(state.decodeMs), simulatedJitterDecodeDelayMs: summarize(state.jitterMs),
        decodedSampleRates: [...state.actualRates], decodedFrameSamples: [...state.actualFrames], decodedRms: Math.sqrt(state.energy / state.decodedSamples),
        simultaneousCleanDecoders: state.fanout, decoderStats: state.decoders.map(decoder => decoder.stats),
        jitterDecoderStats: state.jitterDecoder.stats, jitter: state.jitter.stats, senderStats: state.sender.stats,
        modelOnly: { floodTransmissionsPerOrigin: 31, participants: 10, meanClientAudioEgressBps: wireBpsWith48ByteEnvelope * 31,
          pcmMeanClientAudioEgressBps: (256000 + 25 * 48 * 8) * 31 } };
      state.sender.close(); for (const decoder of [...state.decoders, state.jitterDecoder]) decoder.close();
      return item;
    });
    return { generatedSignal: 'Seeded voiced harmonics, amplitude modulation, unvoiced noise and tone; synthetic, no captured user audio',
      measuredWallSeconds: (performance.now() - started) / 1000, streams: result, errors };
  });
  const after = await session.send('SystemInfo.getProcessInfo');
  const wallSeconds = (performance.now() - started) / 1000;
  const baseline = new Map(before.processInfo.map(process => [process.id, process.cpuTime]));
  const cpuSeconds = after.processInfo.reduce((sum, process) => sum + Math.max(0, process.cpuTime - (baseline.get(process.id) || 0)), 0);
  const proof = { at: new Date().toISOString(), browser: browser.version(), sandbox: true, profiles, measured,
    cpu: { browserProcessCpuSeconds: cpuSeconds, wallSeconds, meanSingleCorePercent: cpuSeconds / wallSeconds * 100,
      scope: 'All reported processes belonging to this isolated Chrome instance, including generation, 2 encoders, 10 clean decoders and 2 jitter decoders; excludes capture, network and speaker playback.' },
    limits: 'Synthetic codec experiment on one Mac. No integration into calling wire format, no physical ten-device Wi-Fi, microphone quality or end-to-end listening proof.' };
  await mkdir('test-results', { recursive: true });
  await writeFile('test-results/opus-proof.json', JSON.stringify(proof, null, 2));
  console.log('OPUS_PROOF', JSON.stringify(proof));
  assert.equal(profiles.selection.codec, 'opus'); assert.equal(profiles.selection.sampleRate, 16000);
  assert.equal(profiles.legacy.codec, 'pcm-s16le'); assert.equal(profiles.fallback.codec, 'pcm-s16le');
  assert.equal(profiles.fallback.bytes, 1280); assert.equal(profiles.fallback.pcmDecoded[0].frames, 640);
  assert.deepEqual(measured.errors, []);
  for (const profile of profiles.profiles) {
    assert.deepEqual(profile.errors, []); assert.ok(profile.decoded.every(frame => frame.sampleRate === profile.sampleRate && frame.channels === 1));
  }
  for (const stream of measured.streams) {
    assert.ok(stream.payloadBps < stream.bitrate * 1.1); assert.ok(stream.payloadReduction > 7);
    assert.deepEqual(stream.decodedSampleRates, [16000]); assert.deepEqual(stream.decodedFrameSamples, [640]);
    assert.ok(stream.decodedRms > .01); assert.ok(stream.encodeAndDecodeDelayMs.p95 < 150);
    assert.ok(stream.simulatedJitterDecodeDelayMs.p95 < 350);
    assert.ok(stream.jitter.maxQueued <= 12); assert.ok(stream.jitter.gaps > 0 && stream.jitter.late > 0);
    assert.ok(stream.jitterDecoderStats.frames > 650); assert.equal(stream.senderStats.dropped, 0);
    assert.ok(stream.decoderStats.every(decoder => decoder.frames >= 750 && decoder.errors === 0));
  }
});
