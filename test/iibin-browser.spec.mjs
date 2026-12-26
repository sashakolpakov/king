import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import { createCoordinator } from '../server/coordinator.mjs';
import { resolvePhpRuntime } from '../desktop/runtime.cjs';
import { fileURLToPath } from 'node:url';

test('browser requires native IIBIN and reports missing/corrupt WASM without a JavaScript fallback', { timeout: 30000 }, async t => {
  const runtime = resolvePhpRuntime({ packaged: false, root: fileURLToPath(new URL('../', import.meta.url)) });
  const head = createCoordinator({ ...runtime, port: 0, host: '127.0.0.1' });
  await head.start(); t.after(() => head.stop());
  const browser = await chromium.launch({ ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}),
    headless: true, chromiumSandbox: true });
  t.after(() => browser.close());
  for (const missing of [true, false]) {
    const context = await browser.newContext(), page = await context.newPage();
    const requests = [], errors = [];
    page.on('request', request => requests.push(new URL(request.url()).pathname));
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/codecs/iibin/iibin.wasm?*', route => route.fulfill({ status: missing ? 404 : 200,
      contentType: 'application/wasm', body: Buffer.from([0, 1, 2, 3]) }));
    await page.goto(`http://localhost:${head.address().port}/?room=codec-required`);
    await page.waitForFunction(() => document.getElementById('join-error').textContent.includes('codec could not load'));
    assert.equal(await page.locator('#join').isDisabled(), true);
    assert.ok(errors.some(message => message.includes('IIBIN WebAssembly failed to initialize')));
    assert.equal(await page.evaluate(() => Boolean(window.__kingrt)), false);
    assert.ok(requests.includes('/codecs/iibin/iibin.wasm'));
    assert.ok(requests.includes('/src/kingrt/iibin-wasm.js'));
    await context.close();
  }
});
