# King Wavelet Audio prototype

KWA1 is implemented as a new C audio encoder/decoder and a self-contained
7,583-byte WebAssembly module. It has its own compressed bitstream. It uses the
standard CDF 5/3 lifting transform with King-specific normalization, quantization,
entropy framing and bounded decoder. It does not wrap Opus or load browser
AudioEncoder/AudioDecoder APIs. The current call continues to use Opus; KWA1 is
an explicit prototype and listening lab.

## Run and inspect

The checked-in WASM works without installing a compiler. Tests require Node and
a native C/C++ compiler for the separate native equivalence and WLVC audit
fixtures; recorded checks used Node 26 and clang on macOS ARM64.

```sh
npm run test:audio
npm run audit:audio
npm run audit:wavelets
```

To compare generated sounds interactively, run `npm start` and open
`http://localhost:8080/audio-codec-lab.html`. Press **Prepare comparison**, then
compare **Play original** and **Play King codec**. Precision is an explicit user
setting; there is no automatic quality or bitrate policy. This page requests no
microphone/camera, joins no room and changes no call setting. Browser listening
has not been exercised by the restricted execution runner.

Generated three-second synthetic voiced WAVs are also available locally in
`test-results/king-audio-listening/{original,decoded}.wav`. They contain no human
voice or recording and are not an intelligibility test.

Rebuild using the installed Emscripten toolchain:

```sh
npm run build:audio
```

The manifest records the source hash, compiler and flags. Rebuilding unchanged
source with the recorded toolchain produced byte-identical WASM, SHA256
`0eb4f523a800414b550c2a10be1db2a5eb09596c12b58096ffe84a874487cec3`.
The wire, transform, entropy grammar and API are documented in
[the native codec specification](../codecs/audio/native/README.md).

## Measured prototype behavior

The fixed profile is 48 kHz mono with independent 960-sample / 20 ms frames and
no future-frame lookahead. Precision defaults to 9. Mean synthesis-energy weights
balance quantization noise; this is not yet a psychoacoustic masking model.
There is no amplitude gate. Decode saturation only bounds finite PCM to [-1,1].

The generated corpus contains 32 quiet/loud tone, harmonic voiced, full-band
noise, chirp, impulse, clipped-source, step and silence cases. Reported fidelity
is engineering signal error, not subjective quality or comparison with Opus.
At precision 9, worst nonsilent SNR was 54.93 dB and worst tone SNR was 60.31 dB;
quiet .001-amplitude signals survived without gain loss or resampling aliasing.

Explicit precision experiments used the same corpus:

| Precision bits | Synthetic voiced bitrate | Synthetic voiced SNR | Full-band noise bitrate |
| --- | ---: | ---: | ---: |
| 4 | 61.3 kbps | 26.85 dB | 285.0 kbps |
| 6 | 175.6 kbps | 36.88 dB | 377.6 kbps |
| 9 (default) | 300.4 kbps | 54.93 dB | 520.5 kbps |
| 12 | 437.3 kbps | 73.04 dB | 664.4 kbps |

Precision 4 falls below the prototype's predeclared 30 dB regression floor.
It has not become the default. The initial 32–64 kbps high-quality aspiration is
not achieved: compression efficiency is the principal codec work remaining.

One encoder plus nine source-specific decoders use a fixed 1.25 MiB of WASM
memory. The short standalone generated workload measured about 0.58% of one
Apple M5 core at real-time pacing equivalent. It excludes WLVC video, capture,
playout, browser overhead, encryption, network and gossip; it is not whole-call
CPU evidence. Codecs share a compiled module and retain no per-frame native
allocations. Decoder concealment is an explicit two-frame fade baseline, not a
speech-aware recovery algorithm. The next valid frame needs no prediction state.

Reports are `test-results/king-audio-prototype-audit.json` and the explicit
`king-audio-prototype-precision-{4,6,12}.json` files. They record hardware,
source/WASM hashes, all signals, rates, fixed heaps and measurement limits.

## Encryption, forwarding and validation

KWA1 has an explicit audio discriminator, kind 3, and `king_kwa1` outer codec ID.
Its 48 kHz metadata and bounded payload are authenticated inside the existing
King IIBIN/KPMF session. Original security math, PHP calls and video sources are
unchanged. CRC32 inside a codec frame detects accidental damage; authentication
remains the existing AES-GCM session's responsibility. Authentication precedes
native decoding. There is no PCM or Opus substitution inside this codec.

Tests passed 64 original-session/IIBIN authenticated packet round trips. A
separate offline sparse graph then passed two real codec frames from every
origin to every receiver: 90 paths and 180 decoded sample comparisons using ten
original King gossip controllers. Key signals are delivered directly in that
fixture; it uses no PHP head, RTC sockets, browsers or Wi-Fi. This establishes
codec/encryption/framing composition, not live ten-person calling.

At 50 packets/s, even 32-byte silent KWA1 frames pay substantial encrypted/IIBIN
per-packet overhead. The current modeled ten-peer flood needs roughly 12 Mbps
per client for those silent packets, and around 18 Mbps for the default synthetic
voiced case, before video/transport overhead. These are topology calculations,
not Wi-Fi measurements. Packet aggregation, envelope overhead and dissemination
cost need work alongside compression; a 20 ms codec block need not eventually
require a separate transport packet. Those changes are not implemented here.

At prototype revision `6c17c4c7`, the network-free regression subset passed
**157/157**, with no failures or skips. This included actual WASM, native/WASM
exact equivalence, hostile entropy boundaries, independent frame recovery,
encrypted composition and the existing
video/runtime checks. Output is `test-results/king-audio-integration-unit.tap`.
Independent review additionally verifies all 960 synthesis basis vectors,
precision-14 bounds and 1,500 CRC-recomputed mutations. See
[the independent review](king-audio-review.md).

## What the WLVC audit found

The shipped native Haar transform reconstructs supported aligned inputs
correctly before quantization. Unused TypeScript Haar/db4/cdf97 references had
length, synthesis-phase and filter defects and have been removed from the tree.
The video quantizer uses pixel units and its scales are unsuitable for audio.
The prototype therefore has a separate 1-D transform and audio normalization.
Original WLVC native files and `wlvc.wasm` remain byte-identical to their recorded
source hashes. Full details: [WLVC wavelet audit](wlvc-wavelet-audit.md).

Remaining acceptance is listening with real speech/music, useful bitrate at
matched subjective quality, richer loss handling, browser/audio-thread timing,
combined video plus audio CPU, and real multi-device mesh measurements. No new
installer or production codec switch is claimed.
