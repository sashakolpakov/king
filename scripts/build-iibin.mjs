import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const compiler = process.env.EMCC || 'emcc';
const source = 'codecs/iibin/native/iibin.c';
const exports = ['iibin_abi_version', 'iibin_input_pointer', 'iibin_output_pointer', 'iibin_nodes_pointer',
  'iibin_header_pointer', 'iibin_encode', 'iibin_decode', 'iibin_equal'];
const flags = ['-O3', '-std=c11', '-ffp-contract=off', '--no-entry', '-sSTANDALONE_WASM=1', '-sFILESYSTEM=0',
  '-sALLOW_MEMORY_GROWTH=0', '-sINITIAL_MEMORY=2097152', '-sSTACK_SIZE=32768', '-sMALLOC=none',
  `-sEXPORTED_FUNCTIONS=${JSON.stringify(exports.map(name => `_${name}`))}`];
const hash = value => createHash('sha256').update(value).digest('hex');
const run = (args, capture = false) => new Promise((resolve, reject) => {
  const child = spawn(compiler, args, { cwd: root, stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
    env: { ...process.env, EM_CACHE: process.env.EM_CACHE || join(root, '.kingrt/emscripten-cache'), EMCC_CORES: '1' } });
  let output = ''; child.stdout?.on('data', part => { output += part; });
  child.once('error', reject); child.once('exit', code => code === 0 ? resolve(output.trim()) : reject(Error(`IIBIN compiler exited ${code}`)));
});
await mkdir(join(root, '.kingrt'), { recursive: true });
await mkdir(join(root, 'codecs/iibin'), { recursive: true });
const temporary = await mkdtemp(join(root, '.kingrt/iibin-build-'));
try {
  const version = (await run(['--version'], true)).split('\n')[0];
  const output = join(temporary, 'iibin.wasm');
  await run([...flags, source, '-o', output]);
  const binary = await readFile(output), module = new WebAssembly.Module(binary);
  if (WebAssembly.Module.imports(module).length) throw Error('IIBIN WASM must not require runtime imports');
  const manifest = { format: 'IIBIN v1', abi: 1, compiler: version, flags, memoryBytes: 2097152,
    upstream: { repository: 'https://github.com/sashakolpakov/king', commit: '1c438d82', reference: 'packages/iibin/dist/index.js',
      referenceSha256: '4f1503236c9aa4952974027dcc13ff7a894cde7cdb7b7173854b2d69a386e375' },
    sources: { [source]: hash(await readFile(join(root, source))) }, outputs: { 'iibin.wasm': hash(binary) },
    change: 'Portable C implementation of browser IIBIN v1. Native binary encoding, strict bounded one-pass decoding, UTF-8/key validation and byte comparison. JavaScript only bridges objects to the native value-tree ABI. Not the Zend-dependent schema codec.' };
  await rename(output, join(root, 'codecs/iibin/iibin.wasm'));
  await writeFile(join(root, 'codecs/iibin/iibin-build.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(JSON.stringify({ compiler: version, wasmBytes: binary.length, ...manifest.outputs }));
} finally { await rm(temporary, { recursive: true, force: true }); }
