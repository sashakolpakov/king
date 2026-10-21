import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WaveletTransform, WAVELET_COEFFICIENTS } from '../codecs/reference/dwt.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const digest = async path => createHash('sha256').update(await readFile(join(root, path))).digest('hex');

function referenceAudit() {
  return Object.fromEntries(['haar', 'db4', 'cdf97'].map(wavelet => {
    const transform = new WaveletTransform({ wavelet, levels: 3 });
    const input = Float32Array.from({ length: 64 }, (_, index) => Math.sin(index * .21));
    const { approximation, details } = transform.transform1D(input);
    const output = transform.inverseTransform1D(approximation, details);
    let maximum = 0;
    for (let index = 0; index < input.length; index++) maximum = Math.max(maximum, Math.abs(input[index] - output[index]));
    // Isolate synthesis phase/filter defects after correcting only the returned
    // approximation length. This is an audit experiment, not a patched codec.
    const oneLevel = new WaveletTransform({ wavelet, levels: 1 });
    const ramp = Float32Array.from({ length: 8 }, (_, index) => index + 1);
    const encodedRamp = oneLevel.transform1D(ramp);
    const correctedLengthOutput = oneLevel.inverseTransform1D(encodedRamp.approximation.subarray(0, 4), encodedRamp.details);
    const sums = Object.fromEntries(Object.entries(WAVELET_COEFFICIENTS[wavelet]).map(([name, filter]) =>
      [name, { length: filter.length, sum: filter.reduce((a, b) => a + b, 0) }]));
    return [wavelet, { inputSamples: input.length, approximationSamples: approximation.length,
      detailSamples: details.map(detail => detail.length), reconstructedSamples: output.length,
      maxErrorFirstInputSamples: maximum, correctedLengthRampOutput: Array.from(correctedLengthOutput),
      filterSums: sums, eligibleForCodecReuse: output.length === input.length && maximum < .0001 }];
  }));
}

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
    const paths = ['codecs/native/dwt.cpp', 'codecs/native/dwt.h', 'codecs/native/quantize.cpp',
      'codecs/native/quantize.h', 'codecs/native/codec.cpp', 'codecs/native/entropy.cpp', 'codecs/wlvc.wasm'];
    const hashes = Object.fromEntries(await Promise.all(paths.map(async path => [path, await digest(path)])));
    const reference = referenceAudit();
    return {
      schema: 1, generatedAt: new Date().toISOString(), syntheticSignalsOnly: true,
      scope: 'Preserved native Haar compiled directly; preserved TypeScript transforms audited independently. No browser, call, camera or microphone capture.',
      provenance: { upstreamCommit: manifest.upstream.commit, hashes,
        preservedNativeSourcesMatchManifest: paths.filter(path => path.startsWith('codecs/native/')).every(path => hashes[path] === manifest.sources[path.replace('codecs/', '')]),
        wasmMatchesOriginal: hashes['codecs/wlvc.wasm'] === manifest.upstream.originalGeneratedSha256['wlvc.wasm'] },
      native, reference,
      findings: {
        nativeTransform: 'Haar lifting only: s=(even+odd)/2, d=odd-even; inverse even=s-d/2, odd=even+d.',
        normalization: 'Biorthogonal scaling, not orthonormal: input pair energy equals 2*s*s+d*d/2. Audio quantization must account for synthesis energy and audio sample units.',
        geometry: 'Multilevel 2-D inversion requires dimensions divisible by 2^levels. The current wrapper also aligns half-size chroma and caps height at 480, below the native 1081-row scratch bound.',
        referenceDefects: 'Returned approximation is input-sized; inverse doubles that wrong length at each level. Haar/db4 also retain synthesis phase delay after correcting the length. cdf97 high-pass has nonzero DC response. mode is ignored; transform2D transforms flattened rows without a column pass.',
        audioReuse: 'Reuse/test the native 1-D lifting arithmetic as one candidate. Do not reuse video quantization, 2-D layout or preserved TS filter code. Haar has short support and low compute cost but weak frequency separation; quantization can expose alias/block noise. Audio requires dedicated scaling, packet boundaries, concealment and listening tests.',
        limits: 'These checks prove transform arithmetic and identify current reference defects; they do not prove subjective audio quality, compression efficiency, network operation or ten-user capacity.'
      }
    };
  } finally { await rm(temporary, { recursive: true, force: true }); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const audit = await runWaveletAudit();
  await mkdir(join(root, 'test-results'), { recursive: true });
  const output = join(root, 'test-results/wavelet-audit.json');
  await writeFile(output, `${JSON.stringify(audit, null, 2)}\n`);
  console.log(JSON.stringify({ output, native: audit.native, referenceEligible: Object.fromEntries(Object.entries(audit.reference).map(([name, row]) => [name, row.eligibleForCodecReuse])) }));
}
