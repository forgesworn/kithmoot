# KithMoot node: private implementation candidate

The design is [the node specification](design/2026-11-02-kithmoot-node.md).
This implementation is being delivered in stages. The current backend can
pair an owner, enrol rooms, project signed grants, remove devices and recover
interrupted room closure. The private Linux installer and client implementations are available for
review. This is not a public node release: signed dependencies, external
network qualification and applicable UI acceptance remain required. See the
[installer guide](kithmoot-node-install.md) and the web and Android UI review packs.

## Local operator commands

Build with `npm run build:lib`. `bin/kithmoot-node.mjs --help` lists the
commands. `init --state DIRECTORY --configuration FILE` validates an explicit
configuration and creates private service identity, TURN secret and state salt.
It refuses an existing configuration. An interrupted first initialisation
retains its marker and files for explicit recovery. Never copy these secrets
into a room descriptor, invitation, support log or release evidence.

The configuration has version `v:1`, a DNS `host`, `hosting` (`rented` or
`archy`), explicit IPv4 `relayIp` and optional public `publicIp`, explicit
`aggregateBytesPerSecond`, `maxBytes`, `minFreeBytes`, `maxRooms`, browser
`origins`, absolute installed `spryBinary` and `shelterBinary` paths,
`certificate` and `certificateKey` paths, and distinct `deskPort`, `spryPort`
and `shelterPort` values. The internal ports are unprivileged and must not
overlap the public TURN listeners or allocation range. The host and
`turn.<host>` both need trusted certificates and DNS. The configuration is
private and must be owned by the service user. Hosting selection is an
operator assertion; it does not discover an ISP or prove a machine is rented.

Set `"secondBellWatch": true` in the private `node.json` to offer web and
desktop devices a second saved-room call bell on this node. Enable it only
with a room relay configured for at least 128 simultaneous WebSockets
and enough spare capacity for the population using the node. Relay capacity
is configured separately. Restart the supervisor to apply the bell setting.
Clients learn the setting when they open a room and remember it for up to
24 hours. Removing the setting or setting it to `false` returns a client
to one watch after its next successful room access or when the hint
expires. Check the relay's capacity reports when enabling it.

Run `run --state DIRECTORY` as an unprivileged service user. It holds one
durable writer lock, starts the two backends with explicit environments and
disconnected output, and restarts a failed child with bounded backoff. Every
two seconds it reconciles the children. Both require a 15-second monotonic
lease. A stopped or crashed supervisor therefore fails closed. Each child
has its own private state and loopback listener. The supervisor's local
control socket has mode 0600; its parent has mode 0700.

The [systemd unit](../deploy/node/kithmoot-node.service) keeps the children
in the service's control group, so a killed supervisor cannot leave orphan
children holding its ports and state locks through a restart. Use that
lifecycle on Linux. A manually launched foreground process has graceful
SIGTERM/SIGINT cleanup; killing it without its process group is not a
substitute for the systemd crash/restart boundary. The unit has been exercised on a disposable Debian systemd installation.
That local proof does not establish outside reachability or a production deployment.

Run `pair --state DIRECTORY` in a local terminal to print a single-use,
six-minute owner link. Its code is in the fragment and is not logged by the
service. The node stores only the code's digest. A new local pairing command
invalidates the previous code. The client pairing handlers are in the UI
review candidates. `status` returns counts; `doctor` checks local service
identity, DNS, certificate trust, storage and the relay authentication
challenge. On UDP, TCP and both TLS listeners the paired Spry service
must refuse standalone STUN Binding with 403 and no address. Older
builds that return a mapped address fail the private listener checks. It explicitly leaves outside reachability,
authenticated relay media and mobile-network acceptance to external checks.

## Public API behind the TLS front

Expose only the required routes. `/events` goes to Shelter, `/v1/credentials`
to Spry, `/node/v1/*` and `/groups/v1/events` to the supervisor. Other Spry
registrar paths stay local. Disable access and request-body logs. The proxy
must append the actual source address as the last X-Forwarded-For entry.
It must never expose either Unix socket or the internal HTTP ports.

All POST requests use JSON. Except for the ticket routes below, they
require NIP-98 proofs with kind 27235, empty content
and exactly `u`, `method`, `payload` and 32-byte base64url `nonce` tags.
`u` names the public HTTPS origin and exact path, even when the proxy forwards
locally. `payload` hashes the exact body bytes. The node verifies the
signature, timestamp, method, URL and body, and stores a bounded one-use
nonce window durably. Cookies are not authority. Browser origins are an
explicit allowlist; native clients still need signatures. Errors are fixed
codes. Unknown request fields and routes fail closed.

* `GET /node/v1/info` returns the node service key and fixed node profile,
  sole relay, files-off and relay-only policy. The keeper's signed descriptor
  must pin these before a client trusts them. An operator who enables the
  [recap pilot](#request-a-written-recap-web-pilot) also advertises
  `recapPilot: true`. This flag describes the node as a whole and reveals
  nothing about which rooms have a request open.
* `GET /node/v1/status` returns readiness and counts only. Its NIP-98
  authenticated POST form returns the paired owner's detailed node status.
* `POST /node/v1/claim` takes the local code, and pairs the signing public key
  as owner. It cannot replace an existing owner.
* `POST /node/v1/enrol` takes `room`, `authority`, `inviter` and optional
  `ends`. Only the owner can enrol. In node v1 the inviter is the authority.
  Existing enrolment is immutable. Room keys are never accepted.
* `POST /node/v1/veil/challenge` takes `room` and issues a short-lived Veil
  challenge for the NIP-98 signing device in a Veil-enabled room. With
  `resume: true`, a device already admitted receives its `sessionPubkey` and
  `expiresAt`. A withdrawn device receives 409. An active room without Veil
  returns 404 `veil-not-enabled`.
* `POST /node/v1/veil/admit` takes `room` and the signed Veil `request`. It
  returns the admitted device's `sessionPubkey` and `expiresAt` after committing
  the membership proof. The same device still needs the keeper's room grant.
* `POST /node/v1/polls/manage` uses the room authority's NIP-98 signature.
  Its actions open a signed motion with a roster, list retained polls,
  prepare a tally after closing, and publish that exact tally signed by the
  same authority.
* `POST /node/v1/polls/view` takes a poll ID and an optional private ticket.
  A valid ticket adds the signed motion, roster and any published proof to
  the audience view.
* `POST /node/v1/polls/ballot` takes a poll ID, ticket and Veil contribution.
  The view and ballot routes reject requests carrying an account
  authorisation header or cookies.
* In the opt-in pilot, `POST /node/v1/recap/manage` requires the keeper's NIP-98 signature,
  the room ID and an action. Use `open` with a signed proposal, or
  `renew` and `close` with the proposal ID.
* `POST /node/v1/recap/view` takes a shared call ticket. It returns the
  signed proposal while open and adds a proof only at three requests.
* `POST /node/v1/recap/offer` takes the ticket, proposal ID and a sealed
  contribution. Both recap ticket routes reject cookies and authorisation
  headers. Keep tickets and request bodies out of logs.
* `POST /groups/v1/events` takes a keeper-signed kind 27541 event. Its
  NIP-98 signer must also be that keeper. The node verifies the enrolled
  authority, server, expiry, reset floor, grant identity and protected keys.
  Only `turn`, `relay-read` and `relay-write` scopes are supported. A 200
  acknowledges both child projections; a 503 leaves the committed grant
  pending and the identical signed event is safe to retry.
* `POST /node/v1/access` takes `room` and `grant`. A device can retrieve only
  its own current grant and Spry offer, signed revocation, or room reset.
  When enabled, an active reply includes `secondBellWatch: true`.
  For an existing-room partition, `grant` may be omitted: the NIP-98
  signing device can retrieve only its own already-authorised active grant.
  Strict partitions, unknown devices, expired/revoked access and another
  room are refused. This does not admit a device or release room keys.
  A closed room returns its compact signed closure proof. A refused connection alone
  is never evidence authorising deletion on a device.
* `POST /node/v1/close` takes `operation` (random 16-byte hex), `room`, an
  absolute `deadline` up to 120 seconds ahead, keeper-signed `reset`, explicit
  kind 27543 `closure` statement and the
  signed 1461/1462 `events`. Only that room's authority can start it. The
  request is durably bound to its operation ID before any network effect.
  Its response contains a phase, not a premature success claim.
* `POST /node/v1/operation` lets the owner read one operation's counts and
  phase. It returns no room ID or ciphertext.

### Veil membership for a room

To opt in at enrolment, give the room a signed end time and pass
`veil: { startsAt, members }` to `enrolNodeRoom()`. `startsAt` is in Unix
seconds and `members` contains 2 to 64 distinct enrolment public keys. Share
the pinned roster and period with the enrolment clients privately. The Veil
audience is `wok-room:<room id>` and the period ends at the signed room end.

Each room device, including the keeper's, uses its own room-scoped signer
with `requestNodeVeilChallenge()`. Its enrolment client builds the Veil
request for that device and sends it with `submitNodeVeilAdmission()`. The
device can then continue through the keeper's existing grant exchange.
`resumeNodeVeilAdmission()` returns the committed admission for that device
or a fresh challenge. This lets it recover a lost response while the period
is open. The keeper grant uses the same device key and expires by the room end.

The Node ledger stores the approved roster, short-lived challenge records,
and one scoped key image per admitted device. A signed keeper revocation
also withdraws that device's Veil admission. Room erasure removes the Veil
records. Enrolling a Veil room upgrades the ledger so older Node binaries
refuse to open it.

The browser app manages room groups under **Settings → Calls → Your KithMoot
node**. Each member can create an enrolment key there, save the private key
file and give the public key to the organiser. A group can include public
keys and other groups. KithMoot shows the distinct keys and the groups that
include them. The group names and hierarchy are saved in that organiser's
browser for the paired account and node.

Choose **Back up groups** to download a passphrase-encrypted file. Keep its
passphrase separately and save enrolment private-key files separately. The
backup carries the group names and hierarchy and their public enrolment keys.
Re-pair the same account and node in the new browser and choose **Restore
groups**. Unlocking previews the group count. Confirm before replacing any
groups already saved in that browser. Editing or restoring groups affects
future rooms and polls. Use the room's member controls to withdraw live access.

When hosting a new room on the node, choose a group under **Veil membership**
and set a room lifetime. KithMoot sends the enrolled keys with the signed
owner request. The keeper uses their private enrolment key file to prove
membership before the node can grant the room device access. From Room info,
the keeper can open **Show private Veil roster** and share that configuration
privately alongside the room link. A browser guest pastes the roster and
chooses their enrolment key file before asking the keeper to join. The key
file is read in the browser. The node receives the resulting proof and the
room device's signature.

The roster is fixed when the room is made. Editing a group changes the keys
used for future rooms. Operators can observe device keys, connection IPs and
timing. Use dedicated enrolment keys and share each roster deliberately.

### Private room introductions

In a hosted room, open **Room details → Manage sponsors** to choose who can vouch
for guests on this keeper device. A sponsor can open **Room introductions** to
sign an introduction for the guest’s account key and send it privately to the
keeper. In that room, the keeper opens **Review introductions** and chooses
**Check and save introduction**. When the guest asks to join with that account,
the keeper’s approval card shows the introduction. The keeper still decides whether to
let the guest in. Existing membership checks, including any Veil gate,
apply before the keeper sees the request.

The introduction is sealed to the room authority and bound to the signed
room descriptor and guest account. It expires after 24 hours or when the
room ends, whichever comes first. KithMoot does not publish it. The sponsor’s
signer sees the introduction it signs, and a remote signer receives that data
through its own connection. The sponsor list and sealed introductions stay on
the keeper’s device. Removing a
sponsor discards their pending introductions. Forgetting the room removes
the local introduction settings. The sponsor list takes KithMoot account
keys, so a Veil enrolment group cannot grant sponsorship by itself.

### Sponsor groups and message introductions

In **Room details → Manage sponsors**, choose individuals from saved contacts,
paste public keys, or choose a group. Use **Edit sponsor groups** to create or
update a group. Groups may include other sponsor groups. **Save sponsors**
grants the reviewed account keys
sponsorship in this room. An account removed from the group loses that route
to sponsorship. Newly added accounts require a fresh review. Individual
sponsorship and group sponsorship can overlap. This list lives on the keeper
device and uses KithMoot account keys. The Veil enrolment roster is separate.

In **People → Add a contact → Private message introductions**, a sponsor can
choose **Introduce someone**, sign a referral and seal it to a single recipient.
Share the sealed text privately. The recipient chooses **Use an introduction**
and must already hold the sponsor’s contact card or a Signet contact grant. An accepted introduction adds the sponsor’s
name to a matching message request for this browser session, for up to one
day. Replying, clearing introductions, switching accounts, or blocking the
sponsor removes the label. The signed referral stays off relays. Signers can
read the introduction they sign or decrypt.

### Sponsored bots

For a hosted meeting that ends within 24 hours, open **Room details → Sponsor a bot**
to create an introduction for a bot. The sponsor supplies the bot’s KithMoot account key. The
keeper’s pending join request shows the sponsor and end time. A keeper
still lets the bot in explicitly on its first join. The node grant is bound
to the bot’s device and ends at the meeting’s signed deadline. Use the
room’s **Remove** action to revoke the bot’s access before then. Chat uses
the hosted room’s private node, including when the bot restarts and asks
again with the same CLI identity file.

From a KithMoot checkout with dependencies installed, set MEETING_LINK to
the meeting’s invite link and run the bot with its own account key file.

```sh
npm run agent -- join "$MEETING_LINK" --name 'Meeting bot' --identity ./meeting-bot.key
```

Hosted bots support chat. If the meeting requires Veil enrolment, give the
bot the organiser’s private roster and its own enrolment key via
`--veil-roster <file> --veil-key <file>`. Share the link and credentials
only with intended participants.

### Moderator endorsements

Open **Room details → Moderator endorsements** in a moderated hosted call.
The keeper can approve two to sixteen fresh public endorsement keys. Each
approver can use **Need an endorsement key?** to download a dedicated private
key file and send only the displayed public key to the keeper. Saving the keys
requires two distinct endorsements before this keeper device signs a new
moderator assignment. Keepers using more than one device manage this policy
on each device.

Choose the candidate, then use **Share requests** to prepare a private request
for each approver. Approvers review the signed candidate against the room and
return the sealed endorsement privately. The keeper uses **Check replies** to
record endorsements and see how many have been counted. The request binds the
candidate, room, call and role revision, and expires within 15 minutes. A key counts once per request. When the threshold
is met, the keeper can assign the role. The room receives its usual signed
role update. It receives neither the endorsement roster nor the proofs.

An approver who opens a request sees its eligible ring. Veil hides which key
signed each endorsement within that set. With two eligible keys, a threshold
of two reveals that both agreed. Use fresh keys per room and avoid sending
replies through a channel that reveals who sent each one if the keeper must
not infer that from delivery.

### Request a written recap (web pilot)

**Off by default. Use only with synthetic participants.** The operator
can read a single request. Opening the panel can reveal interest through
connection timing even if the visitor chooses to leave.

Use a separate rehearsal installation and private browser profiles.

1. Set the JSON boolean `"recapPilot": true` in the node configuration.
   The standalone installer and recovery process copy this opt-in to the
   TLS front. When running the front separately, supply the same boolean
   in its own configuration. Restart both processes after changes.
   Reloading certificates alone leaves the routing policy unchanged.
   An external TLS gate needs its own explicit routing and log review.
2. Build the web app from the same revision with
   `VITE_RECAP_PILOT=true npm run build`. Use that process environment
   for the development server too. The ordinary web build and Desktop
   omit the controls, the panel and the pilot release notes. A URL,
   invitation or node response cannot enable the feature in these builds.
3. Check the build and service configuration before opening a request.
   The browser checks `GET /node/v1/info` at the pinned HTTPS origin before
   sending a ticket, opening a proposal or submitting an offer. It checks
   the protocol version, profile, origin, service key and boolean opt-in.
   The check has no body, credentials or referrer. The operator can see
   its source address and time. A missing flag means the pilot is
   unavailable. The response is a statement from the operator and gives
   no assurance about logging or how the node handles a request.

When eight browsers share an address, their automatic CORS checks can
use up the allowance for the requests themselves. With the pilot enabled,
the desk counts up to 240 preflights per address per minute separately.
This applies to `OPTIONS` from an allowed origin asking to `POST` to
`/node/v1/access` or one of the three recap routes. These checks still
count towards the overall limit of 1,200 requests per address per minute.
The 240-request limit for unauthenticated traffic still applies to
ticket reads and offers. Once that limit is reached, preflights also
receive HTTP 429 until the window resets.

With the pilot off or omitted, each listener refuses the three recap routes
and their preflights with HTTP 404. A new desk creates no recap tables.
To switch off an existing pilot, close open requests first if possible,
withdraw the pilot web build and remove the flag from the node and front.
Also update the stored installation configuration used to rebuild the
front on recovery. A stale copy could re-enable forwarding on restart.
A disabled desk cancels remaining rounds on restart, retries blocked journal
cleanup and keeps stop digests until expiry. Re-enabling cannot restore a
cancelled round. Before returning to older binaries, remove the new field
from their configuration files and confirm cleanup has finished. See the
[review checklist](./veil-recap-review.md#reviewing-the-opt-in-build).

#### Rehearsing the call
Create a hosted room with a fixed group of eight dedicated Veil enrolment
keys. Leave at least five minutes on the room clock. During a call the
keeper opens **Room details → Request a written recap → Open recap request**.
Tell the group where to find it. There is no chat announcement or running
total. **Back to call** keeps the request open and shows its closing time
in a bar on the keeper's screen. **View request** returns to the panel.

Members open **Request a written recap**, choose their enrolment key file
and select **Count me in**. The keeper can join in. The browser signs
locally. A guest who reopened a saved room may need to paste the original
private roster again. A saved guest room has no membership list or circle
ID, so guests may also see the menu entry in other time-limited rooms.
Only a room with eight Veil keys can open a request.

If a reply is lost, **Retry request** sends the same sealed contribution.
If the final proof arrives first, the browser checks locally whether it
includes the pending contribution. Closing a member's panel clears
the local retry. A submitted request cannot be withdrawn.

The first three distinct keys produce one verifiable request. The keeper
can **Decline** or **Write recap**. Writing opens the room chat with an
unsent draft if the composer is empty. Existing drafts are preserved.
The keeper decides what to write and whether to send it. This action
does not start recording, transcription or an agent.

The panel names the node and shows the exact sentence members sign.
The node can read even a lone request and can correlate it with network
addresses and timing, suppress it or disclose it. Anyone with the call
ticket can read the roster as soon as the request opens. At three they
can also see the signatures, key images and individual values. The proof
counts enrolled keys. It cannot establish how many people held them,
who attended or whether everyone agreed.

The keeper's browser checks the proof against its saved roster. A guest
who just proved membership keeps the circle ID and size in memory for
that join. The browser compares the signed roster with that ID before
showing the proposal or accepting a proof.

A returning guest without that comparison must paste the original roster
to contribute. If the result is already available, paste the same roster
and choose **Check roster**. The browser checks it locally before showing
**Three verified requests for a recap**. This takes no key file and sends
no contribution. Use the copy received privately before the call. A list
copied from the proposal would only confirm the keeper's own choice.
The comparison lasts until this panel closes or the proposal changes.

The browser derives the shared ticket from the current epoch secret,
call ID and epoch number. The node checks the ticket against the
signed proposal and relies on the keeper to report when the call ends.

The request lasts at most five minutes. **End request**, Escape in the
keeper's panel, changing calls or leaving the room asks the node to stop.
The keeper's browser checks the result every six seconds and renews every
twenty seconds, including while the panel is minimised. If the browser
disconnects or goes to sleep the lease runs out within a minute of the
last successful renewal. A missed lease needs a new request. Revocation,
a room reset or room closure cancels the round. While open the node retains
the signed proposal, sealed contributions, hashed key images and any final
proof across restarts. It deletes these on closure and retries a busy SQLite
checkpoint. A short-lived digest prevents a delayed open from reviving a
cancelled proposal. When the digest expires, its deletion also triggers a
checkpoint. A reader holding an old snapshot can delay either cleanup.
Let the node finish cleanup before downgrading. Copies
already taken, backups and messages the keeper sends have their own lifetimes.

To rehearse on loopback, use the same local Spry and Wok binaries as the
other node browser tests. The Chromium case skips if either variable is
missing. Check the pass count. It uses eight isolated browser contexts,
synthetic keys and three synthetic cameras. Each guest must decode remote
video before the next joins. The fixture maps its synthetic ICE names to
loopback inside WebRTC and allows 512 relay ports and
16 MiB/s of aggregate traffic. This exercises the recap during a call.
Simultaneous joins and the capacity of a default installation need their
own checks.

```sh
npm run build:lib
npx vitest run src/veil-recap.test.ts src/node/kithmoot-node/{recaps,runtime,operator,front,front-runtime}.test.ts \
  app/src/recap-client.test.ts app/src/recap-panel.test.ts
export E2E_NODE_SPRY_BINARY=/absolute/path/to/spry-node
export E2E_NODE_SHELTER_BINARY=/absolute/path/to/wok-roomd
VITE_RECAP_PILOT=false npx playwright test test/kithmoot-node-ui.spec.ts \
  --project=chromium -g 'standard web build offers no recap'
VITE_RECAP_PILOT=true npx playwright test test/kithmoot-node-ui.spec.ts \
  --project=chromium -g 'three participants request a recap'
```

Read the [privacy review and integration checks](./veil-recap-review.md)
before using the [recap pilot guide](./veil-recap-trial.md). Keep `VITE_COLLECTIVE_REQUESTS` unset for those checks.

### Collective requests (web rehearsal)

**Synthetic calls only.** The [four-choice rehearsal](./collective-requests.md)
uses the same eight-key setup, HTTPS routes and private test installation
as the written recap. Do not enable access logs. The operator can read
each individual request and associate it with a connection.

- Keep `"recapPilot": true` on both desk and TLS front. Add
  `"collectiveRequests": true` to the desk configuration only and restart.
  The desk validates both booleans and advertises its extra capability in
  `/node/v1/info`. A recap-only desk rejects collective proposals.
- Build with `VITE_COLLECTIVE_REQUESTS=true npm run build`. This selects
  the four-choice panel in place of the standalone recap panel. Desktop
  and ordinary builds omit the controls. Use matching builds throughout
  the call. Only one window of either kind can occupy a room at once.
- To return to recap only, end the window, withdraw the collective web
  build, remove `collectiveRequests` from the desk configuration and restart
  the desk. It cancels any remaining collective windows and keeps active
  standalone recaps. Check the database and journal before downgrading.
  Remove both settings to disable the whole pilot.

Rehearse through the TLS front with all eight browser profiles on one
connection. Leave all eight panels open for at least a minute. Check the
desk for HTTP 429 responses using aggregate counts only. A browser can
recover after the limit resets and still show a verified result. A test
that forwards browser requests directly to the desk can miss preflights.

For loopback use the same two native binaries and environment variables
as the recap check above. Verify the Chromium case passes without skips.

```sh
npm run build:lib
npx vitest run src/veil-{requests,recap}.test.ts src/node/kithmoot-node/{recaps,runtime}.test.ts \
  app/src/recap-{client,panel}.test.ts --testTimeout=30000
VITE_COLLECTIVE_REQUESTS=true npx playwright test test/kithmoot-node-ui.spec.ts \
  --project=chromium -g 'handles four independent requests'
```

### Veil polls

In a hosted room, the keeper can open **Veil polls** from the room menu.
Choose a saved group of 2 to 16 enrolment keys, a yes/no question, the
voting time and minimum turnout. The host's room authority signs the motion.
Editing the saved group affects future polls. For a moderated meeting, use
a group containing the speakers' dedicated voting keys.

Share the audience link with viewers. It shows the question, closing time
and the node's reported result. Share the private voting link only with
enrolled voters. It carries a poll-specific ticket that gives access to the
signed motion, roster and final proof. Voters use their private enrolment
key file in their browser and can verify the tally there. The ballot is
submitted directly to the node without a chat account or device signature.
The node can observe IP addresses and timing, and people who hold the
private link can see the roster and the anonymous ballots in the tally. Use
dedicated enrolment keys for voting. Use different keys in groups whose
membership you want to keep separate. Shared keys reveal overlap to anyone who
holds both rosters. Per-poll key images scope duplicate detection to one motion.

The node records one choice per eligible key and checks the closing time
in the same transaction. It can collect votes while the keeper's browser is
away. After the deadline the keeper refreshes the poll and publishes the
result once minimum turnout has been met. The result covers the ballots the
node accepted. The first choice counts, and retrying that choice while the
poll is open returns its acknowledgement. The node erases poll records
with the room or one day after the deadline, whichever comes first.

After counting, the keeper can use **Share result** once the browser has
verified the tally. The results-only link carries the question, totals and
closing time in its fragment. A moderator can open it in a fresh browser
and export from that copy after the node removes the poll. Anyone with the
link can read and forward that copy. Enrolled voters can check the original
proof through the private voting link while the node retains the poll.

The share page provides a PNG, a caption and image alt text. Where available,
the device share sheet accepts the PNG. **Open X draft** prepares the text
for posting, and you can attach the downloaded image. **Post to Nostr**
publishes an editable public text post after you choose a browser signer and
confirm a secure relay. To attach the image on Nostr, use the PNG in a
client that supports image uploads.

For an isolated poll rehearsal, run the loopback test with eight synthetic
voters and two waves of 2,000 audience reads. It verifies the result after
restarting the HTTP listener and reopening its SQLite ledger. The fixture uses
distinct audience addresses and reports acknowledgement and read timings. The
regular Node request limits still apply to viewers sharing an address. Measure
meeting audio, video and chat separately on the intended deployment.

```sh
KITHMOOT_REHEARSE_VEIL_AUDIENCE=1 npx vitest run src/node/kithmoot-node/polls.test.ts
```

## What the node writes to its log

The controller disconnects its children's output, native diagnostics
included, with one exception. Once a minute, and only when it turned
connections away or closed ones that had gone silent, the room relay writes a
line such as

```
wok-roomd: in the last minute: turned away 17 with all 128 connections in use; closed 3 that had gone silent
```

and the controller passes that line on to its own standard error, which is
the service's journal or the container's log. It forwards a line only in that
exact shape, counts in fixed words; any other line is dropped, so no address,
key or room ID reaches the log. Every room a device has open is a connection
of its own, so a run of "turned away" lines means more rooms and devices are
using the node at once than the relay allows: 128 connections by default,
which the controller does not change. A device that is turned away sees the
relay answer HTTP 503 and tries again later.

## Recovery and deletion

The durable close phases are publishing, draining, teardown, erasing and
done. Publishing is retried until the drain deadline. A missed closing
announcement does not prevent teardown. Both Spry revocation and Shelter
purge are attempted independently and their acknowledgements are saved.
Failed call removal stops lease renewal, so a reachable old relay cannot
retain authorisation indefinitely. Neither child failure prevents attempts
to remove access in the other. Restart resumes the recorded operation.

Only after both acknowledgements does the supervisor delete room, grant,
floor and child records and the stored closing ciphertext. It checkpoints
the WAL before reporting done. The completion receipt has the operation ID,
flags, acknowledged deletion count and time. Repeating a lost-acknowledgement
purge may report zero, so that count is not a forensic total. The operation
retains an irreversible request digest for 30 days to prevent rebinding after erasure.
The node retains a salted closed-room marker for the longest possible grant
lifetime plus clock skew. Its compact closure signature proof is erased after
30 days. Expired grants and reset floors are collected. It holds no room
traffic keys or keeper signing keys, and cannot forge a keeper closure.
The closure proof reconstructs a canonical kind 27543 statement using the
device's pinned room authority, room ID and node host; it also binds the
operation ID. A signed grant reset by itself is not permission to wipe a
device. The statement expires after 30 days. The ledger pins its host, service
key and salt identity and refuses a backwards clock jump, including restart.

This erases application records on the running node. Provider snapshots,
copies made by other devices and underlying storage-media recovery remain
outside that promise. A node operator deleting server files cannot instruct
devices to self-destruct without the keeper's signed proof.

## Reproducing the current backend test

Build the matching Spry `spry-node` executable and Wok's `wok-roomd`
executable, which is Shelter, then run `npm run build:lib` and:

```
E2E_NODE_SPRY_BINARY=<local-spry-node> \
E2E_NODE_SHELTER_BINARY=<local-wok-roomd> \
node test/kithmoot-node-backends.mjs
```

The script generates private certificates, keys and loopback fixtures. It
checks actual HTTP, Unix and WebSocket behaviour across the three processes
and removes its files and processes in `finally`. It emits only hashes,
check names and qualification limits. It does not test an internet node,
public TLS 443 routing, browser calls or a physical GrapheneOS phone.
The [delivery receipt](evidence/kithmoot-node-20261102.json) records that limit.

The public installer must refuse release packaging until approved, signed
Shelter and Spry releases, corresponding source, licences and the other node
release gates exist. This implementation publishes no binaries and does not
deploy a new public service.


## Host-managed TLS and separate listener profiles

The default standalone profile still uses TURN UDP/TCP 3478, TLS 5349 and the
bounded relay range 49160:49191. An optional `turnPorts:{udpTcp,tls}` selects
two distinct unprivileged ports on the same node hostname;
`relayPortFirst` selects the first allocation port. Optional `relayPortCount`
selects 1–512 ports, defaulting to 32. A larger group needs an explicitly
configured budget and a compatible Spry build: seven devices require at least
42 allocations before renewal overlap. A 512-port profile allows 64 allocations
per credential and 512 TCP connections; the legacy profile retains its limits
of 32 total, eight per credential and 64 TCP connections. The aggregate
bandwidth limit remains independent. Firewall plans open exactly the configured
UDP range. All internal
and public ports must remain disjoint. HTTPS and the dedicated TURN hostname
remain on 443. Doctor, the TLS front, firewall plans and the public info
response use the configured profile. The paired client keeps that profile;
room enrolment refuses a descriptor signed for different ports.

Fold 0.17 records these optional ports in the keeper-signed descriptor. Earlier
strict readers reject such records. Existing default descriptors retain their
bytes. Do not change ports behind an active room's signed record: close its
rooms first, or retain their old listeners.

A declarative hosted Archy package may set `hosting:archy` and `tlsGate:true`.
That mode refuses certificate and certificate-key fields. Spry advertises the
hosted TLS ports and binds no TLS listener of its own; the host must supply
both TLS listeners and the public HTTPS/room-WebSocket routes. Standalone
system installation refuses this mode. Local supervisor readiness alone does
not prove that the host gate works; doctor and the external checks still apply.

The host profile requires three independent manifest-declared secrets, imported
at setup and checked against existing private state at every start. The CLI
reads only `KITHMOOT_NODE_SERVICE_KEY`, `KITHMOOT_NODE_TURN_SECRET` and
`KITHMOOT_NODE_STATE_SALT` for this profile. Those values are never command-line
arguments or log fields. Changed secrets stop recovery/start rather than
silently replacing an existing identity. Direct Linux setup continues to
generate its own private secrets. The supervisor and its children still run
as an unprivileged service user; an Archy image can declare its data UID through
the orchestrator instead of running the service as root.

`test/kithmoot-node-host-profile.mjs` is an opt-in disposable Linux fixture.
It runs the production supervisor and both backends as UID 1000, keeps the host
certificate key unreadable to that application, and supplies generated host
TLS gates. A separate Spry occupies 3478/5349 while the node uses 34790/53499
and 49192:49223. This qualifies the runtime profile and listener coexistence;
it does not establish Archy's actual app gate, FIPS, UI, public-network or
physical-phone acceptance.

## Room guests on one private call relay

One paired node can serve several rooms with the same people. Each
room has its own signed record and sealed Spry grant. A device uses
a separate key per room. An invitation lets the guest ask the keeper
for access. The node requires that room's current signed device grant
before it offers TURN. A login lasts at most five minutes and cannot
outlive the grant or room. Use an explicit room end for a timed meeting.
Removing one guest withdraws their access in that room. Closing the room
also withdraws the remaining registrations after the close finishes.
These actions leave the other room independent.

To check locally, set E2E_NODE_SPRY_BINARY and E2E_NODE_SHELTER_BINARY
to checked local spry-node and wok-roomd executables and run
`npx playwright test test/node-guest-calls.spec.ts --project=chromium --workers=1 --trace off`.
The fixture uses disposable identities, loopback addresses and a local
certificate. It checks refusal of standalone address lookups over UDP,
TCP, TLS and the TLS front on an ephemeral port. It opens two guest
paths and two forwarding transport paths through the same node.
It tests WebRTC data markers both ways, withdraws a guest, admits
the guest again, closes one room and lets the other expire. Each
direction has its own fresh marker and a 350 ms observation window.
A working connection must deliver both.
For a withdrawn connection, delivery in either direction fails the test.
This does not exercise the public Internet, physical devices or media.

The second test keeps one ongoing room open while the same host
and guest join three successive timed meetings on that node. Each
meeting needs a separate keeper approval. It uses the browser room
code and delivers signed requests and encrypted answers in process.
The public credential endpoint must return HTTP 404 before admission,
while both rooms have active connections and after the last meeting.
Chromium verifies TURN over TCP for the guest in each timed meeting
and UDP for the ongoing room.

The keeper removes the guest from the first meeting and closes the
second meeting early. The client refuses to use the node owner's
identity for the close request. The room authority signs the request
and the node owner can check its completion. The third meeting ends
at its signed 18-second deadline. Each time the old login cannot
renew and fresh markers stop in both directions. The ongoing room
continues to exchange markers and renew its own login.

Both endpoints also send generated audio and moving video over each
connection. The test samples both rooms together for 800 ms before
and after each change. Both senders must continue to send. Inbound
audio packets, video packets and decoded pictures must advance at
both ends of the ongoing room. They must also advance in the timed
meeting before the change and stay flat there afterwards. A missing
counter fails the check. This measures local TURN isolation after
the change, without establishing a maximum cut-off delay, audible
speech, physical device performance or the encrypted group call path.

An open-ended room has no automatic meeting deadline. Close it or remove
the guest to end continuing access. If visitors should have access for a
single meeting, give that meeting its own room with a signed end time.
Ending a call alone does not close a persistent room.

A TURN login authorises transport. It cannot tell whether each byte is
part of a meeting. Keep the room's membership, signed call decisions and
media keys independent of that login. The paired Spry build and node
listener checks must agree about refusing standalone Binding requests.
An older listener returning a mapped address fails the new check.

### Reserving TURN for a forwarding trial

For a new timed room the node owner may include `forwarderDevice`
in the signed `POST /node/v1/enrol`. Use a fresh device key for each
room. The reservation is fixed at enrolment, including across retries.
Require `forwarderReserved: true` in the acknowledgement. Hosted,
migrated, Veil and open-ended rooms cannot request this reservation.
The room list, invitation and public status omit the device key.
Ordinary room clients do not request it by default.

The reservation alone cannot open a connection. The room authority
must separately sign a grant for that device with exactly `turn`
scope. Keep the signing key with the keeper controller. The
`nodeForwarderCredentials` client checks the signed room, current
grant, reservation and approved URLs. Only a short TURN login is
needed at the transport. The node can still observe which room the
reserved device serves and the relay can observe traffic. Forwarding
media additionally requires a separate, current, approved call plan.
The room's media keys never belong in the registration or login.

The node keeps one room and two sealed Spry grants. The additional
grant has its own opaque scope, registration revisions and retry state.
It counts against Spry's limit of 64 grants and the key still counts
against the node's device limit. The first reservation raises the
ledger version to 5. Older supervisors must refuse to start on this
database because they cannot withdraw the second grant. Use disposable
state for the trial. Enrolling ordinary rooms alone leaves the version
unchanged.

To withdraw forwarding independently, revoke the signed TURN grant
for that key. Closing the room early withdraws both Spry grants.
An incomplete teardown keeps the durable room record, retries each
outstanding withdrawal and withholds the final close receipt. A
restart preserves completed withdrawals. Both devices' access times
are bounded by the signed end, even when their device grants last
longer. An owner closing one room leaves other room records alone.
The paired service still has shared capacity and a shared child lease.
An unresolved withdrawal can prevent renewal of that lease.

Run `node test/rtp-grant-capacity.mjs` with the paired executables above
after `npm run build:lib`. It compares the original shared grant,
a separate test room and the room-bound reservation. At 32 members
the shared-grant control must refuse member 32 until a previous key
is withdrawn. Both other trials require all 32 member logins, refusal
of cross-grant requests and continuing member access after the
forwarder's withdrawal. This exercises admission only.
