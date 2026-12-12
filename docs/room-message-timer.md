# Room message timer, version 1

This is an opt-in protocol for text conversations under development. Existing
rooms keep their current behaviour. The timer is unavailable in the app until
clients can establish complete policy history and enforce the storage rules
in [G32](product-goals.md#g32--let-a-room-choose-disappearing-messages).

## Owner decision

Send the four fields below inside the encrypted control channel. Any member
can forward an unchanged decision. Only the room authority pinned by the
invitation can sign it.

| Field | Value |
| --- | --- |
| op | `message-timer` |
| version | Effective Unix second, positive, at most one change per second |
| seconds | 0 for Off, 300, 3600, 86400, 604800 or 2592000 |
| sig | 128 lowercase hex characters, BIP340 signature |

Sign the SHA-256 digest of the UTF-8 string
`kithmoot/v1/message-timer:<room-id>:<version>:<seconds>`. Use the lowercase
64-character hex room ID and unpadded decimal integers. See the
[shared vectors](../vectors/room-message-timer-v1.json). The final two
settings deliberately conflict.

Restore signed decisions in increasing version order before reading history.
Use one state per room for ordinary chat and user channels. Start with an
explicit signed decision, even for Off. An older decision cannot roll the
current one back. Recheck future decisions once the clock catches up.
Conflicting decisions for the same effective second suspend sending until a
newer decision resolves the conflict. Missing history, an unavailable
authority or a clock behind the latest decision cannot establish Off.
Rebuild the state from the complete sorted records after a gap or an
out-of-order update. The current SDK cannot prove that a relay supplied all
decisions. It needs an authoritative synchronisation mechanism before use.

## Sending and reading

A timed message carries `disappearsAt` inside the encrypted, authenticated
body and exactly one matching signed NIP-40 expiration tag. Its creation
second equals its send time. Choose the earliest of the active duration
added to send time, the room end and any referenced message deadline.
Off applies to new sends. A reply, reaction, edit or retraction cannot
extend its original's lifetime. Refuse unknown targets in a timed log.
A retry reuses the same event and deadline. A changed policy cancels a
queued send so the person can review it before preparing it again.

Readers without synchronised timer state refuse timed bodies, including
before expiry. The SDK rejects expired timed messages, inconsistent deadlines and
unmarked messages sent during a known timed interval. It keeps timed
messages out of the chat archive and migration approval path. Files, voice
notes, polls, logos, invitations and artwork are unavailable in this format.
The timer never expires room governance or board operations.

Existing conference chat already carries a signed expiry. The web archive
[removes expired chat from local history](protocol.md) when it learns the
deadline. This also covers migration snapshots. Opt-in timed messages above
still bypass that archive entirely.

The signed deadline is visible to relays. A relay or a person can keep
copies. There is no evidence of deletion from remote services, independent
clients, backups, notifications or agent logs. This work provides no dial
credit and makes no guarantee about those copies.
