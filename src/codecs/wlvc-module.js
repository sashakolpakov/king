// The patched native KingRT Emscripten module and WASM are a matching asset pair.
// Share one heap within each JS realm; workers naturally have their own heap.
export const WLVC_ASSET_REVISION = 'king-1c438d82-closed-loop-v1';
let loading = null;

export function loadWlvcModule({ wasmBinary } = {}) {
  if (loading) return loading;
  if (wasmBinary !== undefined && !(wasmBinary instanceof Uint8Array)) {
    return Promise.reject(new TypeError('WLVC wasmBinary must be a Uint8Array'));
  }
  const initializing = (async () => {
    const { default: createModule } = await import('../../codecs/wlvc.js');
    const module = await createModule({
      ...(wasmBinary ? { wasmBinary } : {}),
      locateFile(path) {
        if (!path.endsWith('.wasm')) throw new Error('Unsupported WLVC asset');
        const url = new URL('../../codecs/wlvc.wasm', import.meta.url);
        url.searchParams.set('v', WLVC_ASSET_REVISION);
        return url.href;
      },
    });
    if (typeof module.Encoder !== 'function' || typeof module.Decoder !== 'function' || typeof module.AudioProcessor !== 'function') {
      throw new Error('The original KingRT WLVC WASM has an incompatible ABI');
    }
    return module;
  })();
  let timer;
  const request = Promise.race([initializing, new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('The original KingRT WASM codec could not load within 10 seconds')), 10000);
  })]).finally(() => clearTimeout(timer));
  loading = request;
  request.catch(() => { if (loading === request) loading = null; });
  return request;
}
