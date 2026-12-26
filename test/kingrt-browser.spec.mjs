import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { chromium } from '@playwright/test';
import { createCoordinator } from '../server/coordinator.mjs';
import { resolvePhpRuntime } from '../desktop/runtime.cjs';

const maximum = Number(process.env.KINGRT_BROWSER_MAX_PEERS || 10);
// The documented acceptance exercises the real King extension. Streams are an
// explicit development fixture and cannot silently stand in for native proof.
const native = process.env.KINGRT_BROWSER_NATIVE !== '0';
const browserProcesses = Number(process.env.KINGRT_BROWSER_PROCESSES || (maximum === 3 ? 1 : 3));
const profileOnly = process.env.KINGRT_BROWSER_PROFILE === '1';
const profileJavaScript = process.env.KINGRT_BROWSER_PROFILE_JS === '1';
const onsetOnly = process.env.KINGRT_BROWSER_ONSET === '1';
const scaleOnset = process.env.KINGRT_BROWSER_ONSET_SCALE === '1';
const fidelity = process.env.KINGRT_BROWSER_FIDELITY === '1';
assert.ok([3, 10].includes(maximum) || profileOnly && maximum === 6 || onsetOnly && maximum === 9, 'Invalid maximum for the selected acceptance/profiling mode');
assert.ok([1, 3].includes(browserProcesses), 'KINGRT_BROWSER_PROCESSES must be 1 or 3');
assert.ok(!scaleOnset || onsetOnly && maximum === 10 && !profileJavaScript, 'Lean scale mode requires ONSET=1, MAX_PEERS=10 and no JavaScript profiler');
assert.ok(!fidelity || maximum === 3 && !profileOnly && !onsetOnly, 'Pixel fidelity mode is limited to the three-peer acceptance');

const scenario = scaleOnset ? 'original native King/WLVC acceptance: eight baseline, ninth fresh coverage, ten quality and recovery'
  : onsetOnly ? 'original KingRT targeted eight-to-nine JavaScript onset profile'
    : profileOnly ? 'original KingRT bounded staged scaling profile'
      : `original PHP sessions, WLVC, Opus and protected IIBIN gossip work at ${maximum === 3 ? 'one and three' : 'one, three and ten'} participants`;
test(scenario, { timeout: scaleOnset ? 120000 : profileOnly ? maximum === 6 ? 60000 : 100000 : 90000 }, async t => {
  const proof = { started: new Date().toISOString(), scope: 'One physical computer, isolated Chrome contexts, canvas/tone capture only; no real camera/microphone, physical speaker or Wi-Fi claim',
    maximum, nativeRequired: native, browserProcesses, profileOnly, onsetOnly, scaleOnset, fidelity,
    wireInspection: onsetOnly ? 'IIBIN magic only; no deep packet inspection' : 'Sampled IIBIN, KPMF and key-signal metadata',
    contextOwners: [], progress: [], stages: [], errors: [], passed: false };
  const bounded = async (promise, label, milliseconds) => {
    let timer;
    try { return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error(`Host deadline: ${label} (${milliseconds}ms)`)), milliseconds);
    })]); } finally { clearTimeout(timer); }
  };
  async function checkpoint(phase, extra = {}) {
    proof.progress.push({ phase, at: Date.now(), joinedContexts: proof.contextOwners.length, ...extra });
    await mkdir(new URL('../test-results/', import.meta.url), { recursive: true });
    await writeFile(new URL('../test-results/kingrt-browser-progress.json', import.meta.url), `${JSON.stringify(proof, null, 2)}\n`);
  }
  const runtime = native ? resolvePhpRuntime({ packaged: false, root: fileURLToPath(new URL('../', import.meta.url)) })
    : { socketRuntime: 'streams', requireKingExtension: false };
  if (native) {
    assert.equal(runtime.socketRuntime, 'king', 'Native acceptance cannot use a development streams override');
    assert.equal(runtime.requireKingExtension, true);
  }
  const head = createCoordinator({ port: 0, host: '127.0.0.1', ...runtime });
  await head.start(); t.after(() => head.stop());
  const base = `http://localhost:${head.address().port}`, url = `${base}/?room=original-kingrt-proof`;
  const browsers = [];
  t.after(() => Promise.all(browsers.map(browser => browser.close())));
  async function launchBrowser() {
    const browser = await chromium.launch({ ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}), headless: true, chromiumSandbox: true, timeout: 10000,
      args: ['--enable-automation', '--mute-audio', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'] });
    browsers.push(browser);
    const cdp = await browser.newBrowserCDPSession(), command = await cdp.send('Browser.getBrowserCommandLine');
    assert.ok(!command.arguments.includes('--no-sandbox')); await cdp.detach();
    return browser;
  }
  const browser = await launchBrowser();
  proof.browser = browser.version(); proof.sandbox = true;
  const pages = [], requests = [];
  const generatedReferences = new Map(), fidelityPaths = new Map();
  let capturedReferences = 0, missingReferences = 0;

  async function processSnapshot() {
    const at = Date.now(), processes = (await Promise.all(browsers.map(async (browser, browserIndex) => {
      let cdp;
      try { cdp = await bounded(browser.newBrowserCDPSession(), 'owned process session', 1500); }
      catch (error) { return [{ browserIndex, type: 'unresponsive', id: null, cpuTime: null, error: error.message }]; }
      try { const report = await bounded(cdp.send('SystemInfo.getProcessInfo'), 'owned process sample', 1500);
        return report.processInfo.map(({ id, type, cpuTime }) => ({ browserIndex, id, type, cpuTime }));
      } catch (error) { return [{ browserIndex, type: 'unresponsive', id: null, cpuTime: null, error: error.message }]; }
      finally { cdp.detach().catch(() => {}); }
    }))).flat();
    return { at, processes };
  }

  async function compactSnapshots() {
    return Promise.all(pages.map((page, index) => bounded(page.evaluate(() => {
      const mesh = window.__kingrt.mesh, media = mesh.media;
      return { at: Date.now(), id: mesh.id, state: mesh.state, stats: { ...mesh.stats }, profile: mesh.diagnostics().media?.videoProfile,
        security: mesh.security?.diagnostics(),
        audio: [...(media?.audioPeers || [])].map(([id, peer]) => ({ id, completed: peer.completed, received: peer.received,
          queued: peer.packets.size, lastCompletedAt: peer.lastCompletedAt })),
        video: [...(media?.videoPeers || [])].map(([id, peer]) => ({ id, decoded: peer.decoded, queued: peer.queue.size, lastDecodedAt: peer.lastDecodedAt })),
        rendered: Object.fromEntries([...document.querySelectorAll('.tile[data-peer] canvas')].map(canvas =>
          [canvas.closest('[data-peer]').dataset.peer, Number(canvas.dataset.frames)])),
        links: [...mesh.links].map(([id, link]) => ({ id, bufferedAmount: link.channel?.bufferedAmount, queue: link.sender?.diagnostics() })) };
    }), 'compact receiver snapshot', 1000).then(snapshot => ({ index, ...snapshot })).catch(error => ({ index, error: error.message }))));
  }

  async function profileMainJavaScript() {
    // CDP does not supply a stable renderer-PID -> page mapping. The oldest
    // active page is selected explicitly, not asserted to own the hottest PID.
    const pageIndex = 0, started = Date.now();
    const cdp = await bounded(pages[pageIndex].context().newCDPSession(pages[pageIndex]), 'CPU profile session', 1500);
    try {
      await bounded(cdp.send('Profiler.enable'), 'CPU profile enable', 1000);
      await cdp.send('Profiler.setSamplingInterval', { interval: 1000 });
      await bounded(cdp.send('Profiler.start'), 'CPU profile start', 1000);
      await delay(1000);
      const { profile } = await bounded(cdp.send('Profiler.stop'), 'CPU profile stop', 1500);
      const url = value => { try { return new URL(value).pathname; } catch { return value === '' ? '' : '[native-or-evaluated-script]'; } };
      for (const node of profile.nodes) node.callFrame.url = url(node.callFrame.url);
      const nodes = new Map(profile.nodes.map(node => [node.id, node])), time = new Map();
      for (let index = 0; index < (profile.samples || []).length; index++) {
        const id = profile.samples[index]; time.set(id, (time.get(id) || 0) + (profile.timeDeltas?.[index] || 0));
      }
      const hottestFunctions = [...time].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([id, micros]) => ({
        functionName: nodes.get(id)?.callFrame.functionName, url: nodes.get(id)?.callFrame.url,
        lineNumber: nodes.get(id)?.callFrame.lineNumber, sampledMilliseconds: micros / 1000,
      }));
      const file = 'kingrt-six-representative-main.cpuprofile';
      await writeFile(new URL(`../test-results/${file}`, import.meta.url), `${JSON.stringify(profile)}\n`);
      proof.javaScriptProfile = { started, completed: Date.now(), pageIndex, participants: 6, selection: 'oldest active page; renderer PID mapping unavailable',
        sampledOutsideQualityInterval: true, file, hottestFunctions };
    } finally {
      await bounded(cdp.send('Profiler.disable'), 'CPU profile disable', 1000).catch(() => {});
      cdp.detach().catch(() => {});
    }
    await checkpoint('javascript-profile-complete');
  }

  async function profileNinthJoin() {
    const started = Date.now(), pageIndex = 0;
    const cdp = await bounded(pages[pageIndex].context().newCDPSession(pages[pageIndex]), 'onset CPU profile session', 1500);
    let joiningError;
    await checkpoint('before-ninth-profile', { processes: await processSnapshot() });
    try {
      await bounded(cdp.send('Profiler.enable'), 'onset profiler enable', 1000);
      await cdp.send('Profiler.setSamplingInterval', { interval: 1000 });
      await bounded(cdp.send('Profiler.start'), 'onset profiler start', 1000);
      await checkpoint('ninth-profile-started');
      try { await addPeer(8); await delay(4000); }
      catch (error) { joiningError = error; proof.ninthJoinError = error.message; }
      const { profile } = await bounded(cdp.send('Profiler.stop'), 'onset profiler stop', 5000);
      const times = new Map(), nodes = new Map(profile.nodes.map(node => [node.id, node]));
      for (const node of profile.nodes) {
        try { node.callFrame.url = new URL(node.callFrame.url).pathname; }
        catch { node.callFrame.url = node.callFrame.url ? '[native-or-evaluated-script]' : ''; }
      }
      for (let index = 0; index < (profile.samples || []).length; index++) {
        const id = profile.samples[index]; times.set(id, (times.get(id) || 0) + (profile.timeDeltas?.[index] || 0));
      }
      const file = 'kingrt-ninth-join-representative-main.cpuprofile';
      await writeFile(new URL(`../test-results/${file}`, import.meta.url), `${JSON.stringify(profile)}\n`);
      proof.onsetProfile = { started, completed: Date.now(), pageIndex, selection: 'oldest active page; renderer PID mapping unavailable', file,
        functions: [...times].sort((a, b) => b[1] - a[1]).slice(0, 30).map(([id, microseconds]) => ({
          ...nodes.get(id).callFrame, sampledMilliseconds: microseconds / 1000,
        })) };
    } finally {
      await bounded(cdp.send('Profiler.disable'), 'onset profiler disable', 1000).catch(() => {});
      cdp.detach().catch(() => {});
      proof.onsetSnapshots = await compactSnapshots();
      await checkpoint('ninth-profile-finished', { processes: await processSnapshot() });
    }
    if (joiningError) throw joiningError;
  }

  async function heapSnapshot(includeWorkers = false) {
    const pagesHeap = await Promise.all(pages.map(async (page, index) => {
      try { return { index, ...await bounded(page.evaluate(() => ({
        usedJSHeapSize: performance.memory?.usedJSHeapSize ?? null, totalJSHeapSize: performance.memory?.totalJSHeapSize ?? null,
        jsHeapSizeLimit: performance.memory?.jsHeapSizeLimit ?? null,
      })), 'page heap', 1000) }; } catch (error) { return { index, error: error.message }; }
    }));
    const workers = [];
    if (!includeWorkers) return { pages: pagesHeap, workers, workersNotRequested: true };
    const deadline = Date.now() + 3000;
    const remaining = () => Math.max(1, Math.min(1000, deadline - Date.now()));
    for (let browserIndex = 0; browserIndex < browsers.length; browserIndex++) {
      if (Date.now() >= deadline) break;
      const cdp = await bounded(browsers[browserIndex].newBrowserCDPSession(), 'worker session', remaining()).catch(() => null);
      if (!cdp) continue;
      try {
        const { targetInfos } = await bounded(cdp.send('Target.getTargets'), 'worker targets', remaining());
        for (const target of targetInfos.filter(value => value.type === 'worker' && new URL(value.url).pathname === '/src/codecs/wlvc-worker.js')) {
          if (Date.now() >= deadline) break;
          let sessionId, listener;
          try {
            ({ sessionId } = await bounded(cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: false }), 'worker attach', remaining()));
            const result = new Promise((resolve, reject) => {
              listener = event => { if (event.sessionId !== sessionId) return; const message = JSON.parse(event.message);
                if (message.id === 1) message.error ? reject(Error(message.error.message)) : resolve(message.result); };
              cdp.on('Target.receivedMessageFromTarget', listener);
            });
            await bounded(cdp.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id: 1, method: 'Runtime.getHeapUsage' }) }), 'worker heap request', remaining());
            workers.push({ browserIndex, ...await bounded(result, 'worker heap', remaining()) });
          } catch (error) { workers.push({ browserIndex, error: error.message }); }
          finally { if (listener) cdp.off('Target.receivedMessageFromTarget', listener); if (sessionId) cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {}); }
        }
      } catch (error) { workers.push({ browserIndex, error: error.message }); }
      finally { cdp.detach().catch(() => {}); }
    }
    return { pages: pagesHeap, workers, partial: Date.now() >= deadline };
  }

  async function verifyHeadRejectsData() {
    const headers = { Origin: base };
    const resolved = await (await fetch(`${base}/api/calls/resolve/head-control-only-proof`, { headers })).json();
    const call = resolved.result.call;
    const response = await fetch(`${base}/api/call-access/${call.id}/session`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ guest_name: 'Synthetic control probe' }) });
    assert.equal(response.status, 200);
    const { session } = (await response.json()).result;
    const query = new URLSearchParams({ room: call.room_id, call_id: call.id, session: session.id });
    const socket = new WebSocket(`${base.replace('http:', 'ws:')}/ws?${query}`, { origin: base });
    t.after(() => socket.terminate());
    const messages = [], waiters = new Set();
    socket.on('message', data => {
      const message = JSON.parse(data.toString());
      for (const waiter of waiters) if (waiter.predicate(message)) { waiters.delete(waiter); clearTimeout(waiter.timer); waiter.resolve(message); return; }
      messages.push(message);
    });
    const next = predicate => {
      const index = messages.findIndex(predicate); if (index >= 0) return Promise.resolve(messages.splice(index, 1)[0]);
      return new Promise((resolve, reject) => { const waiter = { resolve, predicate };
        waiter.timer = setTimeout(() => { waiters.delete(waiter); reject(Error('PHP head rejection timed out')); }, 2500); waiters.add(waiter); });
    };
    await once(socket, 'open'); await next(message => message.type === 'system/welcome');
    proof.headRejections = [];
    for (const type of ['sfu/frame', 'chat/send', 'media-security/sender-key']) {
      socket.send(JSON.stringify({ type, payload: 'synthetic rejection probe' }));
      const rejected = await next(message => message.type === 'system/error');
      assert.equal(rejected.code, 'unsupported_message'); proof.headRejections.push({ type, code: rejected.code });
    }
    const closing = once(socket, 'close'); socket.send(Buffer.from([87, 76, 86, 67]));
    const rejected = await next(message => message.type === 'system/error'); assert.equal(rejected.code, 'media_not_supported');
    assert.equal((await closing)[0], 1003); proof.headRejections.push({ type: 'binary', code: rejected.code });
  }

  async function addPeer(index, denied = false) {
    await checkpoint('before-peer-join', { index });
    return bounded(addPeerInner(index, denied), `complete peer${index + 1} join phase`, 20000);
  }

  async function addPeerInner(index, denied = false) {
    const owner = browserProcesses === 1 ? 0 : index < 4 ? 0 : index < 7 ? 1 : 2;
    while (browsers.length <= owner) await launchBrowser();
    const context = await bounded(browsers[owner].newContext({ viewport: { width: 1280, height: 900 } }), 'context creation', 5000);
    if (!denied) proof.contextOwners.push(owner);
    await context.addInitScript(({ index, onsetOnly, fidelity }) => {
      const wire = window.__kingrtWire = { binary: 0, iibin: 0, invalid: 0, inspectionErrors: 0, kinds: {}, protectedAudio: 0, protectedVideo: 0,
        protectedChat: 0, unprotectedPayloads: 0, decoderBackends: {}, keySignals: {}, headSent: {}, headReceived: {}, forbiddenHead: 0, nativeCodecCalls: 0, nativeAudioCodecCalls: 0, syntheticCaptureCalls: 0, inspectUntil: 0 };
      for (const name of ['VideoEncoder', 'VideoDecoder']) Object.defineProperty(window, name, { configurable: true, value: class {
        constructor() { wire.nativeCodecCalls++; throw Error(`Browser ${name} is forbidden in original KingRT acceptance`); }
        static isConfigSupported() { wire.nativeCodecCalls++; throw Error(`Browser ${name} probing is forbidden`); }
      } });
      for (const name of ['AudioEncoder', 'AudioDecoder']) {
        const Native = window[name];
        Object.defineProperty(window, name, { configurable: true, value: class extends Native {
          constructor(...args) { super(...args); wire.nativeAudioCodecCalls++; }
        } });
      }
      const NativeSocket = window.WebSocket, sendControl = NativeSocket.prototype.send;
      NativeSocket.prototype.send = function (data) {
        try {
          const message = JSON.parse(data), type = message.type; wire.headSent[type] = (wire.headSent[type] || 0) + 1;
          if (/^(?:sfu\/|chat\/|media-security\/|media\/security\/)/.test(type || '')) wire.forbiddenHead++;
        } catch { wire.forbiddenHead++; }
        return sendControl.call(this, data);
      };
      window.WebSocket = class extends NativeSocket {
        constructor(...args) {
          super(...args);
          this.addEventListener('message', ({ data }) => {
            try {
              const message = JSON.parse(data), type = message.type; wire.headReceived[type] = (wire.headReceived[type] || 0) + 1;
              if (type === 'system/welcome') wire.phpWelcome = { head: message.runtime?.head, extension: message.runtime?.king_extension,
                adapter: message.runtime?.socket_adapter, extensionUsed: message.runtime?.king_extension_used,
                mediaRelay: message.runtime?.media_relay, chatRelay: message.runtime?.chat_relay };
            } catch {}
          });
        }
      };
      const sendData = RTCDataChannel.prototype.send;
      RTCDataChannel.prototype.send = function (data) {
        const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
        wire.binary++;
        if (bytes?.[0] === 73 && bytes[1] === 73 && bytes[2] === 66 && bytes[3] === 1) wire.iibin++; else wire.invalid++;
        // Sample protocol metadata during readiness. Steady quality measurement
        // does not repeatedly deserialize every forwarded packet.
        if (!onsetOnly && window.__inspectKingPacket && (Date.now() < wire.inspectUntil ||
          (!wire.protectedAudio || !wire.protectedVideo || !wire.keySignals['media-security/sender-key']) && (wire.binary < 20 || wire.binary % 32 === 0))) {
          try { window.__inspectKingPacket(data); } catch { wire.inspectionErrors++; }
        }
        return sendData.call(this, data);
      };
      Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { configurable: true, value: async constraints => {
        wire.syntheticCaptureCalls++;
        const canvas = document.createElement('canvas'); canvas.width = fidelity ? 640 : 320; canvas.height = fidelity ? 360 : 192;
        const paint = canvas.getContext('2d'), gradient = paint.createLinearGradient(0, 0, 320, 192);
        gradient.addColorStop(0, `hsl(${index * 31}, 50%, 30%)`); gradient.addColorStop(1, '#99b4c8');
        let frame = 0;
        const draw = () => {
          if (fidelity) {
            const t = frame++ / 12;
            paint.fillStyle = '#19202c'; paint.fillRect(0, 0, 640, 360);
            for (let bar = 0; bar < 8; bar++) { paint.fillStyle = ['#bba8ff', '#78c0cf', '#e2be76', '#dc8ca1'][bar % 4]; paint.fillRect((bar * 100 + t * 45) % 740 - 100, 220, 60, 130); }
            paint.fillStyle = '#eeeaff'; paint.font = 'bold 54px sans-serif'; paint.fillText('SPUTNIK', 40, 90);
            paint.font = '23px monospace'; paint.fillText(`LOCAL TEST PEER · ${t.toFixed(1)} s`, 40, 137);
            paint.fillStyle = '#78c0cf'; paint.beginPath(); paint.arc(520, 90, 20 + Math.sin(t * 3) * 8, 0, Math.PI * 2); paint.fill();
            return;
          }
          paint.fillStyle = gradient; paint.fillRect(0, 0, 320, 192);
          paint.fillStyle = '#e77555'; paint.fillRect((frame++ * 3) % 260, 60, 60, 65);
          paint.fillStyle = '#ffffff'; paint.font = '18px sans-serif'; paint.fillText(`Synthetic ${index + 1}`, 12, 30); };
        draw(); const timer = setInterval(draw, fidelity ? 1000 / 12 : 80), video = canvas.captureStream(12);
        const audio = new AudioContext(), destination = audio.createMediaStreamDestination(), oscillator = audio.createOscillator(), gain = audio.createGain();
        oscillator.frequency.value = 300 + index * 27; gain.gain.value = .05;
        oscillator.connect(gain).connect(destination); oscillator.start(); await audio.resume();
        const stream = new MediaStream([...(constraints.video ? video.getVideoTracks() : []), ...(constraints.audio ? destination.stream.getAudioTracks() : [])]);
        for (const track of stream.getTracks()) {
          const stop = track.stop.bind(track);
          track.stop = () => { stop(); if (stream.getTracks().every(value => value.readyState === 'ended')) {
            clearInterval(timer); oscillator.stop(); audio.close().catch(() => {});
          } };
        }
        return stream;
      } });
    }, { index, onsetOnly, fidelity });
    const page = await context.newPage(); if (!denied) pages.push(page);
    if (fidelity) {
      await page.exposeFunction('__registerGeneratedReference', ({ origin, timestamp, pixels }) => {
        generatedReferences.set(`${origin}:${timestamp}`, Buffer.from(pixels, 'base64')); capturedReferences++;
        while (generatedReferences.size > 96) generatedReferences.delete(generatedReferences.keys().next().value);
      });
      await page.exposeFunction('__verifyGeneratedPixels', ({ origin, receiver, timestamp, pixels }) => {
        const reference = generatedReferences.get(`${origin}:${timestamp}`);
        if (!reference) { missingReferences++; return; }
        const decoded = Buffer.from(pixels, 'base64'); assert.equal(decoded.length, reference.length);
        let squared = 0;
        for (let pixel = 0; pixel < reference.length; pixel++) if (pixel % 4 !== 3) squared += (reference[pixel] - decoded[pixel]) ** 2;
        const psnr = 10 * Math.log10(255 ** 2 / (squared / (reference.length * 3 / 4)));
        const path = `${origin}->${receiver}`, sample = fidelityPaths.get(path) || { origin, receiver, samples: 0, minimumPSNR: Infinity };
        sample.samples++; sample.minimumPSNR = Math.min(sample.minimumPSNR, psnr); fidelityPaths.set(path, sample);
      });
    }
    page.on('pageerror', error => proof.errors.push({ index, message: error.message.slice(0, 300), stack: String(error.stack || '').slice(0, 1500) }));
    page.on('request', request => { const path = new URL(request.url()).pathname; if (path.startsWith('/api/')) requests.push({ index, path, method: request.method() }); });
    await bounded(page.goto(url), 'page navigation', 10000);
    await bounded(page.waitForFunction(() => window.__kingrt?.mesh, null, { timeout: 10000, polling: 250 }), 'application load', 11000);
    await page.evaluate(async fidelity => {
      const { parsePacket, KIND } = await import('/src/packet.js');
      window.__inspectKingPacket = data => {
        if (!(data instanceof ArrayBuffer)) throw Error('Expected original IIBIN ArrayBuffer');
        const packet = parsePacket(data); if (!packet) throw Error('Invalid original IIBIN packet');
        const wire = window.__kingrtWire; wire.kinds[packet.kind] = (wire.kinds[packet.kind] || 0) + 1;
        if (packet.index === 0 && packet.kind !== KIND.CONTROL) {
          if (String.fromCharCode(...packet.payload.subarray(0, 4)) !== 'KPMF') wire.unprotectedPayloads++;
          else {
            if ((packet.kind === KIND.AUDIO || packet.kind === KIND.OPUS)) wire.protectedAudio++;
            if (packet.kind === KIND.WLVC) wire.protectedVideo++;
            if (packet.kind === KIND.CHAT) wire.protectedChat++;
          }
        }
        if (packet.kind === KIND.CONTROL && packet.count === 1) {
          const type = JSON.parse(new TextDecoder().decode(packet.payload)).type;
          if (['media-security/hello', 'media-security/sender-key'].includes(type)) wire.keySignals[type] = (wire.keySignals[type] || 0) + 1;
        }
      };
      window.__testChats = [];
      window.__kingrt.mesh.addEventListener('chat', ({ detail }) => window.__testChats.push(detail));
      window.__kingrt.mesh.addEventListener('state', () => {
        const media = window.__kingrt.mesh.media;
        if (!media || window.__attemptedMedia === media) return;
        window.__attemptedMedia = media;
        if (fidelity) {
          const toBase64 = bytes => { let string = ''; for (let offset = 0; offset < bytes.length; offset += 16384) string += String.fromCharCode(...bytes.subarray(offset, offset + 16384)); return btoa(string); };
          const createEncoder = media.codecs.createVideoEncoder;
          media.codecs.createVideoEncoder = async options => {
            if (options.quality !== 60 || options.keyFrameInterval !== 8) throw Error('Sputnik fidelity requires the fixed original q60/GOP8 configuration');
            const codec = await createEncoder(options), encode = codec.encode.bind(codec);
            codec.encode = async (rgba, metadata) => {
              const reference = window.__testFidelityEnabled && Math.floor(metadata.timestamp / 100000) % 3 === 0 ? rgba.slice() : null;
              const result = await encode(rgba, metadata);
              if (result.payload[6] !== 60) throw Error('Original compiled frame changed its fixed quality');
              if (reference && window.__kingrt.mesh.id) await window.__registerGeneratedReference({ origin: window.__kingrt.mesh.id, timestamp: result.timestamp, pixels: toBase64(reference) });
              return result;
            };
            return codec;
          };
          const createDecoder = media.codecs.createVideoDecoder;
          media.codecs.createVideoDecoder = async options => {
            const codec = await createDecoder(options), decode = codec.decode.bind(codec);
            codec.decode = async (payload, metadata) => {
              const origin = [...media.videoPeers].find(([, peer]) => peer.decoder === codec)?.[0];
              const result = await decode(payload, metadata);
              if (window.__testFidelityEnabled && origin && Math.floor(metadata.timestamp / 100000) % 3 === 0) await window.__verifyGeneratedPixels({ origin, receiver: window.__kingrt.mesh.id, timestamp: metadata.timestamp, pixels: toBase64(result.rgba) });
              return result;
            };
            return codec;
          };
        }
        const encoded = media.onEncoded;
        media.onEncoded = frame => {
          if (frame.kind === KIND.WLVC) window.__kingrtWire.encoderBackend = media.encoder?.backend;
          return encoded.call(media, frame);
        };
      });
      window.__kingrt.mesh.addEventListener('frame', ({ detail }) => {
        const backend = window.__kingrt.mesh.media?.videoPeers.get(detail.peerId)?.decoder?.backend;
        if (backend) window.__kingrtWire.decoderBackends[detail.peerId] = backend;
      });
    }, fidelity);
    await page.locator('#name').fill(`Synthetic ${index + 1}`); await page.locator('#join').click();
    await bounded(page.waitForFunction(() => window.__kingrt.joined || document.getElementById('join-error').textContent, null, { timeout: 15000, polling: 250 }), 'UI join', 16000);
    if (denied) {
      assert.match(await page.locator('#join-error').textContent(), /ten participants/);
      await delay(300);
      const cleanup = await page.evaluate(() => { const mesh = window.__kingrt.mesh, media = window.__attemptedMedia;
        return { joined: window.__kingrt.joined, media: mesh.media === null, captureStopped: media?.active === false,
          audioClosed: media?.audioContext?.state === 'closed', encoderClosed: media?.encoder === null, audioEncoderClosed: media?.audioEncoder === null,
          connectionStopped: !mesh.wantConnected && !mesh.socket && !mesh.statsTimer && !mesh.reconnectTimer }; });
      assert.equal(cleanup.joined, false); assert.ok(Object.entries(cleanup).filter(([key]) => key !== 'joined').every(([, value]) => value));
      proof.fullRoomCleanup = cleanup; await context.close(); return;
    }
    assert.equal(await page.locator('#join-error').textContent(), '', 'The real UI join must succeed');
    await checkpoint('peer-joined', { index, processes: await processSnapshot(), ...(profileOnly && !onsetOnly ? { heaps: await heapSnapshot() } : {}) });
    return page;
  }

  async function counters() {
    return Promise.all(pages.map(page => bounded(page.evaluate(() => {
      const mesh = window.__kingrt.mesh, media = mesh.media;
      return { id: mesh.id, at: Date.now(), audio: Object.fromEntries([...media.audioPeers].map(([id, peer]) => [id, peer.completed])),
        video: Object.fromEntries([...media.videoPeers].map(([id, peer]) => [id, peer.decoded])),
        rendered: Object.fromEntries([...document.querySelectorAll('.tile[data-peer] canvas')].map(canvas => [canvas.closest('[data-peer]').dataset.peer, Number(canvas.dataset.frames)])) };
    }), 'receiver counters', 1500)));
  }
  async function ready(participants, previous = null) {
    await bounded(Promise.all(pages.map((page, index) => page.waitForFunction(({ participants, previous }) => {
      const app = window.__kingrt, mesh = app?.mesh, media = mesh?.media;
      if (!app?.joined || mesh.peers.size !== participants - 1 || mesh.security?.diagnostics().state !== (participants > 1 ? 'ready' : 'waiting_for_keys')) return false;
      if (participants === 1) return media.stats.audioPackets >= 20 && media.stats.videoFrames >= 5;
      const baseline = previous?.id === mesh.id ? previous : null, now = Date.now();
      return [...mesh.peers.keys()].every(id => {
        const audio = media.audioPeers.get(id), video = media.videoPeers.get(id), canvas = document.querySelector(`.tile[data-peer="${id}"] canvas`);
        return audio?.completed >= (baseline?.audio[id] || 0) + 3 && video?.decoded >= (baseline?.video[id] || 0) + 3 &&
          Number(canvas?.dataset.frames) >= (baseline?.rendered[id] || 0) + 3 && now - audio.lastCompletedAt < 3000 && now - (mesh.renderTimes.get(id) || 0) < 3000;
      });
    }, { participants, previous: previous?.[index] || null }, { timeout: 12000, polling: 250 }))), `${participants}-peer readiness`, 12500);
  }
  async function snapshot() {
    return Promise.all(pages.map(page => bounded(page.evaluate(async () => {
      const mesh = window.__kingrt.mesh;
      const controls = ['toggle-mic', 'toggle-camera', 'leave'].map(id => {
        const button = document.getElementById(id), bounds = button.getBoundingClientRect(), hit = document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
        return { id, visible: bounds.top >= 0 && bounds.left >= 0 && bounds.bottom <= innerHeight && bounds.right <= innerWidth && bounds.height >= 44,
          hit: hit === button || button.contains(hit) };
      });
      return { diagnostics: mesh.diagnostics(), transport: await mesh.getTransportStats(), wire: window.__kingrtWire, controls,
        joinError: document.getElementById('join-error').textContent,
        encoderBackend: mesh.media?.encoder?.backend || window.__kingrtWire.encoderBackend,
        encoderBackendCurrent: mesh.media?.encoder?.backend, encoderBackendObserved: window.__kingrtWire.encoderBackend,
        encoderReconfiguring: Boolean(mesh.media?.active && mesh.media.camera && !mesh.media.encoder && (mesh.media.captureBusy || mesh.media.forceKeyFrame)),
        decoderBackends: [...(mesh.media?.videoPeers || [])].map(([id, peer]) => peer.decoder?.backend || window.__kingrtWire.decoderBackends[id]),
        decoderStates: [...(mesh.media?.videoPeers || [])].map(([id, peer]) => ({ current: peer.decoder?.backend, observed: window.__kingrtWire.decoderBackends[id],
          reconfiguring: Boolean(!peer.decoder && (peer.pending || peer.waitingKey)) })) };
    }), 'receiver diagnostics', 1500).catch(error => ({ snapshotError: error.message }))));
  }
  async function measure(participants, milliseconds) {
    await checkpoint('before-readiness', { participants, processes: await processSnapshot(), ...(profileOnly && !onsetOnly ? { heaps: await heapSnapshot(participants === 6) } : {}) });
    await ready(participants); const processBefore = await processSnapshot(), before = await counters();
    proof.pendingMeasurement = { participants, before, processBefore };
    await delay(milliseconds); const after = await counters(), processAfter = await processSnapshot();
    const snapshots = await snapshot(), deltas = after.map((sample, index) => {
      const start = before[index], seconds = (sample.at - start.at) / 1000;
      assert.equal(sample.id, start.id, 'No participant identity can change during the steady interval');
      assert.equal(Object.keys(sample.audio).length, participants - 1, 'Every remote audio origin must be measured');
      assert.equal(Object.keys(sample.video).length, participants - 1, 'Every remote video origin must be measured');
      return { receiver: sample.id, seconds, origins: Object.keys(sample.audio).map(id => ({ peerId: id,
        realAudioPerSecond: (sample.audio[id] - start.audio[id]) / seconds, decodedFPS: (sample.video[id] - start.video[id]) / seconds,
        renderedFPS: (sample.rendered[id] - start.rendered[id]) / seconds })) };
    });
    const cpuSeconds = (processAfter.at - processBefore.at) / 1000;
    const processCpu = processAfter.processes.map(current => {
      const previous = processBefore.processes.find(value => value.id === current.id && value.browserIndex === current.browserIndex);
      return { ...current, cpuPercent: previous ? (current.cpuTime - previous.cpuTime) / cpuSeconds * 100 : null };
    });
    const stage = { participants, before, after, deltas, snapshots, processBefore, processAfter, processCpu }; proof.stages.push(stage);
    delete proof.pendingMeasurement;
    await checkpoint('measured', { participants });
    for (const receiver of deltas) for (const origin of receiver.origins) {
      assert.ok(origin.realAudioPerSecond >= 18, `${participants} peers: real audio below18/s at ${receiver.receiver} from ${origin.peerId}: ${origin.realAudioPerSecond}`);
      assert.ok(origin.decodedFPS >= 4 && origin.renderedFPS >= 4, `${participants} peers: rendered video below4fps at ${receiver.receiver} from ${origin.peerId}: ${origin.renderedFPS}`);
    }
    for (const sample of snapshots) {
      assert.ok(!sample.snapshotError, sample.snapshotError);
      assert.equal(sample.diagnostics.protocol.head, 'php'); assert.equal(sample.diagnostics.protocol.data, 'kingrt-iibin');
      assert.equal(sample.diagnostics.protocol.iibin.backend, 'king-iibin-wasm');
      if (participants > 1) assert.ok(sample.diagnostics.protocol.iibin.encodes > 0 && sample.diagnostics.protocol.iibin.decodes > 0,
        'Actual browser traffic must execute native IIBIN encoding and decoding');
      assert.equal(sample.diagnostics.media.codec, 'wlvc'); assert.equal(sample.diagnostics.media.audioCodec, 'opus');
      assert.equal(sample.diagnostics.media.audioEncoder.backend, 'browser-opus-webcodecs');
      assert.equal(sample.encoderBackend, 'king-wlvc-wasm-worker');
      assert.equal(sample.encoderBackendObserved, 'king-wlvc-wasm-worker', 'An actual encoded callback must observe the original worker');
      if (!sample.encoderBackendCurrent) assert.ok(sample.encoderReconfiguring, 'An absent current encoder is allowed only during pending reconfiguration');
      assert.ok(sample.decoderBackends.every(value => value === 'king-wlvc-wasm-worker'));
      assert.ok(sample.decoderStates.every(value => value.observed === 'king-wlvc-wasm-worker' && (value.current || value.reconfiguring)));
      assert.equal(sample.wire.nativeCodecCalls, 0); assert.ok(sample.wire.nativeAudioCodecCalls >= (participants > 1 ? 2 : 1)); assert.equal(sample.wire.invalid, 0); assert.equal(sample.wire.inspectionErrors, 0);
      if (!onsetOnly) assert.equal(sample.wire.unprotectedPayloads, 0, 'Sampled original media, presence and chat payloads must be protected');
      assert.equal(sample.wire.forbiddenHead, 0); assert.equal(sample.wire.phpWelcome.head, 'php');
      assert.equal(sample.wire.phpWelcome.extension, native); assert.equal(sample.wire.phpWelcome.extensionUsed, native);
      assert.equal(sample.wire.phpWelcome.adapter, native ? 'king_native' : 'php_streams');
      assert.equal(sample.wire.phpWelcome.mediaRelay, false); assert.equal(sample.wire.phpWelcome.chatRelay, false);
      if (participants > 1) {
        assert.ok(sample.diagnostics.security.encryptedFrames > 0 && sample.diagnostics.security.decryptedFrames > 0);
      }
      assert.ok(sample.controls.every(control => control.visible && control.hit));
      assert.ok(sample.diagnostics.stats.channels <= 4);
      assert.equal(sample.diagnostics.media.audio.length, participants - 1); assert.equal(sample.diagnostics.media.video.length, participants - 1);
      for (const audio of sample.diagnostics.media.audio) {
        assert.ok(sample.diagnostics.at - audio.lastCompletedAt < 3000, 'Every original audio origin stays fresh');
        assert.ok(audio.queuedPackets <= 12);
        assert.ok(audio.level > .001, 'Every received Opus origin contains real non-silent samples');
      }
      for (const video of sample.diagnostics.media.video) { assert.ok(sample.diagnostics.at - video.lastDecodedAt < 3000); assert.ok(video.reorderFrames <= 12); }
      for (const peer of sample.diagnostics.peers) assert.ok(sample.diagnostics.at - peer.lastRenderedAt < 3000);
      if (participants > 1 && !onsetOnly) {
        assert.ok(sample.wire.protectedAudio > 0 && sample.wire.protectedVideo > 0);
        assert.ok(sample.wire.keySignals['media-security/hello'] > 0 && sample.wire.keySignals['media-security/sender-key'] > 0);
      }
    }
    assert.equal((await (await fetch(`${base}/health`)).json()).participants, participants);
    console.log(JSON.stringify({ stage: participants, origins: deltas.reduce((sum, receiver) => sum + receiver.origins.length, 0),
      minimumRealAudio: participants > 1 ? Math.min(...deltas.flatMap(receiver => receiver.origins.map(origin => origin.realAudioPerSecond))) : null,
      minimumRenderedFPS: participants > 1 ? Math.min(...deltas.flatMap(receiver => receiver.origins.map(origin => origin.renderedFPS))) : null }));
  }

  async function controls() {
    const origin = await pages[1].evaluate(() => window.__kingrt.mesh.id), receiver = pages[0];
    const pin = receiver.locator(`.tile[data-peer="${origin}"] .peer-pin`);
    await pin.click();
    assert.equal(await pin.getAttribute('aria-pressed'), 'true');
    await receiver.keyboard.press('Escape');
    assert.equal(await pin.getAttribute('aria-pressed'), 'false');
    await receiver.locator('#call-devices').click();
    const volume = receiver.locator('#volume');
    await volume.press('Home');
    await receiver.waitForFunction(() => window.__kingrt.mesh.media.output.gain.value < .01);
    await volume.press('End');
    await receiver.waitForFunction(() => window.__kingrt.mesh.media.output.gain.value > .99);
    await receiver.keyboard.press('Escape');
    await receiver.evaluate(id => {
      const media = window.__kingrt.mesh.media, peer = media.audioPeers.get(id), analyser = media.audioContext.createAnalyser();
      analyser.fftSize = 1024; const sink = media.audioContext.createGain(); sink.gain.value = 0;
      peer.gain.connect(analyser); analyser.connect(sink).connect(media.audioContext.destination);
      window.__muteProbe = { id, analyser, sink, gain: peer.gain };
    }, origin);
    const level = () => receiver.evaluate(() => {
      const { id, analyser } = window.__muteProbe, samples = new Float32Array(analyser.fftSize); analyser.getFloatTimeDomainData(samples);
      return { rms: Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length),
        received: window.__kingrt.mesh.media.audioPeers.get(id).received, gain: window.__muteProbe.gain.gain.value };
    });
    await delay(100); const audible = await level();
    await receiver.locator(`.tile[data-peer="${origin}"] .peer-mute`).click(); await delay(200); const muted = await level();
    await delay(200); const stillMuted = await level();
    assert.ok(audible.rms > .001 && Math.abs(audible.gain - .7) < .000001); assert.equal(muted.rms, 0); assert.equal(stillMuted.rms, 0);
    assert.equal(muted.gain, 0); assert.ok(stillMuted.received > muted.received, 'Local mute preserves actual network reception');
    await receiver.locator(`.tile[data-peer="${origin}"] .peer-mute`).click(); await delay(200); const restored = await level();
    assert.ok(restored.rms > .001 && Math.abs(restored.gain - .7) < .000001);
    await receiver.evaluate(() => { const probe = window.__muteProbe; probe.gain.disconnect(probe.analyser); probe.analyser.disconnect(); probe.sink.disconnect(); delete window.__muteProbe; });
    const baseline = await counters();
    await pages[1].locator('#toggle-mic').click(); await pages[1].locator('#toggle-camera').click();
    await receiver.waitForFunction(id => { const peer = window.__kingrt.mesh.peers.get(id); return peer?.microphone === false && peer.camera === false; }, origin, { timeout: 5000, polling: 250 });
    await delay(200); const stopped = await pages[1].evaluate(() => ({ ...window.__kingrt.mesh.media.stats }));
    await delay(350); const held = await pages[1].evaluate(() => ({ ...window.__kingrt.mesh.media.stats }));
    assert.equal(held.audioPackets, stopped.audioPackets); assert.equal(held.videoFrames, stopped.videoFrames);
    await pages[1].locator('#toggle-mic').click(); await pages[1].locator('#toggle-camera').click(); await ready(maximum, baseline);
    await receiver.evaluate(() => window.__kingrt.mesh.media.audioContext.suspend());
    await receiver.locator('#resume-audio').waitFor({ state: 'visible', timeout: 3000 });
    await receiver.locator('#resume-audio').click();
    await receiver.waitForFunction(() => window.__kingrt.mesh.media.audioContext.state === 'running', null, { timeout: 3000, polling: 250 });
    await ready(maximum);
    proof.controls = { actualOutputRms: { audible: audible.rms, muted: muted.rms, restored: restored.rms }, localMute: true,
      remoteMicCameraFlags: true, captureStops: true, captureResumes: true, gestureAudioResume: true };
  }

  async function encryptedChat() {
    if (!onsetOnly) await Promise.all(pages.map(page => page.evaluate(() => { window.__kingrtWire.inspectUntil = Date.now() + 1000; })));
    const chatText = 'synthetic original KingRT encrypted chat proof';
    const sender = pages[0];
    await sender.locator('#toggle-chat').click();
    await sender.locator('#message').fill(chatText);
    if (!onsetOnly) await sender.evaluate(() => { window.__kingrtWire.inspectUntil = Date.now() + 1000; });
    await sender.locator('#send').click();
    await Promise.all(pages.map((page, index) => page.waitForFunction(({ text, index }) => {
      const rendered = document.getElementById('messages').textContent.includes(text);
      return rendered && (!index || window.__testChats.some(message => message.text === text));
    }, { text: chatText, index }, { timeout: 5000, polling: 250 })));
    await sender.locator('#close-chat').click();
    proof.encryptedChatDelivered = true;
  }

  async function phase(name, operation, milliseconds) {
    await checkpoint(`before-${name}`);
    await bounded(operation(), name, milliseconds);
    await checkpoint(`after-${name}`);
  }

  try {
    const documentResponse = await fetch(base);
    const policy = documentResponse.headers.get('content-security-policy');
    assert.ok(policy?.includes("'wasm-unsafe-eval'"));
    assert.ok(!policy.includes("'unsafe-eval'"), 'Original codecs must run without JavaScript CSP bypass');
    proof.strictContentSecurityPolicy = true;
    const config = await (await fetch(`${base}/api/config`)).json();
    assert.equal(config.protocol, 'kingrt-php-iibin'); assert.equal(config.protectedMediaRequired, true);
    proof.health = await (await fetch(`${base}/health`)).json();
    assert.equal(proof.health.runtime, 'php'); assert.equal(proof.health.mediaRelay, false); assert.equal(proof.health.chatRelay, false);
    if (native) { assert.equal(proof.health.socketRuntime, 'king'); assert.equal(proof.health.kingExtensionUsed, true); }
    await verifyHeadRejectsData();
    if (onsetOnly && !scaleOnset) {
      for (let index = 0; index < 8; index++) await addPeer(index);
      await measure(8, 3000);
      await profileNinthJoin(); proof.onsetCompleted = true; return;
    }
    if (scaleOnset) {
      for (let index = 0; index < 8; index++) await addPeer(index);
      await measure(8, 3000);
      const beforeNinth = await counters();
      await addPeer(8); await phase('ninth-fresh-coverage', () => ready(9, beforeNinth), 13000);
      proof.ninthFreshCoverage = await compactSnapshots();
      await addPeer(9); await measure(10, 15000);
      proof.tenQualityPassed = true;
      await phase('encrypted-chat', encryptedChat, 6000);
    } else {
      await addPeer(0); await measure(1, 1000);
      await addPeer(1); await addPeer(2);
      if (fidelity) await Promise.all(pages.map(page => page.evaluate(() => { window.__testFidelityEnabled = true; })));
      await measure(3, fidelity ? 6000 : 3000);
      if (fidelity) {
        await Promise.all(pages.map(page => page.evaluate(() => { window.__testFidelityEnabled = false; })));
        proof.pixelFidelity = { scope: 'Generated Sputnik640x360 -> actual MediaRuntime320x192 capturedRGBA, originalWASM and encrypted RTC gossip -> original native decodedRGBA; sampled time windows, not performance-neutral instrumentation',
          capturedReferences, missingReferences, boundedReferenceFrames: 96, paths: [...fidelityPaths.values()] };
        assert.equal(fidelityPaths.size, 6, 'Every directed path must compare the actual received pixels with its sender capture');
        for (const path of fidelityPaths.values()) {
          assert.ok(path.samples >= 12, `Not enough pixel comparisons for ${path.origin}->${path.receiver}: ${path.samples}`);
          assert.ok(path.minimumPSNR > 30, `Sputnik image fidelity below30dB for ${path.origin}->${path.receiver}: ${path.minimumPSNR}`);
        }
      }
      await encryptedChat();
      if (profileOnly) {
        await addPeer(3); await measure(4, 3000);
        await addPeer(4); await addPeer(5); await measure(6, 5000);
        if (profileJavaScript) await profileMainJavaScript();
        if (maximum === 10) {
          await addPeer(6); await addPeer(7); await measure(8, 7000);
          await addPeer(8); await addPeer(9); await measure(10, 15000);
        }
        proof.profileCompleted = true; return;
      }
      if (maximum === 10) {
        for (let index = 3; index < 10; index++) await addPeer(index);
        await measure(10, 15000);
      }
    }
    if (maximum === 10) await phase('eleventh-rejected-cleanup', () => addPeer(10, true), 21000);
    await phase('media-controls', controls, 20000);
    await phase('assigned-link-repair', async () => {
      const beforeRepair = await counters();
      const failed = await pages[0].evaluate(() => { const mesh = window.__kingrt.mesh, [peerId, link] = [...mesh.links][0]; const epoch = mesh.epoch;
        link.channel.close(); link.pc.close(); return { peerId, epoch }; });
      await pages[0].waitForFunction(epoch => window.__kingrt.mesh.epoch > epoch && window.__kingrt.mesh.stats.channels > 0, failed.epoch, { timeout: 15000, polling: 250 });
      await ready(maximum, beforeRepair); proof.linkRepairFreshCoverage = true;
    }, 29000);
    await phase('leave-rejoin', async () => {
      await pages.at(-1).locator('#leave').click();
      await Promise.all(pages.slice(0, -1).map(page => page.waitForFunction(count => window.__kingrt.mesh.peers.size === count - 2, maximum, { timeout: 10000, polling: 250 })));
      const listener = pages.at(-1);
      const before = await listener.evaluate(() => window.__kingrtWire.syntheticCaptureCalls);
      await listener.locator('#listen').click();
      await listener.waitForFunction(() => window.__kingrt.joined, null, { timeout: 15000, polling: 250 });
      assert.equal(await listener.evaluate(() => window.__kingrtWire.syntheticCaptureCalls), before);
      assert.equal(await listener.evaluate(() => window.__kingrt.stream.getTracks().length), 0);
      assert.equal(await listener.locator('#messages p').count(), 0);
      await listener.locator('#toggle-mic').click();
      await listener.locator('#toggle-camera').click();
      await listener.waitForFunction(() => window.__kingrt.stream.getTracks().length === 2, null, { timeout: 5000 });
      proof.listenerEnabledBothDevices = true;
      const afterRejoin = await counters(); await ready(maximum, afterRejoin); proof.leaveRejoinFreshCoverage = true;
    }, 39000);
    await phase('signaling-reconnect', async () => {
      await pages[0].evaluate(() => { const mesh = window.__kingrt.mesh; window.__priorSocket = mesh.socket; mesh.socket.close(1000, 'synthetic reconnect proof'); });
      await pages[0].waitForFunction(() => { const mesh = window.__kingrt.mesh; return mesh.socket !== window.__priorSocket && mesh.socket?.readyState === 1 && mesh.id && mesh.stats.channels > 0; }, null, { timeout: 15000, polling: 250 });
      const afterReconnect = await counters(); await ready(maximum, afterReconnect); proof.signalingReconnectFreshCoverage = true;
    }, 29000);
    proof.final = await snapshot();
    assert.ok(proof.final.every(sample => sample.diagnostics.stats.forwarded > 0));
    if (!onsetOnly) assert.ok(proof.final[0].wire.protectedChat > 0, 'The real gossip data lane carries protected chat');
    assert.deepEqual(proof.errors, []);
    assert.ok(requests.some(request => request.path.startsWith('/api/calls/resolve/')));
    assert.ok(requests.some(request => /^\/api\/call-access\/[^/]+\/session$/.test(request.path) && request.method === 'POST'));
    proof.controlRequests = { resolve: requests.filter(request => request.path.startsWith('/api/calls/resolve/')).length,
      session: requests.filter(request => request.path.endsWith('/session') && request.method === 'POST').length };
    proof.passed = true;
  } catch (error) {
    proof.failure = `${error.name}: ${error.message}`;
    try { proof.failureSnapshots = await (onsetOnly ? compactSnapshots() : snapshot()); } catch {}
    try { proof.failureProcesses = await processSnapshot(); } catch {}
    throw error;
  } finally {
    proof.completed = new Date().toISOString();
    await mkdir(new URL('../test-results/', import.meta.url), { recursive: true });
    const result = scaleOnset ? 'scale-onset' : onsetOnly ? 'profile-onset' : profileOnly ? maximum === 6 ? 'profile' : 'profile-extended' : proof.passed ? maximum : 'failure';
    const encoded = `${JSON.stringify(proof, null, 2)}\n`;
    await writeFile(new URL(`../test-results/kingrt-browser-${result}.json`, import.meta.url), encoded);
    if (proof.passed && maximum === 10) await writeFile(new URL('../test-results/kingrt-browser-proof.json', import.meta.url), encoded);
  }
});
