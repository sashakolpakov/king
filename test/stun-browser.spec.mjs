import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { createHost } from '../server/host.mjs';
import { resolvePhpRuntime } from '../desktop/runtime.cjs';

test('local STUN recovers decoded mesh A/V when two sandboxed Chrome profiles withhold host candidates', { timeout: 55_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'kingrt-stun-browser-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lan = Object.values(networkInterfaces()).flat().find(value => value?.family === 'IPv4' && !value.internal)?.address || '127.0.0.1';
  const runtime = resolvePhpRuntime({ packaged: false, root: fileURLToPath(new URL('../', import.meta.url)) });
  const head = await createHost({ ...runtime, host: '0.0.0.0', port: 0, httpsPort: 0, dataDir: join(root, 'tls'), lanAddresses: [lan] });
  await head.start(); t.after(() => head.stop());
  const config = await fetch(`http://127.0.0.1:${head.address().port}/api/config`).then(result => result.json());
  assert.deepEqual(config.iceServers, [{ urls: [`stun:${lan}:${head.stunAddress().port}`] }]);
  const contexts = [], pages = [], baseline = [], errors = [];
  t.after(() => Promise.all(contexts.map(context => context.close())));
  for (let index = 0; index < 2; index++) {
    const profile = join(root, `profile-${index}`);
    await mkdir(join(profile, 'Default'), { recursive: true });
    // This real profile preference enforces the restriction. Chrome release
    // builds can ignore a similarly named command-line flag.
    await writeFile(join(profile, 'Default', 'Preferences'), JSON.stringify({ webrtc: { ip_handling_policy: 'default_public_interface_only' } }));
    const context = await chromium.launchPersistentContext(profile, { ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}), headless: true, chromiumSandbox: true, ignoreHTTPSErrors: true,
      args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio'],
    });
    contexts.push(context);
    const version = await context.newPage(); await version.goto('chrome://version');
    assert.ok(!/--no-sandbox(?:\s|$)/.test(await version.locator('#command_line').textContent()));
    await version.close();
    const page = await context.newPage(); pages.push(page);
    page.on('pageerror', error => errors.push({ index, name: error.name, message: error.message }));
    await page.goto(index ? `https://127.0.0.1:${head.address('https').port}/` : `http://localhost:${head.address().port}/`);
    baseline.push(await page.evaluate(async () => {
      const pc = new RTCPeerConnection({ iceServers: [] });
      const result = { generated: 0, complete: false, timedOut: false };
      try {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => { result.timedOut = true; resolve(); }, 4000);
          const finish = () => { result.complete = true; clearTimeout(timer); resolve(); };
          pc.onicecandidate = event => event.candidate ? result.generated++ : finish();
          pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === 'complete') finish(); };
          pc.createDataChannel('control');
          pc.setLocalDescription().catch(error => { clearTimeout(timer); reject(error); });
        });
        return result;
      } finally { pc.close(); }
    }));
    assert.deepEqual(baseline[index], { generated: 0, complete: true, timedOut: false }, 'the control must reproduce completed gathering with zero candidates');
    await page.evaluate(async index => {
      const { MeshClient } = await import('/src/mesh.js');
      const canvas = document.createElement('canvas'); canvas.width = 320; canvas.height = 180;
      const drawing = canvas.getContext('2d'); let frame = 0;
      const paint = () => { drawing.fillStyle = index ? '#114477' : '#772244'; drawing.fillRect(0, 0, 320, 180); drawing.fillStyle = '#ffffff'; drawing.font = '20px sans-serif'; drawing.fillText(`STUN test ${index}: ${frame++}`, 10, 90); };
      paint(); const timer = setInterval(paint, 125);
      const audio = new AudioContext(); await audio.resume();
      const oscillator = audio.createOscillator(), gain = audio.createGain(), destination = audio.createMediaStreamDestination();
      oscillator.frequency.value = 330 + index * 220; gain.gain.value = 0.03;
      oscillator.connect(gain).connect(destination); oscillator.start();
      const stream = new MediaStream([...canvas.captureStream(8).getVideoTracks(), ...destination.stream.getAudioTracks()]);
      const mesh = new MeshClient(); let frames = 0;
      mesh.addEventListener('frame', ({ detail }) => { frames++; mesh.markRendered(detail.peerId); detail.frame.close(); });
      window.__stunProof = { mesh, audio, oscillator, timer, stream, frames: () => frames };
      await mesh.join({ url: location.href, room: 'stun-restricted-profile', name: `Restricted synthetic ${index}`, stream });
    }, index);
  }
  let failure;
  try {
    await Promise.all(pages.map(page => page.waitForFunction(() => {
      const { mesh, frames } = window.__stunProof;
      return mesh.stats.channels === 1 && mesh.stats.decodedAudio > 8 && mesh.stats.decodedVideo > 5 && mesh.stats.audioLevel > 0.001 && frames() > 5;
    }, null, { timeout: 20_000 })));
  } catch (error) { failure = error; }
  const peers = await Promise.all(pages.map(page => page.evaluate(async () => {
    const { mesh, frames } = window.__stunProof;
    return { origin: location.origin, diagnostics: mesh.diagnostics(), transport: await mesh.getTransportStats(), renderedFrames: frames() };
  })));
  const health = await fetch(`http://127.0.0.1:${head.address().port}/health`).then(result => result.json());
  assert.equal(health.socketRuntime, 'king'); assert.equal(health.kingExtensionUsed, true);
  const proof = { completed: new Date().toISOString(), scope: 'Two isolated Chrome processes on one physical computer; synthetic media; restrictive profile preference',
    sandbox: true, externalServices: false, browser: contexts[0].browser().version(), health, baseline, peers, errors };
  await mkdir('test-results', { recursive: true });
  await writeFile('test-results/stun-restricted-profile-proof.json', JSON.stringify(proof, null, 2));
  console.log('STUN_RESTRICTED_PROFILE_PROOF', JSON.stringify({ baseline, peers: peers.map(peer => ({ channels: peer.diagnostics.stats.channels, decodedAudio: peer.diagnostics.stats.decodedAudio,
    decodedVideo: peer.diagnostics.stats.decodedVideo, audioLevel: peer.diagnostics.stats.audioLevel, renderedFrames: peer.renderedFrames,
    candidates: peer.diagnostics.links.map(link => link.candidates), transport: peer.transport })), errors }));
  if (failure) throw failure;
  assert.deepEqual(errors, []);
  assert.ok(peers.reduce((sum, peer) => sum + (peer.diagnostics.links[0]?.candidates.localTypes.srflx || 0), 0) >= 1,
    'local discovery must produce an advertised server-reflexive candidate');
  for (const peer of peers) {
    assert.equal(peer.diagnostics.links.length, 1);
    assert.equal(peer.diagnostics.links[0].candidates.localTypes.host ?? 0, 0);
    assert.equal(peer.diagnostics.links[0].candidates.remoteTypes.host ?? 0, 0);
    const selected = peer.transport.links[0];
    assert.ok(selected.selected);
    // The inbound endpoint can connect through a peer-reflexive candidate
    // before advertising one of its own. Verify the actual selected pair,
    // rather than requiring redundant candidate events from both endpoints.
    assert.ok(['srflx', 'prflx'].includes(selected.localCandidateType));
    assert.ok(['srflx', 'prflx'].includes(selected.remoteCandidateType));
    assert.ok([selected.localCandidateType, selected.remoteCandidateType].includes('srflx'));
    assert.equal(selected.protocol, 'udp');
    assert.ok(selected.bytesSent > 0 && selected.bytesReceived > 0);
    assert.ok(peer.diagnostics.stats.audioLevel > 0.001, 'decoded remote synthetic audio has measurable RMS');
  }
  await Promise.all(pages.map(page => page.evaluate(async () => {
    const state = window.__stunProof;
    await state.mesh.leave(); clearInterval(state.timer); state.stream.getTracks().forEach(track => track.stop()); state.oscillator.stop(); await state.audio.close();
  })));
});
