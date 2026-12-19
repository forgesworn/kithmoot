# Hosted KithMoot node: release gap check

Draft, updated 11 December 2026 against KithMoot `main` at
`774985a3`; first written 3 November 2026. Not legal advice; not reviewed by
a lawyer. Evidence is the repository's code and configuration at that
commit, with `path:line` where a line decides the point. Repository state is
not proof of a live deployment, an installed update or a published release.
Live services were not re-probed for this update. *Second pass, 11 December
2026:* adds the owner's release facts and test-node facts, and reads Wok's
`wok-roomd` at tag `v0.8.3` (`0a8f41ae`), the version bundled in node `rc.3`.
*Third pass, 15 December 2026:* node `rc.4`, built from release commit
`16567321`, is `rc.3` with tiered one-use nonce caps (#1312), the full
notice set in node archives (#1219) and Wok `wok-roomd` `v0.8.4`
(`021f3012`), whose source diff from `v0.8.3` was read for logging and data
handling. Apart from the version string, the node server files cited below
are the same at `774985a3` and at the `rc.3` commit `4415d538`; among them
`rc.4` changes only `ledger.ts` and `http.ts`.

The law remains in jurisdiction-kit's
[GB online-services note](https://github.com/forgesworn/jurisdiction-kit/blob/main/law/gb/online-services.md),
verified 28 September 2026, review due 28 March 2027, with the dated partial
updates of 23 and 25 October and 11 December 2026 in its change log (2.10 to
2.13 and 3.1 to 3.2 among them). Its marks are carried here: `[P]` primary text read, `[S]` secondary,
`[U]` unchecked or unresolved application. The watch list was read; this
check adds no new determination about the law and does not update that
shared note.

## Current position, 15 December 2026

**ForgeSworn's public call relay is closed.** ForgeSworn ran a public
STUN/TURN service and anonymous credential issuer, used by the apps by
default, until 23:40 UTC on 8 November 2026, when it was switched off at the
owner's request. The readbacks are in
[closure-record section 10](closure-record.md#10-8-november-2026-public-stunturn-switched-off)
and [`public-turn-closure-20261108.json`](../evidence/public-turn-closure-20261108.json).
The web host configuration sends `/turn` to the static server, which answers
404 (`deploy/Caddyfile.kithmoot:114-115`). The web client still asks its own
origin for `/turn` by default (`app/src/main.ts:1316`) and, on a 404, an
error or no answer within four seconds, uses plain STUN at
`stun.cloudflare.com:3478` on an https origin
(`app/src/ice-resolve.ts:11,109-117`, `src/ice-defaults.ts:55,140-143`); a
device's own call relay and a room's own ICE servers come first. The comment
at `app/src/main.ts:1309-1315` was corrected on 11 December to say so. The
older comment at 1299-1301 ("There is no default") still disagrees with the
`'/turn'` default on 1316; it is code commentary, not a legal claim, and was
left as it is. Closing the service does not settle any duty from its earlier
operation, and no deadline reset or exemption is claimed for that period
(closure record, section 10).

**What ForgeSworn is in, today, for this subject:**

- **Publisher of the node software** (note 6, 6.1, 2.2). Note 6.1 says
  somebody who installs and runs it is the provider of their own deployment
  and the duties in sections 2 to 5 are theirs; whether a given self-hoster
  provides a regulated service is left open in 2.2 `[U]`. Publishing
  general-purpose software does not by itself make the publisher a party to
  an offence somebody else commits with it: the Serious Crime Act 2007
  sections 44, 45 and 50 are primary text `[P]`; their application here is
  `[U]`. No client code names a
  default node host: section 1 of the 11 December inventory lists no node
  host, and a node is reached only through a pairing or a signed room record
  (`src/kithmoot-node.ts:190`).
- **The node software is published.** Checked with `gh`:
  `node-v0.1.0-rc.1` to `rc.3` (11 December) and `rc.4` (published
  15 December) are public GitHub prereleases, not drafts, on the public
  forgesworn/kithmoot repository, none marked latest. Each of `rc.3` and
  `rc.4` carries linux arm64 and x64 archives, a signed
  `kithmoot-node-release.json` with its `.sig`, and `verify-node-release.mjs`.
  `rc.2`'s archives were removed and it is marked withdrawn in favour of
  `rc.3`. On 15 December `rc.4`'s published assets were downloaded and
  verified against its signature and source commit. Tags `rc.1` and `rc.2`
  (9 December) are ancestors of `main`; `rc.3` and `rc.4` are on release
  commits that are not, and on `main` `NODE_VERSION` is still `0.1.0-rc.2`
  (`src/node/kithmoot-node/version.ts:2`).
  So the software is available to anyone, with no restriction on passing it
  on beyond the licence. Note 6: article 18(2) of the Export Control Order
  2008 releases software "in the public domain", and article 2 defines that
  as "available without restriction upon further dissemination (no account
  being taken of restrictions arising solely from copyright)" `[P]`. The
  dual-use General Software Note's equivalent release is `[U]`, read by a law
  firm as generally exempting open source `[S]`. That these prereleases meet
  the definition is this record's reading `[U]`; end-use controls `[P]` and
  sanctions `[U]` still apply.
- **The builder's label.** Since #1219 the builder's notice opens
  "KithMoot Node release candidate, published for testing."
  (`deploy/node/build-release.mjs:63`). The published `rc.3` and `rc.4`
  archives carry `public-release` and were assembled outside the builder,
  which then stamped `private-candidate`. On 15 December the owner chose to
  bring the builder into line: it now stamps `public-release` when all three
  bundled programs are public, as the installer requires of that label, and
  `private-candidate` otherwise (`build-release.mjs:100`; `release.ts:57`).
  It also copies each program's provenance record (`build-release.mjs:49-53`)
  and can pack the archive. Run on `rc.4`'s source and inputs, it reproduces
  `rc.4`'s `release.json` and decompressed archives byte for byte on both
  architectures. The installer accepts either label and compares none across
  updates (`release.ts:53,57`; `operator.ts:195-197`). A machine label
  restricts nobody, so it does not alter the public-domain reading in note 6
  `[U]`. The privacy and terms pages
  said signed candidates "are available to operators for controlled
  trials". On 11 December the owner chose to reword both
  (`site/privacy/index.html:49`, `site/terms/index.html:53`): the
  candidates "are published for testing; they are not yet a stable
  release", which matches public prereleases with no restriction on
  passing them on.
- **Closed operator of the project's own test node.** The private node
  backend on an Archy upgraded on 8 November 2026, whose node TURN listener
  then still answered STUN (`docs/evidence/node-backend-archy-20261108.json`,
  scope "Private Archy backend upgrade"; closure record section 10, Archy
  row), is, on the owner's word, the project's own test node: an Archipelago
  host ForgeSworn runs for its own testing, used by the people who work on
  KithMoot. That puts ForgeSworn in a second position for this subject,
  closed operator, for that deployment only. Under note 2.10 it sits in the
  row for "the closed group that works on a business or project". The
  internal business exemption, Schedule 1 paragraph 7, needs all three of: an
  internal resource or tool for a business; the person carrying on the
  business is the provider; available only to a closed group (the provider,
  its officers, people who work for it including volunteers, and others
  authorised for its work). That text is `[P]`; that an unpaid open-source
  project is a "concern" is the note's reading `[U]`; the provider's own
  people are not users when acting for it, section 227(3) `[P]`. Whether the
  exemption holds for this node is not decided here `[U]`. "Closed means
  closed" `[U]`: a node shows a Veil poll's question, closing time, phase and
  counts to anybody with the poll identifier, without sign-in
  (`src/node/kithmoot-node/polls.ts:55-67`, `http.ts:85-92`). A poll shared,
  or an invitation given, outside the people who work on the project is for
  the owner to weigh against the closed-group condition `[U]`. Its ask door
  lets any key that knows a room's id and the relay's address store sealed
  kind 1059 asks addressed only to that room's inviter, for at most ten
  minutes (Wok `crates/wok-roomd/README.md` "What somebody who has not been
  admitted can do", `crates/wok-roomd/src/relay.rs:585-610`, both at
  `v0.8.4`, the relay in node `rc.4`; at `v0.8.3`, `relay.rs:492-516`). From
  `v0.8.4` up to three quarters of the relay's connections, 96 by default,
  may be at the ask door at once, where `v0.8.3` allowed 24; the 1,024-asker
  and ten-minute bounds are unchanged. That is the shape of note 2.12, an inbox strangers can write to:
  every row there is a reading `[U]`, and it turns on whose keys receive.
  Asks to inviters who are people acting for the project fit its first and
  third rows; an inviter outside the project makes it somebody else's inbox
  `[U]`. A room reaches a node only through the owner-only
  enrol request (`src/node/kithmoot-node/http.ts:121`), and each room's
  inviter is its own room authority key (`ledger.ts:149`). A read-only look
  at the test node's ledger on 11 December found it paired to one owner,
  with every active room enrolled that way, so the keys that receive asks
  are held by the owner's keeper app. Whether every device admitted to its
  rooms belongs to someone working on the project is for the owner
  `[INPUT: who the admitted devices belong to]`. For data protection,
  a node used for the project's work is not a purely household activity
  (3.9, text `[P]`, application `[U]`), so section 3 applies to what it
  logs `[U]`. The node was running on 11 December.
  Its address and host name are left out of this record.
- **Suggested browser origins.** The installer offers
  `https://kithmoot.app,https://kithmoot.forgesworn.dev` as the default
  answer for allowed KithMoot sites (`src/node/kithmoot-node/operator-cli.ts:76`).
  The node refuses a request whose `Origin` header is not on the operator's
  list and allows listed ones cross-origin (`http.ts:33-34,59-62`); Spry gets
  the same list (`runtime.ts:251`). Those are the two ForgeSworn web hosts.
  In `deploy/Caddyfile.kithmoot` (lines 109-373) they serve static files,
  410 answers for closed services and redirects, with no proxied route; the
  live hosts were not re-probed. So an operator who keeps the suggestion lets
  the app ForgeSworn serves as a static site talk to their node: ForgeSworn
  supplies the code the visitor's browser runs, and the browser then talks to
  the node directly, not through ForgeSworn's host. The operator can change
  the list. On this reading it does not change the split: ForgeSworn stays
  publisher with a static site (note 6.1; data protection for the site
  itself, 3.1 and 3.2) and does not become operator of anybody else's node
  `[U]`. It does make such a node depend on those hosts continuing to serve a
  compatible app. The web hosts' own logs were not checked.
- The closed project Nostr relay and the ordinary-room defaults are outside
  this gate. Their position is in closure-record sections 3 and 8 and in
  [call-transport-position.md](call-transport-position.md).

**Publishing and operating are separate roles.** Each operator, including
ForgeSworn if it operates a node, must assess the service and the admission
controls it actually runs (note 2.2 and 2.11, application `[U]`). Who uses
the node decides which part of note 2.10 is in play:

- the operator alone: outside the definition on one reading `[U]`;
- a deployment used only as a closed internal tool of the project, by the
  people who work on it and others they authorise for its work: assess the
  internal business exemption, Schedule 1 paragraph 7. Its three conditions
  are primary text `[P]`; that an unpaid open-source project is a "concern"
  is the note's reading `[U]`;
- family and friends by invitation: no exemption names it `[U]`;
- anybody who finds it: a service to the public `[P]`.

Invitation-only rooms, encryption, keeper-signed grants, Veil admission and
deletion do not themselves establish any of these. Note 2.10 says to keep a
closed deployment free of any public page that shows user content `[U]`: a
node shows a Veil poll's question, closing time, phase and counts, with no
sign-in, to anybody who presents the poll's identifier (below), which the
operator must weigh. Casting a ballot is not open in the same way: it needs
the voting ticket and a valid ballot proof for the roster. For data protection, a purely household activity is
outside the UK GDPR (3.9) `[P]` for the text, `[U]` for its application;
a node used for a project's work is not household activity `[U]`.

No blanket exemption, compliance finding, new assessment deadline or reset
of an existing deadline is claimed by this record.

## Inventory question 7

**Does anything the operator may run hold a key to content?** Yes: the
optional `keeper@.service`, if deployed, holds its room's key
(`deploy/keeper@.service:6-13`, `deploy/README.md:873`); no room-key
handling was found in the node itself, but the node stores Veil poll
questions, rosters and ballot choices in clear.

- **Node, searched.** A search of `src/node/kithmoot-node/*.ts`,
  `src/kithmoot-node.ts`, `bin/kithmoot-node.mjs` and `deploy/node/*.service`
  for room key, room secret, traffic secret, exporter, decrypt and plaintext
  handling found none. The comment at `src/node/kithmoot-node/front.ts:22`
  is not evidence. The Spry and `wok-roomd` binaries are not in this
  repository and were not inspected.
- **Owner keys stay on the owner's devices.** Closed-room keepers run in the
  owner's apps (`app/src/node-room-keepers.ts:9-25`). A room's owner key may
  travel to the same account's other devices inside the account's encrypted
  room bookmark (`app/src/room-owner-share.ts:3-9`); which relays carry that
  bookmark was not traced for this update. Moved rooms keep their identity,
  keys and history in the device's existing stores
  (`app/src/existing-node-room.ts:91-96`).
- **Polls hold content in clear.** The node keeps each poll's signed motion,
  whose text is the question (up to 280 characters), the member roster and
  each ballot's choice against a key image
  (`src/node/kithmoot-node/polls.ts:19-30`, `src/veil-room-poll.ts:12-14,54-58`).
  Poll records go one day after voting closes or when the room goes
  (`polls.ts:33-35`, `VEIL_POLL_RETENTION` 86400 s).
- **Agents.** A bot admitted to a node room by its keeper receives the room
  secret like any member (`src/agent-node-admission.ts:18-50`). A bot's
  "brain" can send content to a configured model endpoint or to Anthropic
  (`src/node/brains.ts:605,654`). That bot's operator holds a key to that
  room, and is answerable for it, separately from the node operator.

## Facts the release copy must cover

Each row re-checked against `main` at `774985a3` unless the last column
says otherwise. The node server files cited are unchanged at the `rc.3`
release commit. In `rc.4`, #1312 adds the tiered caps to `ledger.ts`, which
moves its later references down by up to eight lines; the facts do not
change.

| Data or action | Implemented boundary and evidence | Since 3 November |
| --- | --- | --- |
| Admission | A v6 link permits an addressed ask. Enrolment is owner-only (`src/node/kithmoot-node/http.ts:120-123`). The node accepts a grant only if the room authority signed it (`src/node/kithmoot-node/ledger.ts:248`) and refuses grants to the owner, the service key or any room authority (`ledger.ts:261`). The node cannot admit a device on its own. | Unchanged in substance; line refs updated |
| Veil admission | A room may also require an anonymous Veil membership proof. The node issues a challenge and records an admission against a key image (`ledger.ts:183-235`); a keeper's grant for that room is refused without a live, unrevoked admission (`ledger.ts:263-268`). It is an extra gate, not a second way in. | New, 7 December 2026 |
| Access metadata | Node state records opaque room identifiers, authority and device public keys, signed grants, access expiry, pending operations and, for Veil rooms, key images (`ledger.ts:94-106`). IP addresses, timing and traffic volume are visible to the network operator. Bells keep a device connected to its node while the app is open on web and desktop, and while Android's background listener runs (`app/src/node-room-bells.ts:1-22`; 4 December entry below). A node operator may opt in to a second bell connection per node (`http.ts:54`, `runtime.ts:60`). | Amended 4 and 6 December 2026 |
| Polls | The room authority opens a poll (`polls.ts:37-40`). Viewing and voting take no sign-in and refuse an Authorization header or cookie (`http.ts:85-92`). Without a ticket, anybody presenting the poll identifier gets the question, closing time, phase and counts (`polls.ts:55-67`); the ticket adds the motion, roster and tally. A ballot needs the ticket and a ballot proof that verifies against the roster, one per key image (`polls.ts:70-91`). The node stores the question, roster and ballot choices in clear (question 7 above). | New, 9 December 2026 |
| Introductions | Sponsored introductions are sealed on the device before they travel (`app/src/node-introductions.ts:5,36-37`). Their routes beyond that were not traced for this update. | New, 10 December 2026; partly checked |
| Moved rooms | An existing ordinary room can move onto a node; the node's info advertises `existingRooms: true` (`http.ts:71-72`). Only a matching signed destination and the device's live grant activate the move (`app/src/existing-node-room.ts:91-96`). | New, 8 to 11 November 2026 |
| Calls | Node rooms use only their node's TURN, relay-only, with logins of at most 300 seconds (`src/kithmoot-node.ts:583-586,619`). A failed route moves to the next TURN address of the same node, not to any other relay (`src/kithmoot-node.ts:855-870`). Room messages use a pool of the node's own relay only (`src/kithmoot-node.ts:445`). The node reports to the owner whether its call relay is full, with no room, device or address (`src/node/kithmoot-node/supervisor.ts:17-21`). From 17 December 2026 a scheduled login renewal may keep a live connection, on the same node TURN and policy, once its selected relay candidate is proven to use the new login; otherwise it is replaced, and an unproven connection closes when its old login ends (`src/kithmoot-node.ts:722-803`). This changes no position. On 18 December 2026 Spry 0.5.2 raised its per-address allowance for UDP requests without a nonce from 5 a second (burst 20) to 20 a second (burst 100), so devices behind one address keep more of those renewals; the reflection bound per address rises to match and the relay-wide budget is unchanged. The forgesworn-node default image pins 0.5.2 (forgesworn-node #46). A KithMoot node archive bundles whichever `spry-node` its build is given. `rc.5` bundles Spry 0.5.1 (its provenance record, read 19 December 2026); `rc.4` is taken to bundle the same. `rc.6`, a public prerelease since 19 December 2026 (tag `node-v0.1.0-rc.6`, commit `c869faee`), bundles 0.5.3 (`e1ef2a3f`, from its provenance record), which adds the 0.5.2 allowance and grant removal over `spry:`. This changes the unverified per-address allowance and no position. | Unchanged in substance; capacity report new; Spry 0.5.2 noted 18 December 2026 |
| Files | Off for node rooms: the node's info answers `files: 'off'` and the client refuses a node that says otherwise (`http.ts:72`, `src/kithmoot-node.ts:190`). The public file-server default describes ordinary rooms only. | Unchanged |
| Room relay | The room relay is now `wok-roomd`; a node installed with `bothyd` runs `wok-roomd` beside it (`src/node/kithmoot-node/runtime.ts:129-133`, `src/node/kithmoot-node/release.ts:12-14`). | Changed, 24 November 2026 |
| Logs | The shipped units send stdout and stderr to null (`deploy/node/kithmoot-node.service:34-35`, `deploy/node/kithmoot-node-front.service:34-35`). Child output is discarded except one line: the room relay's minute count of refused or silent connections, in fixed words, which the supervisor passes to its stderr (`runtime.ts:134-160,186`). Under the shipped unit that line also goes to null; another launcher may keep it. Wok `v0.8.3` (node `rc.3`) wrote nothing while it ran; `v0.8.4` (node `rc.4`) writes this line. The line gives counts for full slots, the per-address minute limit, a full ask door and connections closed as silent, with the configured connection limit, and no key, room id or address (Wok `crates/wok-roomd/src/host.rs:261-301,952` at `v0.8.4`). Archy ingress settings, provider network records, snapshots and operator modifications remain outside these settings. | Amended 29 November 2026; relay side checked 15 December against Wok `v0.8.4`; Archy not re-checked |
| Retention | A room's end may be at most 30 days ahead (`ledger.ts:151`). Housekeeping drops expired grants and challenges, drops closure proofs and completed operation receipts after 30 days, and keeps salted anti-replay markers for the maximum grant horizon plus margin (`ledger.ts:338-350`). Pending operations persist for recovery. Event expiry is decided in Wok's `wok-roomd`, read at tags `v0.8.3` and `v0.8.4`, which agree (references below at `v0.8.3`; at `v0.8.4`: `relay.rs:37,564-584`; sweep `relay.rs:710-717`, `host.rs:947`, `store.rs:4376`; moved-room door `relay.rs:77-80,557-584`): in a room opened on the node every stored event must carry one NIP-40 `expiration`, no later than the room's end or, without one, 30 days after the event's own `created_at` (`crates/wok-roomd/src/relay.rs:36,471-490`), and a sweep deletes expired events (`relay.rs:604-611`, `crates/wok-roomd/src/host.rs:833`, `crates/wok-store/src/store.rs:4322`). `created_at` is signer-chosen; the store refuses an event dated more than 600 seconds ahead (`crates/wok-store/src/store.rs:104,3446`), so the bound is about 30 days from receipt at most. That every put path goes through that check was not traced. A room moved onto a node (`existing`, sent by `backends.ts:126`) may store events with no expiry, or any expiry up to its end, on the room door (`relay.rs:76-78,469-484`); a moved room may have no end (`ledger.ts:151`), and the sweep skips events without an expiry. Those stay until the room ends or is closed, both of which purge its relay partition (`supervisor.ts:168-169,414-417`). | Relay side checked against Wok `v0.8.3` (11 December) and `v0.8.4` (15 December); privacy sentence corrected |
| Removal versus closure | Removal revokes the affected devices, and a revoked grant also revokes its Veil admission (`ledger.ts:292`). Closure revokes all grants and purges the room's relay partition (`supervisor.ts:416`) and provides a signed statement for device wipe. A receipt proves the node operation, not every device or provider copy. | Unchanged in substance |
| Device state | Account-scoped node pairing, private room and device custody, keeper state, interrupted operations, saved introductions and node groups persist locally; group backups are passphrase-encrypted files the person keeps (`app/src/node-group-backup.ts:21-36`). Call logins and their deadlines stay in memory. | Amended; Android not re-checked |

The privacy page at `site/privacy/index.html` (section 2.1) now describes
node rooms as available in the web app and Android, and covers bells and
Veil polls. Its statement that signed candidates are available now matches the
public prereleases, and since 11 December it says they are published for
testing. Its
event-expiry sentence (line 52) said "a rolling 30-day horizon" for all
signed events, which `wok-roomd` `v0.8.3` (and `v0.8.4`) does not bear out for moved rooms;
it was corrected on 11 December to what the code does (Retention row). Node rooms do not disable unrelated
profile, update or account lookups; those existing disclosures still apply.

## Open release gates, in order

| Gap | Evidence and action | Status, 15 December 2026 | Who decides |
| --- | --- | --- | --- |
| Public dependencies and notices | The node candidates are public prereleases; `rc.3` and `rc.4` carry signed manifests (`rc.4`'s verified after download, 15 December). Bundles carry file hashes (`src/node/kithmoot-node/release.ts:34-36`). Since #1219 the builder fails unless the Node.js licence, Spry's licence, notice and third-party licences, and the Shelter (`wok-roomd`) licence and third-party licences are present (`deploy/node/build-release.mjs:38-45`); since 15 December it also fails without each program's provenance record (`:46-53`). The `rc.3` archives carry Spry's notice and third-party file, Wok's third-party archive and provenance for all three dependencies, each marked public; `rc.4` carries the same notices under the builder's names, with Wok's as a readable `Shelter-THIRD_PARTY_LICENSES.txt`. A release must carry `bin/spry-node` and `bin/wok-roomd` (`release.ts:13`). Wok `v0.8.4` (bundled in `rc.4`) publishes its source archive and ships `THIRD_PARTY_LICENSES.txt` in its relay archive; Wok and Spry are public MIT repositories. `rc.6` carries Spry's licence, notice and third-party file from the 0.5.3 release, byte for byte with the 0.5.3 Linux archives (checked 19 December 2026), and its signed manifest verified after download; the builder checks only that they exist (`deploy/node/build-release.mjs:41-44`). Whether the notices are sufficient is licence compliance, which the note does not cover (section 13). Since 15 December the builder stamps `public-release` when every dependency is public (`:100`), as the published archives say. | Builder label settled 15 December; notices present in `rc.3` and `rc.4` and required by the builder | Owner `[INPUT: publication of source and notices for each bundled dependency]` |
| Actual operator and hosting | Provider logs and snapshots, controller and contact details, purpose, retention and service role depend on each deployment. Note 3.2 requires the relevant privacy information `[P]`; the software publisher cannot supply another operator's facts. | Open. The Archy node recorded on 8 November is ForgeSworn's own closed test node (above, note 2.10); it was running on 11 December | Each deploying operator; for the test node, the owner |
| Classification | A room relay with application-admission records differs from a generic blind packet relay. Assess the combined service under 2.2 and 2.11; there is no public TURN position left to inherit, as that service closed on 8 November. Applicability remains `[U]`. Veil polls add a link-holder surface to weigh under 2.10 `[U]`. | Open; restated | Each operator; `[LEGAL REVIEW: only if the unresolved role changes the chosen deployment]` |
| Network and devices | Later evidence: sustained TURN over TLS 443 with recovery in an isolated container (`docs/evidence/kithmoot-node-sustained-media-20261105.json`), a capacity run (`docs/evidence/node-room-capacity-20261114.json`) and the private Archy backend upgrade (`docs/evidence/node-backend-archy-20261108.json`). None is a test between independent networks with real people, public trust, or a physical GrapheneOS acceptance. | Open; evidence added, limits unchanged | Engineering and owner, using named test evidence |
| UI | The node review pack (`docs/kithmoot-node-ui-review.md:3,9-12`) records "ZAT pending" and predates the bell, Veil, poll and introduction screens. No maintainer approval record was found under `docs/`. | Open; pack stale | Maintainer ZAT; owner passes on the review packs |

No payment, registration, regulator contact, public disclosure or new live
service is performed by this gap check. It identifies no new statutory
deadline or cost for the node software. Existing and earlier operated
services keep their separately documented questions. This is a release gate
record, not a finding of compliance or adoption of terms.

## 3 November 2026: candidate baseline (historical)

Kept as written on 3 November 2026, with one change: the paragraph on the
public TURN service is put in the past tense and marked superseded. The
rest describes the state on that date, is not evidence of the current
position, and its line references are to the code of that date. The
Android, Spry, Shelter and Archy citations were not re-checked on
11 December.

Draft, 3 November 2026. Not legal advice; not reviewed by a lawyer. Factual
review of KithMoot candidate `d18b0c57d8f97a6cac9789515143878b4fcbecff`,
its merged backend/installer at `10de6eef7deef18658a0f576af163038e8006426`,
Android candidate `d0b7a74e3404cdf8414e76c88f844375748ec30d`, Spry
`f9823b74da4f6ec51649fe725f4e2c200e17283d`, private Shelter
`611a150d1ec2185c97b7f54c3739e91a18623204`, and the separate Archy review
pack. Repository state is not proof of a live deployment or installed update.

The law remains in jurisdiction-kit's
[GB online-services note](https://github.com/forgesworn/jurisdiction-kit/blob/main/law/gb/online-services.md),
verified 28 September 2026, review due 28 March 2027; section 2.11 has primary
sources read 23 October 2026. Its marks remain: `[P]` primary text read,
`[U]` unresolved application. The watch list was read; this check adds no
new determination about the law and does not update that shared note.

### Position and keys

At this date ForgeSworn was a software publisher that also ran the public
TURN service and credential issuer. This candidate did not close that
service, change its ordinary-room defaults, or deploy a ForgeSworn room node.
*Superseded:* that service closed on 8 November 2026
([closure record, section 10](closure-record.md#10-8-november-2026-public-stunturn-switched-off)).
The separate closed project Nostr relay retains its existing position and
conditions. The historical/current split in
[call-transport-position.md](call-transport-position.md) still applies.

The new optional node is operated by whoever installs it on a rented server
or an away-from-home Archy. Its keeper controls room admission on a client;
the operator controls hosting, resource limits, network access and availability.
An operator must assess their actual room service and infrastructure roles
separately (note 2.2 and 2.11, application `[U]`). Authentication, encryption,
away-from-home hosting and calling it a private node do not establish a legal
exemption. A household-purpose test concerns the actual activity (3.9), not
where the server stands. No new duty, deadline, fee or identity disclosure
is asserted solely because this code exists.

**Inventory question 7:** the node supervisor, its Spry and Shelter profiles,
and the Archy controller receive no room-content key, WebRTC session key or
keeper signing key. The existing optional `keeper@.service` is different:
if separately deployed it holds a room key. This candidate neither deploys
that keeper nor claims a key-holding keeper cannot read its room.

### Facts the release copy must cover

| Data or action | Implemented boundary and evidence |
| --- | --- |
| Admission | A v6 link permits an addressed ask. Enrolment and grants require the keeper's signatures and acknowledgements from both backends. `src/kithmoot-node.ts`, `src/node/kithmoot-node/supervisor.ts`, `app/src/node-room-runtime.ts:102` |
| Access metadata | Node state records opaque room identifiers, authority/device public keys, signed grants, access expiry and pending operations. The relay associates events with a room at write time. IP addresses, timing and traffic volume are visible to the network operator. `src/node/kithmoot-node/ledger.ts:68`; private Shelter room-relay profile |
| Calls | Node rooms use only their node's authenticated TURN, including TLS443; logins last at most 300 seconds. There is no automatic ordinary/public relay fallback. `src/kithmoot-node.ts:283`, `src/node/kithmoot-node/runtime.ts:204`; Android `media/NodeCallLease.kt` |
| Files | Off for node rooms. The public Blossom default describes ordinary rooms. `src/node/kithmoot-node/http.ts:59`, `app/src/node-room-runtime.ts` |
| Logs | Candidate services discard child output and expose no request/access log. Archy's node ingress disables activity access logs. Provider network records, snapshots and operator modifications remain outside that setting. `src/node/kithmoot-node/runtime.ts`, `deploy/node`; separate Archy host evidence |
| Retention | Signed node-room events have a rolling 30-day maximum horizon, bounded by any room end. Closing purges its relay partition; completed operation receipts and cold signed closure proofs expire after 30 days. Salted anti-replay markers remain for the maximum grant horizon plus clock margin. Pending operations persist for recovery. `src/node/kithmoot-node/ledger.ts:212`, `src/node/kithmoot-node/supervisor.ts`; Fold 0.17 vectors |
| Removal versus closure | Removal revokes the affected devices and rekeys the remaining room. Closure revokes all grants, purges the room and provides a signed statement for device wipe. A receipt proves the node operation, not every device or provider copy. `src/node/kithmoot-node/supervisor.ts`, `app/src/node-room-runtime.ts:135`; Android `node/NodeDeviceAccess.kt` |
| Device state | Account-scoped node pairing, private room/device custody, keeper state and interrupted operations persist locally; call logins and their monotonic deadlines stay in memory. Post-wipe public references allow completion checks. `app/src/node-rooms.ts`; Android `node/NodeStore.kt`, `media/NodeCallLease.kt` |

The privacy and terms page drafts now explicitly call this an unpublished
private candidate. They explain these boundaries without promising that a
provider deletes snapshots, an offline client has already wiped, or another
participant cannot copy content. Node rooms do not disable unrelated profile,
update or account lookups; those existing disclosures still apply.

### Open release gates, in order

| Gap | Evidence and action | Who decides |
| --- | --- | --- |
| Public dependencies and notices | Private bundles have complete file hashes, not publisher signatures. Shelter source and binaries remain private. Prepare approved signed distribution, corresponding source and complete recipient-accessible notices before offering a one-command public installer. `deploy/node/build-release.mjs`, `docs/kithmoot-node-install.md` | Owner, including Shelter publication rights; publication remains unapproved |
| Actual operator and hosting | No live target is installed by this change. Provider logs/snapshots, controller/contact details, purpose, retention policy and applicable service role depend on the chosen deployment. Note 3.2 requires the relevant privacy information `[P]`; the software publisher cannot supply another operator's facts. | Deploying operator; `[INPUT: target and operator arrangements]` |
| Classification | A room relay with actual application-admission records differs from a generic blind packet relay. Reassess the combined service under 2.2/2.11 rather than automatically inheriting the public TURN argument; applicability remains `[U]`. | Actual operator; `[LEGAL REVIEW: only if the unresolved role changes the chosen deployment]` |
| Network and devices | Offline allocation on all four TURN transports and local browser/native media do not establish public trust, independent NATs, sustained TLS443 cross-client media, capacity or physical GrapheneOS acceptance. | Engineering and owner, using named test evidence |
| UI | Exact web/desktop, Android and Archy review packs exist. No maintainer approval is recorded. | Maintainer ZAT; owner passes on the review packs |

No payment, registration, regulator contact, public Shelter disclosure or new
live service is performed by this gap check. It identifies no new present
statutory deadline or cost for the unpublished candidate. Existing operated
services retain their separately documented questions and obligations. This
is a release gate record, not a finding of compliance or adoption of terms.

## Changes recorded between the two checks

**4 December 2026: node-room call bells on the web and desktop.** While the
app is open, a saved node room that may ring now asks for its call bells,
presence and rekeys, on the room's own node only, signed in with the device's key
for the room (`app/src/node-room-bells.ts`). Public relays never receive a
node room's bell tags. The new exposure is the continuous connection to that
node while the app is open: the node sees the device's IP address and when
the app is open, not only when the room is. No new party receives anything
and no ForgeSworn service is involved. Android's background listener already
behaves this way. The privacy notice (sections 2.1 and 7), the desktop
connections page and `docs/protocol.md` say so.

This amended the "Access metadata" row: the timing a node sees now
includes app-open time on the web and desktop, and background-listener time
on Android, not only room-open time. On Android a device with several saved
rooms on one node connects for each at once from one address, so the node
can link those rooms' device keys to one device. The web and desktop hold one
bell connection per node, for the room opened most recently, so the same
linking there needs connections seen over time. Android's background
listener holds its node connection while it runs, even with KithMoot closed
(`BackgroundCallListenerService.kt` in the Android repository); the privacy
notice now says so. The same review narrowed "nothing about those rooms goes
to public relays" to bells and messages, because this review tested only
bell and room traffic. *Amended 11 December:* that entry said no other row
changed, which was true of that review only. Since 6 December a node may opt
in to a second bell connection (`http.ts:54`), and later rows changed as the
current table records.
