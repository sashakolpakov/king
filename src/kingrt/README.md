# Original KingRT gossip and IIBIN runtime

The routing TypeScript in `source/` is restored from
`sashakolpakov/king` revision `1c438d82`:

- `demo/video-chat/frontend-vue/src/lib/gossipmesh/{gossipController,routing,featureFlags,wireContract,iibinCodec}.ts`

`gossip.js` is compiled from those files with the codec bridge importing
`iibin-wasm.js`. The build keeps one shared native module and selects the
existing active gossip mode without requiring Vite. It does not include the old
SFU rollout gate or server data transport.

```sh
bun scripts/build-kingrt-protocol.mjs
```

`iibin-wasm.js` bridges browser objects to the portable C codec in
[`codecs/iibin/`](../../codecs/iibin/README.md). Binary encoding, bounded decoding,
UTF-8/key validation and cached-payload comparison run in WASM. Both outer gossip
packets and authenticated inner frames use it. There is no JavaScript codec
fallback. Compatibility tests use frozen wire vectors in
`test/fixtures/iibin-v1-vectors.json`; the old JavaScript codec has been removed.

`runtime.js` bounds the controller's otherwise unbounded diagnostic history.
`src/packet.js` adds bounded binary fragmentation to the original gossip envelope.
It retains the last identical neighbor serialization; all fields and payload
bytes are compared and every caller receives an owned buffer. Wire bytes do not
change. Diagnostic history is pruned in batches to avoid per-event array shifts.
The original controller still performs live TTL forwarding, duplicate handling,
peer membership and application of PHP topology hints.

The transport remains `king:gossipmesh:data`, with original IIBIN magic/version,
VIDEO_MESSAGE and `king-video-chat-gossipmesh-iibin-media-envelope` metadata.
Historical wire labels such as `sfu/frame` and `wlvc_sfu` remain protocol names;
there is no running SFU. The PHP head rejects these media frames and the original
security key messages. They travel directly over the supervised peer overlay.
