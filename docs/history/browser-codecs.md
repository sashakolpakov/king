# Historical browser-codec prototype

Superseded on 21 October 2026. This describes the discarded Opus/VP8 prototype,
not the current original KingRT/WLVC runtime. Referenced runtime files and tests
were removed; the Git history preserves them. Historical evidence is archived
under `test-results/legacy-browser-codecs/`.

The prototype's `src/codecs/opus.js` accepted mono 16 kHz PCM16 capture blocks: 640 samples every 40 ms. A supporting coordinator carries codec capabilities as admission metadata and broadcasts later capability changes without changing topology or edge generations. Clients discover `joinCapabilities` before adding that optional join field; older heads use gossip presence. An unknown or incapable listener forces PCM. Compressed audio has its own `KIND.OPUS` discriminator, and both codecs share one audio sequence group.

The installed-browser integration test verifies real gossip transport, generated-tone output, mute/resume, a legacy listener forcing PCM, Opus returning after that listener leaves, and recovery to audible PCM after native decoder failure. Its aggregate report is [`test-results/audio-codec-proof.json`](../test-results/audio-codec-proof.json). This is one-Mac browser evidence, not ten-device Wi-Fi validation.

## Measured results

[`test-results/opus-proof.json`](../test-results/opus-proof.json), recorded at 15:33:59 UTC on 20 October 2026 with sandboxed Chrome 155.0.8059.85, contains the historical isolated experiment. Each profile encoded 750 blocks over 30 real seconds. This measurement predates the final encoder timestamp FIFO: shutdown flush then emitted one additional padded packet, included in the table below. The integrated codec now discards padding with no accepted-input owner; live capture teardown closes without flushing. The experiment generates harmonics, modulated voiced segments, noise and a tone; it saves no microphone audio or audio payloads.

| Profile | Audio bytes / packet | Encoded bytes / 30 s | Payload bit/s | With 48-byte application envelope, bit/s |
| --- | ---: | ---: | ---: | ---: |
| PCM16 mono 16 kHz | 1,280 | 960,000 | 256,000 | 265,600 |
| Opus 24 kbps CBR | 120 | 90,120 | 24,032 | 33,644.8 |
| Opus 32 kbps CBR | 160 | 120,160 | 32,042.7 | 41,655.5 |

Opus reduced audio payload bytes by 10.65× at 24 kbps and 7.99× at 32 kbps. Application-envelope savings are smaller. The proof field `wireBpsWith48ByteEnvelope` includes only payload plus the existing 48-byte KingRT header; it excludes SCTP, DTLS, UDP/IP, link-layer traffic, acknowledgements and retransmissions.

Both negotiated rates worked: raw 16 kHz decoding returned 640 samples per packet, and 48 kHz returned 1,920. The preferred profile is mono 16 kHz, 40 ms, raw Opus, 24 kbps CBR, `application: 'voip'`, `signal: 'voice'`, complexity 5. The 48 kHz fallback upsamples existing 16 kHz capture and adds no source detail.

Ten clean decoders and two jitter decoders ran alongside two encoders. The final rerun overlapped other browser testing: browser-process CPU was 3.23 s across 31.06 s, or 10.4% of one core. Its encode-plus-decode p95 was below 4 ms after the full input block was available. These figures exclude 40 ms capture aggregation, codec priming, network transport and speaker playout; they are not device-capacity estimates.

The simulated jitter test added 0–99 ms variable delay, recurring 650 ms late bursts and sparse loss. Each stream decoded 715 packets with zero codec errors, discarded 30 late packets, skipped 36 missing sequence numbers and queued at most two packets. Decode p95 was about 101 ms after input submission. This validates bounded backlog handling on one Mac, not speech quality or ten physical devices sharing Wi-Fi.

## Flooding model

The normal ten-member overlay has three links per participant. First-copy forwarding causes `3 + 9 × 2 = 21` directed transmissions per origin. Ten simultaneous equal-rate origins therefore average 21 stream copies of audio egress per client. With the application envelope this predicts PCM **5.578 Mbps**, Opus 24 kbps **0.706 Mbps**, or Opus 32 kbps **0.875 Mbps** per client. The hard repair cap remains four: a fully degree-four overlay requires 31 transmissions and approximately 8.234, 1.043 or 1.291 Mbps respectively. Actual topology, transport overhead, video and Wi-Fi contention change the result. These are calculated values, not measured network throughput.

## Runtime contract

- `probeAudioCodecs()` reports encode and decode profiles separately. `selectAudioCodec(local, listeners)` chooses Opus only when every current listener explicitly supports its decode rate. Missing/unknown members require PCM until negotiation completes again. A normalized encoder configuration must preserve the requested raw format and 40 ms duration; support for the codec string alone is insufficient.
- `AudioPacketEncoder.encode(pcm, timestampUs)` accepts exactly 1,280 bytes and an integer capture timestamp in microseconds. `onPacket` receives `{codec, payload, sampleRate, channels, timestampUs, durationUs, sequence}`. Mesh publication assigns the shared audio sequence across codec changes; the encoder's local sequence resets when its capture instance is replaced.
- Constructor/encode failures permanently switch that encoder instance to PCM and call `onFallback`. Announce the fallback and send actual PCM with its PCM discriminator. A decoder failure requires a capability downgrade/reset and PCM renegotiation; compressed bytes cannot be reinterpreted as PCM. Keep PCM reception available when native codec APIs are absent.
- Raw `format: 'opus'` needs no decoder description, as specified by the [W3C Opus registration](https://www.w3.org/TR/webcodecs-opus-codec-registration/#audiodecoderconfig-description). Chrome emitted a 19-byte OpusHead anyway. Passing it as `description` trimmed 104 initial samples at 16 kHz or 312 at 48 kHz: 6.5 ms observed in both cases, with a short first output block and shifted decoder timestamps. The runtime deliberately uses raw packets without that description. `onConfig` exposes a copied header for diagnostics; it is not required wire metadata for this profile.
- Preserve input metadata in FIFO order through both native codecs. Chrome synthesized continuous clocks across decoder packet loss **and encoder capture gaps**. The discontinuity regression submitted timestamps `[1.00, 1.04, 1.16, 1.21, 1.25, 1.40]` seconds; native encoder output became `[1.00, 1.04, 1.08, 1.12, 1.16, 1.20]`. The encoder now restores each accepted input's original timestamp using a bounded FIFO and drops unowned flush padding. `AudioPacketDecoder` likewise associates output with the original packet timestamp and sequence, exposing the native value separately as `decoderTimestampUs`. The earlier contiguous-input experiment did not reveal this native clock behavior.
- Reorder complete encoded packets **before** decoding. `AudioReorderBuffer` defaults to an 80 ms startup hold, 45 ms missing-packet wait, 240 ms packet-age limit and 12-packet cap. It handles unsigned sequence wrapping and resets after long arrival gaps/overflow, while rejecting an old packet before it can rewind an idle stream. Its `onReset` must reset the associated decoder prediction state. Receiver arrival time is local; capture timestamps from another device do not establish synchronized wall clocks.
- Own encoders, decoders, reorder buffers and tick timers by room/capture revision. On mute, leave, source replacement or codec revision, close the retired encoder without flush and reject late callbacks using the captured revision. Recreate it on unmute. A current `micEnabled` flag alone cannot distinguish output queued before a rapid mute/unmute. For a remote peer/codec epoch, close its decoder, clear/discard its reorder buffer, cancel its timer and ignore old transport callbacks. `clear()` is reusable, not a permanent close operation. Local per-speaker mute belongs in that speaker's playback gain and must not mute other speakers.

The [WebCodecs processing model](https://www.w3.org/TR/webcodecs/#codec-processing-model) is asynchronous. The encoder bounds its native input queue at four and accepted-input metadata at eight. The decoder bounds its native queue at eight and pending metadata at twelve. Output and error callbacks ignore retired decoder generations; encoder callbacks recheck closure after user callbacks. Native `AudioData` resources are always closed. Cross-browser round trips and microphone listening quality still require validation; `isConfigSupported()` is capability discovery rather than listening proof.

Run `node --test test/opus-lifecycle.test.mjs` for deterministic teardown, negotiation, FIFO and reorder regressions; `node --test test/opus-timestamps.spec.mjs` for the actual-browser discontinuity regression; and `node --test test/audio-codec.spec.mjs` for live gossip negotiation/fallback. `node --test test/opus.spec.mjs` runs the 30-second synthetic measurement. Browser fixtures use ephemeral coordinators and never touch an existing live room.
