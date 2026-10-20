# Measuring WebRTC network impairment

Use a page CDP session with a global `Network.emulateNetworkConditionsByRule` rule. The URL pattern must be the empty string. A pattern matching the app's HTTP URL does not select its peer-to-peer UDP traffic. The older `emulateNetworkConditions` command is deprecated; its inspected activation condition can ignore packet-loss-only configurations. [Current protocol schema](https://raw.githubusercontent.com/ChromeDevTools/devtools-protocol/master/pdl/domains/Network.pdl), [legacy activation implementation](https://raw.githubusercontent.com/chromium/chromium/main/content/browser/devtools/protocol/network_handler.cc).

Install the rule after navigating to the app and **before joining or constructing RTC connections**. Chromium's UDP socket acquires its shaping interceptor during socket creation. Accepted commands applied afterward can leave an existing connection entirely unshaped. Keep the same CDP session and an explicit global rule when updating a running phase. Do not clear the rule list or detach the session until the RTC peers have closed. The returned CDP rule ID changes on updates; the session and global rule scope preserve the interceptor. [Socket attachment](https://raw.githubusercontent.com/chromium/chromium/main/services/network/p2p/socket_udp.cc), [controller lifecycle](https://raw.githubusercontent.com/chromium/chromium/main/services/network/throttling/throttling_controller.cc).

## Initial neutral control and later profile

The optional [test helper](../test/helpers/rtc-network.mjs) records the browser/CDP version, verifies API acceptance, validates units, and serializes updates. API acceptance alone does not prove shaping; measure actual selected UDP counters as below.

```js
import { installRtcNetwork, sampleRtcTransport, diffRtcTransport }
  from './helpers/rtc-network.mjs';

await page.goto(appUrl);
const network = await installRtcNetwork(page); // Explicit GLOBAL neutral rule.
console.log(network.state()); // Version, rule ID, revision, exact CDP conditions.
await page.locator('#join').click();
// Wait for decoded media and all expected open channels.

const neutralBefore = await sampleRtcTransport(page);
await page.waitForTimeout(5000);
const neutralAfter = await sampleRtcTransport(page);
console.log(diffRtcTransport(neutralBefore, neutralAfter));

await network.update({
  uploadMbps: 5, downloadMbps: 5, latencyMs: 20,
  packetLossPercent: 0.5, packetQueueLength: 64,
  packetReordering: false,
});
// Allow stabilization, then measure again and assess decoded media by origin.
const before = await sampleRtcTransport(page);
await page.waitForTimeout(5000);
const after = await sampleRtcTransport(page);
const interval = diffRtcTransport(before, after);
if (!interval.completeInterval) throw Error('RTC pair changed; repeat measurement');
console.log(interval);

await network.neutral(); // Restores active RTC traffic without removing rule.
await page.locator('#leave').click();
await network.dispose(); // Detach only after RTC connections have closed.
```

For ten participants, install an independent controller on **each page before its first join**. A profile's UDP sockets share the simulated network, so its four mesh links consume an aggregate participant budget. Five decimal Mbps is 625,000 bytes/second in the CDP command, rather than five MiB/second or a separate five Mbps allowance for every edge. A traffic cap is a ceiling: low-rate media need not reach it. Prove the cap with sufficient offered load in a separate small control, then evaluate origin coverage, audio completion, video rendering, bounded queues, topology repair and reconnect under the intended profile. [P2P implementation](https://raw.githubusercontent.com/chromium/chromium/main/services/network/throttling/throttling_p2p_network_interceptor.cc).

## What to record

`sampleRtcTransport()` reads the selected candidate pair from each PC's transport report and retains only counters, opaque pair identity, candidate types, protocol and states. It excludes SDP and candidate addresses. `diffRtcTransport()` rejects changed pairs, replaced connections, missing/decreasing counters, TCP paths and invalid intervals. Its aggregate covers stable measured links only; require `completeInterval` for a participant-wide comparison. Preserve the raw snapshots along with the profile revision. Counter deltas describe reported candidate-pair bytes. The specification excludes headers, padding and ICE checks; these are not total wire-byte or Wi-Fi airtime measurements. [Candidate-pair byte definitions](https://www.w3.org/TR/webrtc-stats/#dom-rtcicecandidatepairstats-bytessent).

Measure echo latency as well as ICE RTT: ICE probe RTT updates intermittently, and data-channel queue delay can be much larger. Reset or recreate RTC connections between independent severe-loss scenarios. SCTP congestion recovery and queued messages otherwise contaminate later phases. Keep a neutral control with the interceptor installed from the beginning; creating a connection without a rule and adding one later is not a valid comparison.

Latency applies on sending and receiving. Applying 20 ms to both endpoints yields approximately 80 ms of added round-trip delay, since a round trip crosses four shaped directions. Configured packet loss also applies to both send and receive; 0.5% on both endpoints is approximately 1% one-way packet loss before transport adaptation. Queue length zero means unlimited; the inspected implementation applies the configured queue length to sending. Reordering is an allow flag, not a jitter magnitude. The fixed-delay experiment below did not establish actual packet reordering or random jitter. [P2P impairment configuration](https://raw.githubusercontent.com/chromium/chromium/main/services/network/throttling/throttling_p2p_network_interceptor.cc).

## Verified small-pair experiment

On 2026-10-20, two isolated sandboxed Google Chrome 155.0.8059.85 processes exchanged 1,024-byte messages over an unordered RTCDataChannel with `maxRetransmits: 0`. All selected paths were UDP. No product source or live room changed.

| Condition | Measured result |
| --- | --- |
| Neutral | 204,800 application bytes/s; median echo RTT 0.5 ms |
| Legacy 32,768 bytes/s cap installed before RTC | Selected UDP pair received 32,756.7 bytes/s |
| ByRule global 32,768 bytes/s cap installed before RTC | Selected UDP pair received 32,624.8 bytes/s |
| Legacy 250 ms latency | Echo RTT 501.6 ms; ICE RTT 503 ms |
| ByRule global 250 ms latency | ICE RTT 516 ms |
| ByRule 50% packet loss | Delivery fell sharply; SCTP also reduced sending |
| ByRule 100% packet loss | Transport delivery stopped |
| HTTP-only URL rule with the same cap | RTC returned to approximately 205,000 application bytes/s |
| The same commands installed only after connection | No measurable impairment, including 100% configured loss |

Evidence: [post-connection negative control](../test-results/cdp-rtc-shaping-proof.json), [preconfigured positive control](../test-results/cdp-rtc-shaping-preconfigured-proof.json). Queue and reordering fields were accepted, but their independent effects were not established after the complete-loss stage.

This verifies browser-level UDP shaping on one physical Mac. It does not model shared Wi-Fi RF collisions, interference, separate hardware, or operating-system diversity, and does not replace two-physical-computer acceptance.
