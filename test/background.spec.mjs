import assert from 'node:assert/strict';
import { mkdir, writeFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from '@playwright/test';
import { createCoordinator } from '../server/coordinator.mjs';
import test from 'node:test';

const optedIn = process.env.KINGRT_TEST_BACKGROUND === '1';
test('default-policy Mac background tabs keep capture and real remote playout alive', {
  skip: !optedIn ? 'Opt in with KINGRT_TEST_BACKGROUND=1; this opens an owned Chrome window' : process.platform !== 'darwin' ? 'macOS-only local regression' : false,
  timeout: 100_000,
}, async t => {
  // Local, opt-in Mac experiment. Normal CI skips the headed browser launch.
  // No user profile, live room, real microphone, or real camera is accessed.
  const root = fileURLToPath(new URL('../', import.meta.url));
  const stamp = new Date().toISOString().replaceAll(':', '-');
  const output = fileURLToPath(new URL(`../test-results/background-${stamp}/`, import.meta.url));
  await mkdir(output, { recursive: true });
  const ignoredDefaults = ['--disable-background-networking', '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-ipc-flooding-protection'];
  const requestedArgs = ['--enable-automation', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'];
  const proof = { started: new Date().toISOString(), scope: 'Two app tabs in one owned native Chrome context on one physical Mac, fake capture devices, 30 seconds in actual hidden tabs; not Windows or physical-device proof',
    sandbox: true, normalBackgroundPolicy: null, speakerPolicy: 'Every remote peer is locally muted synchronously on roster admission before any audio source can be created; capture and real playback scheduling continue',
    requestedArgs, ignoredDefaults, phases: [], errors: [], failures: [], snapshots: [], passed: false };
  proof.targetEvents = [];
  const head = createCoordinator({ port: 0, host: '127.0.0.1', staticRoot: root });
  const pages = [];
  let browser, chrome, chromeExit, profile, deadline;

  async function closeOwnedChrome() {
    if (browser?.isConnected()) {
      try { const session = await browser.newBrowserCDPSession(); await session.send('Browser.close'); } catch {}
      await browser.close().catch(() => {});
    }
    if (chrome && chrome.exitCode === null && chrome.signalCode === null) {
      await Promise.race([chromeExit, delay(2500)]);
      if (chrome.exitCode === null && chrome.signalCode === null) { chrome.kill('SIGTERM'); await Promise.race([chromeExit, delay(2500)]); }
      if (chrome.exitCode === null && chrome.signalCode === null) { chrome.kill('SIGKILL'); await chromeExit; }
    }
  }

  async function cheap(page) {
    return page.evaluate(() => {
      const mesh = window.__kingrt.mesh, media = mesh.media, at = Date.now();
      return { at, id: mesh.id, visibility: document.visibilityState, joined: window.__kingrt.joined,
        peers: [...mesh.peers.keys()], epoch: mesh.epoch, state: mesh.state,
        links: [...mesh.links].map(([peerId, link]) => ({ peerId, pc: link.pc.connectionState, channel: link.channel?.readyState })),
        microphone: media.microphone, camera: media.camera, context: media.audioContext.state,
        captureRms: media.captureRms ?? null, captureMessages: media.captureMessages,
        audioPackets: media.stats.audioPackets, videoFrames: media.stats.videoFrames,
        lastAudioCaptureAt: media.lastAudioCaptureAt ?? null, lastVideoCaptureAt: media.lastVideoCaptureAt ?? null,
        tracks: media.stream.getTracks().map(track => ({ kind: track.kind, enabled: track.enabled, muted: track.muted, readyState: track.readyState })),
        audio: [...media.audioPeers].map(([peerId, peer]) => ({ peerId, received: peer.received, completed: peer.completed,
          underruns: peer.underruns, concealed: peer.completedConcealed || 0, gain: peer.gain.gain.value,
          lastReceivedAt: peer.lastReceivedAt ?? null, lastCompletedAt: peer.lastCompletedAt ?? null })),
        video: [...media.videoPeers].map(([peerId, peer]) => ({ peerId, decoded: peer.decoded,
          lastDecodedAt: peer.lastDecodedAt ?? null, lastRenderedAt: mesh.renderTimes.get(peerId) ?? null })),
        events: window.__backgroundExperiment.events.slice(-200),
      };
    });
  }

  async function boundary(name) {
    const snapshots = await Promise.all(pages.map(page => page.evaluate(() => window.__kingrt.mesh.diagnostics())));
    proof.snapshots.push({ phase: name, at: Date.now(), snapshots });
  }

  async function windowId(page) {
    const session = await page.context().newCDPSession(page);
    const { targetInfo } = await session.send('Target.getTargetInfo');
    const browserSession = await browser.newBrowserCDPSession();
    try {
      const result = await browserSession.send('Browser.getWindowForTarget', { targetId: targetInfo.targetId });
      return result.windowId;
    } finally { await Promise.all([session.detach(), browserSession.detach()]); }
  }

  function check(sample, expectedId, phase) {
    assert.ok(sample.joined && sample.peers.length === 1, `${phase}: room membership was lost`);
    assert.equal(sample.id, expectedId, `${phase}: identity changed`);
    assert.equal(sample.context, 'running', `${phase}: AudioContext stopped running`);
    assert.ok(sample.microphone && sample.camera, `${phase}: capture toggles changed`);
    assert.ok(sample.tracks.length === 2 && sample.tracks.every(track => track.readyState === 'live' && track.enabled && !track.muted), `${phase}: camera or microphone track stopped or muted`);
    assert.ok(sample.links.length === 1 && sample.links.every(link => link.pc === 'connected' && link.channel === 'open'), `${phase}: assigned link disconnected`);
    assert.equal(sample.audio.length, 1, `${phase}: missing remote audio`);
    assert.equal(sample.video.length, 1, `${phase}: missing remote video`);
    for (const peer of sample.audio) {
      assert.equal(peer.gain, 0, `${phase}: test audio must stay silent`);
      assert.ok(sample.at - peer.lastCompletedAt < 3000, `${phase}: real remote audio became stale`);
    }
    for (const peer of sample.video) assert.ok(sample.at - peer.lastRenderedAt < 3000, `${phase}: remote video became stale`);
    assert.ok(!sample.events.some(event => event.event === 'track-ended'), `${phase}: a capture track ended`);
  }

  async function phase(name, seconds, visibility, expectedIds) {
    proof.currentPhase = name;
    await boundary(`${name}-start`);
    const record = { name, requestedSeconds: seconds, started: Date.now(), samples: [] };
    proof.phases.push(record);
    const start = await Promise.all(pages.map(cheap));
    start.forEach((sample, index) => check(sample, expectedIds[index], name));
    assert.equal(start[0].visibility, visibility, `${name}: sender tab visibility does not match the real tab selection`);
    record.samples.push(start);
    while (Date.now() - record.started < seconds * 1000) {
      await delay(1000);
      const samples = await Promise.all(pages.map(cheap));
      record.samples.push(samples);
      samples.forEach((sample, index) => check(sample, expectedIds[index], name));
      assert.equal(samples[0].visibility, visibility, `${name}: sender visibility changed unexpectedly`);
    }
    const last = record.samples.at(-1);
    record.deltas = last.map((sample, index) => {
      const first = start[index], durationSeconds = (sample.at - first.at) / 1000;
      const realAudioPerSecond = (sample.audio[0].completed - first.audio[0].completed) / durationSeconds;
      const videoFramesPerSecond = (sample.video[0].decoded - first.video[0].decoded) / durationSeconds;
      assert.ok(realAudioPerSecond >= 18, `${name}: ${sample.id} real audio below 18 blocks/s (${realAudioPerSecond})`);
      return { peerId: sample.id, durationSeconds, visibility: sample.visibility, realAudioPerSecond, videoFramesPerSecond,
        captureAudioPacketsPerSecond: (sample.audioPackets - first.audioPackets) / durationSeconds,
        captureVideoFramesPerSecond: (sample.videoFrames - first.videoFrames) / durationSeconds,
        underruns: sample.audio[0].underruns - first.audio[0].underruns,
        completedConcealed: sample.audio[0].concealed - first.audio[0].concealed };
    });
    record.ended = Date.now();
    await boundary(`${name}-end`);
    console.log(JSON.stringify({ phase: name, deltas: record.deltas }));
  }

  t.after(async () => {
    proof.cleanupStarted = Date.now();
    clearTimeout(deadline);
    await closeOwnedChrome().catch(error => proof.failures.push(`Owned Chrome cleanup: ${error.message}`));
    let coordinatorStopped = false;
    await head.stop().then(() => { coordinatorStopped = true; }).catch(error => proof.failures.push(`Coordinator cleanup: ${error.message}`));
    if (profile) await rm(profile, { recursive: true, force: true }).catch(error => proof.failures.push(`Temporary profile cleanup: ${error.message}`));
    proof.finished = new Date().toISOString();
    proof.cleanup = { ownedBrowserClosed: browser ? !browser.isConnected() : true,
      ownedChromeExited: chrome ? chrome.exitCode !== null || chrome.signalCode !== null : true,
      ownedCoordinatorStopped: coordinatorStopped, userBrowserTouched: false };
    if (!proof.cleanup.ownedBrowserClosed) proof.failures.push('Owned browser did not close');
    if (!proof.cleanup.ownedChromeExited) proof.failures.push('Owned Chrome process did not exit');
    proof.passed = proof.passed && proof.failures.length === 0;
    await writeFile(`${output}/proof.json`, `${JSON.stringify(proof, null, 2)}\n`);
    console.log(JSON.stringify({ passed: proof.passed, output: `${output}/proof.json`, failures: proof.failures, cleanup: proof.cleanup }));
    assert.ok(proof.passed, proof.failures.join('; ') || 'Background experiment did not pass');
  });

  try {
    await head.start();
    deadline = setTimeout(() => {
      proof.failures.push('Experiment exceeded the 90 second wall-clock bound');
      closeOwnedChrome().catch(() => {});
    }, 90_000);
    // Launch an owned native Chrome process, without Playwright launch defaults.
    // noDefaults=true on its default context prevents Playwright's original CDP
    // page session from enabling focus emulation (a second session cannot undo it).
    profile = await mkdtemp(join(tmpdir(), 'kingrt-background-'));
    chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
      `--user-data-dir=${profile}`, '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
      '--no-first-run', '--no-default-browser-check', ...requestedArgs, 'about:blank',
    ], { stdio: 'ignore' });
    chromeExit = new Promise((resolve, reject) => {
      chrome.once('exit', (code, signal) => { proof.nativeChromeExit = { at: Date.now(), code, signal, phase: proof.currentPhase ?? 'launch' }; resolve(code); });
      chrome.once('error', reject);
    });
    let debuggingPort;
    const launchStarted = Date.now();
    while (!debuggingPort && Date.now() - launchStarted < 15000) {
      if (chrome.exitCode !== null) throw new Error(`Owned Chrome exited before CDP became available (${chrome.exitCode})`);
      try { debuggingPort = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]); } catch {}
      if (!debuggingPort) await delay(100);
    }
    assert.ok(debuggingPort > 0, 'Owned Chrome must expose its temporary local CDP endpoint');
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${debuggingPort}`, { noDefaults: true, timeout: 15000 });
    browser.on('disconnected', () => proof.targetEvents.push({ at: Date.now(), event: 'browser-disconnected', phase: proof.currentPhase ?? 'launch' }));
    proof.browser = browser.version();
    const cdp = await browser.newBrowserCDPSession();
    const { arguments: actualArgs } = await cdp.send('Browser.getBrowserCommandLine');
    await cdp.detach();
    const forbidden = actualArgs.filter(arg => /^(--no-sandbox|--headless(?:=|$)|--mute-audio(?:=|$)|--autoplay-policy(?:=|$)|--disable-background|--disable-renderer-backgrounding|--disable-ipc-flooding-protection)/.test(arg));
    assert.deepEqual(forbidden, [], 'Normal background/autoplay policy and sandbox must stay enabled');
    proof.normalBackgroundPolicy = { verified: true, forbiddenArgumentsPresent: forbidden,
      removedPlaywrightBackgroundOverrides: ignoredDefaults, playwrightDefaultsNeverApplied: true,
      playwrightFocusEmulationDisabled: true, connection: 'Owned native Chrome, default context, connectOverCDP(noDefaults:true)',
      lifecycleEmulation: false, pageVisibilityEmulation: false };
    const url = `http://localhost:${head.address().port}/?room=background-${Date.now()}`;
    const context = browser.contexts()[0];
    await context.grantPermissions(['camera', 'microphone'], { origin: new URL(url).origin });
    for (let index = 0; index < 2; index++) {
      const page = index === 0 ? context.pages()[0] || await context.newPage() : await context.newPage(); pages.push(page);
      page.on('close', () => proof.targetEvents.push({ at: Date.now(), event: 'app-page-closed', peer: index, phase: proof.currentPhase ?? 'join' }));
      page.on('crash', () => proof.targetEvents.push({ at: Date.now(), event: 'app-page-crashed', peer: index, phase: proof.currentPhase ?? 'join' }));
      page.on('pageerror', error => proof.errors.push({ peer: index, message: error.message.slice(0, 300) }));
      await page.goto(url);
      await page.waitForFunction(() => window.__kingrt?.mesh, null, { polling: 250 });
      await page.evaluate(() => {
        document.title = 'Automated KingRT background test — no input needed';
        const mesh = window.__kingrt.mesh;
        const events = []; window.__backgroundExperiment = { events };
        const append = event => { events.push({ at: Date.now(), ...event }); if (events.length > 200) events.shift(); };
        document.addEventListener('visibilitychange', () => append({ event: 'visibility', state: document.visibilityState }));
        mesh.addEventListener('diagnostic', ({ detail }) => {
          if (['capture-track', 'audio-state', 'capture-stalled', 'capture-processor-error', 'capture-fallback', 'runtime-stall', 'visibility'].includes(detail.event)) {
            append({ event: detail.event, kind: detail.kind, eventType: detail.eventType, state: detail.state,
              enabled: detail.enabled, muted: detail.muted, readyState: detail.readyState, reason: detail.reason });
          }
        });
        // Reconcile emits peers synchronously before asynchronous SDP can connect.
        // Recursive peer events stop immediately once the persistent gain map is set.
        mesh.addEventListener('peers', () => {
          for (const id of mesh.peers.keys()) if (!mesh.isPeerMuted(id)) mesh.setPeerMuted(id, true);
        });
      });
      await page.locator('#name').fill(index === 0 ? 'Background sender' : 'Background observer');
      await page.locator('#join').click();
      await page.waitForFunction(() => window.__kingrt?.joined, null, { timeout: 15_000, polling: 250 });
      await page.evaluate(() => {
        const media = window.__kingrt.mesh.media;
        const append = event => window.__backgroundExperiment.events.push({ at: Date.now(), ...event });
        for (const track of media.stream.getTracks()) for (const event of ['ended', 'mute', 'unmute']) {
          track.addEventListener(event, () => append({ event: `track-${event}`, kind: track.kind, enabled: track.enabled,
            muted: track.muted, readyState: track.readyState }));
        }
        media.audioContext.addEventListener('statechange', () => append({ event: 'context-state', state: media.audioContext.state }));
      });
      if (await page.evaluate(() => window.__kingrt.mesh.media.audioContext.state !== 'running')) {
        await page.locator('#resume-audio').click();
      }
    }
    for (const page of pages) await page.waitForFunction(() => {
      const mesh = window.__kingrt.mesh, audio = [...mesh.media.audioPeers.values()][0], video = [...mesh.media.videoPeers.values()][0];
      return mesh.peers.size === 1 && audio?.completed >= 8 && video?.decoded >= 5 && [...mesh.links.values()][0]?.channel?.readyState === 'open';
    }, null, { timeout: 20_000, polling: 250 });
    const ids = await Promise.all(pages.map(page => page.evaluate(() => window.__kingrt.mesh.id)));
    const sender = pages[0];
    await sender.bringToFront();
    await sender.waitForFunction(() => document.visibilityState === 'visible', null, { polling: 250 });
    await phase('foreground', 5, 'visible', ids);
    proof.currentPhase = 'select-blank-tab';
    // Target.createTarget/newPage can create another native window in an
    // incognito context. A trusted target=_blank link opens a real sibling tab.
    await sender.evaluate(() => {
      const link = document.createElement('a'); link.id = 'background-experiment-tab'; link.href = 'about:blank';
      link.target = '_blank'; link.rel = 'noopener'; link.textContent = 'Open owned background test tab';
      link.style.cssText = 'position:fixed;top:8px;left:8px;z-index:99999;background:white;color:black;padding:12px';
      document.body.append(link);
    });
    const [blank] = await Promise.all([sender.context().waitForEvent('page'), sender.locator('#background-experiment-tab').click()]);
    blank.on('close', () => proof.targetEvents.push({ at: Date.now(), event: 'blank-page-closed', phase: proof.currentPhase }));
    await blank.setContent('<title>Automated KingRT background test — no input needed</title><p>Testing the owned call tab in the background for 30 seconds. This window closes automatically.</p>');
    await blank.bringToFront();
    const senderWindow = await windowId(sender), blankWindow = await windowId(blank);
    proof.tabSelection = { senderWindow, blankWindow, sameNativeWindow: senderWindow === blankWindow };
    assert.equal(senderWindow, blankWindow, 'The foreground blank page must be a sibling tab in the sender window');
    await sender.waitForFunction(() => document.visibilityState === 'hidden', null, { timeout: 5000, polling: 250 });
    await phase('hidden', 30, 'hidden', ids);
    await sender.bringToFront();
    await sender.waitForFunction(() => document.visibilityState === 'visible', null, { polling: 250 });
    await phase('returned', 5, 'visible', ids);
    assert.deepEqual(proof.errors, []);
    assert.deepEqual(proof.failures, []);
    proof.passed = true;
  } catch (error) {
    proof.failures.push(`${error.name}: ${error.message}`.slice(0, 1000));
    try { await boundary('failure'); } catch {}
    throw error;
  }

});
