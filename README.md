# KingRT

Browser calls over a supervised peer gossip mesh. The original KingRT C++ WLVC
video codec, IIBIN wire protocol, cryptographic sessions and PHP control functions
come from `sashakolpakov/king` revision `1c438d82` and retain recorded provenance.

The head handles admission, signaling, topology and repair. Browsers exchange
encrypted media, chat and session keys through assigned neighbors. The head does
not relay those messages. Normal ten-member topology targets three reciprocal
neighbors, with a four-link repair cap.

## Start a call

On an Apple silicon Mac with the local build, open
`release/mac-arm64/KingRT.app`. The app is ad-hoc signed for local testing and
has no Apple notarization. The older files in `dist/` are obsolete.

1. Keep the KingRT Host window open. Use the generated room or enter a name.
   Names are case-insensitive. Choose **Open my call in browser** or use
   **Copy local link** to open the room in Chrome.
2. Enter your display name. **Check devices** starts a private preview you can
   stop. **Join as listener** skips camera and microphone access. You can turn
   either on later from the call controls. Use the sliders button beside the
   device switches to choose a microphone or camera. Some browsers hide
   device names until you grant permission.
3. Choose **Invite** in the call. For other devices, select the host's Wi-Fi
   or Ethernet address and copy the HTTPS link. Follow [guest setup](docs/network.md)
   before the first call. A localhost link works only on the host computer.
4. **Chat** shows the last 200 messages in this tab and clears on leave. Chat
   shares the peer transport with media and has no delivery receipts.
   **Mesh** shows direct links, the current hop limit, forwarding counts and
   a repair control. Muting a participant affects only your playback.
5. Use **Devices** to switch live inputs or adjust your playback volume.
   A muted input stays muted when you change its source. Speaker selection
   appears in browsers that support it. The green outline shows recent audio
   activity. Use the pin on a guest tile to enlarge it and Escape to return
   to the grid.
6. **Leave** stops your local capture. Closing the host stops the server for
   everyone.

## Run from source

Node.js 22+ and a Unix C/C++ toolchain are required. Prepare the checksum-pinned
private PHP/sodium/OpenSSL/King runtime once:

```sh
npm ci
node desktop/runtime/prepare.cjs --extract
bash desktop/runtime/build-unix.sh
bash desktop/runtime/build-king-unix.sh
npm start
```

Native King extraction needs the pinned original commit in Git history; use a
full checkout. The source CLI requires that verified runtime, under
`.kingrt/runtime/<platform>-<arch>/php-runtime`, and does not use a system PHP.
See [host build prerequisites and target support](desktop/README.md).

Calls use peer links exclusively. STUN address discovery is supported; TURN
relays are disabled. The head repairs around blocked pairs when usable peer
paths exist. Networks that cannot reach any participant are unsupported.

Join `http://localhost:8080`. Guests use the printed HTTPS LAN address and local
certificate setup; see [network setup](docs/network.md). A public head can use
`KINGRT_TLS_CERT` and `KINGRT_TLS_KEY` with a domain certificate. Other-device
acceptance remains pending; local tests are not a shared-Wi-Fi capacity proof.

## Media

- Video: native WLVC, fixed 320×192, quality 60, three DWT levels,
  native keyframe interval eight, scheduled at 12 fps. Recovery can request a
  keyframe. There is no automatic quality/bitrate/frame-rate adaptation.
- Call audio: native browser Opus, 48 kHz mono, 32 kbps and 40 ms packets,
  through encrypted gossip. Old PCM16 reception remains for already loaded
  clients; new capture has no PCM fallback.
- Experimental audio: the King-owned KWA1 wavelet codec has a separate WASM
  encoder/decoder and [listening lab](docs/king-audio-prototype.md). It is outside
  the default call path. Its measured bitrate is too high to claim ten-person
  readiness.

`src/media-kinds.js` defines the shared wire identities, sample rates, payload
bounds and live playback support. KWA1 is explicitly transport-only in calls.
IIBIN packet and authenticated-frame serialization run in a
[portable C/WASM codec](codecs/iibin/README.md), with the original wire format.
The JavaScript bridge handles browser objects; there is no JavaScript codec fallback.
The video encoder predicts deltas from reconstructed frames, matching the
decoder and preventing quantization drift. This correction is recorded as an
audited patch to the original native codec. The unused broken TypeScript
references and obsolete DSP adapter have been removed; see the
[WLVC wavelet audit](docs/wlvc-wavelet-audit.md).

## Check the code

With dependencies and the native runtime prepared, `npm run dist:local`
builds and checks a local Mac test package in `release/`. The following
socket-free check uses the sealed PHP controller and encrypted chat over
in-memory peer links, including a ten-person room repaired to a nine-hop path.

```sh
KINGRT_TEST_PHP_CHAT=1 node --test test/encrypted-chat.test.mjs
```

```sh
npm run test:unit      # No local listeners or browser; includes native codec audits
npm run test:audio     # KWA1, hostile packets, quality and wavelet checks
npm run test:network   # Local HTTP/HTTPS/UDP and PHP fixtures
npm test              # All unit and network fixtures
npm run test:browser   # Generated-media browser acceptance; verified native host required
```

Tests need native C/C++ compilers for audit fixtures. Commands discover current
fixtures and cap parallelism to two test files, or one browser fixture. CI runs
unit checks first, then builds/verifies the native runtime before server/browser
acceptance. [Validation](docs/kingrt-validation.md) separates measured results
from pending browser, physical-device and ten-person capacity checks.

The network, full runtime and browser commands select the verified private
PHP/King runtime automatically. Use `KINGRT_RUNTIME_DIR` for another sealed
runtime on the same platform. Missing or conflicting native artifacts stop those
commands; they cannot silently use system PHP or skip the native socket gate.

For a human local test, `npm run test:local` opens an owned visible window and two
Sputnik peers using one shared headless browser with isolated contexts. Human
camera/microphone capture starts only after requesting a preview or joining.
Ctrl+C stops owned processes.
See [local testing](docs/live-test.md). Automated fixtures use generated media;
they do not record a participant's camera or microphone.

## Encryption and trust

Original AES-256-GCM / X25519 / HKDF sessions protect media before forwarding.
Authenticated inner IIBIN binds origin, kind, sequence, timestamp, dimensions,
sample rate and payload. Membership changes rotate sender keys. Queues, replay
state and reassembly are bounded. HTTPS/WSS protects remote control traffic;
RTCDataChannel supplies link encryption.

The admission head and served browser code remain trusted. Room invitations are
bearer access; admitted participants receive media keys. The original sender-key
design does not independently authenticate identity against a malicious head or
provide asymmetric sender signatures against another admitted participant.

[Architecture](docs/architecture.md), [PHP head](server/php/README.md) and the
codec/security provenance files describe the implementation boundaries. The
local Mac build still needs a live browser and multi-device call check.

In the managed workspace, use `scripts/git`: repository metadata lives in
`.kingrt/repository.git` because the top-level `.git` path is write-protected.
That local arrangement is excluded from version control and installers.
