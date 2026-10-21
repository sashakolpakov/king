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
| Media identities | Shared kind descriptors preserve existing outer codec IDs, rates and authenticated header identities. KWA1 is transport-only; the call defaults to Opus. Numeric prototype inheritance cannot admit a new kind. |
| Native wavelets | The audit verifies all original native source hashes and shipped JS/WASM against the build manifest. Supported aligned Haar reconstruction passes. Unsafe geometry and zero-step quality remain negative controls. Broken inactive TypeScript references were removed. |
| KWA1 prototype | Generated corpus, fixed heaps, native/WASM equivalence, hostile entropy boundaries and 1,500 CRC-recomputed mutations pass. Independent frames recover after loss. Measured high-quality synthetic voiced bitrate is around 300 kbps; useful ten-person efficiency is not established. |
| Encrypted composition | Actual KWA1 frames passed original-session/IIBIN round trips and an offline ten-controller sparse graph with 90 directed paths. This uses no PHP, browser, RTC sockets or Wi-Fi. |
| Server/browser | `npm run test:network` and `npm run test:browser` require local listeners and the native runtime. They must be rerun for current-source end-to-end evidence. The restricted local runner has rejected listener access, so unit success does not stand in for those checks. |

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
provenance, startup and installer-integrity checks. Current application sources
need a new package/build and end-to-end run. Existing ZIPs are superseded. Linux
needs actual target execution; a Windows host needs a real native King port.
Windows browser guests do not need PHP or King installed.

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
