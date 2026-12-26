# Local testing

Use the verified native PHP/King runtime described in the root README. Current
commands distinguish tests that need listeners from checks that can run without
local networking:

| Command | Scope |
| --- | --- |
| `npm run test:unit` | Original WASM, crypto, IIBIN, topology, lifecycle, KWA1 and native wavelet audits. No browser or listener. |
| `npm run test:audio` | KWA1 fidelity, fixed heaps, hostile packets, encrypted composition and native Haar audit. |
| `npm run test:network` | HTTP/HTTPS, UDP discovery and PHP/native control-plane fixtures. |
| `npm test` | Unit and network suites together. |
| `npm run test:browser` | Generated media through actual browser codecs, RTC links and the native PHP head. |

Runtime suites use two concurrent files; browser fixtures run one at a time.
Compiler audit fixtures require native C/C++ tools. The unit suite can run in a
runner that disallows local ports; that does not replace server/browser evidence.
The network, full runtime and browser commands verify and select the prepared
native PHP/King runtime. `KINGRT_RUNTIME_DIR` selects another sealed directory;
missing artifacts or conflicting runtime overrides stop the command before tests.
Development fixtures can still be invoked directly with `node --test`.

The browser acceptance grows one → three → ten generated participants. It checks
compiled WLVC, Opus, original IIBIN, authenticated media/chat, PHP admission,
sparse links and fresh per-origin delivery after repair/rejoin. It records
received, scheduled and completed real audio separately from concealment.
It checks rendered video separately from decode counters. Read the generated
report's source/configuration and [validation limits](kingrt-validation.md)
before treating it as evidence for current code.

For the smaller fidelity scenario:

```sh
KINGRT_BROWSER_MAX_PEERS=3 KINGRT_BROWSER_FIDELITY=1 node --test test/kingrt-browser.spec.mjs
```

For the peer-only connectivity acceptance gate:

```sh
npm run test:browser -- --test-name-pattern='peer-only mesh'
```

Four generated participants use the native PHP/King head. The fixture suppresses
candidate exchange for selected pairs, waits for normal failed-link discovery,
and requires fresh real Opus playback and rendered WLVC from every origin after
repair. It also isolates one participant, checks the visible connection failure,
and requires the other three to keep delivering. Selected ICE pairs must be
non-relay. The report is `test-results/peer-connectivity-proof.json`. This fixture
models unavailable links; it does not establish reachability through real NATs
or firewalls. Restricted runners that cannot open local listeners cannot execute
this gate.

Automated tests use generated canvas/audio in sandboxed browsers. They neither
request physical camera/microphone access nor establish physical audibility,
ten-device Wi-Fi capacity or Windows compatibility. The background-tab fixture
is an explicit Mac-only opt-in with `KINGRT_TEST_BACKGROUND=1`.

## Human session

`npm run test:local` opens an owned visible window and starts Sputnik1 and
Sputnik2 in isolated contexts within one shared headless browser. It does not
autojoin the human or start human capture. Click Join when ready. Ctrl+C stops
the host and owned test peers. The separate `npm run test:live` starts a host
without a browser; `KINGRT_LIVE_BROWSER=1` opens an owned window without joining.

The printed control file supports `{"action":"stop"}`. Diagnostic commands
operate only on the explicitly owned page for the current room. Monitoring
pauses when that page closes and does not attach to unrelated tabs.

Logs contain delivery counters and connection states, not media recordings,
keys, SDP or ICE addresses. A preview/call owns its capture tracks; Leave/close
stops them. Other clients do not upload media diagnostics through the head.

The [KWA1 listening lab](king-audio-prototype.md) is separate from a call. It
compares generated original and reconstructed sound with manual precision
settings. KWA1 is not enabled as live-call audio.

A future two-computer test must check both media directions, individual speaker
mute, mic/camera toggles, tab switching, leave/rejoin and Wi-Fi recovery. It
remains pending and is not requested by the local test commands.
