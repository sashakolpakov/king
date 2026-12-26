import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectWlvcSources } from './wlvc-provenance.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const sources = ['exports.cpp', 'codec.cpp', 'dwt.cpp', 'quantize.cpp', 'entropy.cpp', 'motion.cpp', 'audio.cpp', 'background_segmenter.cpp'];
const compiler = process.env.EMXX || 'em++';
const flags = ['-O3', '-msimd128', '--bind', '-sWASM=1', '-sALLOW_MEMORY_GROWTH=1', '-sENVIRONMENT=web,worker',
  '-sMODULARIZE=1', '-sEXPORT_ES6=1', '-sEXPORT_NAME=createWLVCModule', '-sDYNAMIC_EXECUTION=0'];
const digest = async path => createHash('sha256').update(await readFile(path)).digest('hex');
const run = (args, capture = false) => new Promise((resolve, reject) => {
  const child = spawn(compiler, args, { cwd: root, env: { ...process.env, EMCC_CORES: process.env.EMCC_CORES || '2' },
    stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit' });
  let output = ''; child.stdout?.on('data', data => { output += data; });
  child.once('error', reject); child.once('exit', code => code === 0 ? resolve(output.trim()) : reject(Error(`WLVC compiler exited ${code}`)));
});
await mkdir(join(root, '.kingrt'), { recursive: true });
const temporary = await mkdtemp(join(root, '.kingrt/wlvc-build-'));
try {
  const verified = await inspectWlvcSources(root);
  const version = (await run(['--version'], true)).split('\n')[0];
  const inputs = verified.sources;
  const output = join(temporary, 'wlvc.js');
  await run([...flags, ...sources.map(name => `codecs/native/${name}`), '-o', output]);
  const glue = await readFile(output, 'utf8');
  if (/\bnew\s+Function\s*\(|\beval\s*\(/.test(glue)) throw Error('WLVC glue still contains dynamic JavaScript compilation');
  const outputs = { 'wlvc.js': await digest(output), 'wlvc.wasm': await digest(join(temporary, 'wlvc.wasm')) };
  const provenance = { upstream: verified.upstream, patches: verified.patches,
    compiler: version, flags, sources: inputs, outputs,
    change: 'Original WLVC with recorded closed-loop temporal-reference correction. Encoder reconstructs its reference from transmitted coefficients; decoder, frame format, Haar transform and quantizer are unchanged. CSP-safe ES module glue.' };
  await rename(output, join(root, 'codecs/wlvc.js'));
  await rename(join(temporary, 'wlvc.wasm'), join(root, 'codecs/wlvc.wasm'));
  await writeFile(join(root, 'codecs/wlvc-build.json'), `${JSON.stringify(provenance, null, 2)}\n`);
  console.log(JSON.stringify({ compiler: version, outputs, dynamicExecution: false }));
} finally { await rm(temporary, { recursive: true, force: true }); }
