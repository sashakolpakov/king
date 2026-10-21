# Local testing

The current acceptance uses generated canvas video and tones in isolated,
sandboxed browsers. It never requests a physical camera or microphone. It starts
an ephemeral head and closes its own processes afterward. Other-device testing
is on hold until the local original-codec path passes.

Build the native runtime as described in the root README, then run:

```sh
npm test
node --test test/kingrt-browser.spec.mjs
```

The browser test grows one → three → ten participants. It checks original native
WLVC encoding/decoding, original King audio DSP, IIBIN transport, protected media
and chat, original PHP admission/signaling, sparse neighbor links and fresh
per-origin delivery after repair and rejoin. Reports distinguish PHP streams
development tests from actual native King execution. The current proof is
`test-results/kingrt-browser-proof.json`; failed attempts retain their failures.
The latest successful canonical report is the lean eight → nine → ten run,
followed by the full control/recovery checks. It records only its measured
eight- and ten-peer quality stages and ninth-peer fresh coverage. The separate
`kingrt-browser-3.json` report contains the earlier full one/three checks and
deeper wire inspection. See [validation details](kingrt-validation.md).

Every remote origin must sustain at least 18 real completed 40 ms audio buffers
and four decoded/rendered video frames per second. Concealment does not count as
real audio. These are local pipeline checks; they do not prove physical speaker
audibility, ten-device Wi-Fi capacity, Windows compatibility or microphone
quality. Earlier browser-codec measurements are archived and do not establish
current acceptance.

## Optional human session

`npm run test:live` starts a persistent native head and prints its URLs and log
directory. It does not open a browser or start capture. A human can join
explicitly when ready. `KINGRT_LIVE_BROWSER=1` opens an owned visible browser,
without joining automatically. Stop the session with Ctrl+C or the printed
control-file command `{"action":"stop"}`.

Head logs contain control-plane lifecycle events. Browser delivery diagnostics
are available for a browser explicitly controlled by this script; other clients
do not upload media or diagnostics through the head. Samples contain counters
and connection states, not camera frames, audio recordings, keys, SDP or ICE
addresses. A camera/microphone stays active only while its owning participant
keeps a preview or call open. Leave/close stops those tracks.

An eventual two-computer test must check both audio/video directions, individual
speaker mute, mic/camera toggles, tab switching, leave/rejoin and Wi-Fi recovery.
It remains separate from this local acceptance and is not requested now.

The opt-in `KINGRT_TEST_BACKGROUND=1 node --test test/background.spec.mjs` test
opens an owned Mac Chrome window with synthetic capture. Its earlier successful
run used the discarded codecs; the restored path needs its own new result.
