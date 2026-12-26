# KingRT calling core

The source is based on the original KingRT codec, protocol and PHP functions at
revision `1c438d82`. Node supplies static assets, local TLS and process lifecycle;
PHP owns the supervised mesh control plane. Electron is the host dashboard.

## Admission and supervised connections

1. `GET /api/calls/resolve/{room}` resolves the call. The browser starts an original
   call-access session with `POST /api/call-access/{call}/session` and
   `{guest_name}`. The `result` contains a positive numeric user ID and a scoped,
   encrypted/authenticated admission token.
2. `/ws?room=...&call_id=...&session=...` uses original `system/welcome`,
   `room/snapshot`, `call/offer`, `call/answer`, `call/ice` and
   `call/gossip-topology` contracts. PHP executes the restored presence,
   signaling and topology helpers. The minimal head validates origin, session,
   room/call binding, capacity and neighbor assignment.
3. A normal ten-member overlay has three reciprocal neighbors per browser;
   necessary repair can use four. Edge-generation metadata stays stable on
   surviving links and rejects obsolete offers/ICE. The lower peer ID initiates
   the original `king:gossipmesh:data` unordered DataChannel.
4. The original `gossip/topology-repair/request` triggers exclusion/replanning.
   Failed-edge exclusions expire. Connection loss uses bounded backoff and a
   fresh PHP session when reconnecting.
   The head advertises a bounded TTL of at least member-count minus one, capped
   at nine. Shortest-path diameter alone is insufficient: original first-arrival
   duplicate suppression may see a longer route before a shorter one. Seeded
   varied-hop-delay tests reproduce the old four-hop failure and verify the
   nine-hop ten-member bound without replacing the original controller.

## Peer data and codec path

1. Capture runs once per browser. A 48 kHz audio context supplies unchanged
   Float32 blocks to native browser Opus at fixed 32 kbit/s mono and 40 ms. The
   browser Opus engine is the audio codec from the original RTP path; this
   adapter carries its raw packets through encrypted gossip. It does not apply
   the extra King DSP gate, 16 kHz resampling or output compressor. There is no
   PCM encoding fallback or codec adaptation. Native C++ WLVC encodes RGBA
   frames in a bounded worker.
   The fixed profile is 320×192, quality 60, three DWT levels, native keyframe
   interval eight and a 12 fps capture schedule. Recovery can request a keyframe.
   There is no automatic quality/bitrate/frame-rate policy or added compression.
   The encoder reconstructs transmitted coefficients before updating its
   temporal reference, matching the decoder and avoiding quantization drift.
   This recorded patch preserves the frame format, transform and decoder.
   WLVC dimensions are DWT/chroma aligned. The page checks bounded header
   metadata; the isolated worker performs full geometry, mode and RLE validation
   immediately before native decode.
2. Original media-security code creates AES-GCM protected KPMF envelopes. The
   inner payload is IIBIN v1 with authenticated playback metadata. A portable
   C/WASM codec serializes and validates it, preserving the original wire bytes.
   Original X25519/HKDF key exchange goes over directed peer gossip, not the head.
3. The same C/WASM IIBIN codec wraps each bounded binary chunk. The legacy
   wire name `sfu/frame` is retained for protocol continuity; it does not imply
   an SFU. The runtime extends that envelope with binary fragmentation metadata
   and a separate complete-frame sequence. No private KR transport header is used.
4. The original `GossipController` performs TTL forwarding and duplicate
   suppression using the assigned neighbor hints. A wrapper bounds its previously
   unbounded diagnostic event history. Membership checks, input preflight and a
   finite recent-packet window guard the controller. C validates binary lengths,
   UTF-8, duplicate/unsafe keys, depth and node counts in one pass before the
   JavaScript bridge materializes objects. Its fixed heap is 2 MiB per realm.
   Missing or invalid WASM prevents joining; no JavaScript codec is selected.
   Per-neighbor queues pace chunks against SCTP buffer drainage, prioritize
   control/audio and bound both retained bytes and age. Local video reserves a
   whole frame; forwarded video reserves actual pending fragments because the
   original previous-hop exclusion can differ per fragment. Metadata cannot
   change within a reserved frame. Rejected video waits for a genuine keyframe.
5. The receiver reassembles, authenticates/decrypts and uses authenticated inner
   metadata. Original WLVC decodes to canvas. Authenticated Opus packets reorder
   before the stateful native decoder, then enter the bounded playout queue.
   Accepted-input FIFOs preserve capture timestamps and mute revisions across
   native clock synthesis; reset/leave invalidate late asynchronous output. Real completion counters exclude concealment. Per-peer
   mute changes local output gain while preserving receive/decode observations.

## Server and trust boundary

The head explicitly rejects binary media, media/chat JSON and media-security key
messages. It has no media decoder, mixer, cache or forwarding API. Local and
optional configured STUN perform discovery only. TURN configuration is rejected;
browser links exclude relay candidates in signaling and SDP. Failed pairs are
excluded while alternate peer paths are assigned. An isolated participant gets
a bounded connection failure; the remaining connected peers continue calling.
See [network configuration](network.md).

The original pure PHP functions are restored unchanged and hash checked. The
native King WebSocket extension executes connection admission, send, receive,
ping/close and registry operations; a minimal PHP HTTP listener handles bootstrap
and health. Two recorded native patches expose binary/pong metadata and initialize
receive queue bounds. Original native tests and native-head integration passed
before this cleanup; current server/browser acceptance remains pending.
A separately identified PHP-streams WebSocket adapter remains for explicit
development/tests; it cannot satisfy the release runtime gate.
Release packaging must bundle PHP, sodium and the actual King extension outside
ASAR and verify that the native adapter is the one executing.

The admission head and the code it serves are trusted. Encryption excludes the
head from media keys in normal operation; no claim of an independently verified
identity system against a malicious head follows from that design.

`src/media-kinds.js` is the shared wire contract for kind, track, sample rate,
codec identity and payload bounds. Packet parsing, authenticated inner validation,
routing and live audio dispatch use it. Existing packet exports remain compatible.
KWA1 is an experimental transport kind and cannot select a live Opus decoder.
Unused negotiation/adaptation APIs and the obsolete DSP adapter were removed.

The [current validation scope](kingrt-validation.md) distinguishes native codec
checks, offline encrypted composition and prior browser observations. Fixed
WLVC visual checks do not establish current browser audio or ten-device capacity.
The real Mac–Windows call remains pending; Linux hosting requires target-native
execution evidence. The [KWA1 prototype](king-audio-prototype.md) remains outside
the default call path.
