import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { chromium } from '@playwright/test';
import { createCoordinator } from '../server/coordinator.mjs';

test('real gossip negotiates Opus, renders tone, and falls back for legacy listeners and decoder failures', { timeout: 120000 }, async t => {
  const head = createCoordinator({ port: 0, host: '127.0.0.1', maxPeers: 4 });
  await head.start(); t.after(() => head.stop());
  const browser = await chromium.launch({ channel: 'chrome', headless: true, chromiumSandbox: true,
    args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio'] });
  t.after(() => browser.close());
  const url = `http://localhost:${head.address().port}/?room=audio-codecs`, pages = [], pageErrors = [];
  for (let index = 0; index < 3; index++) {
    const context = await browser.newContext(); t.after(() => context.close());
    await context.addInitScript(({ legacy }) => {
      if (legacy) {
        Object.defineProperty(window, 'AudioEncoder', { configurable: true, value: undefined });
        Object.defineProperty(window, 'AudioDecoder', { configurable: true, value: undefined });
        return;
      }
      const NativeDecoder = window.AudioDecoder;
      window.AudioDecoder = class extends NativeDecoder {
        configure(config) {
          if (window.__failOpusDecode) throw new DOMException('Controlled decoder configuration failure', 'NotSupportedError');
          return super.configure(config);
        }
      };
    }, { legacy: index === 2 });
    const page = await context.newPage(); pages.push(page);
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.goto(url);
  }
  const [first, second, legacy] = pages;
  const join = async (page, index, legacyPresence = false) => page.evaluate(async ({ index, legacyPresence }) => {
    const { MeshClient } = await import('/src/mesh.js');
    const { KIND, parsePacket } = await import('/src/packet.js');
    const canvas = document.createElement('canvas'); canvas.width = 320; canvas.height = 180;
    const drawing = canvas.getContext('2d'); let frameNumber = 0;
    const draw = () => { drawing.fillStyle = `hsl(${frameNumber++ % 360} 40% 45%)`; drawing.fillRect(0, 0, 320, 180); };
    draw(); const timer = setInterval(draw, 1000 / 12);
    const source = new AudioContext(); await source.resume();
    const oscillator = source.createOscillator(), gain = source.createGain(), destination = source.createMediaStreamDestination();
    oscillator.frequency.value = [523.25, 659.25, 783.99][index]; gain.gain.value = .06;
    oscillator.connect(gain).connect(destination); oscillator.start();
    const stream = new MediaStream([...canvas.captureStream(12).getVideoTracks(), ...destination.stream.getAudioTracks()]);
    const mesh = new MeshClient(), sent = [], wire = [], rendered = new Map();
    mesh.addEventListener('frame', ({ detail: { peerId, frame } }) => {
      try { drawing.drawImage(frame, 0, 0, 32, 18); mesh.markRendered(peerId); rendered.set(peerId, (rendered.get(peerId) || 0) + 1); }
      finally { frame.close(); }
    });
    const publish = mesh.publish.bind(mesh);
    mesh.publish = frame => {
      if (frame.kind === KIND.OPUS || frame.kind === KIND.AUDIO) {
        sent.push({ kind: frame.kind, size: frame.payload.byteLength }); if (sent.length > 100) sent.shift();
      }
      if (legacyPresence && frame.kind === KIND.PRESENCE) {
        const presence = JSON.parse(new TextDecoder().decode(frame.payload)); delete presence.audio;
        frame = { ...frame, payload: new TextEncoder().encode(JSON.stringify(presence)) };
      }
      return publish(frame);
    };
    const receive = mesh.receivePacket.bind(mesh);
    mesh.receivePacket = (from, buffer) => {
      const packet = parsePacket(buffer);
      if (packet && (packet.kind === KIND.OPUS || packet.kind === KIND.AUDIO)) {
        wire.push({ origin: packet.origin, kind: packet.kind, sequence: packet.sequence, bytes: packet.total }); if (wire.length > 200) wire.shift();
      }
      return receive(from, buffer);
    };
    window.__audioTest = { mesh, sent, wire, rendered, async stop() {
      clearInterval(timer); await mesh.leave(); stream.getTracks().forEach(track => track.stop()); oscillator.stop(); await source.close();
    } };
    await mesh.join({ url: location.href, room: 'audio-codecs', name: `Codec ${index}`, stream });
    return mesh.id;
  }, { index, legacyPresence });
  const codec = (page, desired) => page.waitForFunction(desired => window.__audioTest.mesh.media.stats.audioCodec === desired &&
    window.__audioTest.mesh.media.stats.completedAudio > 10, desired, { timeout: 15000 });
  const rms = page => page.evaluate(() => {
    const runtime = window.__audioTest.mesh.media, peer = [...runtime.audioPeers.values()][0];
    if (!window.__audioProbe) {
      const analyser = runtime.audioContext.createAnalyser(), zero = runtime.audioContext.createGain();
      analyser.fftSize = 2048; zero.gain.value = 0; peer.gain.connect(analyser); analyser.connect(zero).connect(runtime.audioContext.destination);
      window.__audioProbe = { analyser, zero };
    }
    const data = new Float32Array(2048); window.__audioProbe.analyser.getFloatTimeDomainData(data);
    return Math.sqrt(data.reduce((sum, value) => sum + value * value, 0) / data.length);
  });
  try {
    await join(first, 0); await join(second, 1);
    await Promise.all([codec(first, 'opus'), codec(second, 'opus')]);
    await first.waitForFunction(() => [...window.__audioTest.mesh.media.audioPeers.values()].every(peer => peer.completed > 10 && peer.kind === 5 && peer.level > .005));
    await rms(first); await first.waitForTimeout(100);
    const opusRms = await rms(first); assert.ok(opusRms > .005, `Actual Opus speaker gain RMS ${opusRms}`);
    const opus = await first.evaluate(() => ({ diagnostics: window.__audioTest.mesh.diagnostics(), sent: window.__audioTest.sent.slice(), wire: window.__audioTest.wire.slice() }));
    assert.ok(opus.sent.some(packet => packet.kind === 5 && packet.size === 120));
    assert.ok(opus.wire.some(packet => packet.kind === 5 && packet.bytes === 120));

    // Drop one actual encoded gossip packet after its shared sequence was
    // assigned. The running audio graph must complete one distinct PLC buffer
    // while later real packets continue to satisfy the real-delivery counters.
    const beforePLC = await first.evaluate(() => ({ real: window.__audioTest.mesh.media.stats.completedAudio,
      concealed: window.__audioTest.mesh.media.stats.completedConcealedAudio }));
    await second.evaluate(() => {
      const mesh = window.__audioTest.mesh, send = mesh.sendPacket.bind(mesh);
      let drop = true;
      mesh.sendPacket = (buffer, except, forwarding) => {
        if (drop && !forwarding && new Uint8Array(buffer)[3] === 5) { drop = false; return; }
        return send(buffer, except, forwarding);
      };
    });
    await first.waitForFunction(before => window.__audioTest.mesh.media.stats.completedConcealedAudio > before.concealed &&
      window.__audioTest.mesh.media.stats.completedAudio > before.real + 3, beforePLC, { timeout: 5000, polling: 20 });
    const plc = await first.evaluate(() => ({ real: window.__audioTest.mesh.media.stats.completedAudio,
      concealed: window.__audioTest.mesh.media.stats.completedConcealedAudio,
      received: [...window.__audioTest.mesh.media.audioPeers.values()][0].received }));
    assert.equal(plc.concealed - beforePLC.concealed, 1);
    assert.ok(plc.real <= plc.received, 'concealed audio never increases real packet completion');

    await first.evaluate(() => window.__audioTest.mesh.setMicrophone(false));
    await second.waitForFunction(() => [...window.__audioTest.mesh.peers.values()][0]?.microphone === false);
    const muteCount = await first.evaluate(() => window.__audioTest.mesh.media.stats.audioPackets);
    await first.waitForTimeout(400);
    assert.equal(await first.evaluate(() => window.__audioTest.mesh.media.stats.audioPackets), muteCount);
    await first.evaluate(() => window.__audioTest.mesh.setMicrophone(true));
    const beforeResume = await second.evaluate(() => window.__audioTest.mesh.media.stats.completedAudio);
    await second.waitForFunction(before => window.__audioTest.mesh.media.stats.completedAudio > before + 5, beforeResume);

    // A real legacy-shaped presence omits capability data. Every modern sender
    // must switch to PCM even though the legacy test page can decode Opus.
    await join(legacy, 2, true);
    await Promise.all([codec(first, 'pcm-s16le'), codec(second, 'pcm-s16le'), codec(legacy, 'pcm-s16le')]);
    await legacy.waitForFunction(() => window.__audioTest.mesh.media.stats.completedAudio > 10 && window.__audioTest.rendered.size === 2);
    await legacy.evaluate(() => window.__audioTest.stop());
    await first.waitForFunction(() => window.__audioTest.mesh.peers.size === 1);
    await Promise.all([codec(first, 'opus'), codec(second, 'opus')]);

    // isConfigSupported may succeed while a later native configure fails.
    // The failing listener must advertise that failure and get audible PCM.
    const completedBeforeFailure = await first.evaluate(() => {
      window.__failOpusDecode = true;
      const runtime = window.__audioTest.mesh.media;
      for (const peer of runtime.audioPeers.values()) peer.audioDecoder?.reset();
      return runtime.stats.completedAudio;
    });
    await first.waitForFunction(() => window.__audioTest.mesh.media.capabilities.audio.opus.decode.length === 0, null, { timeout: 15000 });
    await codec(second, 'pcm-s16le');
    await first.waitForFunction(before => window.__audioTest.mesh.media.stats.completedAudio > before + 10 &&
      [...window.__audioTest.mesh.media.audioPeers.values()].every(peer => peer.kind === 1), completedBeforeFailure);
    await first.waitForTimeout(100);
    const fallbackRms = await rms(first); assert.ok(fallbackRms > .005, `Recovered PCM speaker gain RMS ${fallbackRms}`);
    assert.deepEqual(pageErrors, []);
    const report = { completed: new Date().toISOString(), browser: await browser.version(), scope: 'One Mac, installed sandboxed Chrome, three isolated contexts, synthetic canvas and audible generated tones; no physical microphone recording',
      opusPayloadBytes: 120, pcmPayloadBytes: 1280, opusRms, fallbackRms, muteStopsCapture: true,
      boundedConcealment: { completed: plc.concealed - beforePLC.concealed, realCompletionsExcludePLC: true },
      legacyMemberForcesPCM: true, leaveRestoresOpus: true, nativeDecoderFailureFallsBack: true,
      opus: opus.diagnostics, final: await Promise.all([first, second].map(page => page.evaluate(() => window.__audioTest.mesh.diagnostics()))) };
    mkdirSync('test-results', { recursive: true }); writeFileSync('test-results/audio-codec-proof.json', JSON.stringify(report, null, 2));
  } finally {
    await Promise.allSettled(pages.map(page => page.evaluate(() => window.__audioTest?.stop())));
  }
});
