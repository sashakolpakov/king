import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from '@playwright/test';
import { createCoordinator } from '../server/coordinator.mjs';
import { installRtcNetwork } from './helpers/rtc-network.mjs';

function executable() {
  if (process.env.KINGRT_CHROMIUM) return process.env.KINGRT_CHROMIUM;
  if (existsSync(chromium.executablePath())) return chromium.executablePath();
  const cache = join(homedir(), 'Library/Caches/ms-playwright');
  if (existsSync(cache)) for (const name of readdirSync(cache).filter(x => /^chromium-/.test(x)).reverse()) {
    const path = join(cache, name, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
    if (existsSync(path)) return path;
  }
  return undefined;
}

test('ten browsers exchange decoded A/V over sparse links, repair failures, leave and rejoin', { timeout: 240_000 }, async t => {
  const requestedSteadySeconds = Number(process.env.KINGRT_TEST_STEADY_SECONDS || 15);
  assert.ok(Number.isFinite(requestedSteadySeconds) && requestedSteadySeconds >= 15 && requestedSteadySeconds <= 150);
  const networkProfile = process.env.KINGRT_TEST_NETWORK ? JSON.parse(process.env.KINGRT_TEST_NETWORK) : null;
  const proofName = networkProfile ? 'browser-constrained-proof' : 'browser-proof';
  const networkControllers = [];
  const head = createCoordinator({ port: 0, host: '127.0.0.1', repairCooldownMs: 2500 });
  await head.start(); t.after(() => head.stop());
  const browser = await chromium.launch({ ...(process.platform === 'darwin' ? { channel: 'chrome' } : { executablePath: executable() }), headless: true, chromiumSandbox: true,
    args: ['--enable-automation', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--mute-audio', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'],
  });
  t.after(() => browser.close());
  const version = await browser.newPage();
  await version.goto('chrome://version');
  assert.ok(!/--no-sandbox(?:\s|$)/.test(await version.locator('#command_line').textContent()), 'browser sandbox must stay enabled');
  await version.close();
  const url = `http://localhost:${head.address().port}/?room=ten-person-proof`;
  const pages = [], contexts = [], errors = [], steady = [], checkpoints = [];
  let beforeSteady = null, steadyDeltas = null;
  async function smallRoomCheckpoint(participants) {
    await Promise.all(pages.map(page => page.waitForFunction(count => {
      const mesh = window.__kingrt?.mesh, media = mesh?.media, preview = document.getElementById('local-video');
      return mesh?.peers.size === count - 1 && mesh.stats.channels === count - 1 &&
        preview?.muted && !preview.paused && preview.readyState >= 2 &&
        media?.captureMessages > 2 && media.stats.videoFrames > 2 &&
        [...mesh.peers.keys()].every(id => media.audioPeers.get(id)?.completed > 2 &&
          media.videoPeers.get(id)?.decoded > 2 && mesh.renderTimes.get(id) > 0);
    }, participants, { timeout: 30_000, polling: 500 })));
    const snapshot = () => Promise.all(pages.map(page => page.evaluate(() => ({ diagnostics: window.__kingrt.mesh.diagnostics(), capture: { ...window.__kingrt.mesh.media.stats },
      preview: { muted: document.getElementById('local-video').muted, time: document.getElementById('local-video').currentTime } }))));
    const before = await snapshot();
    await delay(4000);
    const after = await snapshot();
    const receivers = after.map(({ diagnostics, preview }, index) => {
      const start = before[index].diagnostics, seconds = (diagnostics.at - start.at) / 1000;
      const capturedAudioPerSecond = (after[index].capture.audioPackets - before[index].capture.audioPackets) / seconds;
      const capturedVideoPerSecond = (after[index].capture.videoFrames - before[index].capture.videoFrames) / seconds;
      assert.ok(capturedAudioPerSecond >= 18, `${participants}-person checkpoint sustains local microphone capture`);
      // Solo capture uses the default JPEG path, capped at eight fps. A room
      // with compatible remote peers negotiates the twelve-fps VP8 profile.
      assert.ok(capturedVideoPerSecond >= (participants === 1 ? 6 : 8), `${participants}-person checkpoint sustains local video capture`);
      assert.ok(preview.muted && preview.time > before[index].preview.time + 2, 'local preview plays without self echo');
      const origins = diagnostics.media.audio.map(audio => {
        const firstAudio = start.media.audio.find(value => value.peerId === audio.peerId);
        const firstVideo = start.media.video.find(value => value.peerId === audio.peerId);
        const video = diagnostics.media.video.find(value => value.peerId === audio.peerId);
        const realAudioPerSecond = (audio.completed - firstAudio.completed) / seconds;
        const decodedFramesPerSecond = (video.decoded - firstVideo.decoded) / seconds;
        assert.ok(realAudioPerSecond >= 18, 'every origin sustains real audio in the three-person checkpoint');
        assert.ok(decodedFramesPerSecond >= 8, 'every origin sustains video in the three-person checkpoint');
        assert.ok(diagnostics.at - diagnostics.peers.find(peer => peer.id === audio.peerId).lastRenderedAt < 3000);
        return { peerId: audio.peerId, realAudioPerSecond, decodedFramesPerSecond };
      });
      assert.equal(origins.length, participants - 1);
      return { id: diagnostics.id, seconds, capturedAudioPerSecond, capturedVideoPerSecond, origins };
    });
    checkpoints.push({ participants, receivers, before, after });
    mkdirSync('test-results', { recursive: true });
    await pages[0].screenshot({ path: `test-results/${participants}-peer${networkProfile ? '-constrained' : ''}.png`, fullPage: true });
    console.log(`${participants}-person checkpoint passed: local capture/preview and every remote origin progressed.`);
  }
  async function coverageBaseline() {
    return Promise.all(pages.map(page => page.evaluate(() => {
      const mesh = window.__kingrt.mesh, media = mesh.media;
      return { owner: mesh.id, at: Date.now(),
        audio: Object.fromEntries([...media.audioPeers].map(([id, peer]) => [id, peer.completed])),
        video: Object.fromEntries([...media.videoPeers].map(([id, peer]) => [id, peer.decoded])),
        rendered: Object.fromEntries([...document.querySelectorAll('.tile[data-peer] canvas')].map(canvas => [canvas.closest('[data-peer]').dataset.peer, Number(canvas.dataset.frames)])),
      };
    })));
  }
  async function fullDelivery(page, baseline = null) {
    await page.waitForFunction(({ baseline }) => {
      const app = window.__kingrt, s = app?.mesh.stats;
      const media = app?.mesh.media;
      // A recreated local pipeline starts its counters at zero. Existing peers
      // must advance beyond the event's per-origin baseline; cumulative
      // delivery before repair/rejoin cannot satisfy the recovery check.
      const previous = baseline?.owner === app?.mesh.id ? baseline : null;
      return app?.mesh.peers.size === 9 && s.decodedAudio > 10 && s.decodedVideo > 10 &&
        // Full diagnostics serialize native SDP. Poll only delivery counters;
        // collect detailed snapshots separately at the measured intervals.
        media?.audioPeers.size === 9 && media.videoPeers.size === 9 && [...app.mesh.peers.keys()].every(id =>
          media.audioPeers.get(id)?.received > 2 &&
          media.audioPeers.get(id)?.completed >= (previous?.audio[id] || 0) + 3 &&
          media.videoPeers.get(id)?.decoded >= (previous?.video[id] || 0) + 3 &&
          app.mesh.renderTimes.get(id) > (baseline?.at || 0)) &&
        [...document.querySelectorAll('.tile[data-peer] canvas')].filter(c =>
          Number(c.dataset.frames) >= (previous?.rendered[c.closest('[data-peer]').dataset.peer] || 0) + 3).length === 9;
    }, { baseline }, { timeout: 80_000, polling: 500 });
  }
  try {
    for (let i = 0; i < 10; i++) {
      const context = await browser.newContext({ permissions: ['camera', 'microphone'], viewport: { width: 1280, height: 900 } });
      const page = await context.newPage(); contexts.push(context); pages.push(page);
      page.on('pageerror', error => errors.push(`Peer ${i}: ${error.message}`));
      await page.goto(url);
      if (networkProfile) networkControllers.push(await installRtcNetwork(page, networkProfile));
      await page.locator('#name').fill(`Person ${i + 1}`);
      await page.locator('#join').click();
      await page.waitForFunction(() => window.__kingrt?.joined, null, { timeout: 20_000 });
      if (i === 0 || i === 2) await smallRoomCheckpoint(i + 1);
    }
    console.log('Ten participants joined; waiting for decoded audio and video from all origins.');
    await Promise.all(pages.map(page => fullDelivery(page)));
    const initial = await Promise.all(pages.map(page => page.evaluate(() => ({ ...window.__kingrt.mesh.stats, id: window.__kingrt.mesh.id, links: window.__kingrt.mesh.links.size, media: window.__kingrt.mesh.diagnostics().media, origins: [...document.querySelectorAll('.tile[data-peer] canvas')].map(c => ({ peer: c.closest('[data-peer]').dataset.peer, frames: Number(c.dataset.frames) })) }))));
    assert.ok(initial.every(s => s.links <= 4 && s.channels <= 4 && s.forwarded > 0));
    assert.ok(initial.some(s => s.audioLevel > 0), 'decoded remote audio has measurable signal');
    assert.equal(head.rooms.get('ten-person-proof').members.size, 10);
    assert.equal((await fetch(url.replace('/?room=ten-person-proof', '/health')).then(r => r.json())).mediaRelay, false);
    beforeSteady = await Promise.all(pages.map(page => page.evaluate(async () => ({ diagnostics: window.__kingrt.mesh.diagnostics(), transport: await window.__kingrt.mesh.getTransportStats() }))));
    for (let sample = 0; sample < Math.ceil(requestedSteadySeconds / 3); sample++) {
      await delay(3000);
      const observations = await Promise.all(pages.map(page => page.evaluate(async () => ({ diagnostics: window.__kingrt.mesh.diagnostics(), transport: await window.__kingrt.mesh.getTransportStats() }))));
      steady.push(observations);
      for (const { diagnostics } of observations) {
        assert.equal(diagnostics.media.audio.length, 9);
        assert.equal(diagnostics.media.video.length, 9);
        for (const origin of diagnostics.media.audio) {
          assert.ok(diagnostics.at - origin.lastReceivedAt < 3000, `audio stalled at ${diagnostics.id} from ${origin.peerId}`);
          assert.ok(origin.queuedPackets <= 12, 'decoded audio queue remains bounded');
        }
        for (const origin of diagnostics.peers) assert.ok(diagnostics.at - origin.lastRenderedAt < 3000, `video stalled at ${diagnostics.id} from ${origin.id}`);
      }
      if ((sample + 1) % 5 === 0) console.log(`Ten-peer steady check ${sample + 1}/${Math.ceil(requestedSteadySeconds / 3)} passed for every origin.`);
    }
    const lastSteady = steady.at(-1);
    steadyDeltas = lastSteady.map(({ diagnostics }, index) => {
      const start = beforeSteady[index].diagnostics;
      const durationSeconds = (diagnostics.at - start.at) / 1000;
      const origins = diagnostics.media.audio.map(audio => {
        const firstAudio = start.media.audio.find(value => value.peerId === audio.peerId);
        const firstVideo = start.media.video.find(value => value.peerId === audio.peerId);
        const video = diagnostics.media.video.find(value => value.peerId === audio.peerId);
        const result = { peerId: audio.peerId, completedAudio: audio.completed - firstAudio.completed, underruns: audio.underruns - firstAudio.underruns,
          renderedFPS: (video.decoded - firstVideo.decoded) / durationSeconds };
        return result;
      });
      return { id: diagnostics.id, durationSeconds, audioCodec: diagnostics.media.audioCodec, videoBudget: diagnostics.media.videoBudget, origins };
    });
    for (const receiver of steadyDeltas) for (const origin of receiver.origins) {
      assert.ok(origin.completedAudio / receiver.durationSeconds >= 18,
        `audio below18buffers/s at ${receiver.id} from ${origin.peerId}: ${origin.completedAudio / receiver.durationSeconds}`);
      assert.ok(origin.renderedFPS >= 4,
        `video below4fps at ${receiver.id} from ${origin.peerId}: ${origin.renderedFPS}`);
    }
    console.log('All ten peers rendered video and completed audio playout from all nine other origins. Testing an assigned link failure.');
    const broken = await pages[0].evaluate(() => {
      const mesh = window.__kingrt.mesh, [id, link] = [...mesh.links][0];
      link.channel.close(); link.pc.close(); return { id, epoch: mesh.epoch, frames: mesh.stats.decodedVideo };
    });
    const beforeRepair = await coverageBaseline();
    await pages[0].waitForFunction(epoch => window.__kingrt.mesh.epoch > epoch && window.__kingrt.mesh.stats.channels > 0, broken.epoch, { timeout: 25_000 });
    await pages[0].waitForFunction(frames => window.__kingrt.mesh.stats.decodedVideo > frames + 20, broken.frames, { timeout: 20_000 });
    await Promise.all(pages.map((page, index) => fullDelivery(page, beforeRepair[index])));
    // Disconnect one real browser, verify roster shrink, then admit it again.
    await pages[9].locator('#leave').click();
    await Promise.all(pages.slice(0, 9).map(page => page.waitForFunction(() => window.__kingrt.mesh.peers.size === 8, null, { timeout: 15_000 })));
    await pages[9].locator('#join').click(); await pages[9].waitForFunction(() => window.__kingrt.joined);
    const beforeRejoin = await coverageBaseline();
    await Promise.all(pages.map((page, index) => fullDelivery(page, beforeRejoin[index])));
    const beforeReconnect = await pages[1].evaluate(() => window.__kingrt.mesh.id);
    await pages[1].evaluate(() => window.__kingrt.mesh.socket.close());
    await pages[1].waitForFunction(old => window.__kingrt.mesh.id && window.__kingrt.mesh.id !== old, beforeReconnect, { timeout: 20_000 });
    const beforeSignalingReconnect = await coverageBaseline();
    await Promise.all(pages.map((page, index) => fullDelivery(page, beforeSignalingReconnect[index])));
    assert.deepEqual(errors, []);
    mkdirSync('test-results', { recursive: true });
    await pages[0].screenshot({ path: `test-results/${networkProfile ? 'ten-peer-call-constrained' : 'ten-peer-call'}.png`, fullPage: true });
    writeFileSync(`test-results/${proofName}.json`, JSON.stringify({ scope: 'Ten isolated browser contexts on one physical computer; synthetic capture; no Wi-Fi capacity claim', browser: browser.version(), sandbox: true, network: networkControllers.map(controller => controller.state()), participants: 10, directReceiverCoverage: 10, checkpoints, initial, steadyDeltas, steadySamples: steady, completed: new Date().toISOString(), linkRepair: true, leaveRejoin: true, signalingReconnect: true, recoveryCoverage: 'Three new real audio completions, decoded frames and rendered frames per origin at all ten receivers after each event', errors }, null, 2));
  } catch (error) {
    mkdirSync('test-results', { recursive: true });
    const failure = { failed: new Date().toISOString(), browser: browser.version(), message: error.message, errors, checkpoints, beforeSteady, steadySamples: steady, steadyDeltas,
      peers: await Promise.all(pages.map(page => page.evaluate(async () => ({ diagnostics: window.__kingrt?.mesh.diagnostics(), transport: await window.__kingrt?.mesh.getTransportStats() })).catch(failure => ({ error: failure.message })))) };
    writeFileSync(`test-results/${networkProfile ? 'browser-constrained-failure' : 'browser-failure'}.json`, JSON.stringify(failure, null, 2));
    console.log('Browser failure observations:', JSON.stringify(await Promise.all(pages.map(async page => page.evaluate(() => ({ id: window.__kingrt?.mesh.id, state: window.__kingrt?.mesh.state, stats: window.__kingrt?.mesh.stats, peers: window.__kingrt?.mesh.peers.size, links: [...(window.__kingrt?.mesh.links || [])].map(([id,l]) => ({id,pc:l.pc.connectionState,dc:l.channel?.readyState})), error: document.getElementById('join-error')?.textContent })).catch(e => ({error:e.message})))), null, 2));
    console.log('Page errors:', errors); throw error;
  } finally {
    await Promise.all(contexts.map(context => context.close()));
    await Promise.allSettled(networkControllers.map(controller => controller.dispose()));
  }
});
