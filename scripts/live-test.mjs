import { createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { networkInterfaces } from 'node:os';
import { chromium } from '@playwright/test';
import { createHost } from '../server/host.mjs';
import runtime from '../desktop/runtime.cjs';

// A persistent, real-device test session. It deliberately does not autojoin,
// inject synthetic devices, record media, or close after a smoke-test check.
const root = resolve(import.meta.dirname, '..');
const sessionName = new Date().toISOString().replace(/[:.]/g, '-');
const directory = join(root, 'test-results', `live-${sessionName}`);
await mkdir(directory, { recursive: true });
const output = createWriteStream(join(directory, 'events.jsonl'), { flags: 'a', mode: 0o600 });
output.on('error', error => console.error('Live-test logging failed:', error.message));
let head, browser, page, timer, controlTimer, stopping = false;
const record = value => { if (!output.destroyed && !output.writableEnded) output.write(JSON.stringify({ time: new Date().toISOString(), ...value }) + '\n'); };
const controlPath = join(directory, 'control.jsonl');
await writeFile(controlPath, '', { mode: 0o600 });
const room = process.env.KINGRT_LIVE_ROOM || `live-${crypto.randomUUID().slice(0, 8)}`;

try {
  head = await createHost({ port: Number(process.env.KINGRT_PORT || 8080), httpsPort: Number(process.env.KINGRT_HTTPS_PORT || 8443),
    ...runtime.resolvePhpRuntime({ packaged: false, root }),
    dataDir: join(root, '.kingrt', 'tls'),
    audit: {
      onEvent: event => {
        record({ kind: 'head', ...event });
        if (['join', 'leave', 'repair'].includes(event.event)) console.log('HEAD', JSON.stringify(event));
      },
    },
  });
  await head.start();
  const local = `http://localhost:${head.address().port}/?room=${room}`;
  const interfaces = networkInterfaces();
  const addresses = Object.entries(interfaces).flatMap(([name, values]) => values.filter(value => value.family === 'IPv4' && !value.internal).map(value => ({ interface: name, address: value.address })));
  const info = { room, local, lan: addresses.map(value => ({ ...value, url: `https://${value.address}:${head.address('https').port}/?room=${room}`, certificate: `http://${value.address}:${head.address().port}/certificate.pem`, setup: `http://${value.address}:${head.address().port}/setup.html` })), directory, controlPath };
  await writeFile(join(root, '.kingrt', 'live-session.json'), JSON.stringify(info, null, 2), { mode: 0o600 });
  record({ kind: 'session', ...info });
  console.log('KINGRT_LIVE_READY', JSON.stringify(info));
  if (process.env.KINGRT_LIVE_BROWSER === '1') {
    browser = await chromium.launchPersistentContext(join(root, '.kingrt', 'live-browser'), {
      channel: 'chrome', headless: false, viewport: null, chromiumSandbox: true,
      args: ['--autoplay-policy=document-user-activation-required'],
    });
    page = browser.pages()[0] || await browser.newPage();
    await page.goto('chrome://version');
    const commandLine = await page.locator('#command_line').textContent();
    if (/--no-sandbox(?:\s|$)/.test(commandLine)) throw new Error('Live testing requires Chrome’s sandbox to be enabled.');
    record({ kind: 'browser-security', sandboxEnabled: true });
    await page.exposeFunction('kingrtAuditEvent', event => {
      const allowed = ['event', 'peerId', 'reason', 'state', 'connectionState', 'iceConnectionState', 'visibility', 'kind', 'stage', 'name', 'message'];
      const clean = Object.fromEntries(Object.entries(event || {}).filter(([key, value]) => allowed.includes(key) && ['string', 'number', 'boolean'].includes(typeof value)).map(([key, value]) => [key, typeof value === 'string' ? value.slice(0, 500) : value]));
      record({ kind: 'local-diagnostic', ...clean }); console.log('LOCAL_DIAGNOSTIC', JSON.stringify(clean));
    });
    await page.addInitScript(() => {
      const timer = setInterval(() => {
        const mesh = window.__kingrt?.mesh;
        if (!mesh) return;
        clearInterval(timer); mesh.addEventListener('diagnostic', ({ detail }) => window.kingrtAuditEvent(detail));
      }, 100);
    });
    page.on('pageerror', error => { record({ kind: 'browser-error', message: error.message }); console.log('BROWSER_ERROR', error.message); });
    page.on('console', message => { if (message.type() === 'error') record({ kind: 'browser-console-error', message: message.text().slice(0, 1000) }); });
    await page.goto(local);
    console.log('The real-device browser session is open and stays open. Join when ready.');
  } else console.log('The host is ready. Browsers can join explicitly; only head lifecycle events are logged without a controlled browser.');
  let controlsRead = 0;
  controlTimer = setInterval(async () => {
    try {
      const data = await readFile(controlPath, 'utf8');
      const lines = data.slice(controlsRead).split('\n');
      for (const line of lines.slice(0, -1)) {
        controlsRead += line.length + 1;
        if (!line) continue;
        const command = JSON.parse(line);
        if (!page && ['join', 'reload', 'probe', 'snapshot'].includes(command.action)) {
          record({ kind: 'monitor-info', message: 'Browser diagnostics require an explicitly controlled browser; this host logs control-plane events only.' });
          continue;
        }
        if (command.action === 'join') {
          // The operator issues this only for an explicitly requested call or
          // restart. Opening the testing window alone never starts capture.
          const joined = await page.evaluate(() => Boolean(window.__kingrt?.joined));
          if (!joined) {
            if (typeof command.name === 'string') await page.locator('#name').fill(command.name.slice(0, 40));
            await page.locator('#join').click();
            record({ kind: 'browser-join-requested' });
          }
        } else if (command.action === 'reload') {
          const joined = await page.evaluate(() => Boolean(window.__kingrt?.joined));
          if (!joined || command.force === true) { await page.reload(); record({ kind: 'browser-reloaded', forced: command.force === true }); }
          else console.log('LIVE_RELOAD_REFUSED: participant is in a call; use an explicit forced reload only after warning them.');
        } else if (command.action === 'probe') {
          const probe = await page.evaluate(async () => {
            const media = window.__kingrt?.mesh.media;
            let inputLevel = null;
            const messages = {};
            const listener = ({ data }) => {
              const key = data instanceof ArrayBuffer ? 'buffer' : `${data?.type || typeof data}:revision-${data?.revision}`;
              messages[key] = (messages[key] || 0) + 1;
            };
            media?.captureNode?.port?.addEventListener('message', listener);
            let analyser, gain;
            try {
              if (media?.audioSource && media.audioContext?.state === 'running') {
                analyser = media.audioContext.createAnalyser(); analyser.fftSize = 2048;
                gain = media.audioContext.createGain(); gain.gain.value = 0;
                media.audioSource.connect(analyser); analyser.connect(gain).connect(media.audioContext.destination);
              }
              await new Promise(resolve => setTimeout(resolve, 700));
              if (analyser) {
                const buffer = new Float32Array(analyser.fftSize); analyser.getFloatTimeDomainData(buffer);
                inputLevel = Math.sqrt(buffer.reduce((sum, value) => sum + value * value, 0) / buffer.length);
              }
            } finally {
              if (analyser) { media.audioSource.disconnect(analyser); analyser.disconnect(); gain.disconnect(); }
              media?.captureNode?.port?.removeEventListener('message', listener);
            }
            const pc = new RTCPeerConnection(); pc.createDataChannel('diagnostic-probe');
            let offer;
            try {
              offer = await Promise.race([pc.createOffer().then(description => ({ type: description.type, length: description.sdp.length })), new Promise(resolve => setTimeout(() => resolve({ timedOut: true }), 5000))]);
            } catch (error) { offer = { error: error.name, message: error.message }; }
            finally { pc.close(); }
            return { inputLevel, messages, offer, captureRevision: media?.captureRevision, visibility: document.visibilityState,
              diagnostics: window.__kingrt?.mesh.diagnostics?.(),
              links: [...(window.__kingrt?.mesh.links || [])].map(([peer, link]) => ({ peer, hasGeneration: Boolean(link.link), signaling: link.pc.signalingState,
                gathering: link.pc.iceGatheringState, local: link.pc.localDescription?.type || null, remote: link.pc.remoteDescription?.type || null })),
            };
          });
          record({ kind: 'probe', probe }); console.log('LIVE_PROBE', JSON.stringify(probe));
        } else if (command.action === 'snapshot') {
          const state = await page.evaluate(() => {
            const app = window.__kingrt;
            return { joined: app?.joined, state: app?.mesh.state, stats: app?.mesh.stats,
              peers: app?.peers?.map(peer => ({ id: peer.id, name: peer.name, camera: peer.camera, microphone: peer.microphone, connected: peer.connected })),
              error: document.getElementById('join-error')?.textContent,
              devices: app?.stream?.getTracks().map(track => ({ kind: track.kind, enabled: track.enabled, muted: track.muted, readyState: track.readyState })),
              connections: app?.mesh.diagnostics?.(),
            };
          });
          record({ kind: 'snapshot', state }); console.log('LIVE_SNAPSHOT', JSON.stringify(state));
        } else if (command.action === 'stop') await stop();
      }
    } catch (error) { record({ kind: 'monitor-error', message: error.message }); }
  }, 1000);
  let sampling = false;
  timer = setInterval(async () => {
    if (!page || sampling || stopping) return;
    sampling = true;
    try {
      const sample = await page.evaluate(() => window.__kingrt?.joined ? window.__kingrt.mesh.diagnostics() : null);
      if (sample) { record({ kind: 'local-client', sample }); console.log('LIVE_METRICS', JSON.stringify({ id: sample.id, state: sample.state, stats: sample.stats })); }
    } catch (error) { if (!stopping) record({ kind: 'monitor-error', message: error.message }); }
    finally { sampling = false; }
  }, 2000);
  browser?.on('close', () => { if (!stopping) { console.log('Browser closed. The host stays running for LAN guests until stopped.'); browser = null; page = null; } });
} catch (error) {
  record({ kind: 'startup-error', message: error.message }); console.error(error); await stop(); process.exitCode = 1;
}

async function stop() {
  if (stopping) return;
  stopping = true; clearInterval(timer); clearInterval(controlTimer);
  await browser?.close(); await head?.stop();
  record({ kind: 'session-stopped' }); output.end();
  console.log('KINGRT_LIVE_STOPPED');
}
process.once('SIGINT', stop); process.once('SIGTERM', stop);
