# KingRT

Browser audio/video calls for up to ten people, hosted on your computer.
The host admits participants, assigns a sparse peer topology, forwards SDP/ICE,
and repairs failed links. Encoded media travels over browser RTCDataChannels;
the host rejects media messages. No SFU, PHP extension, database, Docker,
account, or public service is required.

## Run from source

Install Node.js 22 or newer, then:

```sh
npm ci
npm start
```

Open **http://localhost:8080** on this computer. Enter your name, choose a room,
and join. Use the same room link for all participants. Guests on your LAN open
**https://YOUR-LAN-IP:8443/?room=YOUR-ROOM** and trust the host certificate first;
see [network setup](docs/network.md). The server prints your LAN addresses.

## Desktop installers

The desktop host bundles its runtime and provides start/stop controls, browser
launch, room invitations, LAN addresses, and the host certificate fingerprint.
Guests only need a browser. Build installers on their corresponding platforms:

```sh
npm ci
npm run desktop
npm run dist -- --mac
npm run dist -- --win
npm run dist -- --linux
```

Outputs go to `dist/`: macOS DMG/ZIP, Windows NSIS installer, Linux AppImage/DEB.
The [installer workflow](.github/workflows/kingrt-release.yml) builds x64 and
arm64 packages with packaged-host smoke tests and checksums. The installers
are unsigned until signing identities are configured. See
[desktop packaging](desktop/README.md) for installation and platform checks.

## Tests

```sh
npm test
npx playwright install chromium
npx playwright install chrome
npm run test:browser
```

The full browser suite needs both Playwright Chromium and Google Chrome. Chrome
is used for native Opus and restrictive ICE-policy checks. The browser
acceptance test checks one participant, all six media paths at three participants,
then all 90 paths at ten, using isolated contexts and synthetic capture.
It checks video rendering and completed audio playout
from all nine remote origins at every participant, sparse links, link repair,
leave/rejoin, and signaling reconnection. It writes observations and a screenshot
to `test-results/`. These tests exercise a single computer; they do not prove
ten physical devices, arbitrary NATs, Safari/Firefox, or real-world audio quality.
Set `KINGRT_TEST_STEADY_SECONDS=120` to extend the ten-person measured window
from its default 15 seconds to two minutes.

Rooms of seven or more normally use three links per participant. The head can
use a fourth link when connectivity repair requires it. In a normal ten-person
room this reduces flooding from 31 to 21 sends per origin packet.

Media uses 320×180 video, VP8 when every participant supports it, otherwise
independent JPEG frames. VP8 targets 160 kbps / 12 fps for 2–4 participants,
120 kbps / 10 fps for 5–6, and 80 kbps / 8 fps for 7–10. Sustained send-queue
pressure reduces video toward 40 kbps / 5 fps; recovery is gradual. Mono speech uses
24 kbps Opus when all participants advertise compatible WebCodecs support,
with 16 kHz PCM16 fallback for unsupported or older clients. The ten-person
bandwidth profile requires compatible Opus/VP8 clients; a PCM/JPEG fallback room
needs substantially more bandwidth and has no ten-device acceptance result. See the
[codec measurements](docs/opus.md) for bandwidth and latency limits.
Peer forwarding has TTL, duplicate suppression, fragmentation,
bounded reassembly and queues. Links are encrypted by WebRTC DTLS; peers relay
encoded media and can decode it. This is not additional end-to-end encryption
against other admitted room participants. Anyone with the room name can join
until the ten-person limit; use a random room link for private conversations.

The original wavelet/WLVC, audio, motion, entropy and Kalman code remains in
[codecs/](codecs/README.md) for further codec work. It is not on the calling
runtime path. The old monorepo application and infrastructure have been removed.
Upstream source: `sashakolpakov/king`, base commit `1c438d82`; the
`sputnik/gossip-mesh-isolation` branch was also reviewed.

In this managed workspace, the top-level `.git` path is write-protected. The
complete fetched repository metadata is stored locally in
`.kingrt/repository.git`, with branch `kingrt-core-rebuild` and the original
GitHub remote. Use `scripts/git status` and other `scripts/git` commands here.
This local arrangement is excluded from installers and version control.
