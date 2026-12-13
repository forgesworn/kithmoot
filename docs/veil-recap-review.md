# Written recap pilot review

**13 December 2026 · KithMoot web and hosted node · disabled by default**

The pilot can demonstrate that three distinct enrolled keys asked the
keeper for a human-written recap. **The operator can read even one
request.** A group that needs to hide a request from the operator should
use a different channel. The keeper may also operate the node.

The [integrated pilot](https://github.com/forgesworn/kithmoot/pull/1255)
and [retention fix](https://github.com/forgesworn/kithmoot/pull/1256)
have had engineering and AI-assisted review. Independent human review,
inspection of the intended installation and a volunteer comparison
remain open. Keep rehearsals synthetic.

## Before opening the panel

Room details warns that opening the panel contacts the operator. Even
without a contribution, checking the service and polling for updates
can reveal a connection address and timing. Background checks continue
when a request is minimised. Opening the panel alone does not count as
asking for a recap.

Each member should generate and keep their own enrolment key. Someone
in the call with a copy can use that key. A saved proof includes a key
image for each counted contribution. Anyone with the corresponding
private key can check whether that key was counted. Three distinct keys
cannot establish that three different people asked.

## Integrated rehearsal

The local rehearsal at `860a0e4a` used the same source tree as the
retention merge `862d2170`. It passed 10,007 unit tests with eight skips.
The 113 focused tests passed again on the merge. Eight synthetic Chromium
clients completed two rounds, including a returning guest. A separate
operator run held a reader past the last stop deadline and restarted
with the pilot off. Once the reader left, none of the six tested digests
appeared in the active SQLite files. Earlier copies remained readable.
These results predate the revised panel wording. Repeat the checks on
the exact build under review.

## Reviewing the opt-in build

Use the [two build commands and rehearsal](./kithmoot-node-operations.md#request-a-written-recap-web-pilot).
Keep the report local. Record the Git revision, release note IDs, test
versions and a pass, fail or untested decision for each check. Use
counts and observations. Omit addresses, keys, tickets, request bodies,
screen recordings and database copies.

| Check | What the reviewer should observe |
| --- | --- |
| Ordinary web and Desktop | No menu entry, panel, banner or pilot notes. A node advertising support cannot turn them on. An ordinary guest join stores no circle fingerprint for recap use. |
| Disabled node | Both HTTPS front and local desk refuse all three routes including OPTIONS. Calls, admission and polls remain available. A fresh database has no recap tables. Check omitted, false and wrongly typed settings. |
| Pilot web with an older or disabled node | Open Room details during a qualifying call. The panel should report unavailability on a missing opt-in. Check that the browser sends only a credential-free info request in this step. Change the advertised service key and repeat. No ticket, proposal or file should go out. |
| Enabled pair | Check one request, then two, then three. Compare what the operator, keeper, a returning guest and a ticket holder can see. Check the connection warning before opening the panel and the key warning before choosing a file. Check for any logging of headers, paths, bodies or connection addresses. |
| Opt-out with a request open | Stop after one offer. Restart with the pilot disabled. Confirm zero rounds and offers, denial at both listeners, and no replay on immediate re-enable. Repeat with an active reader. Verify checkpoint retry even while disabled. |
| Recovery | Restart the installed front and desk through the actual operator procedure. Confirm both read the intended setting. Check browser caches, stale tabs, diagnostics, storage, external proxy configuration, backups and retention. |

The build switch is read in [Vite](../app/vite.config.ts). The node
[configuration](../src/node/kithmoot-node/runtime.ts) selects the
[ledger](../src/node/kithmoot-node/ledger.ts) and
[desk routes](../src/node/kithmoot-node/http.ts). The
[operator](../src/node/kithmoot-node/operator.ts) prepares the
[front](../src/node/kithmoot-node/front.ts) separately. An enabled
node advertises that fact publicly. The browser checks the pinned
service before sending a ticket, proposal or contribution. This check
cannot exclude an operator changing the setting between requests.

During an opt-out rehearsal, inspect only aggregate counts. After a
previously enabled desk restarts, `recap_rounds` and `recap_offers`
should be empty. The `meta` entry named `recap-checkpoint` should
disappear once the blocking reader leaves and cleanup runs again.
Stop digests in `recap_stopped` last until expiry. Check again after
the last deadline with the pilot still off. Expect zero stop digests
and a cleared checkpoint marker once readers release their snapshots.
Check copies and journals separately. Do not include raw rows in the report.

Check the device clocks against the node. A proposal dated in the
future is refused, and a slow guest clock can delay proof verification.
If a close reports pending cleanup, the round may already have closed.
Check both the live state and the journal. A stop arriving before its
open can be refused at the shared storage limit. Treat a failed stop
as unresolved and check again after the lease and proposal expire.

## What changed during review

| Finding | Change | How to check |
| --- | --- | --- |
| A returning guest could see a verified result using only the keeper's choice of roster. | The browser now requires a matching original roster before confirming the result to that guest. | Reload before the call. At three, try a different valid roster, then the original. The check needs no key file or submission. Closing the panel or changing the proposal clears it. |
| The controls paraphrased the request and left the operator implicit. | The panel uses the exact signed text, names the node host and explains lone requests, roster visibility, keeper participation and the recording boundary. | Read the panel before selecting a key. Check the host against the room invitation. |
| The trial asked about two different agenda items under a room-wide statement. | Each meeting now uses one method. Poll turnout and three votes in favour are separate observations. | Follow the [trial guide](./veil-recap-trial.md) using fresh rooms and keys. |

The first two changes affect the browser. The signed bytes and node
routes are unchanged. The comparison is meaningful only if the guest
kept a trusted copy from enrolment.

## Who learns what

| Observer | Before three requests | At three or after |
| --- | --- | --- |
| Anyone holding the shared call ticket | The signed proposal, including all eight public keys, room, authority, service key and deadline. The view response body is identical at zero, one and two. | The frozen proof, including three signatures, key images and values. A holder can copy it. |
| Keeper using the ordinary panel | The same view. The keeper can contribute with a separate enrolled key and may know who received each key. | One prompt to decline or prepare a draft. The keeper decides what to tell the room. |
| Contributor | Their own request and, if delivered, a receipt with their key image. A request cannot be withdrawn. | A pending retry can be reconciled locally against the proof. A receipt alone cannot prove inclusion. |
| Node operator | The ticket on use, each offer as it arrives, the opened contribution, timing and connection information. Room admission records exist separately. | The operator chooses what to return and can withhold offers or retain copies. The proof cannot establish completeness. |

The proof does not name the three signing keys. People can still infer
support from timing, a shared network, repeated rosters or what others
volunteer. Possession of a ticket says nothing about present attendance.
One person might hold multiple keys. Issuing one dedicated key per person
and keeping the roster stable are organisational responsibilities.

## What each check establishes

1. **Proposal.** The browser derives a ticket with HMAC-SHA-256 over the
   purpose, call ID and epoch using the epoch secret. The keeper signs
   kind 20479 with a fresh nonce, room, ticket digest, service key, sorted
   roster, circle ID, target, expiry and fixed sentence. Readers rebuild
   the content and verify the authority, time and signature. The node
   compares the proposal with the enrolled roster. It matches a presented
   ticket against the keeper's signed digest and relies on the keeper's
   lease for call liveness.
   See [proposal and proof code](../src/veil-recap.ts).
2. **Membership.** The keeper uses the saved group. A newly admitted
   guest compares the circle ID held in memory. A returning guest
   supplies the original roster locally. The browser checks the room
   audience, room end and normalised keys. A successful comparison for
   submission also covers the result for that same proposal.
   See [roster reader](../app/src/node-veil-admission.ts) and
   [browser client](../app/src/recap-client.ts).
3. **Submission.** Management uses a keeper-signed
   [NIP-98 request](https://github.com/nostr-protocol/nips/blob/master/98.md)
   covering the POST body. View and offer use a shared ticket. The
   [client](../src/kithmoot-node.ts) omits credentials and referrer and
   refuses redirects. The [HTTP routes](../src/node/kithmoot-node/http.ts)
   reject cookies and authorisation on those two calls. A fresh sender
   key seals the contribution to the service key. Fold Kit uses the
   [NIP-44 v2 cipher](https://github.com/nostr-protocol/nips/blob/master/44.md)
   inside this application-specific HTTPS envelope. The service can
   decrypt stored envelopes. Treat connection metadata and retained
   ciphertext as sensitive.
4. **Count.** A v2 Veil event assertion binds the signature to kind
   30383 and the proposal ID. A key image identifies a repeat within
   this proposal. A fresh proposal changes the image. Each signer must
   supply the integer `rank = 1`. The node freezes the first three
   distinct accepted requests in one transaction. The browser checks
   the service signature, circle, exact subject, time, three signature
   tags and three distinct signers. The co-signed statements profile
   requires v2 and sum. The pilot rejects a separate `veil-scope`.
   See the [collector](../src/node/kithmoot-node/recaps.ts) and
   [protocol tests](../src/veil-recap.test.ts). The reviewed installation
   uses `nostr-veil` 0.69.1, `@forgesworn/ring-sig` 3.0.4 and
   `@forgesworn/fold-kit` 0.17.0. Recheck the profile when upgrading.
5. **Action.** When the keeper chooses **Write recap**, the
   [panel](../app/src/recap-panel.ts) closes the round before opening an
   unsent chat draft. The [composer](../app/src/main.ts) preserves
   existing work. A request grants no permission to record,
   transcribe, invoke an agent or send a message.

## Retention and interruption

The keeper checks every six seconds and renews every twenty, even with
the panel minimised. A lease lasts at most sixty seconds and never
extends the five-minute signed window. A sleeping browser can miss the
lease. The node expires the round and a replacement needs fresh support.

During a round, `recap_rounds` holds the signed proposal, binding,
lease, expiry and any proof. `recap_offers` stores sealed envelopes and
SHA-256 digests of key images. Stop, expiry, revocation, reset or room
closure deletes the round and its offers. A digest in `recap_stopped`
blocks delayed opens until the deadline, or for five minutes from an
early stop if the proposal has yet to arrive. Collection also runs at
startup. See the [ledger](../src/node/kithmoot-node/ledger.ts) and
[restart and cleanup tests](../src/node/kithmoot-node/recaps.test.ts).

SQLite [secure_delete](https://sqlite.org/pragma.html#pragma_secure_delete)
is enabled. A busy [WAL checkpoint](https://sqlite.org/pragma.html#pragma_wal_checkpoint)
leaves `recap-checkpoint` pending for retry. A missing round in the UI
alone cannot confirm that the journal was cleared. Let cleanup finish
before any downgrade. Separate `veil_rooms` and `veil_admissions` records,
local key files and drafts, messages, external logs, snapshots and
backups have their own lifetimes.

## Historical evidence for the original pilot

The candidate passed the TypeScript checks, library and web builds on
Node 24.13.0. The web build's `whats-new.json` matched the source release
notes. Vitest passed 9,894 tests with eight skips. All 42 tests in the
four [recap suites](./kithmoot-node-operations.md#request-a-written-recap-web-pilot)
passed. These include a byte-for-byte comparison of the view response
body at zero, one and two requests, duplicate signatures from one key
and a new key image for the same key on a fresh proposal.

Six selected Playwright 1.62.1 Chromium cases passed on loopback. They
cover admission, the eight-client recap including a reloaded guest, an
eight-key poll and three release-note checks. The browser rejects a
malformed roster. The client test also checks a well-formed roster
with one different key. The local Spry and Wok debug binaries were
identified by SHA-256 for comparison with future rehearsals.

| Binary | SHA-256 |
| --- | --- |
| `spry-node` | `01bd95ce053a8a11df4a5dd24ee8a1207fbf0dfe2736f82c87cb3fd0c34b069f` |
| `wok-roomd` | `835e2634b1b73c018210274b71be7e574e8c10cb498e4027a76e9673d000d6e8` |

Git's merge preview found no textual conflict between `810312c8` and
upstream `b7541caa`. The test results above apply to the pilot branch.
See the integrated rehearsal above for the later build.

## Before inviting people

- Have an independent reviewer trace one synthetic request from file
  selection to node receipt, then three through result verification.
  Check the exact dependencies, displayed statement, roster source and
  operator disclosure. Record unresolved questions and who will resolve
  them. Keep sample tickets, signatures and identities out of the report.
- Have the operator inspect the intended proxy, logging, diagnostics,
  browser storage, database, journal, snapshots and backup policy.
  Disable access and request logging. Rehearse an interrupted close,
  busy reader and restart. Confirm the retry marker clears, the old
  round cannot reopen and the group understands what remains.
- Check physical devices and the intended call setup separately. Pause
  if joining is unreliable, the direct option fails, anyone expects
  operator secrecy or the observed retention exceeds the disclosure.

## Repeating the integration checks

1. Pin one KithMoot revision for the node and web build. Check the call
   lifecycle, room navigation, drafts and combined pilot release ID.
2. Run `npm ci`, `npm run typecheck`, `npm test -- --maxWorkers=4` and
   `npm run build`. Run the [local rehearsal](./kithmoot-node-operations.md#request-a-written-recap-web-pilot)
   on that same revision. Require a passing eight-client case with the
   two binaries present. Its paced joins, synthetic cameras and enlarged
   relay budget leave simultaneous joins and ordinary installation
   capacity to the call reliability work.
3. Verify a node without the feature reports it unavailable. Rehearse
   paired web and node builds in staging with a saved guest, a changed
   call, a keeper disconnect and a preserved draft. Check the delivered
   release notes against the agreed build. For rollback, stop opening
   requests, close or expire active rounds and finish journal cleanup
   before reverting the node.
4. Record the actual candidate revision, binary versions and outcomes.
   Keep deployment, independent review and the
   [volunteer comparison](./veil-recap-trial.md) separate. Decide whether
   to pursue [another use](./collective-requests.md) only after that comparison.
