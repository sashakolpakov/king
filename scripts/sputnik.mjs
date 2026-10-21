import { chromium } from '@playwright/test';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export function sputnikNames(env = process.env) {
  const names = env.KINGRT_SPUTNIK_NAMES === undefined
    ? [env.KINGRT_SPUTNIK_NAME || 'Sputnik']
    : env.KINGRT_SPUTNIK_NAMES.split(',').map(name => name.trim());
  const slugs = names.map(name => name.toLowerCase().replace(/[^a-z0-9_-]/g, '-'));
  if (names.length < 1 || names.length > 2 || names.some(name => !name || name.length > 40) || new Set(slugs).size !== names.length) {
    throw new Error('Specify one or two distinct Sputnik names, at most 40 characters each.');
  }
  return names;
}

export function singleFlight(task) {
  let running = false;
  return async (...args) => {
    if (running) return;
    running = true;
    try { return await task(...args); }
    finally { running = false; }
  };
}

// Each synthetic participant owns one isolated context/page in the same browser.
export async function createSputnikContexts(browser, names, initialize) {
  const peers = [];
  try {
    for (const name of names) {
      const context = await browser.newContext();
      const peer = { name, context, page: null };
      peers.push(peer);
      peer.page = await context.newPage();
      await initialize(peer);
    }
    return peers;
  } catch (error) {
    await Promise.allSettled(peers.map(peer => peer.context.close()));
    throw error;
  }
}

async function startSyntheticPeer(page, name, tone) {
  await page.evaluate(async ({ name, tone }) => {
    const { MeshClient } = await import('/src/mesh.js');
    const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 360;
    const ctx = canvas.getContext('2d'); let frame = 0, echoing = false, toneEnabled = tone;
    const draw = () => {
      const t = frame++ / 12;
      ctx.fillStyle = '#19202c'; ctx.fillRect(0, 0, 640, 360);
      for (let i = 0; i < 8; i++) {
        ctx.fillStyle = ['#bba8ff', '#78c0cf', '#e2be76', '#dc8ca1'][i % 4];
        ctx.fillRect((i * 100 + t * 45) % 740 - 100, 220, 60, 130);
      }
      ctx.fillStyle = '#eeeaff'; ctx.font = 'bold 54px sans-serif'; ctx.fillText('SPUTNIK', 40, 90);
      ctx.font = '23px monospace'; ctx.fillText(`${echoing ? 'DELAYED ECHO TEST' : 'LOCAL TEST PEER'} · ${t.toFixed(1)} s`, 40, 137);
      ctx.fillStyle = '#78c0cf'; ctx.beginPath(); ctx.arc(520, 90, 20 + Math.sin(t * 3) * 8, 0, Math.PI * 2); ctx.fill();
    };
    draw(); const animation = setInterval(draw, 1000 / 12);
    const audio = new AudioContext(); await audio.resume();
    const oscillator = audio.createOscillator(), gain = audio.createGain(), destination = audio.createMediaStreamDestination();
    oscillator.frequency.value = 440; gain.gain.value = 0;
    oscillator.connect(gain).connect(destination); oscillator.start();
    const pulse = () => {
      if (!toneEnabled || echoing) return;
      const t = audio.currentTime; gain.gain.cancelScheduledValues(t); gain.gain.setValueAtTime(0, t);
      gain.gain.linearRampToValueAtTime(0.03, t + 0.02); gain.gain.setValueAtTime(0.03, t + 0.16); gain.gain.linearRampToValueAtTime(0, t + 0.20);
    };
    pulse(); const beep = setInterval(pulse, 2000);
    const stream = new MediaStream([...canvas.captureStream(12).getVideoTracks(), ...destination.stream.getAudioTracks()]);
    const mesh = new MeshClient();
    mesh.addEventListener('frame', ({ detail }) => { mesh.markRendered?.(detail.peerId); detail.frame.close(); });
    mesh.addEventListener('diagnostic', ({ detail }) => window.sputnikEvent(detail));
    mesh.addEventListener('error', ({ detail }) => window.sputnikEvent({ event: 'error', message: detail.message }));
    let echoNodes, echoTimer;
    const setEcho = enabled => {
      clearTimeout(echoTimer);
      const media = mesh.media;
      if (echoNodes) {
        media.output.disconnect(echoNodes.delay); echoNodes.source.disconnect(); echoNodes.delay.disconnect(); echoNodes.gain.disconnect();
        echoNodes.destination.stream.getTracks().forEach(track => track.stop()); echoNodes = null;
        media.audioSource.connect(media.captureNode);
      }
      echoing = Boolean(enabled);
      if (!echoing) return;
      const delay = media.audioContext.createDelay(1); delay.delayTime.value = 0.4;
      const gain = media.audioContext.createGain(); gain.gain.value = 0.35;
      const destination = media.audioContext.createMediaStreamDestination();
      media.output.connect(delay).connect(gain).connect(destination);
      const source = media.audioContext.createMediaStreamSource(destination.stream);
      media.audioSource.disconnect(media.captureNode); source.connect(media.captureNode);
      echoNodes = { delay, gain, source, destination };
      echoTimer = setTimeout(() => setEcho(false), 10_000);
    };
    window.__sputnik = { mesh, stream, audio, setEcho, setTone: enabled => {
      toneEnabled = Boolean(enabled); gain.gain.cancelScheduledValues(audio.currentTime); gain.gain.setValueAtTime(0, audio.currentTime);
    }, stop: async () => {
      setEcho(false);
      clearInterval(animation); clearInterval(beep); await mesh.leave(); stream.getTracks().forEach(track => track.stop()); oscillator.stop(); await audio.close();
    } };
    await mesh.join({ url: location.href, room: new URL(location.href).searchParams.get('room'), name, stream });
  }, { name, tone });
}

async function main() {
  const names = sputnikNames();
  const root = resolve(import.meta.dirname, '..');
  const session = JSON.parse(await readFile(join(root, '.kingrt/live-session.json'), 'utf8'));
  const url = process.env.KINGRT_SPUTNIK_URL || session.local;
  const directory = session.directory;
  await mkdir(directory, { recursive: true });
  const log = createWriteStream(join(directory, 'sputnik.jsonl'), { flags: 'a', mode: 0o600 });
  log.on('error', error => console.error('Sputnik logging:', error.message));
  const record = value => { if (!log.writableEnded && !log.destroyed) log.write(JSON.stringify({ time: new Date().toISOString(), ...value }) + '\n'); };
  let browser, peers = [], timer, controlTimer, stopping = false;
  async function stop() {
    if (stopping) return;
    stopping = true; clearInterval(timer); clearInterval(controlTimer);
    await browser?.close(); record({ event: 'stopped' }); log.end();
  }
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  try {
    browser = await chromium.launch({ channel: 'chrome', headless: true, chromiumSandbox: true,
      args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio'],
    });
    browser.on('disconnected', () => {
      if (!stopping) { record({ event: 'browser-disconnected' }); void stop(); }
    });
    peers = await createSputnikContexts(browser, names, async peer => {
      const { name, page } = peer;
      peer.controlPath = join(directory, `${name.toLowerCase().replace(/[^a-z0-9_-]/g, '-')}-control.jsonl`);
      peer.controlsRead = 0;
      await writeFile(peer.controlPath, '', { mode: 0o600 });
      page.on('pageerror', error => { record({ event: 'page-error', name, message: error.message }); console.log('SPUTNIK_ERROR', name, error.message); });
      await page.exposeFunction('sputnikEvent', event => {
        record({ event: 'diagnostic', name, detail: event });
        if (['channel-open', 'channel-error', 'rtc-error', 'offer-stalled', 'capture-stalled'].includes(event.event)) console.log('SPUTNIK_EVENT', JSON.stringify({ name, ...event }));
      });
      await page.goto(url);
      await startSyntheticPeer(page, name, process.env.KINGRT_SPUTNIK_TONE === '1');
      console.log('SPUTNIK_READY', JSON.stringify({ url, name, controlPath: peer.controlPath }));
    });
    const readControls = singleFlight(async () => {
      for (const peer of peers) {
        if (stopping) break;
        try {
          const data = await readFile(peer.controlPath, 'utf8');
          const lines = data.slice(peer.controlsRead).split('\n');
          for (const line of lines.slice(0, -1)) {
            peer.controlsRead += line.length + 1; if (!line) continue;
            const command = JSON.parse(line), { page, name } = peer;
            if (command.action === 'stop') {
              // A single-peer launch retains the original process-stop contract.
              if (peers.length === 1) { await stop(); return; }
              if (!page.isClosed()) await page.evaluate(() => window.__sputnik?.stop());
              await peer.context.close();
              record({ event: 'stopped-peer', name });
              if (peers.every(value => value.page.isClosed())) { await stop(); return; }
            } else if (command.action === 'stop-all') { await stop(); return; }
            else if (!page.isClosed()) {
              if (command.action === 'tone') await page.evaluate(enabled => window.__sputnik.setTone(enabled), command.enabled === true);
              else if (command.action === 'echo') await page.evaluate(enabled => window.__sputnik.setEcho(enabled), command.enabled === true);
              else if (command.action === 'repair') await page.evaluate(() => window.__sputnik.mesh.repair());
              else if (command.action === 'break-link') await page.evaluate(() => {
                const record = [...window.__sputnik.mesh.links.values()][0]; record?.channel?.close(); record?.pc.close();
              });
            }
            record({ event: 'control', name, action: command.action, enabled: command.enabled });
          }
        } catch (error) { if (!stopping && !peer.page.isClosed()) console.log('SPUTNIK_CONTROL', peer.name, error.message); }
      }
    });
    controlTimer = setInterval(readControls, 1000);
    const monitor = singleFlight(async () => {
      for (const { name, page } of peers) {
        if (stopping || page.isClosed()) continue;
        try {
          // Normal diagnostics already summarize SDP and the media runtime.
          // MeshClient samples native RTC statistics once per second itself.
          const snapshot = await page.evaluate(() => window.__sputnik.mesh.diagnostics());
          if (stopping || page.isClosed()) continue;
          record({ event: 'snapshot', name, snapshot });
          console.log('SPUTNIK_METRICS', JSON.stringify({ name, id: snapshot.id, stats: snapshot.stats,
            links: snapshot.links.map(link => ({ peerId: link.peerId, connectionState: link.connectionState, channelState: link.channelState })) }));
        } catch (error) { if (!stopping && !page.isClosed()) console.log('SPUTNIK_MONITOR', name, error.message); }
      }
    });
    timer = setInterval(monitor, 5000);
  } catch (error) { console.error(error); await stop(); process.exitCode = 1; }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
