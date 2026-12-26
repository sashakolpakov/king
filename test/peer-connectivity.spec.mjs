import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { createCoordinator } from '../server/coordinator.mjs';
import { resolvePhpRuntime } from '../desktop/runtime.cjs';

test('peer-only mesh discovers blocked links and delivers fresh media after repair', { timeout: 120_000 }, async t => {
  const proof = { at: new Date().toISOString(), passed: false, stages: [], errors: [],
    scope: 'One computer, four sandboxed Chrome contexts, generated canvas/tone media. Selected pairs lose candidate exchange in the test harness. This is not a real NAT/firewall or WAN test.' };
  const pages = [];
  const counters = async () => Promise.all(pages.map(page => page.evaluate(async () => {
    const { mesh } = window.__kingrt, { media } = mesh;
    return { id: mesh.id, epoch: mesh.epoch, connectivity: mesh.connectivity,
      audio: Object.fromEntries([...media.audioPeers].map(([id, peer]) => [id, peer.completed])),
      video: Object.fromEntries([...media.videoPeers].map(([id, peer]) => [id, peer.decoded])),
      rendered: Object.fromEntries([...document.querySelectorAll('.tile[data-peer] canvas')].map(canvas =>
        [canvas.closest('[data-peer]').dataset.peer, Number(canvas.dataset.frames)])),
      links: [...mesh.links.values()].map(link => ({ id: link.id, open: link.channel?.readyState === 'open' })),
      forwarded: mesh.stats.forwarded, repairRequests: mesh.diagnosticCounts['repair-request'] || 0, suppressedCandidates: window.__routeProof.suppressedCandidates,
      transport: await mesh.getTransportStats(), iibin: mesh.diagnostics().protocol.iibin, diagnostics: mesh.diagnostics().recent };
  })));
  async function fresh(previous, ids) {
    await Promise.all(pages.filter((_, index) => ids.includes(previous[index].id)).map(page => {
      return page.waitForFunction(({ previous, ids }) => {
        const app = window.__kingrt, { mesh } = app, { media } = mesh;
        const before = previous.find(value => value.id === mesh.id);
        if (!app.joined || !before || mesh.security?.diagnostics().state !== 'ready') return false;
        return ids.filter(id => id !== mesh.id).every(id => {
          const audio = media.audioPeers.get(id), video = media.videoPeers.get(id);
          const canvas = document.querySelector(`.tile[data-peer="${id}"] canvas`);
          return audio?.completed >= (before.audio[id] || 0) + 3 && video?.decoded >= (before.video[id] || 0) + 3 &&
            Number(canvas?.dataset.frames) >= (before.rendered[id] || 0) + 3 &&
            Date.now() - audio.lastCompletedAt < 3000 && Date.now() - (mesh.renderTimes.get(id) || 0) < 3000;
        });
      }, { previous, ids }, { timeout: 12_000, polling: 250 });
    }));
  }
  async function stage(name) {
    const observations = await counters();
    for (const receiver of observations) {
      assert.equal(receiver.iibin.backend, 'king-iibin-wasm');
      assert.ok(receiver.iibin.encodes > 0 && receiver.iibin.decodes > 0);
    }
    for (const receiver of observations) for (const link of receiver.transport.links.filter(link => link.selected)) {
      assert.ok(['host', 'srflx', 'prflx'].includes(link.localCandidateType));
      assert.ok(['host', 'srflx', 'prflx'].includes(link.remoteCandidateType));
    }
    proof.stages.push({ name, observations });
    console.log('PEER_CONNECTIVITY_STAGE', name);
    return observations;
  }
  async function blockPair(a, b) {
    await Promise.all([[a, b], [b, a]].map(([from, to]) => pages[from].evaluate(name => {
      window.__routeProof.blockedNames.add(name);
      const mesh = window.__kingrt.mesh, peer = [...mesh.peers.values()].find(peer => peer.name === name);
      const record = mesh.links.get(peer.id);
      // A native close event invokes the product's repair path. Neither a
      // repair message nor a replacement topology is injected by this fixture.
      record?.channel?.close(); record?.pc.close();
    }, `Route peer ${to}`)));
  }
  try {
    const runtime = resolvePhpRuntime({ packaged: false, root: fileURLToPath(new URL('../', import.meta.url)) });
    assert.equal(runtime.socketRuntime, 'king'); assert.equal(runtime.requireKingExtension, true);
    const head = createCoordinator({ ...runtime, port: 0, host: '127.0.0.1' });
    await head.start(); t.after(() => head.stop());
    const base = `http://localhost:${head.address().port}`;
    const config = await fetch(`${base}/api/config`).then(response => response.json());
    assert.equal(config.connectivityPolicy, 'peer-only'); assert.deepEqual(config.iceServers, []);
    const health = await fetch(`${base}/health`).then(response => response.json());
    assert.equal(health.kingExtensionUsed, true); assert.equal(health.mediaRelay, false);
    proof.health = health;
    const browser = await chromium.launch({ ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}),
      headless: true, chromiumSandbox: true, args: ['--enable-automation', '--autoplay-policy=no-user-gesture-required', '--mute-audio',
        '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'] });
    t.after(() => browser.close());
    proof.browser = browser.version();
    const cdp = await browser.newBrowserCDPSession();
    const command = await cdp.send('Browser.getBrowserCommandLine'); await cdp.detach();
    assert.ok(!command.arguments.includes('--no-sandbox'));
    proof.browserSandboxEnabled = true;
    for (let index = 0; index < 4; index++) {
      const context = await browser.newContext(), page = await context.newPage(); pages.push(page);
      page.on('pageerror', error => proof.errors.push({ index, name: error.name, message: error.message.slice(0, 240) }));
      await page.goto(`${base}/?room=peer-route-proof`);
      await page.evaluate(async index => {
        const app = window.__kingrt, { mesh } = app;
        const route = window.__routeProof = { blockedNames: new Set(index < 2 ? [`Route peer ${1 - index}`] : []), suppressedCandidates: 0 };
        const send = mesh.sendSignal.bind(mesh);
        mesh.sendSignal = message => {
          if (message.type === 'signal' && route.blockedNames.has(mesh.peers.get(message.to)?.name)) {
            if (message.candidate) { route.suppressedCandidates++; return true; }
            if (message.description) message = { ...message, description: { ...message.description,
              sdp: message.description.sdp.split(/(?<=\n)/).filter(line => !/^a=(?:candidate:|end-of-candidates)/.test(line)).join('') } };
          }
          return send(message);
        };
        const canvas = document.createElement('canvas'); canvas.width = 320; canvas.height = 192;
        const paint = canvas.getContext('2d'); let frame = 0;
        const draw = () => {
          paint.fillStyle = `hsl(${index * 75}, 40%, 35%)`; paint.fillRect(0, 0, 320, 192);
          paint.fillStyle = '#ffffff'; paint.fillRect((frame++ * 5) % 270, 70, 40, 40);
          paint.font = '20px sans-serif'; paint.fillText(`Route peer ${index}`, 10, 30);
        };
        draw(); const timer = setInterval(draw, 1000 / 12);
        const audio = new AudioContext(), output = audio.createMediaStreamDestination(), oscillator = audio.createOscillator(), gain = audio.createGain();
        gain.gain.value = 0.03; oscillator.frequency.value = 300 + index * 150;
        oscillator.connect(gain).connect(output); oscillator.start(); await audio.resume();
        const stream = new MediaStream([...canvas.captureStream(12).getVideoTracks(), ...output.stream.getAudioTracks()]);
        Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { configurable: true, value: async () => stream });
        window.__routeCapture = { stream, timer, oscillator, audio };
      }, index);
      await page.locator('#name').fill(`Route peer ${index}`); await page.locator('#join').click();
      await page.waitForFunction(() => window.__kingrt.joined, null, { timeout: 12_000 });
    }
    const initial = await counters(), ids = initial.map(peer => peer.id);
    await fresh(initial, ids);
    await Promise.all([0, 1].map(index => pages[index].waitForFunction(other => {
      const mesh = window.__kingrt.mesh;
      return !mesh.neighbors.has(other);
    }, ids[1 - index], { timeout: 35_000, polling: 250 })));
    const discovered = await stage('blocked-pair-discovered');
    assert.ok(discovered[0].repairRequests + discovered[1].repairRequests > 0);
    assert.ok(discovered[0].suppressedCandidates > 0 && discovered[1].suppressedCandidates > 0);
    assert.ok(discovered[0].forwarded + discovered[1].forwarded + discovered[2].forwarded + discovered[3].forwarded > 0);
    await fresh(discovered, ids);
    const beforeRepair = await counters();
    await blockPair(0, 2);
    await Promise.all([0, 2].map(index => pages[index].waitForFunction(({ other, epoch }) => {
      const mesh = window.__kingrt.mesh;
      return mesh.epoch > epoch && !mesh.neighbors.has(other);
    }, { other: ids[index === 0 ? 2 : 0], epoch: beforeRepair[index].epoch }, { timeout: 12_000, polling: 250 })));
    const repaired = await stage('second-link-repaired');
    assert.deepEqual(repaired[0].links.filter(link => link.open).map(link => link.id), [ids[3]], 'peer zero now reaches the room only through peer three');
    await fresh(repaired, ids);
    await stage('fresh-media-after-repair');
    await blockPair(0, 3);
    await pages[0].waitForFunction(() => window.__kingrt.mesh.connectivity === 'unreachable' &&
      document.getElementById('room-status').textContent.includes('No peer connection is available'), null, { timeout: 50_000, polling: 250 });
    const isolated = await stage('isolated-peer-reported');
    assert.equal(isolated[0].connectivity, 'unreachable');
    assert.ok(isolated[0].links.every(link => !link.open));
    await fresh(isolated, ids.slice(1));
    await stage('remaining-peers-still-deliver');
    assert.deepEqual(proof.errors, []);
    proof.passed = true;
  } catch (error) {
    proof.failure = `${error.name}: ${error.message}`;
    if (pages.length) {
      try { proof.failureObservations = await counters(); } catch {}
    }
    throw error;
  } finally {
    proof.completed = new Date().toISOString();
    await mkdir(new URL('../test-results/', import.meta.url), { recursive: true });
    await writeFile(new URL('../test-results/peer-connectivity-proof.json', import.meta.url), `${JSON.stringify(proof, null, 2)}\n`);
  }
});
