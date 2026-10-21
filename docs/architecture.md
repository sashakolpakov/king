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

1. Capture runs once per browser. Original C++ `AudioProcessor` processes the
   resampled audio. Original C++ WLVC encodes RGBA frames in a bounded worker.
   The fixed profile is 320×192, quality 60, three DWT levels, native keyframe
   interval eight and a 12 fps capture schedule. Recovery can request a keyframe.
   There is no automatic quality/bitrate/frame-rate policy or added compression;
   native codec sources and WASM remain unchanged.
   WLVC dimensions are DWT/chroma aligned; frames are parsed before native
   decode to reject incompatible dimensions, modes and malformed RLE runs.
2. Original media-security code creates AES-GCM protected KPMF envelopes. The
   inner payload is original IIBIN with authenticated playback metadata.
   Original X25519/HKDF key exchange goes over directed peer gossip, not the head.
3. The original IIBIN gossip codec wraps each bounded binary chunk. The legacy
   wire name `sfu/frame` is retained for protocol continuity; it does not imply
   an SFU. The runtime extends that envelope with binary fragmentation metadata
   and a separate complete-frame sequence. No private KR transport header is used.
4. The original `GossipController` performs TTL forwarding and duplicate
   suppression using the assigned neighbor hints. A wrapper bounds its previously
   unbounded diagnostic event history. Membership checks, input preflight and a
   finite recent-packet window guard the original generic decoder/controller.
   Per-neighbor queues pace chunks against SCTP buffer drainage, prioritize
   control/audio and bound both retained bytes and age. Local video reserves a
   whole frame; forwarded video reserves actual pending fragments because the
   original previous-hop exclusion can differ per fragment. Metadata cannot
   change within a reserved frame. Rejected video waits for a genuine keyframe.
5. The receiver reassembles, authenticates/decrypts and uses authenticated inner
   metadata. Original WLVC decodes to canvas; processed PCM enters the bounded
   audio jitter buffer. Real completion counters exclude concealment. Per-peer
   mute changes local output gain while preserving receive/decode observations.

## Server and trust boundary

The head explicitly rejects binary media, media/chat JSON and media-security key
messages. It has no media decoder, mixer, cache or forwarding API. Direct peer
connectivity remains necessary; local STUN performs discovery only, and there is
no TURN/media-relay fallback.

The original pure PHP functions are restored unchanged and hash checked. The
native King WebSocket extension executes connection admission, send, receive,
ping/close and registry operations; a minimal PHP HTTP listener handles bootstrap
and health. Two recorded native patches expose binary/pong metadata and initialize
receive queue bounds. Original native tests and native-head integration pass.
A separately identified PHP-streams WebSocket adapter remains for explicit
development/tests; it cannot satisfy the release runtime gate.
Release packaging must bundle PHP, sodium and the actual King extension outside
ASAR and verify that the native adapter is the one executing.

The admission head and the code it serves are trusted. Encryption excludes the
head from media keys in normal operation; no claim of an independently verified
identity system against a malicious head follows from that design.

Old Opus/VP8 prototype measurements in `docs/media-audit.md` are historical.
The earlier native ten-peer run measured delivery and recovery under the removed
adaptive policy. Its counters did not reveal the visual artifacts reproduced
from a real call. The fixed profile passes one/three-participant image-fidelity,
controls and recovery checks; ten-peer validation and rebuilt packaging remain pending.
[current validation](kingrt-validation.md) records the actual scope.
Real Mac–Windows calling and ten-device Wi-Fi capacity remain unverified
and held. Linux head builds still require target-native execution evidence.
