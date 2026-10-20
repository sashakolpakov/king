import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, mkdirSync, writeFileSync, readFileSync, mkdtempSync, cpSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { chromium } from '@playwright/test';
import { createCoordinator } from '../server/coordinator.mjs';

function executable() {
  if (process.env.KINGRT_CHROMIUM) return process.env.KINGRT_CHROMIUM;
  if (existsSync(chromium.executablePath())) return chromium.executablePath();
  const cache = join(homedir(), 'Library/Caches/ms-playwright');
  if (existsSync(cache)) for (const name of readdirSync(cache).filter(value => /^chromium-/.test(value)).reverse()) {
    const path = join(cache, name, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
    if (existsSync(path)) return path;
  }
  return undefined;
}

test('mixed browser capabilities, mute controls, resumed sound, and rejected joins keep working', { timeout: 120_000 }, async t => {
  // Serve an isolated copy: Chromium's AudioWorklet loader bypasses Playwright
  // routing, and testing recovery must throw on the actual audio render thread.
  const staticRoot = mkdtempSync(join(tmpdir(), 'kingrt-compat-'));
  for (const name of ['src', 'shared', 'public']) cpSync(new URL(`../${name}`, import.meta.url), join(staticRoot, name), { recursive: true });
  const failingCapture = readFileSync(new URL('../src/audio-worklet.js', import.meta.url), 'utf8')
    .replace('this.enabled = Boolean(data.enabled);', 'if (data.failForTest) { this.failForTest = true; return; }\n      this.enabled = Boolean(data.enabled);')
    .replace('process(inputs, outputs) {', "process(inputs, outputs) {\n    if (this.failForTest) throw new Error('KingRT test: intentional capture processor failure');");
  writeFileSync(join(staticRoot, 'src/audio-worklet.js'), failingCapture);
  t.after(() => rmSync(staticRoot, { recursive: true, force: true }));
  const head = createCoordinator({ port: 0, host: '127.0.0.1', maxPeers: 2, repairCooldownMs: 300, staticRoot });
  await head.start(); t.after(() => head.stop());
  const browser = await chromium.launch({ executablePath: executable(), headless: true, chromiumSandbox: true, args: [
    '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
  ] });
  t.after(() => browser.close());
  const url = `http://localhost:${head.address().port}/?room=compatibility`;
  const pages = [], errors = [];
  for (let index = 0; index < 3; index++) {
    const context = await browser.newContext({ permissions: ['microphone', 'camera'], viewport: { width: 1280, height: 900 } });
    t.after(() => context.close());
    await context.addInitScript(({ fallback }) => {
      window.__compatAudioContexts = [];
      const NativeAudioContext = window.AudioContext;
      window.AudioContext = class extends NativeAudioContext {
        constructor(...args) { super(...args); window.__compatAudioContexts.push(this); }
      };
      if (fallback) {
        Object.defineProperty(window, 'VideoEncoder', { configurable: true, value: undefined });
        Object.defineProperty(window, 'VideoDecoder', { configurable: true, value: undefined });
      }
    }, { fallback: index === 1 });
    const page = await context.newPage(); pages.push(page);
    page.on('pageerror', error => { if (error.message !== 'KingRT test: intentional capture processor failure') errors.push(`Browser ${index + 1}: ${error.message}`); });
    await page.goto(url);
    await page.locator('#name').fill(`Browser ${index + 1}`);
  }
  const [first, fallback, third] = pages;
  const joinRoom = async page => {
    await page.locator('#join').click();
    await page.waitForFunction(() => window.__kingrt.joined, null, { timeout: 15_000 });
  };
  const delivery = async page => page.waitForFunction(() => {
    const mesh = window.__kingrt.mesh;
    return mesh.peers.size === 1 && mesh.stats.videoCodec === 'jpeg' && mesh.stats.decodedVideo > 5 &&
      mesh.stats.decodedAudio > 5 && mesh.stats.playedAudio > 5 && mesh.stats.audioLevel > 0 &&
      Number(document.querySelector('.tile[data-peer] canvas')?.dataset.frames) > 5;
  }, null, { timeout: 25_000 });
  try {
    await joinRoom(first); await joinRoom(fallback);
    await Promise.all([delivery(first), delivery(fallback)]);
    assert.equal(await fallback.evaluate(() => window.__kingrt.mesh.media.capabilities.vp8), false);
    assert.equal(await first.evaluate(() => window.__kingrt.mesh.media.capabilities.vp8), true);
    const initial = await Promise.all([first, fallback].map(page => page.evaluate(() => ({ ...window.__kingrt.mesh.stats }))));

    // A stable tone travels through the real capture/PCM/gossip/playout path.
    // Probe the persistent speaker gain before the compressor, so silence is
    // observed in rendered audio rather than inferred from a button or counter.
    await fallback.evaluate(() => {
      const runtime = window.__kingrt.mesh.media, oscillator = runtime.audioContext.createOscillator(), gain = runtime.audioContext.createGain();
      oscillator.frequency.value = 520; gain.gain.value = 0.1;
      oscillator.connect(gain).connect(runtime.captureAnalyser); oscillator.start();
      window.__muteTestTone = { oscillator, gain };
    });
    const transportStart = await first.evaluate(() => window.__kingrt.mesh.getTransportStats());
    await first.evaluate(() => {
      const runtime = window.__kingrt.mesh.media, [peerId, peer] = [...runtime.audioPeers][0];
      const analyser = runtime.audioContext.createAnalyser(), zero = runtime.audioContext.createGain();
      analyser.fftSize = 512; zero.gain.value = 0;
      peer.gain.connect(analyser); analyser.connect(zero).connect(runtime.audioContext.destination);
      window.__peerMuteProbe = { peerId, analyser, zero, gain: peer.gain };
    });
    await first.waitForFunction(() => {
      const probe = window.__peerMuteProbe, samples = new Float32Array(512); probe.analyser.getFloatTimeDomainData(samples);
      return samples.some(value => Math.abs(value) > 0.001);
    });
    await first.locator('.peer-mute').click();
    const locallyMutedAt = await first.evaluate(() => ({ decoded: window.__kingrt.mesh.media.stats.decodedAudio,
      scheduled: window.__kingrt.mesh.media.stats.playedAudio, gain: window.__peerMuteProbe.gain.gain.value,
      muted: window.__kingrt.mesh.isPeerMuted(window.__peerMuteProbe.peerId) }));
    assert.equal(locallyMutedAt.gain, 0); assert.equal(locallyMutedAt.muted, true);
    await first.waitForFunction(before => window.__kingrt.mesh.media.stats.decodedAudio > before.decoded + 5 && window.__kingrt.mesh.media.stats.playedAudio > before.scheduled + 5, locallyMutedAt);
    const mutedRms = await first.evaluate(() => {
      const samples = new Float32Array(512); window.__peerMuteProbe.analyser.getFloatTimeDomainData(samples);
      return Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);
    });
    assert.equal(mutedRms, 0, 'new remote audio continues arriving but the rendered peer bus is silent');
    await first.locator('.peer-mute').click();
    await first.waitForFunction(() => {
      const probe = window.__peerMuteProbe, samples = new Float32Array(512); probe.analyser.getFloatTimeDomainData(samples);
      return Math.abs(probe.gain.gain.value - 0.7) < 1e-6 && !window.__kingrt.mesh.isPeerMuted(probe.peerId) && samples.some(value => Math.abs(value) > 0.001);
    });
    const transport = await first.evaluate(() => window.__kingrt.mesh.getTransportStats());
    assert.equal(transportStart.links[0].selected, true);
    assert.equal(transport.links[0].selected, true);
    assert.ok(transport.links[0].sendBitsPerSecond > 0 && transport.links[0].receiveBitsPerSecond > 0);
    assert.ok(transport.links[0].rttMs >= 0);
    await first.evaluate(() => { const probe = window.__peerMuteProbe; probe.gain.disconnect(probe.analyser); probe.analyser.disconnect(); probe.zero.disconnect(); delete window.__peerMuteProbe; });
    await fallback.evaluate(() => { window.__muteTestTone.oscillator.stop(); window.__muteTestTone.gain.disconnect(); delete window.__muteTestTone; });

    // Closing the only edge really isolates a two-person room. The head removes
    // it symmetrically, then its cooldown must retry and restore decoded media.
    const broken = await first.evaluate(() => {
      const mesh = window.__kingrt.mesh, link = [...mesh.links.values()][0];
      link.channel.close(); link.pc.close(); return { epoch: mesh.epoch, frames: mesh.stats.decodedVideo };
    });
    await first.waitForFunction(previous => window.__kingrt.mesh.epoch > previous.epoch && window.__kingrt.mesh.stats.decodedVideo > previous.frames + 5 && window.__kingrt.mesh.stats.channels === 1, broken, { timeout: 20_000 });

    await first.locator('#toggle-mic').click();
    await fallback.waitForFunction(() => [...window.__kingrt.mesh.peers.values()][0]?.microphone === false);
    assert.match(await fallback.locator('.tile[data-peer] .tile-label').textContent(), /Mic off/);
    const muted = await first.evaluate(() => window.__kingrt.mesh.media.stats.audioPackets);
    await first.waitForTimeout(700);
    assert.equal(await first.evaluate(() => window.__kingrt.mesh.media.stats.audioPackets), muted, 'muting stops outgoing microphone packets');
    assert.equal(await first.evaluate(() => window.__kingrt.stream.getAudioTracks()[0].enabled), false);
    await first.locator('#toggle-mic').click();
    await first.waitForFunction(before => window.__kingrt.mesh.media.stats.audioPackets > before + 4, muted);
    await fallback.waitForFunction(() => [...window.__kingrt.mesh.peers.values()][0]?.microphone === true);

    await first.locator('#toggle-camera').click();
    await fallback.waitForFunction(() => [...window.__kingrt.mesh.peers.values()][0]?.camera === false);
    const paused = await first.evaluate(() => window.__kingrt.mesh.media.stats.videoFrames);
    await first.waitForTimeout(700);
    assert.equal(await first.evaluate(() => window.__kingrt.mesh.media.stats.videoFrames), paused, 'camera off stops encoded video');
    assert.equal(await first.evaluate(() => window.__kingrt.stream.getVideoTracks()[0].enabled), false);
    assert.equal(await fallback.locator('.tile[data-peer] canvas').isHidden(), true);
    const remoteBefore = await fallback.evaluate(() => window.__kingrt.mesh.stats.decodedVideo);
    await first.locator('#toggle-camera').click();
    await fallback.waitForFunction(before => window.__kingrt.mesh.stats.decodedVideo > before + 4 && [...window.__kingrt.mesh.peers.values()][0]?.camera === true, remoteBefore);

    await fallback.evaluate(() => window.__kingrt.mesh.media.audioContext.suspend());
    await fallback.locator('#resume-audio').waitFor({ state: 'visible' });
    await fallback.locator('#resume-audio').click();
    await fallback.waitForFunction(() => window.__kingrt.mesh.media.audioContext.state === 'running');

    const fallbackProbe = await first.evaluate(() => {
      const runtime = window.__kingrt.mesh.media;
      const before = runtime.stats.audioPackets;
      const handler = typeof runtime.captureNode.onprocessorerror;
      const nodeType = runtime.captureNode.constructor.name;
      runtime.captureNode.port.postMessage({ failForTest: true });
      return { before, handler, nodeType, afterType: runtime.captureNode.constructor.name, recent: window.__kingrt.mesh.diagnostics().recent.slice(-6) };
    });
    console.log('Processor fallback probe:', JSON.stringify(fallbackProbe));
    await first.waitForFunction(before => !window.__kingrt.mesh.media.captureNode.port && window.__kingrt.mesh.media.stats.audioPackets > before + 8, fallbackProbe.before, { timeout: 8000 });
    assert.equal(await first.evaluate(() => window.__kingrt.mesh.diagnostics().media.captureMode), 'script');

    const rejectedAt = Date.now();
    await third.locator('#join').click();
    await third.waitForFunction(() => /already has 2 people/.test(document.getElementById('join-error').textContent), null, { timeout: 5000 });
    await third.waitForFunction(() => {
      const mesh = window.__kingrt.mesh;
      return !mesh.media && !mesh.socket && !mesh.wantConnected && !mesh.statsTimer && !mesh.presenceTimer && !mesh.joinTimeout && !mesh.reconnectTimer;
    }, null, { timeout: 5000 });
    const rejected = await third.evaluate(() => ({ joined: window.__kingrt.joined, links: window.__kingrt.mesh.links.size,
      contexts: window.__compatAudioContexts.map(context => context.state),
      tracks: window.__kingrt.stream.getTracks().map(track => ({ id: track.id, state: track.readyState })) }));
    assert.equal(rejected.joined, false); assert.equal(rejected.links, 0);
    assert.ok(rejected.contexts.length && rejected.contexts.every(state => state === 'closed'));
    assert.ok(rejected.tracks.every(track => track.state === 'live'), 'join failure preserves the reusable lobby preview');
    assert.ok(Date.now() - rejectedAt < 5000, 'a full room is rejected without waiting for the join timeout');
    assert.equal(head.rooms.get('compatibility').members.size, 2);

    // Admission becomes possible, but a denied caller must still click join.
    await first.locator('#leave').click();
    await fallback.waitForFunction(() => window.__kingrt.mesh.peers.size === 0);
    assert.equal(await third.evaluate(() => window.__kingrt.joined || window.__kingrt.mesh.wantConnected), false);
    await joinRoom(third); await Promise.all([delivery(third), delivery(fallback)]);
    assert.deepEqual(await third.evaluate(() => window.__kingrt.stream.getTracks().map(track => track.id)), rejected.tracks.map(track => track.id));

    // Canceling during asynchronous media setup must reject, never report a
    // successful room join after its pipeline has already been torn down.
    const canceled = await first.evaluate(async () => {
      const { MeshClient } = await import('/src/mesh.js');
      const mesh = new MeshClient();
      const outcome = mesh.join({ url: location.href, room: 'cancel-test', name: 'Canceled', stream: new MediaStream() })
        .then(() => 'resolved', error => error.name);
      await Promise.resolve();
      await mesh.leave();
      return { outcome: await outcome, active: Boolean(mesh.media || mesh.socket || mesh.wantConnected) };
    });
    assert.deepEqual(canceled, { outcome: 'AbortError', active: false });
    assert.deepEqual(errors, []);
    mkdirSync('test-results', { recursive: true });
    writeFileSync('test-results/compatibility-proof.json', JSON.stringify({ completed: new Date().toISOString(), initial,
      jpegFallback: true, twoPeerRepair: true, microphoneMute: true, cameraToggle: true, audioResume: true,
      localPeerMute: { mutedRms, resumed: true, incomingMediaContinued: true }, transport,
      workletProcessorErrorFallback: true,
      rejectedJoinCleanup: rejected, deliberateRetry: true, canceledJoin: canceled, errors }, null, 2));
  } catch (error) {
    console.log('Compatibility observations:', JSON.stringify(await Promise.all(pages.map(page => page.evaluate(() => ({ state: window.__kingrt.mesh.state,
      stats: window.__kingrt.mesh.stats, joinError: document.getElementById('join-error').textContent,
      peers: [...window.__kingrt.mesh.peers.values()], media: Boolean(window.__kingrt.mesh.media),
      mediaDiagnostics: window.__kingrt.mesh.media?.diagnostics(), recentDiagnostics: window.__kingrt.mesh.diagnostics().recent.slice(-10),
      links: [...window.__kingrt.mesh.links.values()].map(link => ({ pc: link.pc.connectionState, channel: link.channel?.readyState })) })).catch(cause => ({ error: cause.message })))), null, 2));
    console.log('Page errors:', errors);
    throw error;
  }
});
