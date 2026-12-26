# Original KingRT codecs

`native/` contains the original C++ WLVC wavelet, motion, quantization, entropy,
audio DSP and segmentation sources from `sashakolpakov/king` revision `1c438d82`.
The encoder has a recorded temporal-reference correction; the Haar transform,
quantizer, decoder and frame format are unchanged. WLVC video remains in the
calling runtime dependency path. Inactive TypeScript references and the unused audio DSP adapter
have been removed; their source remains in Git history.

Video uses the actual native `Encoder` / `Decoder` through WebAssembly, not
browser VP8 or JPEG. `src/codecs/king-video.js` validates the real WLVC v2 header
and RLE planes before crossing the native allocation boundary. A bounded worker
owns one encoder and up to nine remote decoders per browser. Native output is
copied before the next call can reuse its memory.

The original `AudioProcessor` is a noise gate, RMS compressor and limiter, not
a compressed audio codec. Generated tones reproduce hard-gate distortion and
quiet-signal loss. The call path now bypasses that extra DSP and passes unchanged
48 kHz Float32 capture to the browser Opus engine used by the original RTP path.
The new WebCodecs adapter sends fixed mono 32 kbit/s, 40 ms raw Opus packets
through original King encrypted/IIBIN envelopes. It never selects a PCM fallback.
Native browser quality/latency proof for this update is pending; only offline
framing, lifetime, ordering and capture integrity checks have passed.

`wlvc.wasm` is rebuilt from the original sources plus
`patches/0001-closed-loop-temporal-reference.patch`. The encoder reconstructs
each transmitted frame internally and uses those planes for the next delta,
matching the decoder's reference. Previously it used the original input, so
quantization error accumulated between anchors. This adds inverse-transform
work during encoding and reuses the existing workspaces. Failed encodes leave
the prediction reference and keyframe schedule intact.

The matching JavaScript glue disables dynamic JavaScript compilation, so it
works under strict CSP without `unsafe-eval`. `wlvc-provenance.json` pins the
upstream source hashes and patch checksum; the build reverses the patch in a
temporary copy and verifies the upstream files. `wlvc-build.json` records exact
source, compiler, flags and output hashes.
Reproduce the build with the recorded Emscripten toolchain:

```sh
node scripts/build-wlvc.mjs
```

The original codec's current implemented frame mode is Haar/YUV/RLE. Advanced
constructor enum values alone do not establish implementations of other modes.
The wrapper rejects unsupported modes, malformed runs, unaligned dimensions,
quality 100's zero quantization step and delta frames without a valid reference.
The calling profile is fixed at 320×192, quality 60, three DWT levels and native
keyframe interval eight, with a 12 fps capture schedule. Recovery requests can
force a keyframe. There is no automatic quality, bitrate, spatial or frame-rate
policy and no added transport compression. The former adaptive policy is removed after a real-call replay
reproduced severe artifacts at quality one; its ten-peer delivery counters do
not validate the fixed profile's image fidelity or capacity.

The corrected encoder passes brightness/chroma ramp regressions over 80 frames
with key intervals eight and 120. Chrome checks measured minimum 33.57 dB PSNR
over a local RTCDataChannel with nine decoders and 33.14 dB across all six
native-head three-participant app paths, using generated Sputnik artwork. These
checks do not establish fixed-profile ten-peer capacity. See
[validation](../docs/kingrt-validation.md).

Tests exercise the shipped WASM, actual moving frames, pixel quality, native
state reset, key/delta metadata, owned outputs, malformed inputs and lifecycle.
There is no silent replacement codec when load, ABI or decoding fails.

The separate [King Wavelet Audio prototype](audio/native/README.md) now has its own
C encoder/decoder, KWA1 bitstream and standalone WASM. It uses CDF 5/3 lifting
with audio-specific normalization rather than copying the video quantizer. It
remains outside the default call path; [measured bitrate and fidelity](../docs/king-audio-prototype.md)
record its present limits. The [WLVC audit](../docs/wlvc-wavelet-audit.md) verifies
native Haar arithmetic and records why the inactive TypeScript references were
removed. It checks every native source against upstream plus recorded patches,
and both shipped outputs against the build manifest. The original upstream
WASM hash remains recorded for comparison; the corrected WASM differs.
