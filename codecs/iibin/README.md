# Native browser IIBIN

`native/iibin.c` implements the IIBIN v1 wire format used by KingRT's original
browser package at revision `1c438d82`. It compiles to a standalone WASM module
with no imports, allocation or growing heap. The shipped binary is about 6 KB
and has a fixed 2 MiB memory. It is a new portable implementation of that format,
not a build of King's Zend-dependent, schema-based PHP codec.

The browser adapter `src/kingrt/iibin-wasm.js` transfers object values through a
bounded preorder-tree ABI. C writes and reads the wire bytes, validates UTF-8,
duplicate/unsafe keys and structural limits, and compares cached binary payloads.
JavaScript materializes the resulting browser objects. Both outer gossip
fragments and encrypted inner frames use this codec. A missing or invalid module
prevents joining; the application never substitutes a JavaScript serializer.
Compatibility checks use immutable wire vectors captured before removing the
old JavaScript codec. No second codec implementation is retained.

Limits are 512 KiB per encoded message, 2,048 value nodes, depth 12, 64 fields per
object and 128 elements per array. Transport packets retain their tighter 12 KiB
bound. Inner frames permit only ten nodes and depth one: the root plus nine flat
fields. Returned encoded buffers own their bytes; decoded binary fields view
the caller's input buffer, matching the original decoder. A failed operation
cannot leak partial output or corrupt the next operation.

The magic/version, field ordering, integer tags, little-endian values and gossip
metadata remain compatible. In particular, the original v1 INT64 tag stores a
Float64 number; this port retains that behavior. Nonfinite numbers, malformed
UTF-8, ambiguous keys, trailing bytes and excessive structures are rejected.

Rebuild using Emscripten and Bun:

```sh
npm run build:iibin
node --test test/iibin-wasm.test.mjs
```

`iibin-build.json` records compiler flags, source and output hashes and the
upstream format reference hash. Tests compare bytes and decoded objects
with frozen wire vectors, check malformed/mutated packets and fixed WASM memory,
and run the C codec under address/undefined-behavior sanitizers. Browser gates
require native encode/decode counters during real encrypted peer traffic,
including delivery after mesh repair. These checks do not establish overall
call CPU cost or ten-participant capacity.
