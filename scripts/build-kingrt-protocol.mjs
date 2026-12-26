// Compile the original KingRT routing with the wire-compatible C/WASM codec.
// The Vite-only environment value selects its existing active
// gossip mode; the old SFU rollout gate is deliberately not part of this build.
import { resolve } from 'node:path';
if (!globalThis.Bun) throw new Error('Build the original protocol with: bun scripts/build-kingrt-protocol.mjs');
const result = await Bun.build({
  entrypoints: [resolve('src/kingrt/source/entry.ts')],
  outdir: resolve('src/kingrt'),
  naming: 'gossip.js',
  target: 'browser',
  minify: false,
  sourcemap: 'none',
  define: { 'import.meta.env': JSON.stringify({ VITE_VIDEOCHAT_GOSSIP_DATA_LANE: 'active' }) },
  banner: '// KingRT upstream 1c438d82: original GossipController/routing with native C/WASM IIBIN; MIT LICENSE.',
  plugins: [{ name: 'native-iibin-bridge', setup(build) {
    build.onResolve({ filter: /iibin-wasm\.js$/ }, () => ({ path: './iibin-wasm.js', external: true }));
  } }],
});
if (!result.success) throw new AggregateError(result.logs, 'Original KingRT protocol build failed');
// Bun retains the source specifier for this external import. Normalize that
// single bridge explicitly, keeping the WASM loader shared across all callers.
const output = result.outputs[0], compiled = await output.text();
const sourceImport = 'from "../iibin-wasm.js";';
if (compiled.split(sourceImport).length !== 2) throw Error('Expected one native IIBIN bridge import');
await Bun.write(output.path, compiled.replace(sourceImport, 'from "./iibin-wasm.js";'));
console.log('Built original KingRT gossip controller with the native IIBIN codec.');
