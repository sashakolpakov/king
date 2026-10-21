# Restored KingRT validation

Recorded on 2026-10-21 on one Apple silicon Mac. All browser media below is
generated canvas video and tones in isolated, sandboxed Chrome processes.
No physical camera or microphone was opened.

## Native runtime and security

The full Node test suite passed **140/140**, with no failures or skips, including
actual native King sockets, original PHP control handlers, original WLVC WASM,
original audio DSP, IIBIN interoperability, malformed input bounds and packaging
runtime gates. `test-results/runtime-proof.json` records source hashes.

The original security math and KPMF framing remain unchanged. Regressions cover
authenticated metadata, tampering, replay, bounded queues, sender-key loss,
epoch rollback, malformed greetings and the asynchronous membership-key rotation
barrier. An independent review cleared the final adapter before the browser run.

## Local delivery and recovery

The final native-head run used three Chrome parent processes and completed in
51 seconds. Its measured stages were:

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
deep KPMF packet sampling. The earlier restored-codec full one/three-peer run
in `kingrt-browser-3.json` includes deeper wire inspection. Earlier four/six/
eight probes and failed attempts remain diagnostic artifacts.

Steady quality is established by the real completion/render deltas, not a claim
of zero loss. Cumulative startup/churn counters include underruns, skipped audio,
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

This proves the local original-codec pipeline and sparse supervised forwarding.
It does not prove physical microphone/speaker quality, hidden-tab behavior,
ten physical computers, Wi-Fi capacity, Internet NAT reachability or a sustained
soak. The real Mac–Windows call remains unverified and held at the user's request.

The current profile is 320×192 WLVC video with adaptive quality/frame rate and
16 kHz mono PCM16 after original King DSP. Textured scenes may force lower video
quality. A normal ten-peer degree-three flood sends 21 copies per origin;
calculated application audio upload alone is about 11.6 Mbps per client before
video and network headers. Local success is not a ten-device bandwidth promise.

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
