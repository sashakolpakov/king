import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const compiler = process.env.EMCC || 'emcc';
const source = 'codecs/audio/native/king_audio.c';
const exports = ['kwa_input_pointer', 'kwa_packet_pointer', 'kwa_decoded_pointer', 'kwa_encode', 'kwa_decode'];
const flags = ['-O3', '-std=c11', '-ffp-contract=off', '--no-entry', '-sSTANDALONE_WASM=1', '-sFILESYSTEM=0',
  '-sALLOW_MEMORY_GROWTH=0', '-sINITIAL_MEMORY=131072', '-sSTACK_SIZE=32768', '-sMALLOC=none',
  `-sEXPORTED_FUNCTIONS=${JSON.stringify(exports.map(name => `_${name}`))}`];
const hash = value => createHash('sha256').update(value).digest('hex');
const run = (args, capture = false) => new Promise((resolve, reject) => {
  const child = spawn(compiler, args, { cwd: root, stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
    env: { ...process.env, EM_CACHE: process.env.EM_CACHE || join(root, '.kingrt/emscripten-cache'), EMCC_CORES: '1' } });
  let output = ''; child.stdout?.on('data', part => { output += part; });
  child.once('error', reject); child.once('exit', code => code === 0 ? resolve(output.trim()) : reject(Error(`King audio compiler exited ${code}`)));
});
await mkdir(join(root, '.kingrt'), { recursive: true });
await mkdir(join(root, 'codecs/audio'), { recursive: true });
const temporary = await mkdtemp(join(root, '.kingrt/king-audio-build-'));
try {
  const version = (await run(['--version'], true)).split('\n')[0];
  const output = join(temporary, 'king-audio.wasm');
  await run([...flags, source, '-o', output]);
  const binary = await readFile(output);
  const module = new WebAssembly.Module(binary);
  if (WebAssembly.Module.imports(module).length) throw Error('King audio WASM unexpectedly needs runtime imports.');
  const provenance = { format: 'KWA1', prototype: true, compiler: version, flags,
    sources: { [source]: hash(await readFile(join(root, source))) },
    outputs: { 'king-audio.wasm': hash(binary) },
    memoryBytes: 131072,
    change: 'New King Wavelet Audio prototype: CDF 5/3 lifting, reconstruction-weighted scalar quantization, bounded Rice and zero-run coding. No upstream WLVC sources changed.' };
  await chmod(output, 0o644);
  await rename(output, join(root, 'codecs/audio/king-audio.wasm'));
  await writeFile(join(root, 'codecs/audio/king-audio-build.json'), `${JSON.stringify(provenance, null, 2)}\n`);
  console.log(JSON.stringify({ compiler: version, wasmBytes: binary.length, ...provenance.outputs }));
} finally { await rm(temporary, { recursive: true, force: true }); }
