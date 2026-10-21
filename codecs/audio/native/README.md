# King Wavelet Audio prototype

KWA1 is a new King audio bitstream implemented in `king_audio.c`. It is not an
Opus wrapper, and it is not the old WLVC gate/compressor/limiter. The CDF 5/3
wavelet is an established mathematical transform; King-specific work here is
the finite-frame profile, quantizer, framing, bounded entropy grammar and API.
Original WLVC video sources and video wavelet math are unchanged.

This is an experimental codec, not a claim of Opus bandwidth, listening quality,
loss recovery or production readiness. It is separate from the current call
path. A single precision-9 sinusoid can require hundreds of kilobits per second;
the audit reports actual rates instead of assigning a nominal bitrate.

## Fixed profile and transform

- 48,000 Hz, mono, exactly 960 Float32 input samples per independent frame.
- 20 ms capture accumulation, zero future-frame lookahead, no interframe state.
- Five CDF 5/3 lifting levels. Every level has an even length: 960, 480, 240,
  120, 60. Symmetric extension repeats the last even sample for prediction and
  the first detail coefficient for the left update.
- Approximation/detail band sizes are 30, 30, 60, 120, 240 and 480. Their ideal
  dyadic frequency ranges are 0–750, 750–1,500, 1,500–3,000, 3,000–6,000,
  6,000–12,000 and 12,000–24,000 Hz; these are overlapping filter responses,
  not brick-wall filters.

At each level, with even samples `e[i]` and odd samples `o[i]`:

```
d[i] = o[i] - (e[i] + e[min(i+1,last)]) / 2
s[i] = e[i] + (d[max(i-1,0)] + d[i]) / 4
```

Inverse lifting subtracts the update before restoring odd samples. Floating
point is intentionally used; this is not the integer-to-integer lossless
variant. Builds disable fused multiply-add contraction for native/WASM parity.

`precisionBits` is an explicit integer from 4 to 14, default 9. For frame peak
`p` and band `b`, quantization step is `p * 2^-precisionBits * weight[b]`, rounded
to the nearest signed integer with ties away from zero. A completely silent
frame has zero coefficients. Global peak normalization preserves quiet frames:
there is no fixed amplitude gate, automatic quality switch or bitrate target.

Weights are inverse square roots of the mean squared synthesis-basis norm per
band for this exact finite-frame boundary convention:

| Band | Mean squared basis norm | Step weight |
|---|---:|---:|
| 0 | 21.698958333333334 | 0.21467454795129362 |
| 1 | 6.192643229166666 | 0.40184814688811665 |
| 2 | 3.0839192708333334 | 0.5694406935369536 |
| 3 | 1.5951171875 | 0.7917784963086888 |
| 4 | 0.9235026041666666 | 1.0405930902883551 |
| 5 | 0.7186848958333333 | 1.179589073867202 |

These balance mean reconstruction-noise energy for equally distributed
quantization error; they are not a complete psychoacoustic masking model.
Tests independently reconstruct all 960 synthesis basis vectors to verify them.
Final finite synthesized PCM saturates to [-1,1] after rejecting magnitudes
outside [-2,2]. No compressor, makeup gain or noise gate is applied.

## Wire format

All multi-byte header fields use little-endian storage. Every packet is at most
4,096 bytes; a silent frame occupies its 32-byte header only.

| Offset | Bytes | Meaning |
|---|---:|---|
| 0 | 4 | ASCII `KWA1` |
| 4 | 1 | Version 1 |
| 5 | 1 | Explicit precisionBits, 4–14 |
| 6 | 1 | Transform 1, CDF 5/3 |
| 7 | 1 | Channel count 1 |
| 8 | 2 | Sample rate 48,000 |
| 10 | 2 | Sample count 960 |
| 12 | 2 | Entropy payload byte count, exactly packet length minus 32 |
| 14 | 1 | Transform levels 5 |
| 15 | 1 | Reserved zero |
| 16 | 4 | Nonnegative finite Float32 frame peak, at most 1 |
| 20 | 4 | IEEE CRC32 over the complete packet excluding bytes 20–23 |
| 24 | 6 | One entropy descriptor per band |
| 30 | 2 | Reserved zero |
| 32 | variable | Entropy payload, MSB-first bits, zero end padding |

Band descriptor `0x80` means all-zero coefficients and no entropy bits. Other
descriptors use bit 5 for first-order integer prediction inside the band and
bits 0–4 for Rice parameter `k` from 0 to 16; bits 6–7 are zero. Prediction is
lossless and resets to zero at each band. Encoder searches both prediction modes
and all Rice parameters for the shortest representation; ties use lower mode,
then lower k. This selection affects only entropy size, never decoded samples.

Signed residuals use zigzag: nonnegative `n -> 2*n`; negative `n -> -2*n-1`.
A nonzero zigzag value is encoded directly. Value zero introduces a maximal run
of zero residuals, followed by `runLength-1` using Rice k=2. Adjacent zero runs
are rejected. Quantized coefficients stay within [-131071,131071].

Rice writes `q=value>>k` zero bits and a one followed by k low bits when q<7.
Otherwise it writes seven zero bits, a one and the unsigned value in exactly
20 bits. The decoder rejects an escape that could use q<7, truncated codes,
overlong unary strings, invalid runs, unused complete bytes and nonzero padding.
Different valid predictor/Rice choices need not be byte-identical; the encoder
always makes the deterministic minimum-size choice described above.

The CRC detects accidental corruption. **It does not authenticate senders.**
Session authentication/encryption must remain outside the codec and must verify
before codec decoding. No protocol downgrade or transport fallback is provided.

## Memory, API and build

Run `node scripts/build-king-audio.mjs` with Emscripten `emcc` installed. The
manifest records compiler version, flags, source hash and output hash. The WASM
module has no imports, no JavaScript glue, no allocator and fixed 128 KiB memory.
Native workspaces are reused for every frame; JavaScript returns owned copies.
One encoder plus nine source-specific decoders use 1.25 MiB of WASM memory;
compiled WebAssembly modules are shared. PLC state belongs to one source only.

`createKingAudioCodec({precisionBits, wasmBinary?, wasmModule?})` returns
`encode(Float32Array960)`, `decode(Uint8Array)`, `conceal()`, `reset()`, `close()`
and `stats`. Browser loading fetches the bundled WASM; Node tests supply bytes
or an already compiled module. Thin encoder/decoder factories add rate, duration
and timestamp metadata. Returned buffers do not alias the module memory.

`conceal()` is only an explicit baseline: it repeats the last decoded waveform
while fading over two lost frames, then returns silence. It is not a speech
predictor or validated perceptual loss-recovery algorithm. Frames following any
gap decode independently without needing a reset or predecessor packet.
