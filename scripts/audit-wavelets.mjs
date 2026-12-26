import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectWlvcSources } from './wlvc-provenance.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const digest = async path => createHash('sha256').update(await readFile(join(root, path))).digest('hex');

export async function runWaveletAudit() {
  const temporary = await mkdtemp(join(tmpdir(), 'kingrt-wavelet-audit-'));
  try {
    const binary = join(temporary, 'audit');
    const compiler = process.env.CXX || 'clang++';
    execFileSync(compiler, ['-std=c++17', '-O2', '-I', join(root, 'codecs/native'),
      join(root, 'test/fixtures/wavelet-audit.cpp'), join(root, 'codecs/native/dwt.cpp'),
      join(root, 'codecs/native/quantize.cpp'), '-o', binary], { timeout: 30000 });
    const native = JSON.parse(execFileSync(binary, [], { encoding: 'utf8', timeout: 10000 }));
    const manifest = JSON.parse(await readFile(join(root, 'codecs/wlvc-build.json'), 'utf8'));
    const verified = await inspectWlvcSources(root);
    const sourcePaths = Object.keys(manifest.sources).map(path => `codecs/${path}`);
    const paths = [...sourcePaths, 'codecs/wlvc.js', 'codecs/wlvc.wasm'];
    const hashes = Object.fromEntries(await Promise.all(paths.map(async path => [path, await digest(path)])));
    return {
      schema: 3, generatedAt: new Date().toISOString(), syntheticSignalsOnly: true,
      scope: 'Shipped native Haar and quantizer compiled directly. Native sources checked against upstream plus recorded patches, and generated outputs against the build manifest. No browser, call, camera or microphone capture.',
      provenance: { upstreamCommit: manifest.upstream.commit, hashes,
        nativeSourcesMatchManifest: sourcePaths.every(path => hashes[path] === manifest.sources[path.replace('codecs/', '')]),
        nativePatchesMatchUpstream: JSON.stringify(manifest.upstream) === JSON.stringify(verified.upstream)
          && JSON.stringify(manifest.patches) === JSON.stringify(verified.patches)
          && JSON.stringify(manifest.sources) === JSON.stringify(verified.sources),
        patches: verified.patches,
        generatedOutputsMatchManifest: Object.entries(manifest.outputs).every(([path, hash]) => hashes[`codecs/${path}`] === hash),
        wasmMatchesOriginal: hashes['codecs/wlvc.wasm'] === manifest.upstream.originalGeneratedSha256['wlvc.wasm'] },
      native,
      findings: {
        nativeTransform: 'Haar lifting only: s=(even+odd)/2, d=odd-even; inverse even=s-d/2, odd=even+d.',
        normalization: 'Biorthogonal scaling, not orthonormal: input pair energy equals 2*s*s+d*d/2. Audio quantization must account for synthesis energy and audio sample units.',
        geometry: 'Multilevel 2-D inversion requires dimensions divisible by 2^levels. The codec wrapper aligns half-size chroma, bounds dimensions at 640x480 and limits frames to 61440 pixels; the call transport is capped at 320x192. The 480-row codec bound stays below the native 1081-row scratch bound.',
        audioReuse: 'Native Haar has short support and low compute cost but weak frequency separation; quantization can expose alias/block noise. Do not reuse video quantization or 2-D layout for audio. KWA1 has its own CDF 5/3 transform, scaling, packet boundaries and tests.',
        limits: 'These checks verify native transform arithmetic and source provenance; they do not prove subjective audio quality, compression efficiency, network operation or ten-user capacity.'
      }
    };
  } finally { await rm(temporary, { recursive: true, force: true }); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const audit = await runWaveletAudit();
  await mkdir(join(root, 'test-results'), { recursive: true });
  const output = join(root, 'test-results/wavelet-audit.json');
  await writeFile(output, `${JSON.stringify(audit, null, 2)}\n`);
  console.log(JSON.stringify({ output, native: audit.native, provenance: audit.provenance }));
}
