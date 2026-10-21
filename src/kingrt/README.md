# Original KingRT gossip and IIBIN runtime

The TypeScript in `source/` and `iibin.js` is restored from
`sashakolpakov/king` revision `1c438d82`:

- `demo/video-chat/frontend-vue/src/lib/gossipmesh/{gossipController,routing,featureFlags,wireContract,iibinCodec}.ts`
- `packages/iibin/dist/index.js`

`gossip.js` is compiled from those original files. The build redirects the
original monorepo IIBIN import to the restored implementation and selects the
existing active gossip mode without requiring Vite. It does not include the old
SFU rollout gate or server data transport.

```sh
bun scripts/build-kingrt-protocol.mjs
```

`runtime.js` bounds the controller's otherwise unbounded diagnostic history.
`src/packet.js` checks generic IIBIN input lengths/types/depth before the original
decoder, and adds bounded binary fragmentation to the original gossip envelope.
It reuses UTF-8 validation state and the last identical neighbor serialization;
all fields and payload bytes are compared and every caller receives an owned
buffer. Cache misses still execute the original IIBIN codec. Wire bytes do not
change. Diagnostic history is pruned in batches to avoid per-event array shifts.
The original controller still performs live TTL forwarding, duplicate handling,
peer membership and application of PHP topology hints.

The transport remains `king:gossipmesh:data`, with original IIBIN magic/version,
VIDEO_MESSAGE and `king-video-chat-gossipmesh-iibin-media-envelope` metadata.
Historical wire labels such as `sfu/frame` and `wlvc_sfu` remain protocol names;
there is no running SFU. The PHP head rejects these media frames and the original
security key messages. They travel directly over the supervised peer overlay.
