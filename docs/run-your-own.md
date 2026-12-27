# Running your own servers

KithMoot needs no server of ours. A room runs on Nostr relays, a file goes
to a file server you choose, and a call goes from device to device, through
a relay server when a network needs one. For each of these you can use a
public server somebody else runs, or your own.

A room you start carries your choices to the people you invite. Its relays
are the ones you had when you made it, and the call servers you set are
handed to everyone who joins. Carrying your file server to the room in the
same way is planned; for now each device chooses its own.

## Before you run one for other people

If anyone besides you uses a server you run, you are its operator. The law
where you and they are applies to you, not to the people who wrote the
software. In the UK, a server that takes content from whoever finds it is a
service to the public under the Online Safety Act. One used only by you, or
by people you invite, is in a different position, and the law has not
settled how it treats a small private group. The project's notes on UK law
are in
[jurisdiction-kit's GB note](https://github.com/forgesworn/jurisdiction-kit/blob/main/law/gb/online-services.md).
They are notes, not legal advice. The deploy kit says the same at the top
of its guide:
[Whoever deploys it runs it](../deploy/README.md#whoever-deploys-it-runs-it).

One limit today: KithMoot signs a room's file uploads and relay events with
a key made for that device in that room and registered nowhere, so your
server cannot yet tell your group's devices from anybody else's. A file
server or relay you run for KithMoot has to accept any key, and anyone who
learns its address can use it. Keep the address within your group, and give
the server a quota and an expiry. Group grants, which let a server accept
only the devices of people admitted to your rooms, are planned.

## Files

KithMoot seals a file on your device before it leaves, so a file server
only ever holds encrypted bytes. Anyone with a file's link can download the
encrypted copy; only the people in the room hold the key that opens it. The
server sees your device's address, when files are uploaded and fetched, and
how big they are.

Files go to the first public server below unless you choose otherwise. The
first time a device sends a file, a notice above the message box names the
server and says what it sees, and pressing **Send** uploads the file and
remembers the choice. Nothing is sent to it before that. If a later release
changes the default server, the notice appears again naming the new one.
**Settings > Privacy > Where files go** changes it: any of the public servers
below, your own server, or nowhere (you can still open files other people
send).

### A public server run by somebody else

The app lists public file servers we have checked: we can name the operator
and find its published rules or a contact, and an encrypted upload, download
and delete worked. The first is the default, and you can pick any of them.

| Server | Run by | Largest file | Checked |
|---|---|---|---|
| blossom.ditto.pub (default) | Soapbox, who make the Ditto app ([safety policy](https://ditto.pub/safety)) | 256 MB | 24 December 2026 |
| blossom.data.haus | psic4t, who runs data.haus ([terms](https://data.haus/tos.html)) | 256 MB | 24 December 2026 |
| mibo.nostria.app | Nostria, Norway ([terms](https://www.nostria.app/terms)) | 19 MB | 24 December 2026 |

256 MB is KithMoot's own limit for a file. The operator, not KithMoot,
decides what a server keeps and for how long, and none of the three promises
a time. Keep your own copy of anything that matters.

`node scripts/check-public-file-servers.mjs` repeats the check, and a daily
job runs it. blossom.yakihonne.com was the default until December 2026, when
we found it refusing everything but images, audio and video. A device that
had chosen it is asked again. Files already there still open for as long as
that server keeps them.

Other public Blossom servers may work; type one in under **My own server**.
On 24 December 2026 the servers of Primal, nostr.build, blossom.band and
nostrcheck.me refused KithMoot's encrypted files.

### Your own file server

Any [Blossom](https://github.com/hzrd149/blossom) server works if it:

- takes uploads signed as BUD-01 describes, of the type
  `application/vnd.forgesworn.encrypted`;
- lets the app's site upload and download across origins (CORS);
- serves a file by its hash, and deletes it on a signed BUD-02 request, so
  **Leave and tidy up** can remove what your device shared.

KithMoot's deploy kit sets one up on a Linux box: blossom-server-ts behind
Caddy, with a fixed-size quota, a 270 MiB cap per file and an expiry 90 days
after a file was last fetched. See "Running a Blossom server" in
[deploy/README.md](../deploy/README.md). Then type its address under
**Settings > Privacy > Where files go > My own server** and press **Use this
server**. People who open your files connect to your server.

KithMoot asks the server whether it takes files from your device (BUD-06,
`HEAD /upload`) before it uses it. Nothing is stored. If the server answers
but doesn't say, KithMoot uses it and tells you to send a file to find out.

#### Wildbloom Node

[Wildbloom Node](https://github.com/forgesworn/wildbloom-node) takes files
only from people you let in, and other people can open them only if it has an
address they can reach. A Tor address, or one that works only on your own
computer, won't do.

1. In Wildbloom Node choose **Direct** and set **Public Blossom URL** to an
   `https://` address that leads to it through your own HTTPS proxy.
2. In KithMoot type that address under **My own server** and press **Use this
   server**. Your node refuses, because it doesn't know this device yet.
3. Press **Copy line for Wildbloom**, paste the line under **Friend grants** in
   Wildbloom Node, and press **Save and restart**.
4. Go back to KithMoot, which asks again.

Without the desktop app, start `wildbloomd` with `--friend-grant` and the same
line. Each device has its own line: a public key made for this, how much it may
store (5 GB) and when that ends (a year later). The key signs uploads to your
own server and their deletes, and no public server sees it. When the year is
up, or if you remove the line, the next file you send is refused with a **Let
this device in** button beside it. A node in group mode serves only the rooms
that list it, so it can't be used this way.

If you deploy KithMoot itself on your own domain, build it with
`VITE_KITHMOOT_FILE_SERVER` set to your server's address and it becomes that
build's default, in place of the public server. It is never a ForgeSworn
host, and a person still sees the one-time notice naming it before anything
is uploaded.

## Relays

Rooms start on three public relays run by other people unless you change
them: relay.primal.net, relay.ditto.pub and nostr.data.haus. To add your
own, open **Settings**, **Connections**, **Nostr relays**. A room you start
keeps the relays you had at the time, and every member uses them for that
room, whatever else they have set. A room made on KithMoot's earlier defaults
uses today's as well. If one of a room's relays stops answering, the person who
made the room is offered a working one for everyone, under **Nostr relays** with
the room open.

| Relay | Run by | Quiet rooms | Checked |
|---|---|---|---|
| relay.primal.net | Primal Public Relay | Yes | 26 December 2026 |
| relay.ditto.pub | Ditto Relay | Yes | 26 December 2026 |
| nostr.data.haus | data.haus nostr relay | Yes | 26 December 2026 |
| offchain.pub | offchain.pub | No | 30 October 2026 |
| nostr.oxtr.dev | 0xtr relay | Yes | 21 October 2026 |

The first three are the defaults. All are free, name a contact, support
NIP-40 expiry and held KithMoot's room messages when last checked. On 26
December 2026 offchain.pub and nostr.oxtr.dev answered servers but not a UK
home line, so neither is a default. "Quiet rooms" means the relay held and
served gift wraps without sign-in. On 1 October Primal kept a room invitation for under a day; a room
writes to all of its relays, and the device that made a link signs its
invitation again while the room is open. The list and its criteria are in
`src/public-relays.ts`.

Left out on 21 October 2026: nos.lol and nostr.mom (unreachable, and one
host), relay.nostr.net (stopped answering hours after it became a default),
relays that name no contact, relays that ask for payment or sign-in, relays
that did not answer or errored, and purplepag.es, which holds profiles only.

Most relay software keeps events of any kind unless told otherwise, which
is what KithMoot needs; [strfry](https://github.com/hoytech/strfry) and
[nostr-rs-relay](https://github.com/scsibug/nostr-rs-relay) are two. Keep
one public relay beside your own: a member who cannot reach yours still
finds the room, and a quiet room hides its traffic among a public relay's.

The limit above applies here too: for now your relay has to accept any key.

## Calls

Most calls go straight between devices. Some networks need a relay server
(TURN) in between, and without one roughly one call in five may not
connect.

Under **Settings**, **Connections**, **Call relay (TURN)** you can enter
your own relay's addresses, username and password on each device. Save,
then leave and reopen the room; existing invitations work. Credentials stay
on the device and are never added to the room link. The separate STUN
field supplies address-discovery servers to rooms you create.

See [Your own relay for a one-to-one call](private-call-relay.md) for a
small private coturn setup and local transport checks. The full deploy kit
also supports TLS and a credential service: see "Deploying coturn and the
credential service" in [deploy/README.md](../deploy/README.md). Distributing
member-specific relay credentials through the room is still future work.

## Group storage nodes (experimental)

### Share storage from an existing room

The owner can set up a separately operated group server in the web or desktop
app. The app ships without a room storage address. Android can use the signed
setting and its own device grants. Make sure everyone has a compatible client
before switching. An older client may still use its personal file settings.

1. On the device that holds the room authority, open **Room info → Privacy and
   connection → Files and voice notes**. Keep using that device to manage the
   room. It keeps a local record of the grants it issues. Avoid clearing its
   site data. Do not run another issuer for the same room.
2. Give the operator the **public** enrolment shown there. On a group-mode
   Wildbloom node supporting room scoping, replace the quota placeholder in
   `--group-keeper <authority>:<bytes>:<room>` with the total room limit.
   Retain other rooms' enrolments. Keep personal storage separate. No room
   link, private key or file recovery key belongs on the server.
3. Enter the HTTPS address and a limit in MiB **per device**. Choose either
   the whole room (including future members) or your own identity and a
   specific mutually verified Kith or Kin contact. To use the latter, open
   the room together with the same identities verified in Signet. Share
   current tiers, checks and blocks with the managing device. Verify the key
   beside the name. A room title or contact card alone cannot grant access.
4. Choose **Use my storage**. Check the host and send and play a short note
   in each direction. Both clients need outbound access to the room transport
   and to the HTTPS server. No incoming port is needed for a voice note.
   If a server is down or refuses a grant, uploads stay on hold. Older
   attachments stay at their original locations.

A contact invitation ends after 30 days, including on a device added later.
A stale or incomplete Signet projection pauses new grants. A confirmed block
or downgrade triggers revocation when the issuer is running and can reach
the node. Open the room regularly to process changes. Other members still see
the chat and attachment descriptions. Use a separate two-person room for a
private conversation. The contact list and the reason for access stay local.

**Turn files off** publishes an empty list. This stops new uploads on clients
that receive the update. It doesn't delete earlier data or recall downloaded
files. Outstanding grants can stay valid until revocation reaches the server
or the grants expire. To issue a fresh invitation, check the contact again
and re-enable storage. Keep the old node reachable for pending revocations.

### Check a voice-note reader

After `npm run build:lib`, run
`node test/fixtures/voice-note.mjs /tmp/example-voice` with a new directory
and Playwright Chromium installed. The generator records synthetic WebM/Opus
and checks the first tone, gap, second tone and encrypted round trip. Give a
test reader the descriptor in `note.json` and serve the adjacent hash-named
file from its local fixture transport. The address is intentionally invalid.
The descriptor contains a disposable file key. Confirm playback waits for
your action, seek to 1.15 seconds for the higher tone, then seek to zero
and listen for the lower tone. Remove the fixture after use.

### Operate a command-line keeper

A room's keeper can be told of a group's own storage nodes, so that a node
serves only the devices the keeper has admitted. A node is `wildbloomd`
started with `--group-mode` and `--group-keeper <authority key>:<ceiling>`,
and `--server-name` set to its host name; the keeper is started with
`--group-node <https://that-host>` (`http` only for a node on the same machine) and `--group-bytes <n>`, and `--state`
(see `agents.md`, "Group storage grants", for what it signs and when). The
contract both sides follow is wildbloom-node's `docs/GROUP-GRANTS.md`.

The nodes are also listed in the room. The keeper signs them, in the order
given and at most eight, into the room's invitation and into a `storage` control
op; a restart with different flags changes the list, and with none refuses to
start while the room (or `<state>.grants`) still names nodes. To stop listing
them, start the keeper with `--group-withdraw` (with `--state`, not with
`--group-node` or `--group-bytes`; add `--group-reset` to move an unreadable
ledger aside): it signs an empty list, mints and renews nothing more, and still
revokes at the nodes in `<state>.grants` when somebody is removed. Do not run
an older keeper on a state that has used group nodes: it drops the list from
the state, and the nodes then go unrenewed and unrevoked.

The list is the rule for clients: a client that implements group storage keeps
a listed room's files on its nodes, keeps them off when the list is empty, and
never falls back to a public file server. The library (`GroupStorage`) and the
web and desktop apps do; agents do not upload files yet.

In the web and desktop apps, a room that lists nodes sends every file to the
first listed node that takes it, with no notice about a public server and no
choice written down, whatever the person chose for their own files. A device
needs a grant from the keeper first. Until it has one, or while every node is
down, the file is sealed and held in the page's memory, the message waits in the
outbox as "Waiting for the group's storage.", and the page warns before it is
closed (a held file is not kept across a reload, and a file waiting in a draft
is kept while the draft is, across a visit to another room). Leaving a room with
such a message waiting asks first, because it and its files would be lost; Delete
on the row stops an upload that is still going. A problem that waiting will not
mend (the device's clock is wrong, its grants have ended, every node gives files
to anyone) is said in its own words and not tried again on a timer. An app uses `https` nodes only:
a node on `localhost`, on a LAN address or behind an onion address cannot be used
from a browser, so a group that wants to share files from browsers needs a node
with a TLS name. An app also refuses a node that answers a read without a token,
and says so. A room whose list is empty (`--group-withdraw`) keeps files off with
"This group has no storage right now."

The keeper does not run a node, and nothing here makes a node public: a node in
group mode refuses everyone the keeper has not named, and every read needs a
signed token. A node must answer a browser's preflight (`Authorization`,
`Content-Type`, `X-SHA-256`, `Range`; `GET, HEAD, PUT, DELETE`) and expose
`X-Reason`, which `wildbloomd` group mode does. To let a browser tell a wrong
clock from a refusal it must also expose `Date`, which `wildbloomd` does not yet:
without it a device with a wrong clock sees its tokens refused and keeps waiting.

## Planned

A switch in the desktop app to keep a group's files on your own computer,
closed to everyone but the group, with other members' computers holding
extra copies if they choose.
