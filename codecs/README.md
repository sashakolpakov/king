# Preserved KingRT codec work

These sources come from `sashakolpakov/king`, commit `1c438d82`, under the
repository MIT license. `native/` contains the WLVC wavelet, motion, entropy,
quantization, audio, and segmentation implementations. `reference/` retains
the TypeScript transform and Kalman mathematics. `wlvc.js` and `wlvc.wasm`
are the matching upstream generated artifacts.

The calling app currently uses browser VP8 and a JPEG compatibility path,
with PCM16 audio. These standalone codec sources are retained for further
codec integration; the old SFU, PHP extension, and deployment system are
absent from the application. The preserved codecs are not part of the
runtime dependency graph or an assertion of a verified WLVC media path.
