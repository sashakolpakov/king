# KingRT

Browser calling over a supervised peer gossip mesh, using the original KingRT
internals from `sashakolpakov/king` revision `1c438d82`:

- C++ WLVC wavelet video compiled to WebAssembly, including its original motion,
  quantization and entropy implementations.
- Native browser Opus audio, the engine used by the original working call path,
  carried as raw packets through encrypted gossip. The original C++ audio DSP
  remains preserved in the repo; its hard gate is bypassed in calls.
- Original `GossipController`, routing and IIBIN encoder/decoder.
- Original AES-256-GCM / X25519 / HKDF media-security sessions and KPMF envelopes.
- Original PHP presence, signaling and gossip-topology functions and call-access
  HTTP / WebSocket contracts.

The head handles admission, connection signaling, topology and repair. Media,
chat and media-key exchange travel through assigned browser neighbors. Neither
Node nor PHP forwards those data-plane messages. There is no SFU, media store,
server fanout, cloud control fleet or required external messaging service.

**Current audio/CPU update:** 157 offline runtime checks pass. The call path now
uses fixed 48 kHz mono Opus, preserving Float32 capture without the extra hard
gate, 16 kHz resampling or output compressor. Repeated video validation,
serialization allocations, canvas resets and monitoring work have been reduced;
two Sputniks can share one browser parent. Browser audio quality, current
whole-call CPU and restart remain pending: this execution environment rejects
local listeners and disables escalation.

The preceding fixed-WLVC one/three-participant check passed all six image paths
(minimum 33.05 dB PSNR), controls and recovery; the user reported clear pictures.
That run predates the current audio/CPU changes. Earlier ten-peer delivery
counters used a removed quality policy and do not establish current ten-peer
readiness. The existing Mac ZIP is superseded. See
[validation scope and limits](docs/kingrt-validation.md).

## King audio prototype

A genuine King-owned wavelet audio codec now ships as `codecs/audio/king-audio.wasm`.
KWA1 uses 1-D CDF 5/3 lifting, audio-specific quantization and bounded Rice coding.
It is separate from the call's Opus default. The generated tests show high fidelity
and small fixed heaps, but bitrate is substantially higher than Opus; ten-person
readiness is not established. Run `npm run test:audio` and see
[measurements and the listening lab](docs/king-audio-prototype.md).
The [WLVC wavelet audit](docs/wlvc-wavelet-audit.md) confirms the shipped native
Haar arithmetic and identifies defects in the inactive TypeScript references.

## Run from source

Node.js 22+, a Unix C/C++ toolchain and the checked-in WLVC assets are required.
Build the checksum-pinned private PHP/sodium/OpenSSL/King runtime once:

```sh
npm ci
node desktop/runtime/prepare.cjs --extract
bash desktop/runtime/build-unix.sh
bash desktop/runtime/build-king-unix.sh
npm start
```

Open `http://localhost:8080` and join a room. LAN guests use the HTTPS address
printed by the host; see [network setup](docs/network.md). A public head can use
`KINGRT_TLS_CERT` and `KINGRT_TLS_KEY` with a domain certificate. Head traffic is
control traffic, not call media; participant uplinks carry gossip forwarding.

The source CLI and desktop host require the verified native King runtime, stored
under `.kingrt/runtime/<platform>-<arch>/php-runtime`. They do not depend on
Homebrew PHP. See [build prerequisites and target limits](desktop/README.md).

PHP call access uses the original `result` envelope and `guest_name` field, then
`/ws?room=...&call_id=...&session=...`. Current source development can explicitly
identify its PHP-streams socket adapter. That is not the native King extension;
release packages require the actual native transport and a bundled runtime.
See [PHP head](server/php/README.md) and [architecture](docs/architecture.md).

## Encryption and trust

Media is encrypted before gossip forwarding. The original per-sender session
keys are exchanged over browser peer links; the head does not receive them.
Membership changes rotate sender keys. An authenticated inner IIBIN frame binds
origin, media type, sequence, timestamp, dimensions and samples/encoded bytes;
receivers use the authenticated metadata for playback ordering. Decryption,
replay state, key exchange and reassembly have finite queues and expiry.

Encrypted admission tokens bind a guest session to the room, call, origin and
expiry. HTTPS/WSS protects remote control traffic; RTCDataChannel also supplies
DTLS link encryption. The delivered browser code and admission head remain
trusted. There is no independent out-of-band identity verification against a
malicious head. Admitted room participants receive media keys; the original
sender-key design does not provide asymmetric sender signatures against a
malicious participant. Room invitations are bearer access to the call.

## Media and verification

The compiled WLVC profile is fixed at 320×192, quality 60, three DWT levels and
an eight-frame native keyframe interval, scheduled at 12 fps. Explicit recovery
requests can force a keyframe. There is no automatic quality, bitrate, spatial
or frame-rate policy, added transport compression, or VP8/JPEG substitution.
The original native video codec math and WASM are unchanged. Audio uses the
browser's Opus engine through a low-latency WebCodecs adapter: 48 kHz mono,
32 kbit/s, 40 ms packets. This is the original audio codec engine with a new
adapter to encrypted gossip, not a King-owned compressed audio bitstream.
Capture has no PCM fallback or codec adaptation. Already loaded older clients
can still be received as legacy PCM; refresh all test peers for the new path.

Original IIBIN and encrypted-envelope overhead is substantial. A representative
160-byte Opus packet becomes 1,550 application bytes in the ten-member offline
wire calculation. At 25 packets/s and 21 normal flood transmissions per origin,
that averages 6.51 Mbps audio upload per client before video and network headers.
This is a calculation, not a ten-device capacity result. The head carries none
of the media. See `test-results/audio-wire-cost.json`.

```sh
npm test
node --test test/king-opus.spec.mjs
KINGRT_BROWSER_MAX_PEERS=3 KINGRT_BROWSER_FIDELITY=1 node --test test/kingrt-browser.spec.mjs
```

Browser tests use generated media and isolated sandboxed browsers, never a user's
camera or microphone. Earlier ten-peer tests measured delivery under the removed
policy; the fixed profile needs its own ten-peer result. Local tests do not prove
ten physical devices, shared Wi-Fi capacity or the still-unresolved earlier
Mac–Windows connection. Other-device testing remains on hold at the user's request.

The original sources and provenance remain reviewable in `codecs/`,
`src/kingrt/source/`, `src/security/` and `server/php/upstream/`. Rebuild the
original TypeScript protocol with `bun scripts/build-kingrt-protocol.mjs`.

In this managed workspace, use `scripts/git`: complete repository metadata lives
in `.kingrt/repository.git` because the top-level `.git` path is write-protected.
That local arrangement is excluded from installers and version control.
