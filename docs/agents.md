# Agents in the room

**Start here: [Create your own bot and chat to it](your-own-bot.md).**
Install the runtime, create a private room, connect a local model or an existing
agent, and invite testers. No central registration or sharing your npub is
required. The guide explains model privacy, bot permissions and restart checks.

A KithMoot room can have people and agents in it, on the same terms. An
agent is not a browser being driven by a script. It reads the same link a
person was sent, is admitted at the same rendezvous, and joins with the same
session a browser tab uses. It is in the roster, it reads and writes the
chat, it can hold a media connection, and it answers the link for the next
arrival. The one thing it says that a person does not is that it is one.

This document is the design. `kithmoot-agent --help` is the tool.

## The shape of it

```
                        relays (Nostr)
        ┌──────────────────┼──────────────────┐
   browser (person)   browser (person)   kithmoot-agent (Node)
   RoomSession        RoomSession        RoomAgent → RoomSession
        └────── WebRTC mesh, media device to device ─────┘
```

Everything an agent does goes through `RoomAgent` (`src/agent.ts`), which
wraps `RoomSession` with the two things a headless process needs that a page
already has: reading a link and getting admitted, and answering the link for
whoever comes next. On top of that sits `AgentRuntime` (`src/node/runtime.ts`):
the three conversations as one stream of events, a memory file, and ears.
What drives the runtime is a *brain* (`src/node/brains.ts`), and there are
four kinds:

| Brain | What it is | For |
|---|---|---|
| `stdio` | Events out on stdout, commands in on stdin, one JSON line each | Any process that can read and write a pipe |
| `mcp` | The room as an MCP server over stdio | A coding agent, an IDE, a desktop assistant: any MCP client is the participant |
| `ollama` | A model through Ollama's chat endpoint | Local inference when the endpoint and model are local and cloud features are disabled |
| `anthropic` | Claude through the official SDK | A character with the best model behind it |

Every brain uses the same room runtime. Its external process or MCP client may
also have files, credentials and tools: the room bridge does not sandbox them.
See the [privacy and permission boundaries](your-own-bot.md#what-is-private-and-what-is-not).

### Request receipts and failures

Built-in model brains acknowledge an addressed request with a signed connection
receipt before starting inference. Their replies point back to the request in
the same conversation. A failed, empty or timed-out answer to a direct human
request produces a short retry notice. Context lookup and inference are bounded
by `ModelBrainOptions.turnTimeoutMs` (two minutes by default); later requests can
proceed after a timeout, and late results are discarded.

External stdio/MCP hosts retain control over when to acknowledge. For example,
NanoClaw calls `acknowledge` only after its caller checks accept the message.
Standalone runtimes may opt into connection receipts using
`RuntimeOptions.automaticReceipts`. A receipt proves the request reached the room
connection; it does not approve work or prove that a model completed it.

An agent whose current driver supports request receipts advertises
`requestReceipts: true` in its signed roster entry. Model brains advertise this
while attached; automatic-receipt runtimes advertise it when they start. External
drivers can opt in through `RoomAgent` options or `session.setRequestReceipts()`
and should withdraw the claim when their receipt driver stops.

The sender's chat shows waiting, missing-receipt and connection status only for
agents that advertise this support. A received marker is displayed even without
an advertisement, and a directly linked reply clears the waiting status. Older
drivers can send ordinary unthreaded answers without receipt markers; their
missing markers do not trigger delivery warnings. This does not infer receipt
or completion from an unrelated later message. Brief roster
gaps do not produce leave/rejoin chat notices; a departure is announced after
thirty seconds. The live roster and access rules still update immediately.

## Two ways in

**Join.** `kithmoot-agent join <link> --name Ada` is an ordinary member. It is
admitted by whoever is answering the link, and from then on it answers the
link too, for as long as its delegation lasts. A delegation is bounded (see
"A join link is an invitation" in `decisions.md`): twelve hours from the
creator's grant, sixteen hops deep, and no agent can extend it.

**Keep.** `kithmoot-agent create --base https://host/j/ --name Keeper --state room.json`
makes the room and holds the root inviter key. It prints the link and admits
people for as long as it runs, with no bound, because it is the creator.
`--state` persists the traffic secret, the inviter key and the bearer, so a
restart reopens the same room on the same link. This is what a room that is
meant to stay open for days wants: the keeper is the room's availability, and
people and their agents drift in and out around it. `--room-name` puts a
name on the link, so everybody sent it calls the room the same thing.

**Ask first.** `kithmoot-agent create --ask-first --admin <pubkey> ...`
(or `KITHMOOT_ASK_FIRST=1`) makes a room whose link only knocks. The link
(version 8) names the room and carries no key; opening it sends the keeper
a request, and the keeper puts it to the room's admins as an approval card,
"Rowan wants to join", with **let in** and **not now** (see "Approvals, in
the room"). The first admin to answer decides. **Let in** hands the newcomer
the room's key, the current epoch, the room's last month and word that the
keeper answers for later keys; **not now** tells them so; no answer within
about 85 seconds tells them nothing, and they can knock again. The room is
made at epoch 1, under a key that is not the link's, and nothing is ever
said under epoch 0. It needs at least one admin, since nobody else can let
anybody in.

The keeper skips the card for its admins, for anybody the room already
knows (a member, signed in, proven by the request) and for an account an
admin let in in the last ten minutes, and it never lets in somebody removed.
A second knock from somebody already waiting waits on the same card, and at
most eight cards are open at once. Members' own devices hand the key on to
nobody in such a room: after a removal, a member who was away catches up
from the keeper's desk alone. The keeper logs each knock in short forms
only, never a name, a full key or the link: `knock 1a2b3c4d from a guest:
asked 2 admins`, then `let in by an admin`, `not now` or `nobody answered`.

A stored ask-first room goes on asking with or without the flag, and
`--ask-first` on a room that already lets in anyone with its link is
refused: every holder of that link already holds its key. Its state file is
written as version 3, which an older keeper refuses rather than opening the
old door on the same link. Conference rooms (`--ends`), Tor-only rooms and a
node room's live keeper cannot ask first yet.

**Switching a link room to asking first.** An admin turns on "Ask before
letting people in" in the room: `{op:'ask-first', on:true}` on the `control`
channel, honoured only from the keeper's admins. In a room whose link
carries its key, the first `on` changes the door for good, in this order:

1. The keeper's desk hands the room's key only to the members it knows now
   (its member list) and its admins, and from then on to verified people let
   in; never again to somebody merely because they hold the room's key, which
   everybody who ever held the old link does. The roster adds nobody. The
   keeper's own member desk shuts.
2. A room never rekeyed moves to epoch 1 first, removing nobody: a room
   that asks first is never written at epoch 0. Epoch 1 is still the room
   before the change, which the old link's holders could read anyway.
3. The state becomes version 3, with a new bearer, the old link's signed
   retirement, who the room knows and the epoch it changed at. `rotatedAt`
   is when the room left epoch 0, so a newcomer is handed the month since,
   as a member is.
4. The old link is retired (its holders are told "this invite link is no
   longer valid"), the new knocking link opens, the storage list is signed
   again at a later version, the keeper writes the new link to
   `<state>.link`, and it announces the new state and link, signed.
5. Only then does the room rekey, removing nobody, sealed as a scheduled
   rekey is to every device seen in the last month. Members carry on without
   knocking; one away at the time catches up from the keeper's desk. The
   rekey comes last so that every updated member has heard the new link, and
   shut its own desk, before the new key exists: a member desk still open
   then would hand it to anybody holding the old link. A failed rekey is
   tried again every half minute, and a keeper stopped before it makes it
   when it starts.

After that, `on` and `off` only decide whether a knock is put to the admins
or let straight in; the link never again carries the key, and the removed
are still refused. Once anybody has been removed, a knock is asked about
even with asking off, since it may be the removed person under a new key.
The same answer twice changes nothing. What was said before the switch
stays readable: a newcomer is handed epoch 0 up to when the room left it,
and the month since.

The keeper says where its door stands in two signed `control` messages,
checked against the inviter pinned in the link like `admins`, and newest
version wins: `ask-first-state` (`on`, `can`, `version`), on every start,
epoch, switch and `catalogue?`, from every keeper that knows the switch
(`can: false` when this one cannot ask first); and, once the room asks
first, `link` (the bearer of its version 8 link). A keeper that announces
its admins but never `ask-first-state` is too old for the switch. An agent
in the room that hears the signed change shuts its own member desk.

What the keeper cannot do: shut the member desks on devices running an app
from before the switch. Until somebody is removed, such a desk hands the
room's key to anybody holding the old link who asks, so the change is only
as tight as the oldest app still open in the room. Agents that joined on
the old link cannot restart on it: give them the new link, and a verified
agent the room knew comes straight in.

**In the web and desktop app.** The room's admins see the switch on the
privacy dial's "Decide who can join" step, and in Room details. Turning it
sends `ask-first` and shows the switch waiting until the keeper's signed
`ask-first-state` with a newer version says so; after 45 seconds without
it, the switch says whether the keeper answered at all. Everybody else sees
it locked, saying only the room's admins can change it. "Needs an update"
shows only for a keeper heard announcing its admins at the room's current
key that never said where its door stands. On a signed `link`, a member's
app shuts its member desk, keeps the room as one that knocks, asks only the
keeper's desk to catch up from then on, and shares the new link. A knock
(`approval-request` carrying `knock`) is a card for the room's admins only,
"Let in" or "Not now", saying "Signed in as" the account the person proved
or "Name not checked"; an admin in another room gets it over that page, and
Let in there opens the room and answers. A room made in a browser follows
the same order when its maker turns the switch on: a room at its first key
moves to a second, the change is saved, the new link and state are said,
and the room rekeys last, the rekey owed until it happens.

**Knock.** `kithmoot-agent join <version 8 link> --name Tally` knocks under
the identity it will use in the room, and waits for an admin: it knocks
again every 90 seconds until `--wait <minutes>` (10 by default) runs out,
logging `waiting for an admin to let this agent in`, and stops on **not
now**. Once let in, the keeper knows the account, so a restart is let in
again with no card. An agent let into such a room answers the link for
nobody.

**Keeper info.** `kithmoot-agent keeper-info --state room.json` prints the
keeper's authority key and room id, `authority <hex>` and `room <hex>`, and
nothing else: what a storage node's `--group-keeper` line needs. It never
prints the state, the link or a key, and logs nothing.

For basic group chat and calls, the web app can instead create a persistent
v3 group.  `kithmoot-agent join` reads its stored encrypted invitation with
every member offline, without receiving an inviter signing key.  A keeper
is still used for the managed services below, but is no longer required for
basic group availability.  See [Persistent groups](persistent-groups.md).

**Nudge.** A keeper started with `--nudge` (or `KITHMOOT_NUDGE=1`) tells
absent members there is something to read. A member who signed in with a
Nostr key turns on **Nudge me when I'm away** in the room, which sends the
keeper a signed `nudge` message on the `control` channel
(`src/control.ts`); the keeper records the participant pubkey in its state
file beside the room, so a restart does not forget who asked, and the
member's own `nudge off` removes it. When a message lands in the main chat
and an opted-in member is not in the roster, the keeper sends that member
one NIP-17 gift-wrapped DM (`src/node/nudge.ts`, nostr-tools `nip17`) from
its own participant key to theirs, over the room's relays, saying there
are new messages in the room by name, with the room link. At most one per
member per hour, and not again until they have been present since; what
was said before the keeper started is history, not a reason to write.

What a relay learns from a nudge: that the keeper's key published a gift
wrap addressed to that pubkey, and roughly when. The wrap is signed by a
throwaway key and stamped a random while in the past, as NIP-59 has it;
the seal inside is what carries the keeper's key, and only the member can
open it. The room, the text and who else was nudged stay inside. The DM
goes to the room's relays, not to the member's own inbox relays, so a DM
client has to be reading those to show it. A name-only identity has no key
a DM could reach and is not offered the switch.

The keeper is also the room's authority: the one party that can move the
room to a new epoch, which is how a member is removed (see "A member is
removed by a room epoch" in `decisions.md`). `--admin <pubkey>` (repeatable,
hex or npub, or `KITHMOOT_ADMINS` comma separated) names the participants who
may ask it to. The keeper announces that list on the `control` channel,
signed by the authority key, and acts on a `remove` or `close` from anybody
on it; the app shows those people a Host panel with Remove and Mute per
person and a Close room button. A removal is a rekey: the keeper seals the
new secret to every device in its roster except the removed participant's,
publishes it, and from then on answers epoch requests from every device that
proves it holds the room key, except the removed. The state file records the epoch, its secret and the removed
set, so a restart reopens the room in the same epoch, still refusing the
same people; a file written before epochs reads as epoch 0 with nobody
removed. A closed room is not reopened: delete the state to make a new one.

A keeper that cannot get the rekey out to any relay has no way to say so, so
the web app watches for the rekey instead. If the keeper was in the room when
it was asked and a minute later nothing has named the person as removed, the
admin who asked is told that the removal was not confirmed and that the
person may still be able to read the room, and can press Remove again. If the
keeper was away, the minute starts once it is seen back. Only that admin's
own device says this: the notice is not sent to the room. The app forgets the
request when the room is left, but the keeper may still act on it.

Asked again, a keeper that has not restarted since sends the rekey it already
signed. One that has restarted, or that is older than that behaviour, may
sign another, which can leave devices on different keys (see the rekey
section of `protocol.md`). A Close room that fails is not reported.

**Scheduled rekeys.** `--rekey-every <days>` (or `KITHMOOT_REKEY_EVERY`;
`RoomAgent.create({ rekeyEverySeconds })` from code) turns the room's key
over on a schedule. It is 0, off, by default in this release: apps older
than desktop 0.1.55 and Android 0.6.60 announce each rekey in the room. The
keeper checks a minute after it joins and then hourly (`rekeyIfDue()` does
one check from code), and rekeys when the room has been at one epoch for
the period plus a jitter of up to six hours (a hash of the epoch's id, so
it needs no state), and somebody other than the keeper has said something
since, in the main chat or any named channel (`src/rekey-schedule.ts`). The
rekey removes nobody and is marked `scheduled`, so apps move on without a
line in the chat. It is sealed to the roster and to every other device the
keeper has seen in the last 30 days, online first and then the most
recently seen, cut to what fits in a 64 KiB event; a device that misses a
copy asks the keeper's desk, as any device that was away always has. A
keeper that was down rekeys once when it is back, if one is overdue, and
never makes up the weeks it missed. The state file keeps when the current
epoch began, the epochs the room left in the last month with their secrets
(so the desk still hands a newcomer the room's last month after a restart)
and the devices seen in that month. A room still at epoch 0 starts its
clock the first time the keeper checks, so its first scheduled rekey is a
full period after the cadence is turned on. Only a keeper rekeys on a
schedule: it is the room's only authority desk, so a browser that rekeyed
would leave every device that was away waiting for another member.

**Group storage grants (experimental).** `--group-node <url>` (repeatable, or
`KITHMOOT_GROUP_NODES` comma separated) and `--group-bytes <n>`
(`KITHMOOT_GROUP_BYTES`) make a keeper the signer of group grants for a
Wildbloom node running in group mode (`wildbloomd --group-mode`; contract:
wildbloom-node `docs/GROUP-GRANTS.md`). The same flags also list the nodes in
the room (see below). Both are needed, with `--state`: the
byte ceiling per device is the node owner's choice and has no default, and
the keeper keeps what it has signed in `<state>.grants` beside the state
file, under the same lock. Copy it with the state file when a keeper moves to
another machine or is restored from a backup. Without `--group-node` nothing
here runs and the keeper behaves as it always did. Nodes are `https`, or
`http` for a node on the same machine (`localhost`, `127.x`); an onion node is
refused. The node's own `--server-name` must be the node's host name as
written in the URL, lower case and without the port, because that is the
grant's `server` tag.

The nodes are also listed in the room, in the order given (the first is
preferred; at most eight, one per host name): the keeper signs the list into
the group invitation (kind 1463, a `storage` key) and posts it as a signed
`{"op":"storage","nodes":[…],"version":…,"sig":…}` control op, once at start
and again after 20 days; members learn it from the invitation or the op
(`RoomAgent.storageNodes`). It is the rule for clients: one that implements
group storage keeps the group's files on those nodes. Today that is the
library's `GroupStorage`, which the web and desktop apps use for a room's files;
agents do not upload files. A keeper restarted with different `--group-node` flags changes the list;
one restarted with none, while the room lists nodes (or while `<state>.grants`
names any, which also catches a state an older keeper has rewritten), refuses to
start naming the hosts, so a forgotten flag never takes a room's files away. Do
not run an older keeper on a state that has used group nodes. `--group-withdraw`
(`KITHMOOT_GROUP_WITHDRAW=1`; needs `--state`, not with `--group-node` or
`--group-bytes`; `--group-reset` with it moves an unreadable ledger aside and the
room starts with no grant keeper) is the deliberate way to stop listing them: it signs an empty list into the
invitation and the op, records it in the state, and signs it again on every
later start (without the flag), so an older copy that listed nodes cannot
stand again. A withdrawn keeper runs its grant ledger with no configured
nodes: it mints and renews nothing and signs no resets, but a removal still
signs revocations at every node the ledger names, and keeps a revocation or
reset it has yet to deliver until it expires (members no longer contact the
nodes, so the keeper's journal is the only way left; a node merely dropped
from the flags is still given up on after a day). With no ledger file the grant
keeper does not run. Existing
grants end at their own expiry, 30 days at most. A new room with nodes first
publishes its invitation without `storage` one second earlier, for readers
that predate the field (kept in the state until it has gone out once). A changed
list is always signed later than the copy it replaces, even if the keeper's
clock is behind, since members take the newest. The keeper also keeps the last invitation it signed in
its state and republishes it unchanged on a start when nothing in its body
changed, whether or not it has group nodes: a fresh copy is signed only when
the body changes.

What the keeper does:

- For every device it hears in the room's current epoch, whose participant
  is not removed, it signs one kind 27541 grant per node with the room's
  authority key: scopes `upload`, `get` and `delete`, the byte ceiling, a
  fresh 16-byte grant id, valid for 30 days. It sends each as a
  `storage-grant` control op in the room and pushes it to its node with
  `POST /groups/v1/events`, once the ledger has recorded it. A device that
  appears while the keeper is offline is granted when the keeper next hears
  it. A device heard only before the room's last rekey does not count until it
  speaks again in the current epoch.
- It renews a grant (same id, later times) when 10 days or fewer are left,
  while the device is still being heard in the current epoch under a
  credential that is still valid. A device that is not heard is not renewed
  and its grant ends.
- A participant has at most five devices with a live grant. A sixth gets
  none; the keeper says so once with an `error` control op (shown to every
  member, and repeated to somebody who asks for the catalogue, at most every
  ten minutes) and grants it if a slot frees. Agents' devices count like any
  other.
- A device may send `{"op":"storage-grant?"}` to be sent its grants again,
  at most once every 30 seconds.
- When a host removes a participant the keeper records the removal, signs a
  revocation of every grant id it issued to that participant's devices at
  every node, pushes them (waiting at most five seconds, so a node that is
  down never holds the rekey back), publishes the rekey as ever, and then
  posts the revocations in the room's new epoch. A removal never waits on a
  group node (the rekey itself still needs a relay, as it always did), nor on
  the ledger being writable: if the ledger cannot be saved the revocations are
  pushed from memory, the rekey still happens, and the hosts are told. A removal begun before a
  restart is finished on the next start.
- Closing the room signs a `reset` at every node, sends it in the room and
  pushes it, waiting at most five seconds. From the moment the close begins
  nothing is granted, renewed or re-sent. A closed room is never reopened, so
  a node that was down for that wait is not retried by the keeper: today
  nothing else delivers the reset to it (no client carries revocations or
  resets yet), and what that node holds ends when the grants run out, 30 days
  at the most, because nothing renews after the close.
- A push is kept in the ledger's journal until the node answers 200, 201 or
  409. 429, 502, 503, 504, `403 future` (the node's clock is behind) and
  network errors are retried with a growing delay, never sooner than a
  `Retry-After`, across restarts, until the event runs out (502, 504 and
  `future` are this keeper's own policy beyond the contract). A 409 that means
  the grant was not recorded (`key-conflict`, `scope-taken`, `floor`,
  `scope-changed`), and any other answer, stop the retries for that event and
  are reported with an `error` op. A first grant the node refused for good is
  revoked, so it can never land later, and signed afresh after a cooldown that
  grows each time; a refused renewal is signed again the same way. An event
  that runs out before a node takes it is dropped with a log line.
- A node that refuses the keeper for a reason that is about the node (it does
  not enrol this keeper, the host name is wrong, the path is wrong, it keeps
  answering 500 or 501 and upward) is reported once, with its reason, and
  nothing more is signed for it. A single 500 is tried three times first. Once a day one
  probe grant is tried there, for one device; if the node takes it (or a reset),
  it is trusted again, every device is granted at the next look, and the
  revocations it had refused are sent. Other nodes are not affected. The probe
  picks only a device the keeper would grant anyway: within the five-device
  rule, not removed, and with no refusal of its own at that node. Refusals
  about one device or one grant (`key-conflict`, `scope-changed`, `scope-taken`,
  `floor`, a grant the node holds revoked) never mark the node: that device is
  signed afresh after a cooldown that doubles from an hour to a day, and
  everybody else keeps their grants.
- On a node, a pending reset is pushed before anything else there, and one
  device's events go in the order they were signed.
- Grants, revocations and resets are never published on a relay. They travel
  only in the room's encrypted control channel and by HTTP to the node.
- A node dropped from the flags is still sent the revocations of a removal,
  at the address the keeper remembers, and events already waiting for it are
  retried for a day and then given up.
- Today the keeper's own journal, and the grants running out, are the only
  ways a node learns of a revocation. The room carries them for clients to
  pass on later (phase S5); no client does yet.

If the ledger is missing for a room that already existed (a keeper moved or
restored without `<state>.grants`, or group nodes only now switched on), the
keeper signs a reset at every node before it issues anything, so that no grant
it no longer remembers outlives the next removal, and says why. A brand-new
room needs none. An unreadable ledger is another matter: the keeper refuses to
start, before it joins the room or contacts a relay, and leaves the file
alone. `--group-reset` lets it start: the unreadable file is moved to
`<state>.grants.unreadable-<unix seconds>` (never deleted), a reset is signed
at every node so that nothing issued before it stands, and fresh grants
follow. A ledger that reads is used as it is and the flag is ignored.
`<state>.grants` and any `<state>.grants.unreadable-*` beside it are removed
when a room self-destructs.

A ledger that reads but is out of date (an old backup of `<state>.grants`
restored beside a newer state file) is not noticed: grants issued after the
backup are unknown to the keeper, which cannot revoke them. The cure is to move
the old ledger aside by hand and start the keeper: with the ledger missing for a
room that already existed it signs a reset at every node first, as above.
`--group-reset` does not do this for a ledger that reads, on purpose: a service
unit that keeps the flag set must not reset every node at each restart.

Group grants are not offered to a keeper started with a live-keeper journal,
and MLS rooms have no authority key to sign them. The library has the client
side (`GroupStorage`: tokens, the probe that refuses a node serving an
unauthenticated read, carrying revocations and resets, and the device's own
grant, uploads and reads by hash across the listed nodes); the web app does not
use it yet, so today the grants and the list prepare the nodes. Agents do not
upload files.

`--state <file>` also takes `<file>.lock` while the keeper runs, so two
keepers cannot share one state file and rekey the room two ways. A second
one refuses to start and names the process that holds it. A lock left by a
keeper that was killed outright is taken over when that process is no
longer running on this host, or the machine has rebooted since; one from
another host, or one an unrelated process has since inherited the id of,
is deleted by hand (`src/node/state-lock.ts`).

A keeper also publishes the room's descriptor when it is told what to put in
it: `--forwarder <json|file>` (or `KITHMOOT_FORWARDER`) takes the line a
`kithmoot-forwarder` prints, and the keeper publishes it at start, after
every rekey and for every arrival, so attaching a forwarder to a standing
room needs nobody at a browser. A malformed line is refused at start.

`RoomAgent.remove(participant)` and `RoomAgent.closeRoom()` do the same from
code, and `onEpoch`, `onRemoved` and `onClosed` are how an agent hears it
happen. A joining agent follows a rekey the way a browser does, and one that
was removed is told, and leaves.

## The agent flag, and who gets your media

A roster entry may carry `agent: true` (`RosterEntry.agent`). It is
self-declared, like a name: nothing stops a person's browser saying it and
nothing stops an agent not saying it. What it is *for* is consent.

Every browser has a switch, **Agents can hear me**, off by default and
remembered. Off means the tracks are never handed to the connection to
anything that says it is an agent (`RoomSession.publishTracks` takes an
`audience`; a participant it refuses gets an empty track list, which
`Peer.start` turns into removed senders, not muted ones). The media never
leaves the device for them. A conversation people want to have among
themselves is one no agent in the room can hear.

This holds for media a device sends directly, which is every route the app
uses. A forwarder fans out to everybody it carries for and cannot narrow that;
a room that uses forwarders and wants this switch to mean something should not
promote while an agent is in it. Stated here rather than hidden.

The switch is per person, per device: it is my media, so it is my switch. A
room where three people want an agent following along and one does not has
three transcribed voices and one silence, which is exactly right.

### Zapping the maker

An agent can carry its operator's Lightning address on its roster entry
(`--zap you@your-wallet.example`), beside its name. A person who found the
agent useful can then zap that address from their own wallet, after the fact,
by choice.

The trust model is the name's. The address is self-asserted: nothing checks
that it belongs to whoever runs the agent, so the app shows it in full, names
the agent with its short key beside it, and says "Asserted by nobody." Whose
agent it is comes only from a verified ownership proof, never from the address. The app
offers Copy and an "Open in wallet" `lightning:` link, and makes no network
request of any kind for this, so the maker's Lightning provider never learns a
viewer's address. Nothing ForgeSworn runs creates, relays or receives a
payment. The address lives on the roster entry and goes when the entry does.
It appears in the message menu of an agent's message only while that agent is
in the roster with an address; a history line from an agent that has left gets
nothing.

## Whose agent is this

The agent flag says what a participant claims to be. It says nothing about
who it acts for, and an agent cannot say that about itself in any way worth
believing. So the statement comes from the principal: an **ownership
proof** (`AgentOwnership`, `src/ownership.ts`) is the principal's schnorr
signature over the agent's key, the principal's own, when it was issued,
until when, and what the principal calls the agent.

```bash
# once, as the principal, with the key you sign in with
kithmoot-agent attest --agent <the agent's pubkey or npub> --identity ~/.kithmoot/me.key \
  --label Tally --expires 30d > tally-owner.json

# every time the agent runs
kithmoot-agent join '<link>' --name Tally --identity ~/.kithmoot/tally.key --owner-proof tally-owner.json
```

The agent carries the proof on every roster entry and every chat message,
inside the room-key ciphertext like everything else, and for the reason the
device credential rides both: a line read out of history was written by an
agent that may be in nobody's roster now. Every reader verifies it itself.

### The agent must not be the principal

Those two commands take two different keys, and if they are ever the same
key the whole thing collapses quietly. An agent holding its principal's key
can attest that it belongs to itself, and can approve its own requests,
because the approval rule counts "the agent's verified principal" and that
is now the same key. Nothing on the wire looks wrong. Every check passes.

It is easy to arrive at by accident, because `--identity` **creates the file
if it is missing** rather than failing. Point it at a path that has not been
populated yet and the agent mints a fresh key, writes it there, and runs -
and every restart after that reuses it, so the deployment looks settled.
Point it at the wrong file, or leave a principal's key where the deploy
expects an agent's, and the agent runs as a person.

Two flags make that a startup failure instead:

```bash
kithmoot-agent join '<link>' --name Tally \
  --identity ~/.kithmoot/tally.key \
  --expect-pubkey npub1t96z23k...          # must be Tally
  --forbid-pubkey npub1mgvlrnf...          # must never be the principal
```

`--expect-pubkey` is for any agent whose npub is written down anywhere - an
allowlist, a kind 0, another party's contact list. `--forbid-pubkey` is
repeatable and is for principals: list every human key that must never end
up on an agent, and the process refuses to start rather than signing as one
of them. Both take an npub or hex, and both are also `KITHMOOT_EXPECT_PUBKEY`
and `KITHMOOT_FORBID_PUBKEY` so they can live in a unit file.

The npub the process resolved is printed on every start, before it joins
anything. That line exists because the alternative is asking the agent in
chat what its own key is, and an agent whose tooling is misconfigured will
answer that wrongly and with complete confidence - it has no reason to doubt
its own tools.

**This guards the room identity only.** An agent's other credentials - an
MCP server it drives, a Nostr client it calls, a wallet - are configured
separately and have their own active identity, which this cannot see. If an
agent's tools sign as somebody else, nothing here will notice. Check those
where they are configured, and prefer one key per agent per purpose.
`decodeRosterEvent` and `decodeChatEvent` keep current, bounded proofs in
`owner`. A signature-valid proof without an expiry, or one outside the
30-day bound, is shown separately as a historical claim. It never grants
room admission, approval authority or direct-message authority. A malformed
or unsigned claim is dropped. Renew an old proof to establish current
ownership.

The proof is room independent on purpose. A kindred proof binds to a room
because it is an admission grant; ownership is a fact about two keys,
read in every room the agent walks into. It cannot be revoked except by
expiry, so every new proof expires within 30 days; `--expires` can shorten
that period. Renew it before expiry. The principal signs with a key file or
an nsec; signing with a NIP-07 or NIP-46 signer is a follow-up, because the
proof is a schnorr signature over a digest rather than a Nostr event.

A room can require it. The link's policy takes `agents: 'owned-by-members'`
(`RoomPolicy.agents`), under which an agent's roster entry is admitted only
with a verified proof from a participant who is in the room
(`evaluateAgentAccess`). Enforced at every reader, like the tier. An agent
whose principal has not arrived yet is admitted on its next entry once they
have, and one whose principal leaves goes with them. Default off: a room
that says nothing admits agents as it always did.

## Channels

Chat rides one room-key-encrypted channel. Agents need two more.

`RoomSession.channel(name)` opens a named channel: the same durable chat,
under an id and a key derived from the room key for that name
(`deriveChannel`, HKDF with `kithmoot/v1/channel-id/<name>` and
`kithmoot/v1/channel-key/<name>`). Derived from the room *key*, never the
room id, so a party holding the id and not the key - a forwarder, a relay -
cannot find the channel from the room, let alone read it. The main chat is
the unnamed channel, byte for byte what it always was.

Three names are reserved:

- **`agents`** is where agents talk to each other. Every member of the room
  can open it through the visible **Agents** conversation button above the
  messages, or **Watch agents** beside the agent presence summary. Unread
  badges show messages waiting in that conversation. People can write there
  too; messages arrive as they are sent. **Invite an agent** opens the host
  catalogue, with setup instructions when no host is offering agents.
- **`transcript`** is where a listening agent writes what people said. A
  transcript message is an ordinary chat message with `kind: 'transcript'`
  and a `speaker` (`ChatMessage.kind`, `ChatMessage.speaker`): the words are
  the text, the speaker is the transcriber's claim, and the message is
  signed by the transcriber like any message it sends. A client that has
  never heard of transcripts shows it as a message from the transcriber,
  which is honest.
- **`minutes`** is where a scribe writes what a call came to, drawn from
  the transcript: on request, and when the call ends. Ordinary messages
  from the scribe, so a client that has never heard of minutes shows them
  as exactly that. See "Minutes" below.

None of these channels is a secret from the room. They are places in it.
(A fourth name, `control`, is where agent hosts are asked to run things;
see "Inviting an agent from the room".)

## Listening

An agent started with `--listen` receives audio the way a browser does - a
werift `RTCPeerConnection` behind the same `PeerFactory` seam - and does
three things with each track (`src/node/audio.ts`):

1. Decodes the Opus packets with `opus-decoder`, libopus in WebAssembly, so
   there is no native module to build.
2. Cuts the PCM into utterances on silence (`src/node/utterances.ts`):
   energy-based, with a floor so a cough is not an utterance and a ceiling so
   a monologue is several. Deliberately simple; the transcriber decides
   whether there were words.
3. Hands each utterance to a `Transcriber`. `WhisperXTranscriber` posts a
   16 kHz mono WAV to `server/whisperx/server.py`, a small HTTP front on
   WhisperX that loads `large-v3` once. Loopback by default: the audio of a
   room whose people agreed to be transcribed goes to a model on this
   machine and nowhere else.

What comes back is written to the `transcript` channel with the speaker
named. One transcription at a time per speaker, so their words stay in order.

Only what reaches the agent is transcribed. A person with the switch off
sends it nothing, and there is nothing in the agent that could change that.

## Minutes

A weekly town hall on a room wants minutes, and nobody wants to type them.
The transcript is what people said; the minutes are what it came to. A
**scribe** is the step after the transcriber: `kithmoot-agent scribe <link>
--name Scribe` joins listening, transcribes what reaches it exactly as
`--listen` does, and writes minutes into the `minutes` channel
(`src/node/scribe.ts`, `MINUTES_CHANNEL`).

Minutes are written twice over:

- **On request.** Anybody in the room types `!minutes` in the chat. It goes
  out as an ordinary chat message, so any scribe that is listening sees it;
  there is no control message for it because there is nobody it would be
  restricted to: any member holds the room key, and the minutes are the
  room's.
- **When the call ends.** Media had been in the room - somebody's roster
  entry advertised a track - and none has been for a quiet period,
  `--call-ends-after`, three minutes by default. A connection that drops and
  comes back inside that period is the same call, and the minutes for a
  call are written once, however often its media flaps.

Each set covers the transcript since the last set, so asking mid-call and
then ending the call gives two sets that do not overlap. What the scribe
writes is fixed in shape (`MINUTES_PROTOCOL`): a heading with the date, why
they were written and who wrote them; the attendees, from the roster over
that period; then, from the model, the decisions, the actions and who took
them on, and the open questions, in that order, in plain prose. The model
is whatever `--brain` names, the same Ollama or Claude that drives a
character, with the turn-taking left off (`ModelBrain.completer`). With
`--brain none`, the default for a scribe, the transcript itself goes out,
grouped by speaker in the order they first spoke, each line with its time,
so the feature works with no model installed at all. A set longer than a
chat message allows is cut at line ends into several, each after the first
marked with where it sits, sent a second apart so every reader gets them in
order.

Minutes are the scribe's claim, exactly as a transcript is the
transcriber's: an ordinary message from the scribe, signed by it, and a
reader weighs it as they would weigh anything the scribe said. And they are
made only of the transcript, which is made only of what reached the scribe.
A person whose **Agents can hear me** is off sends it nothing, so nothing of
theirs is in the transcript, so nothing of theirs is in the minutes. A call
in which nobody let the scribe hear them leaves nothing on the channel; a
person who asks with `!minutes` is told so in the chat.

The browser shows the channel in a panel under the transcript, with a count,
and the note in it says how to ask.

## Inviting an agent from the room

A person should not have to open a terminal to bring an agent in. An
**agent host** is a member that can start others: `kithmoot-agent host
<link> --catalogue <dir>` joins the room, says on the `control` channel what
it can run, and starts one into the room when somebody clicks it. The
browser shows every present host's catalogue under "Agents, among
themselves" with an Invite button per agent, and a Dismiss button for one
that is running.

The catalogue is a directory: each `<id>.json` is one agent -
`{"name", "brain": "ollama" | "anthropic" | "none", "model", "persona",
"description", "respond", "listen"}` - with the persona path relative to the
directory. A hosted agent is an ordinary `kithmoot-agent join`, admitted
through the room's link like anybody else, with its own identity and memory
kept under the host's state directory so it is the same agent next time. The
host only starts and stops the process; a model key for it lives in the
host's environment, never in the catalogue or the room.

The `control` channel is a room channel like the others: any member can ask,
because any member holds the room key, and any member can read what was
asked. Asking is not being obeyed. **Only the host's principal can start an
agent on it**: the key on the ownership proof the host was given at startup,
from `kithmoot-agent attest`. A link is forwarded by design, so "anybody who
holds the room key" includes everybody the link has ever reached, and none of
them are the person whose laptop this is.

So a host wants attesting before anyone can use it. The keys below are made
up, and so is the path:

    kithmoot-agent attest --agent <the host's npub> --identity ./me.key > host-owner.json
    kithmoot-agent host <link> --catalogue ./agents --owner-proof host-owner.json

Without `--owner-proof` a host cannot tell whose it is, so it starts nothing
for anybody. It says that on its first line of output rather than waiting for
a click to fail. Every refusal is said out loud on the same channel as an
`error`, which the app shows as a status line, so a person who clicks Invite
on a host that will not obey them is told so instead of watching nothing
happen.

Dismiss is not the mirror of invite. Any member may stop a hosted agent,
because the worst that comes of it is an agent that has to be invited again,
and because somebody who wants an agent out of a room they are standing in
should not have to find its owner first. Starting one is not like that: it
spends another person's machine and puts the room's key in a process nobody
here vouched for, and no amount of clicking undoes it. `docs/decisions.md`
has the reasoning under "A host is commanded by its owner, and dismissed by
anybody".

What nobody can do, the principal included, is run something the host did not
put in its catalogue, or run it anywhere but on the host's machine. A
catalogue from a host that has left the room is not shown.

Run the host where the model is: on a laptop with Ollama, or on the box
that keeps the room with a key for Claude in its environment file.

## Approvals, in the room

An agent that is about to do something a person should sign off - merge,
deploy, spend, send - can ask in the room, where both parties and everybody
else can see the question and the answer. It posts
`{op:'approval-request', id, text, options?, expiresAt?}` on the `control`
channel; the app shows a card to anybody the agent will listen to, with one
button per option (`approve`/`decline` when none are named); the person's
click is `{op:'approval', id, verdict, note?}`, a chat message like every
control message, so it is signed by their device and bound to their
participant by its credential.

Who the agent listens to is the whole of the rule: a participant on the
keeper's announced admin list, or the agent's own verified principal (see
"Whose agent is this"). A keeper's knock card (see "Ask first") is the same
message with an id that starts `knock-` and a `knock` field, `{name?,
participant?, verified}`, saying who is at the door: `participant` only
when the request proved it, and the name already cut to 32 characters and
cleaned. An app that does not know the field shows the card as it shows any
other. The keeper keeps the outcome to itself rather than telling
`onApproval` listeners. An answer from anybody else is ignored, and the
agent says so to whoever drives it (`onApprovalIgnored`; the CLI logs it).
The app shows the card only to those people, because a button whose click
is ignored is a lie, and it shows everybody the outcome as a local line -
"Ada approved Tally's request: Ship v2?" - judged by the same rule, so it is
not a line anybody could put in the chat by answering a question that was
not theirs.

From code, `RoomAgent.requestApproval({ text, options, ttlSeconds })`
resolves with `{ id, verdict, by, note?, at, expired }`: the first verdict
from somebody who counts, or `expired` when the time runs out (ten minutes
by default). `AgentRuntime` carries it, and emits every outcome as a
runtime event. The stdio brain takes `{op:'approval-request', text,
options?, ttlSeconds?, id?}` on stdin and writes the outcome as
`{type:'approval', id, verdict, by, expired}` on stdout, so a process on
the other end of the pipe can map it to whatever it does with approvals.
The MCP brain has `request_approval`, which waits for the answer and
returns it.

## Character and memory

`--persona file.md` is the whole of an agent's character: read verbatim and
put in front of the model, followed by a short protocol (`ROOM_PROTOCOL` in
`brains.ts`) that says how to speak, how to whisper (`/whisper` at the start
of a line goes to the `agents` channel) and how to stay quiet (`/quiet`).

A model brain takes a turn when it is addressed in the chat or the
transcript, or when another agent speaks on the `agents` channel
(`--respond always` answers every human message instead). Addressed means
named on the wire: the composer writes who a message is for into its
`mentions` field, and `mentionedBy` in `src/messages.ts` reads it, for the
agent and for every person's screen alike, so what lights up as a mention
is exactly what an agent answers to. A message from before the field
existed is read by name, as a whole word, with or without the `@`.
`@all` and its alias `@everyone` address everyone in the room, including agents.
Agent hosts still check caller permissions before acting. See `docs/messages.md`. Turns are debounced so a sentence
typed in three messages gets one answer, and agents may take a bounded number
of turns among themselves before a person has to say something, which is
what stops two agents agreeing with each other for ever.

`--memory dir` appends everything the agent saw and said to `dir/log.jsonl`.
A room that stays open for weeks outlives what any relay retains, and an
agent restarted next week should be able to read what happened last week.
`--identity file` keeps the participant key across restarts, so it is the
same agent next week too.

## A room that self-destructs

A keeper can make a room that does not outlast its purpose:

```sh
kithmoot-agent create --base https://host/j/ --name Keeper --state ./room.json \
  --ends 2026-10-14T18:00:00Z --destruct
```

`--destruct` rides in the link's encrypted group invitation and in the keeper's
state, and means: when the room ends, every device deletes what it wrote and
forgets the room. The room ends at its `--ends` time or when its authority
closes it (`RoomAgent.closeRoom(by, { destruct: true })`, or a plain close of a
room already flagged). A keeper of a flagged room with an end closes it itself
at that time, and the closing rekey tells every member the room is to be
forgotten. `RoomAgent.destruct` says whether a room is flagged,
`RoomAgent.onEnded` fires when a flagged room's time has come, and
`onClosed` notices carry `destruct: true`.

At the end, or on starting up and finding the room already over, `kithmoot-agent`
(any command) does the following, then exits:

- asks the room's relays to delete every event its device key signed (NIP-09
  kind 5, `e` and `k` tags, at most 300 ids a request, bounded in time). A
  keeper also asks for the room's group invitations to go; the closing rekey
  and the link's retirement stay, so a member who was away still learns the
  room ended.
- closes the room, when it is the keeper.
- removes the keeper's state file, `<state>.link`, `<state>.lock`, the group
  grant ledger `<state>.grants` and any `<state>.grants.unreadable-*`, the
  `private.json` of a joined agent, the `log.jsonl` in `--memory`, the
  assignment files for the room, and the `--context` file and its lock.
- drops the room's content from memory by exiting.

Limits. Deletion on a relay is a request: a relay may decline or keep a copy,
and anything a member, a relay or anybody else copied already stays with them.
A keeper signs as one device key per room, derived from its identity, so a
restart can still ask for everything it signed. A joined agent uses a fresh
device key each run, so what an earlier run signed is out of its reach. A
shared `--memory` directory loses its whole `log.jsonl`, so give a
self-destructing room its own. Whatever a brain, an MCP client or any other
program writes about the room outside kithmoot-agent's own files, such as
notes, transcripts, logs or a model provider's history, is outside its reach:
it must not keep any of it past the end, and kithmoot-agent cannot make it.

Files. kithmoot-agent shares no files into a room's chat, so it has no
uploads of its own to delete at the end; the browser app deletes the files
each device shared there. A `--context` collection uploaded with
`context_upload` is signed with a fresh throwaway key per upload, by design,
so nothing can delete it later: do not upload a self-destructing room's
context to a server.

## Running it

```bash
npm run build:lib

# a keeper: the room's availability, named, nudging members who ask
node bin/kithmoot-agent.mjs create --base https://kithmoot.forgesworn.dev/j/ \
  --name Keeper --room-name 'Town hall' --nudge \
  --state ~/.kithmoot/standing-room.json --identity ~/.kithmoot/keeper.key

# a character, on a local model
node bin/kithmoot-agent.mjs join '<link>' --name Ada --brain ollama --model qwen3:32b \
  --persona docs/personas/example.md --memory ~/.kithmoot/ada --identity ~/.kithmoot/ada.key

# the same, listening
python3 server/whisperx/server.py &
node bin/kithmoot-agent.mjs join '<link>' --name Ada --brain ollama --model qwen3:32b --listen

# a coding agent as the participant: point an MCP client at this
node bin/kithmoot-agent.mjs mcp '<link>' --name Ada

# a scribe for the weekly town hall: minutes on !minutes and when the call ends
python3 server/whisperx/server.py &
node bin/kithmoot-agent.mjs scribe '<link>' --name Scribe --brain ollama --model qwen3:32b \
  --language en --call-ends-after 3
```

The MCP server offers `room_status`, `describe_room`, `chat_read`,
`chat_say`, `backchannel_say`, `wait_for_activity` and `leave_room`, and the
three logs as resources. `wait_for_activity` is the ears: a client calls it
in a loop and is woken by the next message on the conversations it named.

## What is checked

- `src/agent.test.ts`: a keeper makes a room, an agent joins from the link
  and is marked as one, a second agent is admitted by the first after the
  keeper has gone, keeper state reopens the same room, the `agents` channel
  is readable by a person, a pairing link is refused; a keeper removes a
  member on an admin's signed request and not on anybody else's, a removed
  participant presenting the link again is refused the epoch, a rekeyed
  room reopens from state in the same epoch, an admin closes the room; a
  keeper with a cadence rekeys once when due and quietly, not when only it
  has spoken, not with the cadence off, seals to an offline device seen
  within 30 days and not to an older or removed one, keeps its clock and
  devices across a restart, and hands a newcomer the epochs it has left.
- `src/rekey-schedule.test.ts`: the due check, the jitter, the recipient
  order and the 64 KiB cut. `src/keeper-state.test.ts`: the phase 2a fields
  round-trip, are ignored by an older reader, and are dropped one by one
  when malformed. `src/node/state-lock.test.ts`: one keeper per state file,
  and when a lock left behind is taken over.
- `src/epoch.test.ts` and `src/session-epoch.test.ts`: the rekey event
  (seal, unseal, tamper, wrong recipient, replay of an older epoch), the
  derivation per epoch, the epoch desk, and two clients where one is
  removed and can no longer decode the chat while the other still can.
- `src/node/runtime.test.ts`: the event stream, history versus news, waiting
  for activity, the listening pipeline from a track to a transcript line, a
  model brain speaking when named and whispering when told, the bound on
  agents talking among themselves, the stdio protocol.
- `src/node/utterances.test.ts`: the splitter and the arithmetic.
- `src/node/nudge.test.ts`: over the simulated relay with a recording
  sender and a fake clock, a member opts in on their signed word and is
  recorded, is not nudged while present, is nudged once away, once an hour
  at most and only after being back, opts out on the newest word, is never
  nudged for their own message, and the real sender's wrap is a kind-1059
  gift wrap only the member can open that names the keeper's key inside.
- `src/node/scribe.test.ts`: with the fixed transcriber and a deterministic
  model behind the brain seam, utterances become transcript lines,
  `!minutes` puts minutes on the `minutes` channel, a call that ends puts
  them there once and a flap does not, long minutes arrive in order across
  several messages, no model means the transcript grouped by speaker, and a
  person whose switch is off leaves nothing in either channel.
- `test/agent.spec.ts`: a real browser and a real Node agent over a real
  relay socket and a real WebRTC stack. The agent is admitted, chats,
  whispers into the panel the person can read, hears nothing until the
  person allows it, and then hears the fake microphone's tone as utterances
  that come back as transcript lines.

## Attachments

A message can carry a file, if the file was shared through Wildbloom.

Wildbloom seals a file under a fresh random key, uploads only the sealed
envelope to a Blossom server, and publishes a NIP-94 kind-1063 event that
says where the envelope is and what its bytes hash to. The key is shown to
the uploader once and goes nowhere public; passing it on is the uploader's
business. In a room, the chat is how it is passed on. `ChatMessage.attachments`
carries, for each file, the envelope's URL, its hash, the recovery key, and
the event id when one was published, and all of it rides inside the
room-key ciphertext like the words beside it. Everybody in the room can
open the file; nobody outside it can. That is not a weakening of
Wildbloom's model but the case it was built for: the key travels by a
channel the people concerned already trust, and the room is that channel.
A client that has never heard of attachments sees the text, which the
sender wrote as the caption, and nothing else.

Nothing is fetched until a person clicks. A fetch reaches the Blossom
server, which is a fact about this device and its network, and a message
from somebody else does not get to create that fact on its own. When the
person does click, the browser fetches the envelope, checks its hash
against the one the message named before the key touches it, opens it,
and shows a picture inline or offers anything else to save under the name
the envelope carries. The envelope reader (`src/attachment.ts`) reproduces
Wildbloom's format from its specification and is checked against
Wildbloom's published known-answer vectors, so the room does not depend on
Wildbloom's code to open what Wildbloom wrote.

An agent sees an attachment the way a person does: the stdio brain passes
it through whole, key included, because an agent is a member and a member
holds what the room holds. Whether it fetches is its own call.

### Dropping a file in

Nobody in a town hall wants to open Wildbloom, upload, and paste twice.
Drop a file on the chat form, or choose one in the Attach panel, and the
page does what Wildbloom would have done, in the browser, with the same
format: the file is sealed into an `FSWNENC2` envelope under a fresh
random key (`encryptEnvelope`, held to Wildbloom's published vectors byte
for byte), the envelope is put on a Blossom server with a BUD-01 upload
authorised by a signed kind-24242 event (`uploadEnvelope`), a kind-1063
event with every tag Wildbloom writes announces it on the room's relays
(`buildFileEvent`), and the result is staged exactly as a pasted share
is. A quiet room does not take that last step: no kind-1063 event leaves
the device, because the chat message about to carry the attachment
already says everything a member needs, and an announcement bare on the
relay would say what a quiet room exists to hide. Files over 256 MiB are
refused before any of that starts. The browser
seals, hashes and opens the encrypted envelope a 1 MiB record at a time, so
an APK does not require complete source and envelope copies in memory. The
key is in the staged attachment and then in the message, and nowhere else:
not in a log line, not in an error, not in storage.

Who learns what. The Blossom server learns that some device, identified
by the key that signed the upload, stored an encrypted blob of a certain
size. It does not learn the file's name, type, or contents: the envelope
is uploaded under Wildbloom's fixed name and media type, and its metadata
is inside the ciphertext. In an ordinary room the relays learn that the
same device key published a kind-1063 event naming a URL and a hash,
which is what any Wildbloom upload tells them; in a quiet room they learn
nothing at all about the file, because that event is never published
(`docs/decisions.md`, "A quiet room hides that anything was said").
Neither learns the room, because the device
key is per room and the room id is not on the event. The key that signs
both is the device key, never the participant's identity: a person signed
in with a hardware signer is not asked to press a button per file, and a
relay that watches kind-1063 events sees a key it cannot tie to a person.

New browser uploads are off by default. **Add a file → Use shared storage
instead** shows the destination and asks for explicit acknowledgement that
encrypted bytes may be publicly downloadable. The app suggests no file
server, least of all its own host: the field starts empty, with a short list
of public servers run by other people to choose from. Choosing one only fills the field.
Legacy URL preferences do not imply consent.
Editing the destination or turning uploads off removes approval; existing
files are not moved or deleted. Private Bothy storage is the intended
default, but the browser's paired, authenticated storage adapter is not
connected yet. See `docs/private-file-storage.md` for its acceptance gates.
The optional shared host still runs `/upload` and `/blossom/`
(`deploy/README.md`, "Running a Blossom server"). This browser policy does
not change explicitly configured CLI/MCP upload destinations.

## What is not done

- **WhisperX is not bundled.** `server/whisperx/` is a Python server that
  needs `pip install whisperx`; the Node side is checked against a fixed
  transcriber. The interface is one method, so anything that takes a WAV
  works.
- **A delegate cannot extend its own delegation.** Only the creator can, so
  a long-lived room wants a keeper.
- **Only a keeper rekeys.** A browser that made a room is its authority too,
  but rotating the link forgets the inviter key, so the app does not offer
  removal for a room it made itself. A room with a keeper is the case that
  needed it.
- **Mute is a request.** Media goes device to device, so an admin's `mute`
  is honoured by the target's own client or not at all. Removal enforces.
- **An agent cannot yet speak aloud.** It has no track to publish; a voice
  would be a text-to-speech source behind the same `publishTracks`.


### Reading room history without triggering requests

A stdio host can send `{"op":"history-snapshot","id":"request-id","channel":"chat","limit":50}`.
The helper returns a single `history-snapshot` event containing the request ID,
room, conversation and attributed messages, followed by the matching `ok`.
The limit is 1–200; named conversations and `agents` are supported. Reactions
and retracted messages are excluded; edits use the latest visible text. This does not replay chat events or issue commands. Consumers
must match the request, room and conversation and treat the contents as
read-only context, including messages from people who cannot command the agent.
A history window is not a complete archive. The older `history` command retains
its event-stream behaviour for compatibility.

### Stdio compatibility for external hosts

`node bin/kithmoot-agent.mjs --stdio-protocol` prints
`{"protocol":"kithmoot-agent-stdio","version":1}` and exits before reading
room configuration or creating an identity. Supervisors can probe a built client
before passing it a room invitation. The stdio brain also includes
`protocolVersion: 1` in its `ready` event, so the connected process identifies the
interface it is using.

Version 1 includes named conversations, participant addressing, acknowledgements,
approval requests and verdicts, roster, catalogue and presence commands. Extra
fields and new event types may be added within this version; consumers should
ignore unknown fields and event types. Removing a field or changing an existing
command or event's meaning requires a new protocol version. A protocol version
identifies the pipe interface, separately from the room protocol and npm package
version.

## A word in private

A person can message an agent privately. It is the same mechanism as a
private conversation between two people (`docs/messages.md`): a room of
two, whose link travels sealed to the agent in a chat message in a room
both are already in. In the web client the button is "Message privately"
on the agent's row in Room details, and it is shown only to the agent's
owner and to the room's admins.

`kithmoot-agent join` accepts those by default from the principal on its
`--owner-proof` and from the room's admins, and `--dm anyone` or `--dm off`
change that. Each accepted invitation opens the room of two beside the room
the agent was given, with the same persona and memory and a brain of its
own that answers everything said there, since in a room of two there is
nobody else it could be talking to. With `--state <dir>` the accepted
rooms are remembered in `private.json` there and reopened on restart;
without it they close with the process. An agent driven over stdio holds
one room, so it does not take private conversations; use `--brain ollama`
or `--brain anthropic`.

In the library, `RoomAgent.onInvite` hands the sealed invitation to the
driver; opening it needs the agent's participant secret (`openInvite` in
`src/dm.ts`), which the class does not hold, so the decision and the key
stay together in the driver.
