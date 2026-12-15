# Hosts on a KithMoot node

A **host** is somebody the node's owner lets open rooms on the owner's node.
The owner sends the node a signed **host grant** naming the host's key and the
limits. The host then enrols rooms as the owner does, and their guests join as
any node-room guest does.

**A host's enrolment is the owner's request: the same path and the same body,
differing only in who signs it.** Signed by the owner, `POST /node/v1/enrol` is
accepted as before. Signed by any other key, it is accepted only while that
key holds a live grant, and within the grant's limits. A host may not set
`existing`. Once hosting is on, whether the signer may enrol at all is settled
before the body is parsed, so a stranger who sends a malformed body is told
403, not 400. The room limit is weighed with the room, so an enrolment repeated
after a lost answer is answered as the first was.

The node gains no authority over a hosted room. It never holds a room key or
a room's authority key, and it publishes nothing in a room.

**The guarantee: a revoke always wins.** After the owner's revoke or
close-room message, or seven days after a grant's expiry, the host's rooms
lose access whatever state a room or any operation on it is in: the relay
stops listing the room and erases its events, and the room's registration
with the call service is removed. Stopping a host never depends on the node
being ready.

Hosts are people the owner chose. The limits below are against accident and
overuse first, and against malice only as far as "What is bounded, and what is
not" says.

The kinds below are provisional numbers awaiting assignment.

## Who may send host messages

The node's paired owner: the one key set by `pair` and the signed
`POST /node/v1/claim`. Only that owner can reconnect a paired node.

When reconnecting at a different address, a client can check the saved service
key before sending a pairing code. Send an anonymous JSON
`POST /node/v1/move-proof` with just `{"nonce":"…"}`, a fresh 32 random bytes
as 64 lower-case hex characters. The reply is `{"v":1,"sig":"…"}`.
The service key signs the SHA-256 digest of the UTF-8 bytes of
`JSON.stringify(["kithmoot-node-move-v1", origin, nonce])` with BIP340.
The signature is lower-case hex. The origin comes from the node's configured
HTTPS address. Verify with the saved key and the exact proposed origin and
discard the nonce after this attempt. This proof neither consumes the code
nor changes ownership. It lets the client recognise a service key at a
new address. The ledger still binds its identity to the configured hostname,
so copying a database to a different hostname is not a supported migration.

Hosting is on from the first host message the owner has applied, and stays on
for as long as the node holds any grant or block record. Until then a
stranger's enrolment is refused 403 `owner-required` as on any node, and the
host paths answer 404 to every signed request but the owner's. A request with
no valid proof is refused 401 on these paths as on any other. A node that has
never hosted answers every request it took before exactly as it did. `GET
/node/v1/info` says `"hosts": true` on every node built with this interface;
it says what the node can do, not that anybody holds a grant.

## Paths

All are `POST` with a JSON body and the node's usual signed request proof
(kind 27235).

| Path | Signer | Body |
|---|---|---|
| `/node/v1/hosts/events` | owner | one signed host message, at most 16384 bytes |
| `/node/v1/hosts/report` | owner | `{}` |
| `/node/v1/hosts/mine` | a host | `{}` |

A host message has empty `content`, a `created_at` no more than 300 seconds
ahead of the node's clock, and exactly the tags listed for its kind, each once
and each a pair of strings. Numbers are decimal with no sign or leading zeros.
The `keep` tag is the node's service key, so a message for one node is refused
`not_allowed` by another. The node sets no limit on a message's age: an old
one is `stale`.

A message the node understands is answered 200 with
`{"v":1,"status":"applied"|"refused",…,"reason":"…"}`, never an HTTP error.
Reasons: `stale`, `malformed`, `revoked`, `conflict`, `too_many`,
`expiry_too_long`, `expired`, `not_allowed`, `unknown_room`.

### 27670: host grant

| Tag | Value |
|---|---|
| `keep` | the node's service key |
| `grant` | 32 hex, the same for the life of the grant |
| `p` | the host's key |
| `rev` | 1 or more; the highest wins |
| `state` | `active` or `revoked` |
| `rooms` | 1 to 20 open rooms |
| `guests` | 1 to 200; a room holds at most this many devices and one more |
| `storage` | bytes of files allowed across the host's rooms, 0 to 1099511627776 |
| `expiration` | unix seconds, later than now, at most 366 days ahead (300 seconds are allowed for clocks) |

`revoked` carries none of the last four. `storage`: 0 means no files. The node
records the value and does not enforce it yet.

- The same `rev` with the same contents is `applied` again. A lower one, or
  the same with other contents, is `stale`; the answer carries the `rev` held.
- `revoked` is final for that `grant`. A later `active` is refused `revoked`.
- One live grant for each host (`conflict`), 16 live grants on a node
  (`too_many`). `p` may not be the node's service key or its owner.
- After `expiration` the host can open no room and admit no new device. The
  host's rooms close seven days later, unless a higher `rev` extends it first.
- On `revoked` the host's rooms close at once.

### 27671: block a key

Tags `keep`, `p`, `rev`, and `state` (`blocked` or `clear`). While a key is
blocked every signed request from it is refused 403 `key-blocked`, it cannot
enrol a room, and a room grant naming it as the device is refused.

What it reaches: a host's own key, and a room device key the owner already
knows. A guest's device key is made for one room and is shown to the owner
nowhere, so there is no practical way to block a guest today; the host
declining or removing them, or the owner closing the room, is the control. A
block does not close rooms. The owner cannot be blocked.

### 27675: close one room

Tags `keep`, `grant`, and `room` (the id from the report). A repeat is
`applied`. An id never issued under that grant is `unknown_room`, as is one
the owner has since taken for a room of their own.

## Report, and what a host can read

`/node/v1/hosts/report` answers the owner:

```json
{"v":1,"keep":"<service key>","grants":[
  {"grant":"<32 hex>","host":"<64 hex>","rev":3,"state":"active",
   "rooms":2,"guests":3,"storage":0,"expiration":1800000000,
   "open":[{"id":"<32 hex>","guests":1}]}
],"blocks":[{"p":"<64 hex>","rev":1}]}
```

`state` is `active`, `grace` (expired, rooms still open), `ended` or
`revoked`. A room's `id` is a label the node makes from a private salt, not
the room's id. `guests` counts devices holding a live room grant, less one:
one person with two devices counts twice, and nobody is named. The node cannot
tell the host's device from a guest's, so the one place set aside for the host
goes to a guest when the host has no device in the room.

`/node/v1/hosts/mine` answers a host with their own
`{"v":1,"state":"active"|"grace","rooms":2,"guests":3,"expiration":…,"open":1}`,
or 404 `host-grant-required`.

## Refusals a host or guest meets

| Where | Status | Code |
|---|---|---|
| enrol | 403 | `host-grant-required`, `host-grant-revoked`, `host-grant-expired`, `key-blocked` |
| enrol | 429 | `host-room-limit`, `host-node-full`, `too-many-rooms` |
| a room grant for a new device | 429 | `host-guest-limit`, `host-node-full` |
| a room grant for a new device | 403 | `host-grant-expired`, `host-grant-revoked` |
| renewing a device's room grant | 429 | `host-renewal-limit` |
| a keeper's close of a hosted room | 429 | `host-node-full` |

Removing a device already in the room is never limited. A host is refused 409
`room-closed` for a room id closed under a grant, for as long as the node
remembers it: about 400 days, or until the owner takes the id. `too_many` on a
host message also covers the node's limit of 1024 grant records and 1024 block
records.

`POST /node/v1/operation` is the owner's alone, as before. A host learns that
a room has closed from `/node/v1/access` (see Closing).

## What is bounded, and what is not

A node has limits of its own, whoever opened the rooms. Rooms opened by hosts
may use three quarters of each between them; the rest is always the owner's.

| What | Node | Hosts, together | Past it |
|---|---|---|---|
| rooms | 32 | 24 | 429 `host-node-full` |
| devices with a live room grant | 512 | 384 | 429 `host-node-full` |
| room grant records | 4096 | 3072 | 429 `host-node-full` |
| closing operations a keeper asked for | 4096 | 3072 | 429 `host-node-full` |

| What, for each grant or hosted room | Limit | Past it |
|---|---|---|
| open rooms | the grant's `rooms` | 429 `host-room-limit` |
| rooms opened in any 24 hours | four times `rooms`, never fewer than 8 | 429 `host-room-limit` |
| devices in a room | `guests` and one more | 429 `host-guest-limit` |
| room grant records in a room, live or revoked and not yet expired | four for each device place, never fewer than 16 | 429 `host-guest-limit`; clears as removed devices' grants expire |
| renewals of one device's room grant | one in five minutes by the node's clock | 429 `host-renewal-limit`; the same renewal passes later |

Whatever hosts do, the owner can always open 8 rooms and admit 128 devices.
Where a node is set to fewer rooms the share is three quarters rounded down,
so a node set to one room accepts a grant and hosts nothing.

A close the node begins itself is never refused for want of room among the
operations, and one on a hosted room leaves no record once done: nobody was
given its id. A room whose grant is revoked or ended takes no new room grant
record while it waits to be closed. In the pass that registers rooms with the
call service the owner's rooms are walked first, so a shortfall in its write
budget falls on hosted rooms.

The share, the multiples, the floors and the five minutes are first guesses,
each a named constant (`HOST_SHARE`, `HOST_RECORDS_PER_PLACE`,
`HOST_RECORDS_FLOOR`, `HOST_ROOMS_A_DAY`, `HOST_ROOMS_A_DAY_FLOOR`,
`HOST_RENEW_SECONDS`), and are the node author's to tune.

What is not bounded: the node registers every room with the call service in
one pass, from one write budget, and with the relay in one request. A host who
sets out to can still degrade calls for the whole node until stopped. Renewals
and expiries timed across many hosted rooms load the shared budget, and any
error from the call service on one room's registration or removal fails the
pass for every room, so the node answers not ready. A hosted room whose close
is waiting on the relay's purge does not make the node unready; one waiting on
the call service does. The remedy is to stop the host, which always works.

## Closing

The grant decides when; the existing closer does the closing. A revoke, a
close-room message and the end of the seven days each begin the same ledger
operation an expired room uses: call access is removed, the relay drops the
room's connections and erases its events, and the node forgets the room. The
publishing step is skipped, because the node holds no authority to sign a
closure. From the moment a hosted room is due to close it is left out of what
the node registers with the relay and the call service, whether or not its
close has begun. A close the room's keeper had begun does not hold the node's
back: the node cuts its wait short.

Members therefore learn it from the node, not from a signed statement:
`POST /node/v1/access` answers
`{"state":"closed","closedAt":…,"proof":null,"by":"keep"}`, which the library
returns as `{ state: 'withdrawn' }`. The node goes on answering so for 90
days, as long as any room grant could still be in date. An app stops using
the room and says the node closed it. It does not delete the member's copy:
only the keeper's signed closure authorises that.

## What the node holds about a host's guests

This is not a no-metadata claim. Whoever runs the box can read, from its
files: each hosted room's id, the room's authority key and end date; each
admitted device's room device key, with its grant and expiry; the host's key,
limits and which rooms are theirs. The relay holds the room's events as
ciphertext, with their sizes, times and the device key that sent each. The
call relay and the web front see devices' IP addresses and when they connect.

The node never has message or call content, the keys of the people behind the
devices (a device's credential is sealed to the room's authority), names or
contacts. A device key is made for one room, so it does not link a guest
across rooms.

The node writes a line when it refuses a host request from a key that proved
itself, with the path and the reason and nothing else, and at most one line a
minute for each path and reason. The line covers the host paths and enrol; a
refused room grant or keeper's close writes none. The limit is there because
any key can sign a request, and none may fill the log. A request nobody
signed, one refused for its rate, and one from a blocked key write nothing.

## Known gaps, and what is not defended yet

- **Enrolling somebody else's room.** Enrolment does not prove control of the
  room's authority key, for the owner or for a host. A host who knows a room's
  id, as any member does, can enrol it before the owner, naming any authority.
  The node does not let that fool or bar the owner: the owner's enrolment of a
  room a host holds is refused 409 `room-hosted`, not answered as enrolled,
  and once a hosted room has closed, however it closed, the owner can enrol
  that id. One host can still take a room id before another. The lasting fix
  is for an enrolment to carry the authority's signature; that changes the
  enrol body and is an open question for the node's author.
- **The operations share.** One host can use the whole hosts' share of closing
  operations, and then another host's keeper is refused a close for up to 30
  days. Their rooms still end by their `ends` or by the node.
- **A fast phone clock stops a guest asking.** A guest's request to join ends
  ten minutes ahead by the phone's clock, and the node's relay takes one that
  ends no more than ten minutes ahead by its own. A phone a second fast cannot
  ask to join any node room. This is so without hosts too; the fix is in the
  clients and is proposed separately.
- **Not defended yet.** TURN allocations and bandwidth, and the relay's disk,
  have no hosts' share in the node's code. Not established: whether a lapsed
  lease cuts live TURN allocations and credentials already issued, and whether
  the purge of a large room fits the relay's five-second timeout. The room
  recap code was not reviewed for hosting. Seen on two phones, with a call
  running in a hosted room when the host was stopped: the node's relay dropped
  both phones' connections within about a second and each phone left the call
  by itself. A client altered to ignore that is untested. The owner's
  control over all of these is the room and guest limits in each grant, and
  revoking.

## State

The ledger gains tables for grants, hosted rooms, the closing operations and
last renewals on hosted rooms, and blocks. Its schema version is unchanged
until the first host message is applied; it then becomes 4, and an older build
refuses to open it.

What differs from the node before this change, on a node that never hosts:

- Three new paths exist. Unsigned or malformed, they are refused 401, 415 or
  413 as any path is, where an unknown path was 404.
- The five tables are created empty at start, each signed request looks up
  whether its key is blocked, and each tick looks for hosted rooms to close.
- A ledger at schema version 4 is opened.
