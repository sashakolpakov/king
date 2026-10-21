# KingRT media security

`session.js` and `core.js` restore the original KingRT X25519/HKDF, AES-GCM and
KPMF protection. `provenance.json` identifies their upstream TypeScript sources
and records the local optional binary-result patch. The default protection result
retains its original fields; gossip requests the same KPMF envelope without unused
base64 output. The bitstream and cryptographic operations are unchanged.

`gossip.js` owns transport queues, lifecycle and bounded signal deduplication.
Accepted hello records are separate from sender-key retransmissions and pinned
to their surviving wrapping key. Sender-key identities are cached only after the
original authentication/import succeeds, and only while that exact receiver key
and wrapping context remain installed in an active peer. Both caches retain at most two records per admitted sender
and clear on roster changes or close. A missing context is authenticated again.

An independent epoch floor records authenticated sender keys, including pending
keys imported inside original hello handling. It survives mutable core peer
replacement and roster changes for retained members; only departure or close
removes it. A hello alone cannot raise it. Rejected hellos preserve the previous
verified context unless a newly authenticated key advanced the floor. Original
frame replay counters are untouched.

A pinned duplicate hello may request a lost key. The adapter responds with its
current wrapped sender key at most once per second per peer, without another
hello or X25519/HKDF exchange. Duplicate keys never produce replies. This permits
recovery when an unreliable gossip hop lost the first key after one endpoint
already became ready.

Roster changes block readiness and protection synchronously until the queued
local roster/key-rotation operation finishes. The original core then requires
fresh active peer contexts. This closes its asynchronous key-generation window,
when retained peer flags can still describe the previous participant set.

The current PHP head assigns a unique guest ID for each admission and rejects
duplicate active use of one session. These adapter rules target that single-device
guest identity; they do not claim the original account application's multi-device
behavior.
