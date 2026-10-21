import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { createHost } from '../server/host.mjs';
import { resolvePhpRuntime } from '../desktop/runtime.cjs';

test('sandboxed Chrome connects synthetic peers across HTTP and HTTPS origins', { timeout: 40_000 }, async t => {
  const mode = process.env.KINGRT_SIGNALING_BROWSER || (process.platform === 'darwin' ? 'chrome' : 'chromium');
  const separateProcesses = process.env.KINGRT_SIGNALING_PROCESSES === '2';
  const dataDir = await mkdtemp(join(tmpdir(), 'kingrt-signaling-browser-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const signals = [];
  const runtime = resolvePhpRuntime({ packaged: false, root: fileURLToPath(new URL('../', import.meta.url)) });
  const head = await createHost({ ...runtime, port: 0, httpsPort: 0, host: '127.0.0.1', dataDir, audit: { onEvent: event => {
    if (event.event.startsWith('signal_')) signals.push(event);
  } } });
  await head.start(); t.after(() => head.stop());
  const launch = () => chromium.launch({ ...(mode === 'chrome' ? { channel: 'chrome' } : {}), headless: true, chromiumSandbox: true,
    args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio'],
  });
  const browser = await launch(), browsers = [browser];
  t.after(() => Promise.all(browsers.map(value => value.close())));
  const pages = [], errors = [];
  const urls = [`http://localhost:${head.address().port}/?room=origin-proof`, `https://127.0.0.1:${head.address('https').port}/?room=origin-proof`];
  for (let index = 0; index < urls.length; index++) {
    const instance = separateProcesses && index > 0 ? await launch() : browser;
    if (instance !== browser) browsers.push(instance);
    const context = await instance.newContext({ ignoreHTTPSErrors: true });
    const page = await context.newPage(); pages.push(page);
    page.on('pageerror', error => errors.push({ peer: index, name: error.name, message: error.message }));
    await page.goto(urls[index]);
    await page.evaluate(async index => {
      const { MeshClient } = await import('/src/mesh.js');
      const canvas = document.createElement('canvas'); canvas.width = 320; canvas.height = 180;
      const context = canvas.getContext('2d'); let frame = 0;
      const paint = () => {
        context.fillStyle = index ? '#116699' : '#882277'; context.fillRect(0, 0, 320, 180);
        context.fillStyle = '#ffffff'; context.font = '24px sans-serif'; context.fillText(`Synthetic peer ${index}: ${frame++}`, 10, 90);
      };
      paint(); const timer = setInterval(paint, 1000 / 8);
      const audio = new AudioContext(); await audio.resume();
      const oscillator = audio.createOscillator(), gain = audio.createGain(), destination = audio.createMediaStreamDestination();
      oscillator.frequency.value = 440 + index * 220; gain.gain.value = 0.03;
      oscillator.connect(gain).connect(destination); oscillator.start();
      const stream = new MediaStream([...canvas.captureStream(8).getVideoTracks(), ...destination.stream.getAudioTracks()]);
      const mesh = new MeshClient(), receivedFrames = { count: 0 }, candidates = { generated: 0, ended: 0 };
      mesh.addEventListener('frame', ({ detail }) => { receivedFrames.count++; mesh.markRendered(detail.peerId); detail.frame.close(); });
      const nativeEnsure = mesh.ensureLink.bind(mesh);
      mesh.ensureLink = id => {
        const previous = mesh.links.get(id);
        const record = nativeEnsure(id);
        if (record && !previous) record.pc.addEventListener('icecandidate', event => event.candidate ? candidates.generated++ : candidates.ended++);
        return record;
      };
      window.__signalProof = { mesh, audio, oscillator, stream, timer, receivedFrames, candidates };
      await mesh.join({ url: location.href, room: 'origin-proof', name: `Synthetic ${index}`, stream });
    }, index);
  }
  let failure;
  try {
    await Promise.all(pages.map(page => page.waitForFunction(() => {
      const { mesh, receivedFrames } = window.__signalProof;
      return mesh.stats.channels === 1 && mesh.stats.decodedAudio > 5 && mesh.stats.decodedVideo > 5 && receivedFrames.count > 5;
    }, null, { timeout: 12_000 })));
  } catch (error) { failure = error; }
  const observations = await Promise.all(pages.map(page => page.evaluate(async () => {
    const summarize = description => {
      const sdp = description?.sdp || '';
      const media = sdp.split(/\r?\n/).filter(line => line.startsWith('m='));
      return { type: description?.type || null, mediaSections: media.length, applicationSections: media.filter(line => line.startsWith('m=application ')).length,
        rejectedApplication: media.filter(line => /^m=application 0 /.test(line)).length,
        embeddedCandidates: (sdp.match(/^a=candidate:/gm) || []).length, hasSctpPort: /^a=sctp-port:/m.test(sdp), hasSctpMap: /^a=sctpmap:/m.test(sdp), hasIceUfrag: /^a=ice-ufrag:/m.test(sdp), hasFingerprint: /^a=fingerprint:/m.test(sdp) };
    };
    const { mesh, receivedFrames, candidates } = window.__signalProof;
    const links = [];
    for (const record of mesh.links.values()) {
      const stats = [...(await record.pc.getStats()).values()];
      links.push({ connection: record.pc.connectionState, ice: record.pc.iceConnectionState, gathering: record.pc.iceGatheringState,
        signaling: record.pc.signalingState, channel: record.channel?.readyState || null, local: summarize(record.pc.localDescription), remote: summarize(record.pc.remoteDescription),
        localCandidateCount: stats.filter(value => value.type === 'local-candidate').length,
        remoteCandidateCount: stats.filter(value => value.type === 'remote-candidate').length,
        candidatePairs: stats.filter(value => value.type === 'candidate-pair').map(value => ({ state: value.state, nominated: value.nominated, bytesSent: value.bytesSent, bytesReceived: value.bytesReceived })),
      });
    }
    return { origin: location.origin, secureContext: window.isSecureContext, stats: mesh.stats, frames: receivedFrames.count, candidates, links, recent: mesh.diagnostics().recent };
  })));
  for (const instance of browsers) {
    const version = await instance.newPage();
    await version.goto('chrome://version');
    const command = await version.locator('#command_line').textContent();
    assert.ok(!/--no-sandbox(?:\s|$)/.test(command), 'browser sandbox must remain enabled');
    await version.close();
  }
  const health = await fetch(`http://127.0.0.1:${head.address().port}/health`).then(result => result.json());
  assert.equal(health.socketRuntime, 'king'); assert.equal(health.kingExtensionUsed, true);
  const proof = { at: new Date().toISOString(), mode, browser: browser.version(), separateProcesses, sandbox: true, syntheticMedia: true, health, observations, signals, errors };
  await mkdir('test-results', { recursive: true });
  await writeFile(`test-results/signaling-${mode}${separateProcesses ? '-processes' : ''}.json`, JSON.stringify(proof, null, 2));
  console.log('SIGNALING_BROWSER_PROOF', JSON.stringify(proof));
  if (failure) throw failure;
  assert.deepEqual(errors, []);
  for (const peer of observations) assert.ok(peer.candidates.generated > 0);
});
