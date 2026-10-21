# WLVC wavelet audit and audio reuse

The shipped WLVC transform is a useful, small native Haar lifting implementation.
It is invertible at the supported aligned dimensions. The preserved TypeScript
wavelet reference has independent reconstruction defects and must not serve as
the starting point for audio. Neither transform is itself a complete audio
codec.

Reproduce the generated-signal audit without opening a browser or using a camera
or microphone:

```sh
node scripts/audit-wavelets.mjs
node --test test/wavelet-audit.test.mjs
```

The native check compiles the original C++ files using `CXX`, or `clang++` by
default. Its temporary executable is removed after each run. The report is
`test-results/wavelet-audit.json`. No native source or shipped WASM is modified.

## Native transform

For each input pair `(a, b)`, `native/dwt.cpp` computes:

```text
s = (a + b) / 2
d = b - a
a = s - d / 2
b = a + d
```

Rows and columns are transformed separately; subsequent levels recurse into
the upper-left approximation rectangle. Reconstruction reverses that order.
The present encoder always calls this Haar implementation. The header's DB4
and CDF97 enum values do not select alternate native transforms.

This normalization is not orthonormal:

```text
a² + b² = 2s² + d²/2
```

For a multilevel 1-D transform, coefficient errors therefore need their
appropriate synthesis-energy weights when allocating quantization bits. The
existing video quantizer additionally treats LH, HL and HH alike, although the
nonorthonormal 2-D synthesis weights differ. Reusing the same coefficients is
not sufficient to reuse the video quantization schedule.

Measured native reconstruction, before quantization:

| Generated input | Maximum absolute error |
| --- | ---: |
| Integral luma, 320×192, three levels | 0 |
| Float32 luma, 320×192, three levels | 0.00003052 |
| Float32 chroma, 160×96, three levels | 0.00003052 |
| Float32, 96×64, four levels | 0.00003052 |
| One-level 1-D, 640 and 1,920 generated samples | 0 |
| One-level 1-D, five samples at stride three | 0 |

The generated floating-point values are bounded near ±256; zero error on those
particular 1-D values is not a universal promise of exact Float32 inversion.

The native multilevel inverse rebuilds rectangle sizes by left-shifting
`w >> levels` and `h >> levels`. Dimensions must therefore be divisible by
`2^levels`; a 34×34/three-level negative control had maximum error 806.08. The
production wrapper already requires alignment for both luma and half-size
chroma and rejects this case. It also limits height to 480, below the native
column scratch buffer's 1,081-row bound. The forward column scratch is static
and assumes single-threaded execution; it must not be shared concurrently in a
future threaded native implementation.

At the current video quality 60 and three levels, quantization steps are:

| Band | Step |
| --- | ---: |
| LL | 0.8 |
| Finest details | 6.4 |
| Middle details | 3.2 |
| Coarsest details | 1.6 |

These values are in pixel units. Applying them directly to audio normalized
near ±1 would erase quiet signals and much detail. Quality 100 produces a zero
step; the production wrapper already rejects it. There is no implicit lossless
mode at that setting.

## Preserved TypeScript reference

These defects are in the original reference and do not describe the active
native video path:

- `transform1D` returns an input-sized approximation instead of the decimated
  approximation. For 64 input samples and three levels it returns 64
  approximation values and detail lengths 8, 16 and 32. Its inverse then emits
  512 samples. Unit-sine reconstruction errors exceed one for all three modes.
- Correcting only that length exposes further synthesis-phase errors: the
  one-level Haar ramp `[1,2,3,4,5,6,7,8]` reconstructs as
  `[2,3,4,5,6,7,8,1]`; DB4 shifts by three samples.
- The purported CDF97 analysis high-pass coefficients sum to approximately
  −0.44306. A constant input therefore produces a nonzero high-pass output;
  these arrays cannot be treated as a verified CDF97 filter bank.
- The configured extension `mode` is ignored. Convolution always wraps
  periodically; initial padding uses zeros.
- `transform2D` runs one transform over a flattened image. It does not perform
  the row/column decomposition used by the native codec.

The audited native DWT, native quantizer and TypeScript reference were also
compared directly with their Git objects at upstream revision `1c438d82` and
matched byte for byte. The report checks preserved native hashes against
`codecs/wlvc-build.json` and the shipped WASM against its original upstream
hash.

## Audio direction

The native 1-D lifting primitive is a reasonable low-compute candidate for a
King audio prototype. Use a separate audio format with explicit transform
normalization, block length, subband scales, quantization and bounded parsing.
Keep independently decodable packet boundaries and define loss concealment.

Haar's short support limits the time span over which a coefficient error can
spread, but its broad two-tap filters give weak frequency separation. Exact
analysis/synthesis cancellation does not establish that quantized subbands
sound good: aliases and block-shaped noise can appear after coefficient
changes. A longer lifting filter or a lapped transform is another candidate,
with added arithmetic, boundary handling and delay. Compare actual output on
quiet speech, sibilants, music and transients before selecting a default.

These checks establish arithmetic and known reference defects. They do not
establish subjective audio quality, useful compression at a target bitrate,
packet-loss quality, live CPU use or ten-participant capacity.
