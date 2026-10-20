import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { chromium } from '@playwright/test';

test('Opus output preserves accepted capture timestamps across discontinuities', { timeout: 20_000 }, async t => {
  const server = createServer(async (request, response) => {
    if (request.url === '/opus.js') { response.setHeader('Content-Type', 'text/javascript'); response.end(await readFile(new URL('../src/codecs/opus.js', import.meta.url))); }
    else response.end('<!doctype html><title>Opus timestamp regression</title>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch({ ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}), headless: true, chromiumSandbox: true });
  t.after(() => browser.close());
  const page = await browser.newPage(); await page.goto(`http://localhost:${server.address().port}`);
  const result = await page.evaluate(async () => {
    const { AudioPacketEncoder, opusEncoderConfig, selectAudioCodec, probeAudioCodecs } = await import('/opus.js');
    const input = [1000000, 1040000, 1160000, 1210000, 1250000, 1400000];
    const native = [], wrapped = [], errors = [];
    const encoder = new AudioEncoder({ output: chunk => native.push(chunk.timestamp), error: error => errors.push(error.name) });
    encoder.configure(opusEncoderConfig());
    const capabilities = await probeAudioCodecs();
    const sender = new AudioPacketEncoder(selectAudioCodec(capabilities, [capabilities]), { onPacket: packet => wrapped.push(packet.timestampUs), onFallback: value => errors.push(value.reason) });
    for (const timestamp of input) {
      const samples = new Float32Array(640).fill(.1);
      const audio = new AudioData({ format: 'f32-planar', sampleRate: 16000, numberOfChannels: 1, numberOfFrames: 640, timestamp, data: samples });
      encoder.encode(audio); audio.close();
      // Yield between frames to exercise accepted inputs, not backpressure.
      if (!sender.encode(new Int16Array(640).fill(3277), timestamp)) errors.push('wrapper input dropped');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await new Promise(resolve => setTimeout(resolve, 100));
    encoder.close(); sender.close();
    return { input, native, wrapped, errors };
  });
  console.log('OPUS_TIMESTAMP_PROOF', JSON.stringify(result));
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.wrapped, result.input);
});
