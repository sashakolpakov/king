# Calling core

The coordinator is a Node process with HTTP and HTTPS listeners sharing one
membership/topology state. The browser loads static modules directly, with no
frontend build or CDN. The desktop host bundles those files and the runtime.

1. The browser opens `/signal` and joins a room. The head assigns a random UUID
   and returns the participant roster and reciprocal neighbor assignments.
2. A deterministic ring with additional bounded chords gives at most four links
   per browser. The lower UUID initiates each WebRTC DataChannel. The head
   forwards SDP/ICE only between assigned neighbors in that same room.
3. Each browser captures audio/video once. Opus/PCM16 audio and VP8/JPEG video are
   packetized into a versioned binary envelope with origin, media kind, sequence,
   fragment identity and TTL. Packets fit in 12 KiB. There are no RTP media tracks
   or media sockets on the coordinator.
4. A peer accepts only packets with a current room participant as origin, suppresses
   duplicates, forwards to neighbors except the sender, and reconstructs local
   media frames. TTL and expiry stop loops; reassembly bytes, frame count, seen
   history and outbound queue limits bound memory. Late video can be discarded.
5. Local decoders feed canvas tiles and an audio jitter buffer. Muting is published
   as peer presence. Codec capabilities are gossiped too: the room upgrades to
   VP8 only when every current participant can encode and decode it. Audio
   senders select 24 kbps Opus only when every member advertises the required
   decoding support; an unknown or unsupported member requires PCM16. Video
   bitrate and frame rate decrease with room size to bound repeated gossip
   traffic. Local STUN Binding discovery can supply IPv4 candidates when host
   candidates are withheld; it does not relay media.
6. A lost link produces a repair request. The head excludes the failed pair and
   recomputes a connected reciprocal overlay where possible. Exclusions expire
   so two-peer rooms and transient failures can recover. Link-generation tokens
   reject SDP/ICE delayed from an old connection. Signaling loss uses bounded
   reconnect backoff and new participant identities.

`shared/topology.mjs` contains only graph planning; `server/coordinator.mjs`
implements admission, signaling, health and static assets; `server/host.mjs`
owns persistent local TLS. Browser routing and media stay in `src/mesh.js`,
`src/packet.js`, `src/media.js`, and `src/audio-worklet.js`. `src/app.js` owns
the join/call UI. `desktop/` contains the host dashboard and installer build.

The old PHP extension, SFU gateway, frame store, server fanout, admin shell,
background segmentation UI, marketplace and deployment fleet are removed.
The original codec mathematics are retained separately under `codecs/`.
