import { createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { networkInterfaces } from 'node:os';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { createHost } from '../server/host.mjs';
import runtime from '../desktop/runtime.cjs';

// Only retarget pages belonging to this owned context and this exact call URL.
export function selectOwnedPage(pages, current, expectedUrl) {
  const expected = new URL(expectedUrl);
  const matches = page => {
    if (!page || page.isClosed()) return false;
    try {
      const url = new URL(page.url());
      return url.origin === expected.origin && url.pathname === expected.pathname &&
        url.searchParams.get('room') === expected.searchParams.get('room');
    } catch { return false; }
  };
  return pages.includes(current) && matches(current) ? current : pages.find(matches) || null;
}

async function main() {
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
    await browser.exposeFunction('kingrtAuditEvent', event => {
      const allowed = ['event', 'peerId', 'reason', 'state', 'connectionState', 'iceConnectionState', 'visibility', 'kind', 'stage', 'name', 'message'];
      const clean = Object.fromEntries(Object.entries(event || {}).filter(([key, value]) => allowed.includes(key) && ['string', 'number', 'boolean'].includes(typeof value)).map(([key, value]) => [key, typeof value === 'string' ? value.slice(0, 500) : value]));
      record({ kind: 'local-diagnostic', ...clean }); console.log('LOCAL_DIAGNOSTIC', JSON.stringify(clean));
    });
    await browser.addInitScript(() => {
      const attach = () => {
        const mesh = window.__kingrt?.mesh;
        if (mesh) mesh.addEventListener('diagnostic', ({ detail }) => window.kingrtAuditEvent(detail));
      };
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', attach, { once: true });
      else attach();
    });
    const watchPage = owned => {
      owned.on('close', () => {
        if (page !== owned) return;
        page = selectOwnedPage(browser?.pages() || [], null, local);
        if (stopping) return;
        record({ kind: 'monitor-info', message: page ? 'Monitoring another owned page for this call.' : 'Owned call page closed; browser monitoring paused.' });
      });
      owned.on('domcontentloaded', () => { if (!page || page.isClosed()) page = selectOwnedPage(browser?.pages() || [], null, local); });
      owned.on('pageerror', error => {
        if (selectOwnedPage([owned], null, local) !== owned) return;
        record({ kind: 'browser-error', message: error.message }); console.log('BROWSER_ERROR', error.message);
      });
      owned.on('console', message => {
        if (message.type() === 'error' && selectOwnedPage([owned], null, local) === owned) record({ kind: 'browser-console-error', message: message.text().slice(0, 1000) });
      });
    };
    browser.pages().forEach(watchPage); browser.on('page', watchPage);
    await page.goto(local);
    console.log('The real-device browser session is open and stays open. Join when ready.');
  } else console.log('The host is ready. Browsers can join explicitly; only head lifecycle events are logged without a controlled browser.');
  const ownedPage = () => page = selectOwnedPage(browser?.pages() || [], page, local);
  let controlsRead = 0, readingControls = false;
  controlTimer = setInterval(async () => {
    if (readingControls || stopping) return;
    readingControls = true;
    try {
      const data = await readFile(controlPath, 'utf8');
      const lines = data.slice(controlsRead).split('\n');
      for (const line of lines.slice(0, -1)) {
        controlsRead += line.length + 1;
        if (!line) continue;
        const command = JSON.parse(line), activePage = ownedPage();
        if (!activePage && ['join', 'reload', 'probe', 'snapshot'].includes(command.action)) {
          record({ kind: 'monitor-info', message: 'Browser diagnostics require an explicitly controlled browser; this host logs control-plane events only.' });
          continue;
        }
        if (command.action === 'join') {
          // The operator issues this only for an explicitly requested call or
          // restart. Opening the testing window alone never starts capture.
          const joined = await activePage.evaluate(() => Boolean(window.__kingrt?.joined));
          if (!joined) {
            if (typeof command.name === 'string') await activePage.locator('#name').fill(command.name.slice(0, 40));
            await activePage.locator('#join').click();
            record({ kind: 'browser-join-requested' });
          }
        } else if (command.action === 'reload') {
          const joined = await activePage.evaluate(() => Boolean(window.__kingrt?.joined));
          if (!joined || command.force === true) { await activePage.reload(); record({ kind: 'browser-reloaded', forced: command.force === true }); }
          else console.log('LIVE_RELOAD_REFUSED: participant is in a call; use an explicit forced reload only after warning them.');
        } else if (command.action === 'probe') {
          const probe = await activePage.evaluate(async () => {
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
          const state = await activePage.evaluate(() => {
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
    } catch (error) { if (!stopping && page && !page.isClosed()) record({ kind: 'monitor-error', message: error.message }); }
    finally { readingControls = false; }
  }, 1000);
  let sampling = false;
  timer = setInterval(async () => {
    const activePage = ownedPage();
    if (!activePage || sampling || stopping) return;
    sampling = true;
    try {
      const sample = await activePage.evaluate(() => window.__kingrt?.joined ? window.__kingrt.mesh.diagnostics() : null);
      if (sample && !stopping && !activePage.isClosed()) { record({ kind: 'local-client', sample }); console.log('LIVE_METRICS', JSON.stringify({ id: sample.id, state: sample.state, stats: sample.stats })); }
    } catch (error) { if (!stopping && !activePage.isClosed()) record({ kind: 'monitor-error', message: error.message }); }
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
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
