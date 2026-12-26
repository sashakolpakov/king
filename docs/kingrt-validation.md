# Validation scope

Validation is tied to the source and configuration that produced each report.
Generated media and a simulated graph do not establish live-device capacity.
Current checks and historical observations are separated below; reports are
written locally under ignored `test-results/` and are not distributed evidence
in a fresh checkout.

## Current checks

| Area | Evidence and limits |
| --- | --- |
| Codecs and runtime | `npm run test:unit` covers actual WLVC/KWA1 WASM, native/WASM parity, crypto/IIBIN bounds, ordering, mute/lifecycle, topology and packaging runtime gates. It opens no local listeners or browsers. |
| Native IIBIN | The C/WASM checks cover frozen v1 wire vectors, malformed input, 900 seeded wire mutations, 3,000 C mutations under address/undefined sanitizers, and fixed 2 MiB memory. The old JavaScript codec has been removed. Chrome checks require real native encode/decode counters and reject missing/corrupt WASM without fallback. |
| Media identities | Shared kind descriptors preserve existing outer codec IDs, rates and authenticated header identities. KWA1 is transport-only; the call defaults to Opus. Numeric prototype inheritance cannot admit a new kind. |
| Native wavelets | The audit verifies native sources against upstream plus the recorded encoder patch, and shipped JS/WASM against the build manifest. Supported aligned Haar reconstruction passes. Unsafe geometry and zero-step quality remain negative controls. Broken inactive TypeScript references were removed. |
| Temporal prediction | The encoder now uses reconstructed reference planes. Checks include 80-frame brightness/chroma ramps with key intervals eight and 120, and native failed-encode state checks. The old WASM failed the new drift regression. A Chrome data-channel check with nine decoders measured minimum 33.57 dB PSNR on generated Sputnik frames. |
| KWA1 prototype | Generated corpus, fixed heaps, native/WASM equivalence, hostile entropy boundaries and 1,500 CRC-recomputed mutations pass. Independent frames recover after loss. Measured high-quality synthetic voiced bitrate is around 300 kbps; useful ten-person efficiency is not established. |
| Encrypted composition | Actual KWA1 frames passed original-session/IIBIN round trips and an offline ten-controller sparse graph with 90 directed paths. This uses no PHP, browser, RTC sockets or Wi-Fi. |
| Server/browser | On 2026-10-22, all 43 tests in `npm run test:network` passed with the verified native runtime. The focused peer-only browser gate also passed as described below. The complete browser suite and fixed-profile ten-participant acceptance remain separate checks. |
| Peer-only connectivity | Unit checks reject TURN and relay candidates, bound stalled-link repair, and report isolation/recovery. The four-browser gate in `test/peer-connectivity.spec.mjs` passed blocked-pair discovery, fresh Opus playback and rendered WLVC after repair, and continued delivery among the remaining peers after isolation. Real NAT/firewall acceptance remains pending. |

On 2026-10-22, the rebuilt video codec passed `node --test test/king-video.spec.mjs`.
After native IIBIN integration, the three-participant app gate also passed:
`KINGRT_BROWSER_MAX_PEERS=3 KINGRT_BROWSER_FIDELITY=1 node --test test/kingrt-browser.spec.mjs`.
Both used sandboxed Chrome 156.0.8078.47. The app gate used the verified native
PHP/King head and compared generated frames on all six directed peer paths,
with a minimum 33.28 dB PSNR and no missing capture references. Every browser
reported thousands of native IIBIN encode/decode calls. It also passed fresh
audio/video coverage after link repair, leave/rejoin and signaling reconnect.
Reports are [king-video-proof.json](../test-results/king-video-proof.json) and
[kingrt-browser-3.json](../test-results/kingrt-browser-3.json). These checks use
generated media on one computer.

A local generated-packet comparison measured about 41% lower CPU for sending
to three neighbors and 41% lower CPU for receive validation/decoding after the
IIBIN migration. It used 6 KiB chunks, 6,000 iterations and the median of five
alternating-order runs after warmup. The report is
[iibin-wasm-benchmark.json](../test-results/iibin-wasm-benchmark.json). It excludes
capture, codecs, crypto, WebRTC and whole-call CPU; it does not establish that
terminal lag or full-call load is resolved.

On 2026-10-22, `npm run test:browser -- --test-name-pattern='peer-only mesh'`
passed again after native IIBIN integration in about 81 seconds on macOS
with Chrome 156.0.8078.47, its browser sandbox
enabled, and the actual native PHP/King head. Four isolated contexts used
generated canvas video and tones. The fixture withheld candidate exchange for
one pair, observed normal repair, then failed another link. Every participant
received fresh real audio completions and rendered video afterward, including a
participant whose sole remaining link led through another peer. Finally, it
isolated that participant, verified the visible connection failure, and required
fresh media among the other three. All observed selected ICE pairs used host
candidates; the head reported no media/chat relay, and no page errors occurred.
The local report is [peer-connectivity-proof.json](../test-results/peer-connectivity-proof.json).
Every participant reported the native IIBIN backend with active encode/decode counters.
This checks routing around simulated unavailable links on one computer. It does
not establish real Internet NAT reachability, physical audibility, or shared
Wi-Fi capacity.

Reproduce with the [test commands](live-test.md). The runner discovers current
fixtures, keeps network tests in the default full suite, and caps parallelism.
CI builds/verifies the checksum-sealed native runtime before native/browser
acceptance. Its outcome is separate from local execution; workflow edits alone
are not a successful CI run.

The network/full/browser commands also verify and select that runtime locally.
Missing runtime artifacts stop the command before it can fall back to system
PHP or report a skipped native gate. Explicit development fixtures remain
available through direct `node --test` invocation.

## Prior observations

Before the audio and structural cleanup, compiled WLVC at fixed 320×192,
quality 60, three levels, key interval eight and 12 fps passed generated image
comparisons: minimum 33.37 dB PSNR over a local data channel and 33.05 dB across
all six three-participant app paths. The user reported clear pictures afterward.
These observations do not validate current browser audio or ten participants.

An older ten-peer run passed delivery/recovery counters under a now-removed
adaptive policy. Real-call replay exposed severe image artifacts at quality one.
Those counters do not establish fixed-profile ten-peer readiness. Historical
implementation and audit notes remain in Git history before the cleanup;
obsolete codecs, unsupported commands and duplicate swarm harnesses are not kept
as executable alternatives in the current tree.

The native macOS ARM64 PHP/King runtime previously passed actual socket,
provenance, startup and installer-integrity checks. The local build in
`release/` needs a packaged launch and end-to-end run. Older ZIPs in `dist/`
are superseded. Linux
needs actual target execution; a Windows host needs a real native King port.
Windows browser guests do not need PHP or King installed.

## Testing repaired calls without sockets

`node --test test/encrypted-chat.test.mjs` uses the shared planner and ten
MeshClient instances. With a sealed native runtime, set
`KINGRT_TEST_PHP_CHAT=1` to also test the PHP controller’s session admission,
repair and neighbor hints. The clients exchange keys over queued IIBIN packets
and send encrypted messages in each direction, before and after repair to a
nine-hop path. Both stages check for 90 distinct deliveries, duplicate
suppression and exclusion of failed links. These tests use in-memory transport.
They do not measure WebRTC connectivity, latency or capacity.

## Open acceptance work

- Actual browser Opus quality, physical audibility and combined video/audio CPU.
- KWA1 listening on real speech/music, useful compression, richer loss handling
  and browser/audio-thread integration before live use.
- Fixed-profile ten-participant performance, including current encrypted/IIBIN
  overhead and gossip forwarding cost. A normal ten-peer flood sends 21 copies
  per origin; raw codec bitrate alone is not application upload cost.
- Two physical computers, shared Wi-Fi capacity, background/device changes,
  Internet NAT reachability and sustained operation.
- Rebuilt installers and target-native verification for the platforms offered.

Media, chat and keys stay on peer links. The head controls admission/signaling
and topology; it does not relay those messages. The admission head and served
browser code are trusted, and original sender keys do not provide asymmetric
identity signatures against another admitted room participant.

See [KWA1 measurements](king-audio-prototype.md), [independent codec review](king-audio-review.md),
[WLVC wavelet audit](wlvc-wavelet-audit.md), and [architecture](architecture.md).
