import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { chromium } from '@playwright/test';

test('original WLVC worker frames cross a real data channel and render with bounded codec lifetimes', { timeout: 30000 }, async t => {
  // Isolate codec/worker proof from the app coordinator and its protocol rollout.
  const allowed = new Set(['/src/codecs/king-video.js', '/src/codecs/wlvc-worker.js', '/src/codecs/wlvc-module.js', '/codecs/wlvc.js', '/codecs/wlvc.wasm']);
  const server = createServer(async (request, response) => {
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; object-src 'none'");
    const path = new URL(request.url, 'http://localhost').pathname;
    if (path === '/') { response.writeHead(200, { 'Content-Type': 'text/html' }); response.end('<!doctype html><canvas width="320" height="192"></canvas>'); return; }
    if (!allowed.has(path)) { response.writeHead(404); response.end(); return; }
    try {
      const bytes = await readFile(new URL(`..${path}`, import.meta.url));
      response.writeHead(200, { 'Content-Type': path.endsWith('.wasm') ? 'application/wasm' : 'text/javascript' }); response.end(bytes);
    } catch { response.writeHead(500); response.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch({ ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}), headless: true, chromiumSandbox: true,
    args: ['--enable-automation', '--mute-audio'] });
  t.after(() => browser.close());
  const browserSession = await browser.newBrowserCDPSession();
  const { arguments: browserArgs } = await browserSession.send('Browser.getBrowserCommandLine');
  assert.ok(!browserArgs.some(value => value === '--no-sandbox'));
  await browserSession.detach();
  const page = await browser.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`http://localhost:${server.address().port}/`);
  const proof = await page.evaluate(async () => {
    const { createKingVideoEncoder, createKingVideoDecoder } = await import('/src/codecs/king-video.js');
    const NativeWorker = window.Worker;
    let created = 0, terminated = 0;
    window.Worker = class extends NativeWorker {
      constructor(...args) { super(...args); created++; }
      terminate() { terminated++; return super.terminate(); }
    };
    const encoder = await createKingVideoEncoder(), decoders = await Promise.all(Array.from({ length: 9 }, () => createKingVideoDecoder()));
    const sender = new RTCPeerConnection({ iceServers: [] }), receiver = new RTCPeerConnection({ iceServers: [] });
    const channel = sender.createDataChannel('original-wlvc-proof', { ordered: false, maxRetransmits: 0 }); channel.binaryType = 'arraybuffer';
    const incoming = new Promise(resolve => { receiver.ondatachannel = event => { event.channel.binaryType = 'arraybuffer'; resolve(event.channel); }; });
    const gather = pc => pc.iceGatheringState === 'complete' ? Promise.resolve() : new Promise(resolve => {
      const listener = () => { if (pc.iceGatheringState === 'complete') { pc.removeEventListener('icegatheringstatechange', listener); resolve(); } };
      pc.addEventListener('icegatheringstatechange', listener);
    });
    const opened = channel => channel.readyState === 'open' ? Promise.resolve() : new Promise(resolve => channel.addEventListener('open', resolve, { once: true }));
    const canvas = document.querySelector('canvas'), context = canvas.getContext('2d', { willReadFrequently: true });
    const sizes = [], quality = [], timings = [], keyframes = [];
    let wireCopiesExact = true, rendered = 0;
    try {
      await sender.setLocalDescription(await sender.createOffer()); await gather(sender);
      await receiver.setRemoteDescription(sender.localDescription);
      await receiver.setLocalDescription(await receiver.createAnswer()); await gather(receiver);
      await sender.setRemoteDescription(receiver.localDescription);
      const remoteChannel = await incoming; await Promise.all([opened(channel), opened(remoteChannel)]);
      for (let frame = 0; frame < 12; frame++) {
        const rgba = new Uint8ClampedArray(320 * 192 * 4);
        for (let y = 0; y < 192; y++) for (let x = 0; x < 320; x++) {
          const offset = (y * 320 + x) * 4, box = x >= frame * 3 && x < frame * 3 + 80 && y > 64 && y < 128;
          rgba[offset] = box ? 240 : Math.round(30 + 150 * x / 320);
          rgba[offset + 1] = box ? 50 : Math.round(40 + 170 * y / 192);
          rgba[offset + 2] = box ? 40 : 100; rgba[offset + 3] = 255;
        }
        const started = performance.now();
        const encoded = await encoder.encode(rgba, { timestamp: frame * 125000 });
        const received = new Promise(resolve => remoteChannel.addEventListener('message', event => resolve(new Uint8Array(event.data)), { once: true }));
        channel.send(encoded.payload); const payload = await received;
        wireCopiesExact &&= payload.length === encoded.payload.length && payload.every((value, index) => value === encoded.payload[index]);
        const outputs = await Promise.all(decoders.map(decoder => decoder.decode(payload, { timestamp: encoded.timestamp })));
        context.putImageData(new ImageData(outputs[0].rgba, 320, 192), 0, 0); rendered++;
        const pixels = context.getImageData(0, 0, 320, 192).data;
        let error = 0;
        for (let index = 0; index < pixels.length; index++) if (index % 4 !== 3) error += (rgba[index] - pixels[index]) ** 2;
        quality.push(10 * Math.log10(255 ** 2 / (error / (320 * 192 * 3))));
        sizes.push(payload.length); timings.push(performance.now() - started); if (encoded.key) keyframes.push(frame);
        if (outputs.some(output => output.timestamp !== encoded.timestamp || output.rgba.length !== rgba.length)) throw new Error('Decoded frame metadata mismatch');
      }
      const backends = [encoder, ...decoders].map(codec => codec.backend), decoderFrames = decoders.map(codec => codec.stats.frames);
      encoder.close(); decoders.forEach(decoder => decoder.close());
      const firstLifetime = { created, terminated };
      const freshEncoder = await createKingVideoEncoder({ width: 32, height: 32 });
      const fresh = await freshEncoder.encode(new Uint8Array(32 * 32 * 4)); freshEncoder.close();
      return { scope: 'One sandboxed Chrome page, one local RTCDataChannel pair, one original encoder and nine original decoders in one shared worker; synthetic frames only, no app mesh or physical device claim',
        sizes, minimumPSNR: Math.min(...quality), meanPSNR: quality.reduce((a, b) => a + b) / quality.length,
        maximumEncodeWireNineDecodeRenderMs: Math.max(...timings), meanEncodeWireNineDecodeRenderMs: timings.reduce((a, b) => a + b) / timings.length,
        backends, decoderFrames, wireCopiesExact, rendered, keyframes, firstLifetime, finalLifetime: { created, terminated }, freshEncoderStartsKey: fresh.key };
    } finally { encoder.close(); decoders.forEach(decoder => decoder.close()); channel.close(); sender.close(); receiver.close(); }
  });
  assert.ok(proof.backends.every(value => value === 'king-wlvc-wasm-worker'));
  assert.ok(proof.decoderFrames.every(value => value === 12));
  assert.equal(proof.rendered, 12); assert.equal(proof.wireCopiesExact, true); assert.deepEqual(proof.keyframes, [0, 8]);
  assert.ok(proof.minimumPSNR > 30); assert.deepEqual(proof.firstLifetime, { created: 1, terminated: 1 });
  assert.deepEqual(proof.finalLifetime, { created: 2, terminated: 2 }); assert.equal(proof.freshEncoderStartsKey, true);
  assert.deepEqual(errors, []);
  await mkdir(new URL('../test-results/', import.meta.url), { recursive: true });
  await writeFile(new URL('../test-results/king-video-proof.json', import.meta.url), `${JSON.stringify({ ...proof, browser: browser.version(), sandbox: true, completed: new Date().toISOString() }, null, 2)}\n`);
  console.log(JSON.stringify({ minimumPSNR: proof.minimumPSNR, meanEncodeWireNineDecodeRenderMs: proof.meanEncodeWireNineDecodeRenderMs, workers: proof.finalLifetime }));
});
