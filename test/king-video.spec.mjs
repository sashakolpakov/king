import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { chromium } from '@playwright/test';

test('fixed original WLVC preserves Sputnik artwork across a data channel and nine decoders', { timeout: 30000 }, async t => {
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
    const { createKingVideoEncoder, createKingVideoDecoder, parseKingVideoFrame } = await import('/src/codecs/king-video.js');
    const NativeWorker = window.Worker;
    let created = 0, terminated = 0;
    window.Worker = class extends NativeWorker {
      constructor(...args) { super(...args); created++; }
      terminate() { terminated++; return super.terminate(); }
    };
    const encoder = await createKingVideoEncoder({ quality: 60, keyFrameInterval: 8 }), decoders = await Promise.all(Array.from({ length: 9 }, () => createKingVideoDecoder()));
    const sender = new RTCPeerConnection({ iceServers: [] }), receiver = new RTCPeerConnection({ iceServers: [] });
    const channel = sender.createDataChannel('original-wlvc-proof', { ordered: false, maxRetransmits: 0 }); channel.binaryType = 'arraybuffer';
    const incoming = new Promise(resolve => { receiver.ondatachannel = event => { event.channel.binaryType = 'arraybuffer'; resolve(event.channel); }; });
    const gather = pc => pc.iceGatheringState === 'complete' ? Promise.resolve() : new Promise(resolve => {
      const listener = () => { if (pc.iceGatheringState === 'complete') { pc.removeEventListener('icegatheringstatechange', listener); resolve(); } };
      pc.addEventListener('icegatheringstatechange', listener);
    });
    const opened = channel => channel.readyState === 'open' ? Promise.resolve() : new Promise(resolve => channel.addEventListener('open', resolve, { once: true }));
    const canvas = document.querySelector('canvas'), context = canvas.getContext('2d', { willReadFrequently: true });
    const source = document.createElement('canvas'); source.width = 640; source.height = 360;
    const paint = source.getContext('2d'), capture = document.createElement('canvas'); capture.width = 320; capture.height = 192;
    const readback = capture.getContext('2d', { willReadFrequently: true });
    // Match scripts/sputnik.mjs, including text antialiasing, sharp moving
    // bars and the source -> MediaRuntime canvas resize that exposed q1 loss.
    const sputnikFrame = frame => {
      const t = frame / 12;
      paint.fillStyle = '#19202c'; paint.fillRect(0, 0, 640, 360);
      for (let index = 0; index < 8; index++) {
        paint.fillStyle = ['#bba8ff', '#78c0cf', '#e2be76', '#dc8ca1'][index % 4];
        paint.fillRect((index * 100 + t * 45) % 740 - 100, 220, 60, 130);
      }
      paint.fillStyle = '#eeeaff'; paint.font = 'bold 54px sans-serif'; paint.fillText('SPUTNIK', 40, 90);
      paint.font = '23px monospace'; paint.fillText(`LOCAL TEST PEER · ${t.toFixed(1)} s`, 40, 137);
      paint.fillStyle = '#78c0cf'; paint.beginPath(); paint.arc(520, 90, 20 + Math.sin(t * 3) * 8, 0, Math.PI * 2); paint.fill();
      readback.drawImage(source, 0, 0, 320, 192);
      return readback.getImageData(0, 0, 320, 192).data;
    };
    const comparison = document.createElement('canvas'); comparison.width = 640; comparison.height = 4 * 216;
    const gallery = comparison.getContext('2d'); gallery.fillStyle = '#fff'; gallery.fillRect(0, 0, comparison.width, comparison.height);
    const sizes = [], quality = [], timings = [], keyframes = [];
    let wireCopiesExact = true, rendered = 0, fixedQuality = true;
    try {
      await sender.setLocalDescription(await sender.createOffer()); await gather(sender);
      await receiver.setRemoteDescription(sender.localDescription);
      await receiver.setLocalDescription(await receiver.createAnswer()); await gather(receiver);
      await sender.setRemoteDescription(receiver.localDescription);
      const remoteChannel = await incoming; await Promise.all([opened(channel), opened(remoteChannel)]);
      for (let frame = 0; frame < 24; frame++) {
        const rgba = sputnikFrame(frame);
        const started = performance.now();
        const encoded = await encoder.encode(rgba, { timestamp: Math.round(frame * 1000000 / 12) });
        fixedQuality &&= parseKingVideoFrame(encoded.payload).quality === 60;
        const received = new Promise(resolve => remoteChannel.addEventListener('message', event => resolve(new Uint8Array(event.data)), { once: true }));
        channel.send(encoded.payload); const payload = await received;
        wireCopiesExact &&= payload.length === encoded.payload.length && payload.every((value, index) => value === encoded.payload[index]);
        const outputs = await Promise.all(decoders.map(decoder => decoder.decode(payload, { timestamp: encoded.timestamp })));
        context.putImageData(new ImageData(outputs[0].rgba, 320, 192), 0, 0); rendered++;
        const pixels = context.getImageData(0, 0, 320, 192).data;
        let error = 0;
        for (let index = 0; index < pixels.length; index++) if (index % 4 !== 3) error += (rgba[index] - pixels[index]) ** 2;
        quality.push(10 * Math.log10(255 ** 2 / (error / (320 * 192 * 3))));
        const galleryRow = [0, 7, 15, 23].indexOf(frame);
        if (galleryRow >= 0) {
          gallery.fillStyle = '#111'; gallery.font = '13px monospace';
          gallery.fillText(`Generated Sputnik frame${frame}: source / fixed compiled q60 decoded (${quality.at(-1).toFixed(2)}dB)`, 4, galleryRow * 216 + 16);
          gallery.putImageData(new ImageData(new Uint8ClampedArray(rgba), 320, 192), 0, galleryRow * 216 + 24);
          gallery.putImageData(new ImageData(new Uint8ClampedArray(pixels), 320, 192), 320, galleryRow * 216 + 24);
        }
        sizes.push(payload.length); timings.push(performance.now() - started); if (encoded.key) keyframes.push(frame);
        if (outputs.some(output => output.timestamp !== encoded.timestamp || output.rgba.length !== rgba.length)) throw new Error('Decoded frame metadata mismatch');
      }
      const backends = [encoder, ...decoders].map(codec => codec.backend), decoderFrames = decoders.map(codec => codec.stats.frames);
      encoder.close(); decoders.forEach(decoder => decoder.close());
      const firstLifetime = { created, terminated };
      const freshEncoder = await createKingVideoEncoder({ width: 32, height: 32 });
      const fresh = await freshEncoder.encode(new Uint8Array(32 * 32 * 4)); freshEncoder.close();
      return { scope: 'One sandboxed Chrome page, one local RTCDataChannel pair, fixed compiled q60 and nine original decoders in one shared worker; exact generated Sputnik640x360 source scaled320x192, no app mesh or physical device claim',
        generatedComparisonPng: comparison.toDataURL('image/png'), fixedQuality,
        sizes, minimumPSNR: Math.min(...quality), meanPSNR: quality.reduce((a, b) => a + b) / quality.length,
        maximumEncodeWireNineDecodeRenderMs: Math.max(...timings), meanEncodeWireNineDecodeRenderMs: timings.reduce((a, b) => a + b) / timings.length,
        backends, decoderFrames, wireCopiesExact, rendered, keyframes, firstLifetime, finalLifetime: { created, terminated }, freshEncoderStartsKey: fresh.key };
    } finally { encoder.close(); decoders.forEach(decoder => decoder.close()); channel.close(); sender.close(); receiver.close(); }
  });
  assert.ok(proof.backends.every(value => value === 'king-wlvc-wasm-worker'));
  assert.ok(proof.decoderFrames.every(value => value === 24));
  assert.equal(proof.rendered, 24); assert.equal(proof.fixedQuality, true); assert.equal(proof.wireCopiesExact, true); assert.deepEqual(proof.keyframes, [0, 8, 16]);
  assert.ok(proof.minimumPSNR > 30); assert.deepEqual(proof.firstLifetime, { created: 1, terminated: 1 });
  assert.deepEqual(proof.finalLifetime, { created: 2, terminated: 2 }); assert.equal(proof.freshEncoderStartsKey, true);
  assert.deepEqual(errors, []);
  await mkdir(new URL('../test-results/', import.meta.url), { recursive: true });
  await writeFile(new URL('../test-results/king-video-sputnik-fidelity.png', import.meta.url), Buffer.from(proof.generatedComparisonPng.split(',')[1], 'base64'));
  delete proof.generatedComparisonPng;
  await writeFile(new URL('../test-results/king-video-proof.json', import.meta.url), `${JSON.stringify({ ...proof, browser: browser.version(), sandbox: true, completed: new Date().toISOString() }, null, 2)}\n`);
  console.log(JSON.stringify({ minimumPSNR: proof.minimumPSNR, meanEncodeWireNineDecodeRenderMs: proof.meanEncodeWireNineDecodeRenderMs, workers: proof.finalLifetime }));
});
