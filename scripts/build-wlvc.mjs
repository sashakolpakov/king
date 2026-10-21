import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const sources = ['exports.cpp', 'codec.cpp', 'dwt.cpp', 'quantize.cpp', 'entropy.cpp', 'motion.cpp', 'audio.cpp', 'background_segmenter.cpp'];
const nativeFiles = [...sources, 'codec.h', 'dwt.h', 'quantize.h', 'entropy.h', 'motion.h', 'audio.h', 'background_segmenter.h'].sort();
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
  const version = (await run(['--version'], true)).split('\n')[0];
  const inputs = Object.fromEntries(await Promise.all(nativeFiles.map(async name => [`native/${name}`, await digest(join(root, 'codecs/native', name))])));
  const output = join(temporary, 'wlvc.js');
  await run([...flags, ...sources.map(name => `codecs/native/${name}`), '-o', output]);
  const glue = await readFile(output, 'utf8');
  if (/\bnew\s+Function\s*\(|\beval\s*\(/.test(glue)) throw Error('WLVC glue still contains dynamic JavaScript compilation');
  const outputs = { 'wlvc.js': await digest(output), 'wlvc.wasm': await digest(join(temporary, 'wlvc.wasm')) };
  const provenance = { upstream: { repository: 'https://github.com/sashakolpakov/king', commit: '1c438d82',
    nativePath: 'demo/video-chat/frontend-vue/src/lib/wasm/cpp',
    generatedPath: 'demo/video-chat/frontend-vue/src/lib/wasm',
    originalGeneratedSha256: { 'wlvc.js': '4c59ce801a7ea5ae749c7515d66e914f7c5297e54cdc130a18d712917599ca15',
      'wlvc.wasm': '0b3138f2c355f200f927a525fb4b5971b07bf587f55ea0145dca5373054d93ac' } },
    compiler: version, flags, sources: inputs, outputs,
    change: 'Original native sources unchanged. Regenerated Emscripten module glue with dynamic JavaScript compilation disabled, ES module factory and browser/worker loading.' };
  await rename(output, join(root, 'codecs/wlvc.js'));
  await rename(join(temporary, 'wlvc.wasm'), join(root, 'codecs/wlvc.wasm'));
  await writeFile(join(root, 'codecs/wlvc-build.json'), `${JSON.stringify(provenance, null, 2)}\n`);
  console.log(JSON.stringify({ compiler: version, outputs, dynamicExecution: false }));
} finally { await rm(temporary, { recursive: true, force: true }); }
