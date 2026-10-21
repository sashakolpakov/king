# Restored KingRT validation

Recorded on 2026-10-21 on one Apple silicon Mac. Automated checks use generated
canvas video and tones in isolated, sandboxed Chrome processes, with no physical
camera or microphone. The separate user-requested interactive call is summarized
without recording its media.

## King-owned audio prototype

KWA1 is now implemented and has a separate generated listening lab. The full
network-free subset passes **157/157**. Its offline codec/encryption/controller
checks do not establish live-call readiness. See [prototype measurements](king-audio-prototype.md)
and the [WLVC wavelet audit](wlvc-wavelet-audit.md). The call still defaults to Opus.

## Current audio and CPU changes — browser verification pending

The current source replaces the damaging call-path hard gate and 16 kHz PCM
conversion with fixed native browser Opus: 48 kHz mono, 32 kbit/s, 40 ms packets.
The original working RTP audio used the browser codec engine. A newer original
branch also contains 32 kbit/s MediaRecorder Opus, but its gossip carrier is an
in-memory harness; this change uses a raw-packet WebCodecs adapter over the
existing authenticated encrypted peer transport. No custom compressed audio
WASM was found in the audited original refs/history. The audio WASM is DSP;
MediaPipe audio WASM is a classifier. WLVC video remains compiled original WASM.

Generated-tone evidence in `test-results/audio-quality-audit.json` reproduces
complete suppression of .005/.01-amplitude signals and 32.94% harmonic distortion
at .02 through the previous gate. The former 48→16 kHz capture resampler also
aliases 10 kHz into 6 kHz. New Float32 capture is bit-exact in the worklet fixture.
Actual Opus distortion, bandwidth, packet timing and audibility remain unverified.

**126/134 offline checks pass**, with no failures or skips, covering original
WASM, IIBIN, authenticated Opus metadata, cryptographic lifecycle, codec FIFO and
queue bounds, mute revisions, uint32 ordering, jitter/loss scheduling and test
harness cleanup. Command and output are in `test-results/audio-cpu-unit.tap`.
This subset excludes tests requiring local listeners. The attempted generated
browser test failed before starting: `listen EPERM 127.0.0.1`. The current
execution policy disables escalation. No replacement live call was opened, and
no current whole-call CPU or browser quality result is claimed.

Three parallel audits also removed redundant full-frame RLE walks on the page,
reused original IIBIN serialization scratch without changing bytes/ownership,
removed repeated sender scans, avoided same-size canvas resets, bounded monitor
overlap and duplicate stats, and grouped Sputniks into isolated contexts in one
browser parent. Full hostile-RLE validation remains at the native worker boundary.
Independent review and focused regressions cover those invariants.

Offline component benchmarks in `test-results/cpu-wrapper-benchmark.json` measured
median wall time reductions of 75.4% for packet serialization, 63.5% for the sender
fixture and 99.7% for page header preflight. These are **component workloads**, not
whole-call CPU reductions. The earlier live resource sample measured two bots
with the human page closed; it cannot attribute the user's active-call slowdown.
Summed process RSS also double-counts shared pages.

`test/king-opus.spec.mjs` is prepared for actual generated-tone Opus quality and
latency. `test/kingrt-browser.spec.mjs` now requires native audio codec use while
continuing to forbid browser video codecs; its three-peer fidelity mode must run
again. `npm run test:local` prepares the visible window and two shared-browser
Sputniks without automatically starting human capture. Ten-peer readiness and a
new package remain pending.

The original encrypted/IIBIN envelopes remain expensive: the offline ten-member
calculation in `test-results/audio-wire-cost.json` wraps a representative 160-byte
Opus packet into 1,550 application bytes. At 25 packets/s and 21 transmissions per
origin across the normal degree-three flood, average audio upload is 6.51 Mbps
per client before video/transport overhead. This is not measured browser output
or a shared-Wi-Fi capacity proof. Reducing raw codec bytes alone does not remove
protocol/forwarding overhead.

## Prior native runtime and security evidence

Before the current audio/CPU update, the full Node test suite passed **140/140**, with no failures or skips, including
actual native King sockets, original PHP control handlers, original WLVC WASM,
original audio DSP, IIBIN interoperability, malformed input bounds and packaging
runtime gates. `test-results/runtime-proof.json` records source hashes.

The original security math and KPMF framing remain unchanged. Regressions cover
authenticated metadata, tampering, replay, bounded queues, sender-key loss,
epoch rollback, malformed greetings and the asynchronous membership-key rotation
barrier. An independent review cleared the final adapter before the browser run.

## Prior fixed-video validation

The current path uses the compiled original WLVC at fixed 320×192, quality 60,
three DWT levels and native keyframe interval eight, scheduled at 12 fps.
Recovery requests may force keys. Automatic quality, bitrate, spatial and
frame-rate policies have been removed. No transport compression was added;
native sources, codec mathematics and WASM are unchanged.

Before the current audio/CPU update, the codec and native-head one/three-participant checks passed in 18.9 seconds:

- Exact generated Sputnik frames sent over a local RTCDataChannel and decoded
  by nine original decoders: minimum 33.37 dB PSNR.
- Three-participant native-head app: all six remote paths, 25–28 matched image
  comparisons per path, no missing comparisons, minimum 33.05 dB PSNR.
- Every path sustained at least 11.66 rendered frames/s and 24.987 real 40 ms
  audio completions/s. Controls, repair, rejoin and signaling recovery passed.

Reports are `test-results/king-video-proof.json` and `kingrt-browser-3.json`;
`king-video-sputnik-fidelity.png` preserves generated source/decoded comparisons.
The visible session was then restarted as Alex and two Sputnik participants;
the user reported that its pictures looked fine. No fixed-profile ten-peer
result or rebuilt installer is recorded yet. The existing Mac ZIP is superseded.

## Historical local delivery and recovery

The earlier native-head run used the now-removed adaptive policy, three Chrome
parent processes and completed in 51 seconds. Its measured stages were:

| Stage | Directed origin/receiver paths | Observation |
| --- | ---: | --- |
| Eight peers | 56 | Three-second window: minimum 24.94 real audio buffers/s and 7.65 rendered video frames/s. |
| Ninth join | 72 | Fresh audio and rendered video from every remote origin at every receiver. |
| Ten peers | 90 | Fifteen-second window: minimum 24.98 real audio buffers/s and 7.82 rendered video frames/s. |

Audio buffers contain 40 ms of real received samples; concealment does not count.
The acceptance threshold is 18 real buffers/s and four decoded/rendered frames/s
for every path. The final run also passed encrypted chat, rejection and complete
cleanup of an eleventh participant, actual output-gain mute/unmute, microphone
and camera controls, gesture audio resume, assigned-link repair, leave/rejoin
and signaling reconnection. Recovery checks require fresh delivery from all
origins. Output RMS during peer mute changed approximately 0.0348 → 0 → 0.0348.

`test-results/kingrt-browser-scale-onset.json` and its canonical alias
`kingrt-browser-proof.json` contain that run. The lean run inspects IIBIN magic
and observes encryption/decryption and actual chat delivery; it does not claim
deep KPMF packet sampling. The separate `kingrt-browser-3.json` now records the
new fixed-profile one/three-peer checks and deeper wire inspection. Earlier
four/six/eight probes and failed attempts remain diagnostic artifacts.

These counters establish delivery, not image fidelity. A subsequent real-call
replay reproduced severe visual artifacts when the policy lowered WLVC quality
to one. The old ten-peer result does not validate the fixed quality-60 path.
Cumulative startup/churn counters include underruns, skipped audio,
video budget drops and transport rejections. They were not reset at the start
of the steady interval. Sampled RTT was 0–9 ms; peak summed owned-process RSS was
7.34 GiB, with shared pages counted more than once. Browser resource figures do
not measure the head's CPU or a cheap VPS's capacity.

Two additional native-head browser fixtures passed: HTTP/HTTPS calling across
separate Chrome processes, and local STUN with host candidates withheld. The
STUN control first completed gathering with zero candidates without discovery;
with discovery, both peers received audio/video over selected UDP reflexive
candidate pairs. Reports are `signaling-chrome-processes.json` and
`stun-restricted-profile-proof.json` under `test-results/`. These remain
single-computer network checks.

## Limits

Historical runs exercise the original-codec pipeline and sparse supervised
forwarding under their recorded configuration. They do not prove current
fixed-profile ten-peer readiness, physical microphone/speaker quality, hidden-tab behavior,
ten physical computers, Wi-Fi capacity, Internet NAT reachability or a sustained
soak. The real Mac–Windows call remains unverified and held at the user's request.

The historical audio was 16 kHz mono PCM16 after King DSP. Current source uses
Opus as described above and still needs actual browser proof. Fixed WLVC quality
does not imply a fixed encoded bitrate. Local success is not a ten-device
bandwidth promise.

The native Mac ARM64 PHP/King runtime has executed successfully and depends only
on macOS system libraries. Linux requires a real target build and execution;
there is no measured Linux VPS result. A Windows **browser guest** needs no PHP
or King installation. A Windows **host application** needs a native King port
that the current Unix extension does not provide. Packaging reports establish
only the target actually built and run.

Media, chat and session keys travel over peer links. The head's rejection tests
verify that its normal API cannot relay them. Admission and served browser code
remain trusted; this is not independent identity verification against a
malicious head or asymmetric sender authentication against a malicious member.
