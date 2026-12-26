import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectWlvcSources } from '../scripts/wlvc-provenance.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

test('native WLVC bounds long delta chains and preserves prediction after an output-capacity failure', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'kingrt-native-reference-'));
  try {
    const binary = join(temporary, 'reference');
    execFileSync(process.env.CXX || 'clang++', ['-std=c++17', '-O2', '-I', join(root, 'codecs/native'),
      join(root, 'test/fixtures/wlvc-reference.cpp'), ...['codec', 'dwt', 'quantize', 'entropy'].map(name => join(root, `codecs/native/${name}.cpp`)),
      '-o', binary], { timeout: 30000 });
    const proof = JSON.parse(execFileSync(binary, [], { encoding: 'utf8', timeout: 10000 }));
    assert.equal(proof.failedFramePreservesPrediction, true);
    assert.equal(proof.frames, 80);
    assert.ok(proof.worstMse < 1.1);
  } finally { await rm(temporary, { recursive: true, force: true }); }
});

test('the codec provenance rejects unrecorded native changes and modified patch files', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'kingrt-reference-provenance-'));
  try {
    await cp(join(root, 'codecs/native'), join(temporary, 'codecs/native'), { recursive: true });
    await cp(join(root, 'codecs/patches'), join(temporary, 'codecs/patches'), { recursive: true });
    await cp(join(root, 'codecs/wlvc-provenance.json'), join(temporary, 'codecs/wlvc-provenance.json'));
    await inspectWlvcSources(temporary);
    const source = join(temporary, 'codecs/native/codec.cpp'), saved = await readFile(source);
    await appendFile(source, '\n// unrecorded change\n');
    await assert.rejects(inspectWlvcSources(temporary), /does not match upstream/);
    const { writeFile } = await import('node:fs/promises');
    await writeFile(source, saved);
    await appendFile(join(temporary, 'codecs/patches/0001-closed-loop-temporal-reference.patch'), '\n');
    await assert.rejects(inspectWlvcSources(temporary), /patch checksum mismatch/);
  } finally { await rm(temporary, { recursive: true, force: true }); }
});
