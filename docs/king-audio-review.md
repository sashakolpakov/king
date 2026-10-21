# Independent KWA1 review

The prototype received a separate implementation review and deterministic tests
against its actual compiled WASM. Run them with:

```sh
node --test test/king-audio-fuzz.test.mjs
```

The tests use generated samples only. They open no browser, camera, microphone,
socket or server, and have no timing or performance thresholds.

- Independently constructed packets set each of the 960 transform coefficients
  to one in turn. All six declared synthesis-energy normalization weights match
  the decoder's measured basis norms within 0.000001 relative tolerance. The
  initial observed maximum difference was 0.000000063.
- An analysis impulse sweep derives the maximum possible coefficient magnitude
  for PCM in `[-1,1]`. At precision 14 the largest quantized coefficient is about
  130,253, below the 131,071 bound. Constructed worst-case input signs also encode
  and decode successfully through the actual WASM.
- A deterministic LCG with seed `0x1badf00d` mutates 1,500 packets across band
  descriptors, float scales, entropy bits, truncation and precision. CRCs are
  recomputed, allowing the tests to reach checks beyond checksum rejection.
- Every accepted packet must return 960 finite PCM samples in `[-1,1]`.
  Rejections must preserve concealment waveform and
  fade position; the next good frame must reconstruct identically. Returned PCM
  must remain independent of reused native buffers.
- Heap size stays 131,072 bytes and the WASM maximum rejects memory growth.

No concrete native parser or transform defect was found in this review. These
checks do not establish listening quality, speech-aware loss concealment, Opus
parity, live CPU behavior or ten-person call capacity.
