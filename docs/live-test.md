# Monitored real-device test

This session uses real camera/microphone devices and a visible browser, with no
automatic joining or short smoke-test shutdown. The coordinator remains running
until explicitly stopped. Only connection state, counters, errors and playback
health are logged; audio samples, camera images, SDP, ICE candidates and keys are
not logged. The application displays a monitoring notice while this is enabled.

```sh
npm ci
npm run test:live
```

The script opens Google Chrome on the host and prints the room URL, LAN invite,
certificate download, and log directory. Chrome must already be installed.
To monitor browsers that are already open, run
`KINGRT_LIVE_BROWSER=0 npm run test:live`; this starts only the host and logs
connected clients without launching a controlled browser. Snapshot/reload
commands require a controlled browser; stop remains available in either mode.
`.kingrt/live-session.json` contains the current connection details. Guest devices
need the host CA installed before opening the HTTPS invite; see `network.md`.
Guest browsers send sanitized diagnostic samples every two seconds only when
the host explicitly enables this live-test mode.

## Test with two physical computers

1. Join on Mac and Windows, on the same Wi-Fi, using their real cameras and
   microphones. Check both directions independently: video motion, intelligible
   speech, and whether a speaker stops hearing the other side.
2. Mute/unmute each microphone. Turn each camera off/on. Verify the other browser
   shows the right state and resumes without leaving the call.
3. Switch tabs and minimize each browser for at least 30 seconds, then return.
   Verify that the other person keeps hearing audio and that video recovers.
4. Leave on one computer, then rejoin. Verify the roster, tiles and media all
   reflect exactly two participants with no ghost tile or duplicate audio.
5. Briefly disconnect one guest from Wi-Fi, reconnect, and observe recovery time.
   Distinguish a dead signaling connection, an ICE failure, a closed channel,
   active delivery without decode, and decode without audible playback.
6. With participants warned, restart the host and verify clients rejoin. Verify
   the same host CA remains trusted and no manual room recreation is needed.

Use headphones to separate software problems from acoustic feedback when the
computers are in the same room. Human reports are required alongside counters:
scheduled audio proves the playback pipeline ran, not that a person heard it.

## Local Mac sequence: one, three, ten

Verify the real Mac participant alone first. Start the silent seed Sputnik only
after that check, then record the human and seed UUIDs from the current roster.
The optional `scripts/sputnik-swarm.mjs` harness requires those exact two IDs in
`KINGRT_SWARM_EXPECTED_IDS=HUMAN_UUID,SEED_UUID` and the room URL in
`KINGRT_SWARM_URL`. It validates the baseline roster and adds no peers until an
operator appends a control line to its printed control path:

```json
{"action":"stage","participants":3}
```

That adds one silent synthetic participant. After this stage passes, append
`{"action":"stage","participants":10}` to add the remaining seven. Append
`{"action":"stop"}` to stop only the harness-owned peers. The human and seed
are never controlled or fabricated by this harness. The earlier one-person
check is an operator observation, not a harness measurement.

Full metrics are collected every two seconds and at phase boundaries, without
per-page CDP Performance profiling. Each instrumented receiver uses its own
snapshot interval, including the independently timed seed log. Every remote
origin must sustain at least 18 real completed 40 ms audio buffers per second
and four decoded/delivered video frames per second; concealment buffers do not
count as real audio. Owned receivers also draw frames to canvas. The seed marks
and closes decoded frames, so its report does not assert a canvas draw. Nominal
video targets are reported separately from the quality gates: 12 fps at three
participants, eight at ten, and JPEG at no more than eight.

At ten participants this covers eight owned synthetic receivers and the seed
log. The human receiver is not measured per origin by the harness. Head audit
logs may provide aggregate human completion/gap counters; they do not establish
nine-origin coverage or audible physical output. Windows testing is separate
from this local sequence.

## Observation and control

Each session writes `test-results/live-<timestamp>/events.jsonl`, including server
admission/topology/repair events and per-client delivery/playback samples. The
terminal prints periodic summaries. Keep these observations associated with the
specific source revision tested; changes made later need another run.

The control file path is printed at startup. Append a JSON line with
`{"action":"snapshot"}` to inspect the host browser's current state without
recording images, or `{"action":"stop"}` to stop the browser and coordinator.
Ctrl+C also stops the session. Closing the browser alone leaves the host running
for guests. Logs are local, ignored by Git, and can be deleted after the audit.

Physical Mac/Windows success is pending until both participants actually join
and report the result. Synthetic Chromium tests are kept as regression checks
and do not substitute for this test.

## Opt-in Mac background-tab regression

With Google Chrome installed, run this separately from other browser load tests:

```sh
KINGRT_TEST_BACKGROUND=1 node --test test/background.spec.mjs
```

Normal test runs skip this check. Opting in opens an owned Chrome window and
an ephemeral local room, using fake camera and microphone devices. It leaves
the user's browser and live rooms alone and closes its browser/profile afterward.
Both test peers mute remote playback before media arrives, so test audio stays
silent while real decoded audio buffers continue completing.

The check measures five seconds in the foreground, thirty seconds with a real
sibling tab selected, and five seconds after returning. It verifies actual
`document.visibilityState`, live tracks, open links, fresh rendered video and
at least eighteen real audio completions per second in each direction.
Concealment does not satisfy this rate. Capture levels, track/context events,
phase snapshots and cleanup results are saved to
`test-results/background-<timestamp>/proof.json`.

This launches native sandboxed Chrome and attaches with
`connectOverCDP({noDefaults:true})`: Playwright otherwise enables focus emulation
and background-throttling overrides that can keep a tab artificially visible.
No autoplay, audio-muting or background-policy overrides are used. This covers
two app tabs sharing one owned Chrome context on a Mac with synthetic capture;
it does not establish physical microphone audibility, minimized-window behavior,
long-term throttling or Windows behavior.
