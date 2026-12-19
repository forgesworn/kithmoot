# Browser MLS room operations (P3-03c)

`BrowserMlsRoomOperations` connects the coordinated typed vault to real WASM
creation, join and Update, and stores room metadata and accepted chat history in the
witnessed persona transaction. It has no app, UI or network caller. Production
MLS remains disabled; this slice does not close P3-03c or P3-06.

## Signing and ownership

Creation reads the current public device credential, prepares a one-shot engine
operation, obtains scoped typed signing consent outside the writer lock, then
completes under a fresh witnessed transaction. Device, credential, approval,
account and expiry are checked again before completion and effect release.

Update needs two transactions because the engine keeps its pending private key
in memory. Phase one opens the exact witnessed predecessor and prepares without
changing its generation. Only after that transaction fully closes may consent
begin. Phase two checks the predecessor's generation and SHA-256 snapshot digest,
then rereads the latest room metadata and device/approval under the writer lock.
A concurrent send or Update prevents stale completion; a room-only rename is
preserved. The handle stays private to the operation and is never cached for reuse.

Both pending operations expire within the engine's 600-second RPC lifetime.
Invalidation wakes unresolved consent and disposes the owned handle; late signer
answers cannot complete it. Cancellation callbacks always wake, even if freeing
throws, so one failure cannot strand another operation. Cleanup failures surface
through the awaited operation and withhold results. Platform ownership ends only
after engine cleanup, with current credential and binding expiry checked again.

## Durable room data

Room index and records are encrypted vault records covered by the same witness
advance as their engine snapshots. Each record binds session generation, device,
credential id, rendezvous key, box identity and installation. Missing, malformed
or mismatched metadata fences access. Creation stores name/binding alongside the
first snapshot. Reads currently require fresh witness confirmation.

For a new message the private group composer passes `NEW_MLS_SEND`. Inside the
room transaction the operation id combines the current snapshot generation
with a fresh 32-byte nonce. A successful send advances the generation. The
history id stores `sent:<generation>:<nonce>` locally. The wire format stays
the same. Callers can also supply that operation string without the `sent:`
prefix. Only a new user action may allocate another operation.

After a lost reply, reopen the room and reconcile with the witness. An exact
retry supplies the original operation string. If the body or its receipt
remains, the result is a local duplicate without advancing the ratchet.
Changed bytes are refused. Once the receipt rolls out, a retry at a different
generation is refused as `stale-send` before calling the engine. This result
does not say whether the earlier send succeeded. Never automatically retry
it as a fresh send.

The composer keeps a refused draft editable. If completion is lost after
the operation ID was allocated, the draft remains read-only until that
exact ID appears in the witnessed history or the user chooses Edit draft.
Check again requests a delivery round. It never issues a new send.
A change of account or switch-off clears drafts and outstanding IDs.

Accepted receive plaintext is stored before the snapshot
can be acknowledged or any fetch acknowledgement released. Received history ids
use the envelope digest; engine duplicate handling prevents repeated history.
An interrupted promotion or lost witness reply is reconciled on reopen, retaining
both history and durable outbox. Callers recover that state instead of replaying
provisional effects.

The room keeps up to 512 message bodies or 1 MiB, whichever fills first.
Oldest bodies leave first. The last 512 evicted generation-bound sends
retain separate receipts. An oversized outbound entry retains its receipt
without displacing smaller messages. The delivery driver tracks the operation
returned by the witnessed edit. The room keeps the record prefixes for each
retained send and drops them when the corresponding body leaves the window,
including during a receive. The separate retry receipt survives that eviction.

Legacy operations use an unscoped 32-byte id. Every legacy receipt remains
necessary. Above 4,096 entries the next save packs these pairs as canonical
base64 strings inside the same sealed record. These large records also use
base64 for message bodies to leave space for the delivery prefixes of 63
peers. Earlier packed rooms with hex bodies remain readable. A record
containing both history encodings is invalid. New clients still recognise
exact and changed legacy retries. A caller still issuing fresh legacy ids
can eventually fill storage. Before any room write, IndexedDB version 4
closes version 1, 2 and 3 connections and prevents them reopening newer records.
The database name, keys, markers and stored bytes survive the upgrade.
Recovery needs a version 4 reader that understands all earlier room formats.
Check upgrades on the packaged clients before release.

The existing limits remain 60 rooms per installation, 8 MiB per sealed
field and 64 MiB per persona, including staged state. A full store can
still refuse a transaction. The host permits 1,024 lifetime session ids.
Buffers owned by these operations are wiped when withheld or consumed. History
encoding uses JSON/hex strings; JavaScript cannot explicitly erase strings or
promise physical erasure of runtime copies.

## Acceptance and remaining work

The fixture uses shipped Rust WASM, IndexedDB, WebCrypto and an independent
witness signer. It covers typed create/Update, competing mutations, rename,
revocation/replacement/withdrawal, pending expiry/invalidation, cleanup failure,
short binding expiry, interrupted stage/promotion, lost accepted witness replies,
send retries, received plaintext recovery, deduplication and storage bounds.
A fixture-only guest creates real Add/Welcome/Update and encrypted message input;
that guest is not a separately persisted or independently accepted client.

`process()` expects its driver to authenticate box replies, mailbox and
receipt framing, and capabilities. It checks the room's box identity, passes
installation changes to the engine, and persists engine results. It does not
establish transport authenticity itself. Creation similarly requires a box and
installation supplied from authenticated capabilities.

The [strict box client prerequisite](browser-mls-box-client.md) now supplies
authenticated request construction and bounded reply parsing.
The [typed join follow-up](browser-mls-join.md) adds provisioned-child custody,
pending metadata, Welcome persistence and operation-id recovery.
The [message driver](browser-mls-message-driver.md) adds guarded transport steps,
clock/expiry, Gap fetching, outbox ordering and lost-reply reconciliation.
Still required: membership operations; encrypted drafts and explicit offline
history policy; UI/account wiring; real-Bothy, Android/browser and physical-device
acceptance; and production enablement review. No automated fixture here is a
live-room or physical acceptance claim.
