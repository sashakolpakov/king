// Compile the original KingRT TypeScript without changing its routing or wire
// implementation. The Vite-only environment value selects its existing active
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
  banner: '// KingRT upstream 1c438d82: original GossipController, routing and IIBIN codec; MIT LICENSE.',
  plugins: [{ name: 'original-iibin-location', setup(build) {
    build.onResolve({ filter: /packages\/iibin\/dist\/index\.js$/ }, () => ({ path: resolve('src/kingrt/iibin.js') }));
  } }],
});
if (!result.success) throw new AggregateError(result.logs, 'Original KingRT protocol build failed');
console.log('Built original KingRT gossip controller and IIBIN wire codec.');
