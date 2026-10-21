import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';

test('call and connection-test browser module graphs contain no missing local imports or worker assets', async () => {
  const visited = new Set();
  async function visit(url) {
    if (visited.has(url.href)) return;
    visited.add(url.href);
    assert.ok((await stat(url)).isFile(), `Browser asset is missing: ${url.pathname}`);
    if (!url.pathname.endsWith('.js')) return;
    const source = await readFile(url, 'utf8');
    // Browser entry points use literal ESM imports and new URL(...,import.meta.url)
    // for workers/WASM. Check those assets without executing capture or DOM code.
    const imports = /(?:\bimport\s*(?:[^'";]*?\bfrom\s*)?|\bexport\s+[^'";]*?\bfrom\s*|\bimport\s*\()\s*['"](\.{1,2}\/[^'"]+)['"]/g;
    const assets = /new URL\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/g;
    for (const expression of [imports, assets]) for (const match of source.matchAll(expression)) await visit(new URL(match[1], url));
  }
  await visit(new URL('../src/app.js', import.meta.url));
  await visit(new URL('../src/connection-test.js', import.meta.url));
  await visit(new URL('../src/audio-codec-lab.js', import.meta.url));
  assert.ok(visited.has(new URL('../src/gossip-sender.js', import.meta.url).href));
  assert.ok(visited.has(new URL('../codecs/wlvc.wasm', import.meta.url).href));
});
