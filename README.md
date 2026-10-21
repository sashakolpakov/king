# KingRT

Browser calling over a supervised peer gossip mesh, using the original KingRT
internals from `sashakolpakov/king` revision `1c438d82`:

- C++ WLVC wavelet video compiled to WebAssembly, including its original motion,
  quantization and entropy implementations.
- Original C++ audio noise gate, compressor and limiter. This component processes
  PCM; it does not implement a compressed audio bitstream codec.
- Original `GossipController`, routing and IIBIN encoder/decoder.
- Original AES-256-GCM / X25519 / HKDF media-security sessions and KPMF envelopes.
- Original PHP presence, signaling and gossip-topology functions and call-access
  HTTP / WebSocket contracts.

The head handles admission, connection signaling, topology and repair. Media,
chat and media-key exchange travel through assigned browser neighbors. Neither
Node nor PHP forwards those data-plane messages. There is no SFU, media store,
server fanout, cloud control fleet or required external messaging service.

**Integration status:** 140 runtime/native-head checks pass. The restored local
one- and three-participant acceptance passed, followed by a final native
eight → nine → ten run with all 90 media directions passing a 15-second quality
window, then mute, media controls, repair, rejoin and signaling recovery.
The ten-peer minimum was 24.98 real 40 ms audio completions/s and 7.82 rendered
video frames/s. These are generated-media tests on one Mac, not ten physical
devices. See [validation scope and limits](docs/kingrt-validation.md).
Earlier Opus/VP8 results are historical. Old installers are archived under
`dist/legacy-browser-codecs/`; current packaging is verified separately.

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

The current WLVC profile uses aligned 320×192 frames, starting quality 60 and
12/10/8 fps for small/medium/large rooms. Encoded-byte budgets are 48/24/12 KiB/s
per origin. Actual output size and pressure lower the original quality parameter
and frame rate; discarded deltas reset prediction before the next genuine key.
There is no VP8/JPEG substitution. Audio passes through the original King DSP
then uses explicit 16 kHz mono PCM16. Its bandwidth is higher than the superseded
Opus prototype and must be measured with the new encrypted gossip framing.
The normal degree-three ten-peer flood sends 21 copies per origin across the
graph. With an example 2,770-byte protected/IIBIN audio packet at 25 packets/s,
that averages 11.634 Mbps of audio upload per client, before video and network
headers. The head carries none of it. This is calculated application traffic,
not a measured ten-device Wi-Fi result.

```sh
npm test
node --test test/kingrt-browser.spec.mjs
```

Browser tests use generated media and isolated sandboxed browsers, never a user's
camera or microphone. Local ten-peer tests establish local delivery; they do not
prove ten physical devices, shared Wi-Fi capacity or the still-unresolved earlier
Mac–Windows connection. Other-device testing remains on hold at the user's request.

The original sources and provenance remain reviewable in `codecs/`,
`src/kingrt/source/`, `src/security/` and `server/php/upstream/`. Rebuild the
original TypeScript protocol with `bun scripts/build-kingrt-protocol.mjs`.

In this managed workspace, use `scripts/git`: complete repository metadata lives
in `.kingrt/repository.git` because the top-level `.git` path is write-protected.
That local arrangement is excluded from installers and version control.
