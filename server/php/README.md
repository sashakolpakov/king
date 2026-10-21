# PHP call head

This head executes the original King video-chat PHP presence, signaling and gossip
functions from upstream revision `1c438d82`. The five files under `upstream/` are
unmodified; `upstream/provenance.json` records their source paths and SHA-256 hashes.

The actual original King native PHP extension has been built and executed on Mac
ARM64. Original native transport tests and native-head integration pass. The
normal source CLI and packaged host require its verified private runtime.
`runtime.php` is an explicitly named PHP stream/socket adapter. It implements HTTP
and WebSocket framing and supplies the original helpers' existing sender callback.
It defines no replacement `king_*` functions and does not claim the extension's
HTTP/3 or object-store transports. PHP CLI 8.1+ with sodium is required.

`socketRuntime:'king'` selects `native-runtime.php`, which uses the actual
`King\\WebSocket\\Server`, `King\\WebSocket\\Connection::receive`, `king_websocket_send`,
ping and close functions for WebSocket I/O. A second loopback port shares the
same PHP membership/session state with HTTP. The public Node proxy first checks
admission through a private PHP route, then connects to that native listener.
The native handler rechecks admission before creating membership.
The launcher sets the native accept timeout and 64 KiB / 64-message / 256 KiB
queue bounds through startup INI arguments. It keeps King's userland configuration
override permission disabled and verifies the actual accepted connection bounds.

`requireKingExtension:true` (or `KINGRT_REQUIRE_KING=1` at the public host) fails
startup unless the real native mode is selected and the extension is loaded;
it never silently switches to streams. Releases must enable this gate. Stream
tests explicitly select `socketRuntime:'streams'`; native tests require actual
built artifacts through `KINGRT_NATIVE_PHP` and `KINGRT_NATIVE_EXTENSION`.
Streams tests do not establish native execution on an untested target.

`native/0001-websocket-receive-metadata.patch` preserves the binary message kind
discarded by the original receive wrapper and exposes an observed pong count.
The adapter refuses connections if these native metadata fields are missing.
`native/0002-server-websocket-queue-bounds.patch` carries the configured receive
queue limits into server upgrades; the original upgrade left both limits at zero.
The adapter also rejects zero or excessive bounds. Both patches are pinned in
`native/provenance.json`; there are no replacement
PHP definitions for native King functions. Neither patch adds media forwarding.

For a Unix server head, install only production Node dependencies with
`npm ci --omit=dev`, then run the pinned native build steps in the root README.
The head does not require Electron, Playwright or a desktop environment. Supply
a trusted HTTPS certificate for remote participants. Linux native builds and
their target ABI still need execution checks; Mac runtime proof does not cover
Linux. Windows native King requires a real POSIX-to-Windows port.

`adapter.mjs` starts and stops that real PHP process. Node can provide public TLS,
static files and UDP Binding discovery, and proxy control requests to the loopback
PHP listener. Membership, sessions, signaling and topology live in PHP. A proxy must
preserve the public `Host` and `Origin`, overwrite `X-Forwarded-Proto` from its actual
listener, and launch the head with `trustProxy:true`. Public HTTPS is necessary for
remote browser microphone/camera capture and protects session credentials.

For desktop packaging, extract `server/php/**` outside Electron ASAR and pass its
`head.php` path as `scriptPath`. PHP cannot read Electron's ASAR virtual paths.
Provide the actual target-platform PHP binary and its sodium runtime, or explicitly
require an installed PHP runtime; the earlier Node-only installers are insufficient.
The launcher accepts `phpArgs` before `scriptPath`, passed as individual arguments
without a shell. Bundles can use `['-n','-d','extension=/absolute/path/king.so']` or
explicit Windows `extension_dir`/`php_sodium.dll` options. The public coordinator
forwards `phpBinary`, `phpArgs` and `phpScriptPath` to this launcher.

## Bootstrap and control wire

1. `GET /api/calls/resolve/{room}` returns
   `{status:'ok',result:{state:'resolved',call:{id,room_id,...},access_link,...},time}`.
   This small head resolves/creates bounded ephemeral calls rather than restoring
   the upstream accounts, administration, scheduling and database application.
2. `POST /api/call-access/{call.id}/session` with `{guest_name:'Alex'}` returns the
   original envelope `{status:'ok',result:{state:'session_started',session,user,
   access_link,link_kind,call,join_path},time}`. `session.id`/`session.token` is an
   authenticated encrypted token; `user.id` is a server-assigned positive integer.
   Guest bootstrap is allowed to someone who knows the room invitation, matching
   the local head's no-accounts scope. It is origin checked and rate limited.
3. `/ws?room=...&call_id=...&session=...` authenticates the token and validates its
   call, room, host origin, expiry and single active connection before upgrade.
4. PHP emits `system/welcome`, `room/snapshot`, `room/joined`, `room/left` and
   `call/gossip-topology`. The topology wrapper's `payload` is the original
   `{lane:'ops',type:'topology_hint',kind:'topology_hint',contract,room_id,call_id,
   peer_id,topology_epoch,neighbors,reconnect_reason}`. Neighbors retain original
   `peer_id`, `transport:'rtc_datachannel'`, `codec:'iibin'`, envelope contract and
   priority. `link_generation` is an added authoritative token for each edge.
5. `call/offer`, `call/answer`, `call/ice`, and `call/hangup` retain
   `{type,target_user_id,payload}`. SDP uses `payload.sdp:{type,sdp}`; ICE uses
   `payload.candidate`. Every signal requires `payload.link_generation` matching
   an assigned edge. The original PHP publish function adds `sender`, `signal`
   and timestamps; the sender gets `call/ack`. Other bearer control requests must
   send `Authorization: Bearer <session.id>`.
6. Repair uses `{type:'gossip/topology-repair/request',lane:'ops',payload:{
   kind:'gossip_topology_repair_request',room_id,call_id,peer_id,lost_peer_id,reason}}`.
   Context is bound to authenticated membership. Duplicate reports are idempotent.

Media, chat, sender-key exchange and binary messages are explicitly rejected. The
head does not parse, decode, forward or store application media. Peer encryption
and the original IIBIN data lane are browser responsibilities.

## Bounded adaptations

The upstream planner and original topology-envelope functions execute on every
membership/repair change. Its directed neighbor list is adapted to the tested
undirected sparse policy: normal rooms of seven through ten prefer degree three;
connectivity repair may use four. Failed edges have a bounded cooldown. Every
member receives a symmetric assignment with one monotonically increasing room
epoch. Surviving edges keep their generation; removed/recreated edges rotate it.
The supervised TTL is at least the original browser default and `memberCount - 1`,
capped at `maxPeers - 1`. The original controller suppresses later copies even
when they arrive with more remaining TTL. Differing link delays can make a
first-seen copy follow a long simple path; shortest-path diameter alone therefore
does not guarantee delivery. The controller and wire envelope remain unchanged.

Sessions are encrypted with a random per-process sodium secretbox key, scoped to
origin/call/room and expire after six hours by default. Restart invalidates them.
Room invitations are the access boundary; this is not the upstream account/RBAC
application. Connections, rooms, sessions, signaling, buffering and request rates
are bounded. Optional audit events contain membership/topology metadata and signal
kinds only; no SDP, ICE text, tokens, keys, names or media are logged.

`test/php-head.test.mjs` exercises actual PHP processes with real HTTP/WebSockets,
upstream-source hashes, bootstrap/session isolation, ten-member topology, repair,
generation rejection, no-media forwarding and listener lifecycle.
