# Legal cover: index

ForgeSworn publishes KithMoot's software. It ran a public call relay
(TURN) with an anonymous credential issuer, used by the apps by default,
from 1 November 2026 until 23:40 UTC on 8 November 2026, when it closed at
the owner's request together with ForgeSworn's public STUN. It runs no
call relay for KithMoot users now: a call needs a direct path or a relay
that a device, member, room or node provides. relay.trotters.cc, the Nostr
relay ForgeSworn runs for the project's own work, closed again at 00:33 UTC on 2 November 2026
after the recorded open window of 1-2 November 2026: reads and ordinary
writes need a sign-in with a key on its list, and from anyone else it
accepts only sealed messages and signer requests addressed to those keys,
as recorded in the operator's relay position note. The web app's suggested
relays are third-party only (relay.primal.net, relay.ditto.pub,
nostr.data.haus, which replaced offchain.pub on 26 December 2026); the in-development Android client leads with
relay.trotters.cc, a divergence the owner blessed on 2 November 2026
(docs/decisions.md, decision (a), bounded by three conditions). Its file
store, meeting codes and message-drop service stay closed. A separate
authenticated private call relay is recorded below.

- [`call-transport-position.md`](call-transport-position.md) opens with
  the 8 November 2026 closure of the public call relay, which supersedes
  every older statement that it is open. Then come the 3 November private
  node candidate and the 2 November 2026 correction removing Google from
  the automatic web STUN fallback, written while public TURN was still
  open. The next section of that date records the relay closing again, the
  default-relay divergence settled as decision (a), and the position this leaves. Its
  1 November 2026 section records the reopening as written on that date;
  where they disagree, the newer section governs. It then distinguishes
  the current private deployment, the public software and the planned choice
  of independent providers or self-hosting. It records the service and
  infrastructure distinction, the open operator-capacity input, and what is
  not yet implemented. Its section on the built-in call relay (30 October,
  updated 31 October 2026) covers the owner's decision to release it to
  everyone, off by default: what is built and what still gates it, who
  operates it, what the person running it and their guests see and reveal,
  the Hide my IP rule, the approved Turn on notice checked against the code,
  and where the law note leaves the home relay unsettled. Its 15 December
  2026 section, at the end of that part, corrects "Nobody else" can use the
  relay: devices that had access keep it after sharing is turned off until
  the node confirms, and on an old `spry:` node longer. It records the
  records and retries in kithmoot#1326 and kithmoot-android#602, the
  spry-turn#93 node change, the old-node seal-out, a reading of the "rooms
  the person neither made nor chose" trigger and the owner's decisions. Its
  19 December 2026 section records the move of desktop 0.1.283 and Android
  0.6.259 to spry-turn 0.5.3.

- [`closure-record.md`](closure-record.md) is the current record: what
  ForgeSworn ran for KithMoot users from 24 August 2026, what closed on 21
  and 22 October 2026, the deletion of the stored files and their archive
  copies on 22 and 23 October, the historical assessment timetable, and
  what would bring KithMoot back into scope. Section 7 records the
  reopening on 1 November 2026, which is such a change; section 8 records
  the relay closing again on 2 November 2026 and the default-relay
  decision of that date. Section 9 records the web STUN fallback correction,
  and section 10 the public STUN and TURN switch-off on 8 November 2026.

It is a draft for the owner to check. It is not legal advice, and no lawyer
has read it. The law is in jurisdiction-kit's `law/gb/online-services.md`.

- [`kithmoot-node-release-gate.md`](kithmoot-node-release-gate.md) records the
  node's position as of 11 December 2026, after the public call relay
  closed, then access metadata, key custody, deletion limits,
  independent-operator questions and remaining publication/UI gates, with
  the 3 November private node candidate kept as a dated record. A second
  pass the same day records the public `rc.1` to `rc.3` prereleases and the
  project's own closed test node.
  A third pass, 15 December 2026, records `rc.4` (tiered nonce caps, full
  archive notices, Wok `v0.8.4`); it changes no position.

## A Lightning address on an agent (7 November 2026)

The software lets whoever runs an agent declare a Lightning address on the
agent's roster entry, beside its name. The web app shows that address in
full and, on request, copies it or opens the viewer's own wallet with it.
ForgeSworn carries no payment, issues no invoice, holds no address and
receives nothing: a zap goes from the viewer's wallet to the address the
operator declared, and nothing ForgeSworn runs is on that path. Whoever
declares an address stands in their own position under the trading rules
(law note section 8), as the 28 September review already places the people
who run agents. The law note does not cover carrying payments between users
(its section 13); nothing here carries one. The address is self-declared and
verified by nobody, like the name beside it, and the app says so where it
shows it.

## Archive

[`archive/`](archive/) holds the documents written while ForgeSworn ran
default infrastructure for KithMoot. They described the service while it
ran and were never adopted.

- [`online-safety-risk-assessment-draft.md`](archive/online-safety-risk-assessment-draft.md):
  the illegal content risk assessment.
- [`childrens-access-assessment-draft.md`](archive/childrens-access-assessment-draft.md):
  the children's access assessment.
- [`terms-draft.md`](archive/terms-draft.md): terms of use.
- [`privacy-notice-draft.md`](archive/privacy-notice-draft.md): privacy notice.
- [`report-handling.md`](archive/report-handling.md): the operator runbook
  for acting on a report about the surfaces ForgeSworn ran.
