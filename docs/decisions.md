# Decisions

Design questions the implementation had to settle, and why it settled them
that way. Recorded here because the reasoning is not recoverable from the
code, and a later reader deserves the trade-off rather than the outcome.

## The roster stays on an ephemeral kind

`KINDS.ROSTER` is 20461, inside NIP-01's ephemeral range. Relays are not
required to store it, and the ones we use do not.

The alternative was an addressable kind (30xxx, keyed on the device pubkey
and the room id), which relays do store and replay, so a device joining late
would simply be sent everything it missed.

We kept it ephemeral for two reasons.

**Presence is live state.** A stored roster entry is a claim that somebody is
in a room they left an hour ago. Nothing about a stored entry expires on its
own, and the device that published it may be off, asleep or gone. Replaying
it is not history, it is a lie about the present.

**A stored entry is a durable public record of room activity.** The room id is
derived from a secret and the roster is encrypted to the room key, but a relay
still sees the opaque id, timing, volume and device pubkeys on events it
carries. An addressable event would preserve that metadata indefinitely.
Keeping presence ephemeral bounds the record; it does not make metadata
invisible.

The cost is that a late joiner is never sent what it missed, so the roster
has to make up for it in the protocol: **arriving devices announce, devices
already present answer.** An answer carries `reply: true` inside the
ciphertext and never provokes another answer; a device we already knew about
is not an arrival; and our own entry echoing back is not one either. Answers
are jittered so a large room does not stampede a relay when somebody joins,
and coalesced so twenty simultaneous arrivals cost each existing device one
answer rather than twenty.

This is the pattern the sibling RelaySwarm project settled on for the same
question.

## A join link is an invitation, not the room traffic secret

This section describes **v2 temporary meeting invitations**.  Persistent
groups now use an explicit v3 stored invitation and durable device
membership; see [Persistent groups](persistent-groups.md) for the different
availability and bearer-capability properties.  V2 rooms are not silently
made persistent.

The original v1 fragment carried the 32-byte room secret directly. That made
joining wonderfully simple, but it also made the link permanent cryptographic
membership: copying it once was enough to decrypt and publish room traffic for
as long as that room secret lived. Calling a replacement URL "rotated" could
not change that fact.

New links are version 2. They carry a random bearer plus a fresh root inviter
pubkey. A prospective member publishes an ephemeral request encrypted under a
key derived from the bearer. A current responder answers with the room secret
in a NIP-44 envelope encrypted to the requester's one-use pubkey. Its event
signature is authenticated by a delegation chain rooted at the inviter key in
the link. Possessing the link is enough to be admitted, but it is not enough
to nominate a responder or passively derive the room traffic key.

The creator answers directly. Every accepted grant also delegates the
requester's one-use key for this invitation, so that browser or Android device
quietly answers the next arrival. The chain is bound to both the
bearer-derived invitation id and the derived room id, so a delegated member
cannot substitute a different room secret for a newcomer. It is capped at
sixteen hops, expires no later than twelve hours after the creator-rooted
grant, and never carries the creator's private key. The
creator can therefore leave without making itself an admission server, while
delegation remains bounded rather than silently permanent. A long-lived room
needs the creator to refresh the public invitation before that horizon or
before the depth cap is reached.

Rotation uses the missing half of that design: a regular, stored retirement
event signed by the root inviter. Online delegated responders stop as soon as
they receive it; an offline responder sees the tombstone from a relay when it
reconnects and retires rather than intentionally reviving the old link. This
is cooperative retirement, not cryptographic eviction: anyone already
admitted holds the room secret and can always disclose it outside KithMoot.

The root inviter's private key and room secret are kept locally for twelve
hours so the creator can reload or reopen the room without stranding links
already sent. A joining tab caches its granted room secret and delegated
responder key only for that tab's session. Legacy v1 links remain accepted
during migration and retain their old security properties.

**Rotation has a deliberately narrow meaning.** It tombstones the old
rendezvous, forgets its local inviter key, and starts a fresh one while the
live room keeps the same traffic key. Cooperative current clients stop
answering the old link. Anyone already admitted has necessarily learned the
current room key, so rotation cannot stop a malicious former member sharing
that key and does not remove them. Member removal requires a room epoch
change; that remains separate work.

**The metadata is explicit.** A relay sees the invitation id, the one-use
requester pubkey, each responder event pubkey, timing and event volume. The
request, response, delegation chain and room secret are encrypted. The HTTP server and ordinary
link-preview fetchers receive none of the fragment. The messaging platform
carrying the link still sees it unless that conversation is end-to-end
encrypted; the fragment is not a defence against the channel a person chose
to send the capability through.

## The access policy rides the join URL, not a room descriptor event

The design's open question 5 asked whether room config should live in an
addressable descriptor event encrypted to the room key, or wholly in the URL.
For the access policy, it is the URL.

**Agreement has to be structural.** A policy that is a per-client constructor
argument is not a gate: two members can simply disagree about it, and the one
who disagrees hardest wins. The URL is the capability - everyone who joins
holds the same fragment, therefore the same policy bytes - so agreement costs
nothing and depends on no relay.

**A descriptor raises a trust question we cannot yet answer.** If the policy
lives in an event, something has to say who may sign and replace it. That
means naming a host pubkey, which would have to travel in the URL anyway - at
which point the descriptor's only remaining value is being changeable
mid-room.

**And it would be another durable artefact**, for the same reason the roster
avoids one.

The cost, stated plainly: **the policy cannot change mid-room.** A different
rule means a different link. That is acceptable while rooms are ephemeral and
the config is small. It stops being acceptable in stage 3, when forwarders
and TURN lists need to change while a call is running - so the descriptor
question should be reopened then, for that config, on its own merits.

**Enforcement is member-side and capability-wide.** Every member evaluates
every other member's tier before accepting its roster entry, durable chat or
room descriptor. A signal can only act on a peer created from that admitted
roster; an assist request performs the membership check directly because it
acts without creating a peer. The joiner's own check at `join()` is a courtesy
that fails fast; it proves nothing to anybody else, because a modified client
can skip it. The gate is meaningful only because every receiving boundary
checks independently.

A kindred proof is signed over the participant, room id, tier, expiry and a
random nonce. It is therefore a room-scoped grant, not a bearer relationship
statement reusable in another room. Durable chat checks the proof at the
message's signed send time, just as it checks the device credential then, so
valid history does not become unverifiable merely because both grants later
expire.

## Pairing transfers a credential, never the participant key

A device credential names the device it authorises, so the primary device
cannot mint one until it knows the second device's pubkey. That makes pairing
a two-step exchange rather than a link.

The link carries the ordinary bearer invitation plus a one-off **pairing
code**, and nothing secret to the person. The secondary first obtains the
room secret through the invitation rendezvous, then generates its own keypair
and publishes a request on the room-key channel proving it holds the code;
the primary confirms with the person, then publishes a room-scoped credential
that expires in twelve hours.

The code is sent as `sha256(domain : code : roomId : device)` rather than in
the clear, because everybody in the room holds the room key and can read the
request. A member who intercepts it learns a hash over somebody else's device
pubkey and cannot produce the equivalent for their own.

Whoever holds the link can pair - that is what a link is for. What they get
is one room for a few hours, not the participant's Nostr identity for ever.

## Forwarders and ICE ride a room descriptor event, not the join URL

The access-policy decision above closed by saying the descriptor question
should be reopened in stage 3, "when forwarders and TURN lists need to change
while a call is running". Reopened, and answered: **they do, so they get a
descriptor.**

The two pieces of config are not alike, and the difference is what decides it.
The access policy has to be *agreed*: if two members disagree about who may
enter, the one who disagrees hardest wins, so agreement has to be structural
and the URL - which everybody who joins holds identically - is the only place
that is free. Forwarders and ICE servers have to be *current*: a forwarder
that has gone away, or one somebody stood up ten minutes into the call,
cannot be fixed by sending everybody a new link and asking them to rejoin.

So `KINDS.DESCRIPTOR` (20465), encrypted to the room key, ephemeral for the
same reason the roster is - a stored descriptor is a durable public record
that the room exists. A relay sees the room id and nothing else.

**Who may write one.** Any device holding a valid, unexpired credential for
the room. Last valid writer wins, ordered on `updatedAt` with the roster's
clock-skew bound so nobody can pin their own list in with a year-3000 stamp.

That is deliberately weaker than naming a host, and the weakness is stated
rather than hidden: **any member can point the room at a forwarder of their
choosing.** What stops that mattering is the next decision - media through a
forwarder is encrypted under a key derived from the room key, and no
forwarder is ever given the room key. The worst a member wins by winning this
race is the choice of whose bandwidth pays, not access to anyone's media. A
host role would narrow it further, but it would have to name a host pubkey in
the URL, and that is a larger change to the capability model than this config
is worth.

## A forwarder entry cannot carry the room key, structurally

`ForwarderRef` is `url`, optional `pubkey`, optional `label`. Both
`encodeDescriptorEvent` and `decodeDescriptorEvent` **project** every entry
onto exactly those three fields rather than validating them.

The difference matters. A validation - "reject an entry with a `roomKey`
field" - only works if somebody thought of that field name. A projection
copies out three named fields and physically cannot carry a fourth, whatever
it is called, whoever wrote it, and whichever implementation produced it.

The `roomDescriptor/forwarder-extra-fields-stripped` interop vector exists to
hold a second implementation to this: its plaintext genuinely carries the
room key inside a forwarder entry, and a decoder that passes the JSON object
through returns it. That decoder passes every other vector in the file.

## An identity is a pubkey and one `signEvent`, and that is the whole of it

The participant key signs exactly one thing: a device credential, one small
event per room. The device key signs the roster entries and the gift-wrapped
signalling; the room key encrypts the roster, the chat and the descriptor.
Nothing else ever needs the participant.

That narrowness is what makes an external signer practical, so
`ParticipantIdentity` is deliberately that shape and nothing more: a pubkey
and an async `signEvent`. A locally generated key (`localIdentity`) and a
signer reached over NIP-07, NIP-46 or NIP-55 both satisfy it, and no other
part of the protocol can tell which it has.

`signEvent` returns a promise because a remote signer is a round trip: an
extension prompt, a relay hop to a bunker, a tap on a phone. That rippled
through `createDeviceCredential`, `RoomSession.issueDeviceCredential` and
`hostPairing`, all of which became asynchronous rather than blocking. In
`hostPairing` specifically the mint runs off the subscription handler, so a
signer that refuses or never answers leaves the request unanswered rather
than throwing inside a relay callback. The secondary re-sends until it times
out, which is the recovery a dropped grant already had.

**What comes back from a signer is checked against what was asked for.** A
signer is trusted to hold the key, not to be correct: `createDeviceCredential`
compares the returned event's signing key, kind, content and tags against the
template, and verifies the signature, before it will call the result a
credential. `created_at` is deliberately not compared: some signers stamp
their own, it is inside the signature either way, and nothing decides
anything on it. The `expiration` tag is what bounds a credential, and that is
compared.

## A display name is a label on a pubkey, never a substitute for one

Rendering a participant as `2f74cb07ca1a…` is unusable by people, so a roster
entry carries a `name`. It is **self-asserted**: anyone can type anything,
nothing checks it, and there is no way to make it otherwise without inventing
a registry, which is the thing this project exists not to have.

Three consequences follow:

**A name never renders alone.** A short pubkey goes beside it everywhere, on
tiles and in chat. Without that, two people called "Robin" are
indistinguishable and impersonation is free. With it, impersonation is
visible, which is the most a system with no registry can offer.

**A name is attacker-controlled text.** `sanitiseDisplayName` strips every
Unicode "other" character (controls, bidirectional overrides, zero-width
padding), collapses whitespace and caps the result at 32 code points, on
encode *and* on decode. Encode, so this implementation never publishes one;
decode, because no other implementation is obliged to have bothered.

**Markup is kept as literal text, on purpose.** A filter that strips `<`
would mangle a name somebody will legitimately type, and would still be the
wrong defence: what makes markup safe is that a name never reaches
`innerHTML`. That is held by a guard test over `app/src/main.ts`, in the same
shape as the `Buffer` guard, rather than by a filter pretending to be one.

The name rides with a chat message as well as in the roster, for the same
reason the credential does: chat is durable and the roster is ephemeral, so a
message read out of history was sent by somebody who may be in nobody's
roster now.

## A kind-0 profile is a fact about a key, not a check on a name

Nothing on the wire distinguishes a real Nostr identity from a participant
key a browser generated a moment ago. The two are the same 32 bytes, and no
protocol change could tell them apart without a registry.

Each room participant can provide their own signed kind-0 event through
encrypted presence. The client checks the signature against the participant's
key before displaying the name or the `nostr` label. The participant may also
include a bounded crop of their photo as a separate room assertion. Clients
display the supplied pixels locally. Quiet rooms use their own room identities
and omit these profiles.

Room membership, chat, call and room list views do not ask relays for room
participants' profiles. A kind-0 query would expose those keys in plaintext.
Fetching a profile picture or checking a Nostr address could also disclose a
visit to a host picked by the profile author. Profile settings governs public
lookups for People and the Nostr inbox. The local signed-in account can bring
its own cached profile to a room or paste the signed event into **How you
appear**. Opening a private node room pauses public profile lookups, including
the local account's.

It is deliberately never called "verified". A kind-0 `name` is self-asserted
in exactly the way a typed name is. It says "the holder of this key calls
themselves Robin", and the only difference is that the key is persistent and
has a history. That is worth something. It is not proof of a person, and
the interface does not imply it is.

## Departure is a stated fact, not a guess from an empty entry

The wire format had no departure message. A leaving device published an
entry claiming nothing and publishing nothing, which released a singular
role at once, and everybody else waited out `PRESENCE_TTL_SECONDS` before
the tile went. Seventy-five seconds is not only slow to look at: for that
whole time every other device's mesh was escalating its route ladder - a
volunteer, then a forwarder, then TURN - chasing a device that had gone.

The fix could have been "an empty entry means gone". It is not, because a
device that joins with its camera and microphone off publishes exactly the
same empty entry and is very much in the room. So the farewell carries
`left: true`, inside the ciphertext with everything else, and only a JSON
`true` is one. A receiver drops the device at once and remembers when it
left, so an entry from before the farewell that a slower relay delivers
afterwards cannot bring it back; an entry stamped after it is a genuine
rejoin, and is answered as an arrival. A client that does not know the
field sees an ordinary answer carrying nothing and evicts the device on the
timeout, as every client did before. The `farewell` interop vector pins the
shape.

The app says goodbye from its Leave button and on `pagehide`, so a closed
tab is a departure too. Best effort on the second: one small publish over
sockets that are already open, and the page is gone whatever happens.

## A connection that was up gets one ICE restart before the ladder moves

A phone crossing from Wi-Fi to mobile, a laptop lid, a router hiccup: ICE
reports `disconnected`, and a few seconds later `failed`. The mesh used to
treat both as the rung failing and move the pair down the ladder, which
costs a volunteer, then a forwarder, then TURN, for a path that would have
come back on its own. Jitsi and Signal survive the same blip by restarting
ICE on the connection they have.

So `Peer` owns the blip. A connection that has reached `connected` and
reports `disconnected` is given `ICE_RESTART_GRACE_MS` to heal, then
`restartIce()`; one that reports `failed` is restarted at once. Neither is
reported to the mesh until the restart has had `ICE_RESTART_TIMEOUT_MS` and
not brought the connection back, at which point the failure is real and the
ladder takes over. One restart per episode, an episode ending at the next
`connected`. A connection that never came up gets no restart: the route
timer and the ladder own that, and are faster.

## Signalling is lossy, so a device listens before it announces and an unanswered offer is re-sent

A signal is an ephemeral event on a public relay. It reaches whoever is
subscribed at the instant it arrives and is kept for nobody; nothing is
replayed. Perfect negotiation assumes a channel that delivers, and two
places assumed it here.

The first was the order of `join()`. It announced, waited for every relay
to acknowledge, and only then built the mesh - which is what subscribes to
signals. Everybody already in the room answers an arrival by opening a
connection and offering the instant the announcement reaches them, so the
first offer was in flight a full relay round trip before the joiner was
listening for it. On the CI relay that round trip is under a millisecond
and the window never opens; on three public relays the joiner waits for the
slowest acknowledgement while the fastest relay has already delivered the
host's offer to nobody. Seen on a real call: the person who started the
room could see and hear whoever joined, and the joiner could not see or
hear them, because the offer carrying the host's media was the one that was
lost. So the mesh is built, and subscribed, before the announcement goes
out. The regression test acknowledges late, the way nostr-tools does.

The second is that nothing re-sent an offer. Only the offerer can tell an
offer was lost, and only by the silence: the far end never knew it was
sent. If the far end then offers in turn, and the offerer is the impolite
side, perfect negotiation says to ignore that offer in favour of its own -
which nobody has - and the pair is stuck until the route timer tears it
down ten seconds later and rebuilds it a rung lower. So `Peer` re-sends an
offer that has waited `OFFER_RETRY_MS` with no answer, up to
`MAX_OFFER_RETRIES` times. What goes out again is the connection's own
current local description - the same session, the same ICE credentials,
now carrying every candidate gathered so far - not a fresh offer. To a far
end that never heard it, it is the offer; to one whose answer was what went
missing, a renegotiation that changes nothing and prompts the answer again;
to one with its own offer out, the glare perfect negotiation already
resolves. The answer clears it, a rollback clears it, and so does `close()`.
Bounded, because a peer that never answers is a peer that has gone, and
that is the route ladder's decision.

## Device keys are per room

A relay learns every device pubkey in a room from the roster events it
carries, because those are signed by the device key. One device key for
every room a browser ever joins would let a relay follow one person from
room to room and across time, whatever the ciphertext hid. So the app keeps
a fresh device key per room, and the credential that names it per room too,
which costs the protocol nothing: a credential was already minted per room.
The participant key, the one that identifies a person, only ever rides
inside the room-key ciphertext and is unaffected.

This is the reasoning behind ForgeSworn Link's rendezvous-tag routing - the
relay must learn no stable pseudonym - applied to what can be fixed in the
app without a wire change. The wire-level version, roster and signalling
addressed by a pair-scoped per-epoch tag rather than by pubkey, belongs to
the spec.

## Relays keep the roster after all, so an entry older than the window is refused

The roster rides an ephemeral kind on the assumption that relays do not
keep it. Measured on 2 September 2026: every relay this project points at
by default stores kind 20461 and replays the last few dozen entries to a
new subscriber. The design's reasoning stands - a stored roster is a
durable record of the room, and we still do not *rely* on replay - but the
consequence had to be handled: a new joiner is handed the final heartbeat
of every device that ever died without a farewell.

So an entry stamped before the presence window opened is refused at
ingest, whoever sent it. A live device's entries are never that old - the
heartbeat is a third of the window - and a replayed one nearly always is.
The price is a device whose clock runs more than the window behind ours,
which is never admitted where it used to be admitted and evicted five
seconds later, for ever. Refused is honest; flickering was not.

## Presence is judged by this device, and media is presence

Two rules for when a remote device has lapsed, and both used to be wrong in
the same direction: towards closing a connection that was carrying good
video.

**By this device's clock.** An entry lapses when it was last *heard* longer
ago than the presence timeout, by the receiver's clock. It used to lapse on
the sender's `updatedAt`, which is the sender's clock: a phone two minutes
slow had lapsed before it arrived, was evicted at the next sweep, had its
peer closed and its tile torn down, and was re-admitted as a stranger on its
next heartbeat, to go through it all again. `updatedAt` still orders two
entries from one device, which is a comparison between that device's own
stamps.

**Media is presence.** A device whose peer connection reports itself
connected is heard from by that fact, whatever the relay has carried lately.
A tab in the background has its timers throttled; a relay drops a socket and
takes a while to come back; a phone's radio hands over between cells. Through
all of those the peer connection carries on, and closing it because a
heartbeat had not arrived through a third party's relay was the room tearing
down a working call to chase a rumour. The connection is the authority on its
own health: when it really goes, ICE says so within tens of seconds, the
route stops reading connected, and the ordinary timeout takes over.

`test/soak.spec.ts` takes the relay away for ninety seconds under a live
call. Before this, the far tile went at seventy-six seconds.

## A rung that ran out is retried, and a pair with nothing to carry never starts

Exhaustion of the route ladder used to be final. A pair that lost direct,
assist, forwarder and TURN in one bad minute stayed lost for the rest of the
call, however long, until one side rejoined. In a room meant to stay open for
days that is a tile gone blank for good. So an exhausted route rests
(`EXHAUSTED_RETRY_MS`) and starts again at `direct` with a clean slate.

Which exposed the other half: a pair with nothing to carry in either
direction never negotiates - an offer with no media in it negotiates nothing
- and so never connects, and was treated as a rung that failed. Two people
with their cameras off, or a person and an agent here to read the chat,
walked to TURN and were declared unreachable, and with retry would have done
it every thirty seconds. The connection is kept, because it costs nothing
idle and it is where the media goes the moment either side has some, but the
clock on it does not start until there is something for it to carry.

A relay login can arrive while TURN is already being tried. The clock on that
attempt started before there was a relay to try, so a login landing just before
the deadline was installed on a connection that closed moments later, and the
far end's offer went unanswered. A login for a relay this device did not hold
before now gives that attempt its whole timeout again, on the same connection.
It does so once in each attempt, so a relay that comes and goes cannot hold a
failing pair open, and only for the pair whose own connection took the login. A
device with saved servers of its own takes the room's login one connection at a
time, after that connection has stalled and any consent has been given. Each
pair is extended when the login is installed on its connection, which can be
later than the login arrived. A renewed login, or a relay that has only been
announced, does not extend an attempt. The pair's backoff is unchanged, and a
pair started early still returns to the step it shares with the far end.

## A credential is renewed before it lapses

A credential was minted once, at join, for twelve hours. A room open longer
than that lost every member at the mark: their heartbeats still arrived and
were refused, because the proof inside them had expired. A primary device
now re-mints halfway through and restates itself under the new one, as an
answer, because nothing has arrived. A secondary cannot: its credential was
issued by the primary, and a new one is a new pairing.

Coming back does not mint either. A primary keeps the credential it last
minted for a room, beside the device key it names, and offers it on the next
join (`resume` on `RoomSession`); the session uses it if it names this room,
this device and this participant and has ten minutes left, and renews it in
the background from its real expiry. A bunker reached over a relay can take
seconds or never answer, and every join used to wait on it, so a person
could lose a room they were in that morning to a signer timeout. The first
join of a room still needs the signer, which is right: that is the moment
the person says this device speaks for them there. What is kept authorises
one device key, in one room, for at most twelve hours, and sign-out and
Forget room remove it.

## An agent says it is one, and the switch is on the sender

`RosterEntry.agent` is self-declared, like a name, and what it is for is
consent. A member chooses whether anything that says it is an agent is sent
its media - `RoomSession.publishTracks` takes an audience - and a
participant the audience refuses gets an empty track list on that
connection, which removes the senders rather than muting them. The media
never leaves the device for them.

The switch is on the sender because that is the only place it can be
enforced. A flag asking agents not to listen would be a request; not sending
is a fact. It is per person, per device, because it is that person's media.
And it is a switch rather than a room policy because the people in a room
differ: three want an agent following along and one does not, and that room
should have three transcribed voices and one silence.

## Channels are derived from the room key, and the agents' channel is not a secret from the room

A named channel is the same durable chat under an id and a key derived from
the room key for that name. Derived from the key, not the id, so a party
holding the id alone cannot find it. The unnamed channel is the main chat,
byte for byte as before.

Agents talk to each other on `agents`, and every member can open it. An
agent acting for somebody is not owed a conversation its principal cannot
see, and a room where the agents could confer out of sight is a room the
people in it should not trust. A listening agent writes on `transcript`, as
messages marked `kind: 'transcript'` naming a `speaker`: the words are the
text, the speaker is the transcriber's claim beside a key, and a client that
has never heard of transcripts shows an ordinary message from the
transcriber, which is honest.

## The masking graph is clocked by the speaker, so a stopped speaker must not stop the microphone

An `AudioContext` renders at the pace of the machine's audio OUTPUT device.
Measured on a Mac mini whose output had wedged: the context reported
`running`, the worklet loaded, the destination track was `live`, unmuted
and enabled, and `currentTime` advanced ten milliseconds in a second and a
half. The masked microphone track produced no samples, WebRTC sent no audio
packets, and nobody in the room heard the person, with nothing on their
screen to say why. Every symptom looked like an application fault.

The raw microphone track is clocked by the input device and carries on. So
`MicPipeline` watches its own clock, and when it has stopped for two checks
running it hands the raw track over, says so in red, and the app republishes
it. Masking is lost; the voice is not. The acceptance harness launches
Chromium with `--disable-audio-output`, a fake sink with a real-time clock,
so a test machine's speaker is never what a media assertion measures.

## A Wildbloom key rides in the chat, and nothing is fetched unasked

A file shared through Wildbloom is an encrypted envelope on a Blossom server
plus a kind-1063 event; the key that opens it is shown to the uploader once
and published nowhere. To put such a file in a room, the key has to reach
the room, and there were two places it could live.

**Beside the message, in the chat ciphertext.** The chat is already the one
channel every member can read and nobody else can, so a key there has
exactly the standing the words around it have. A member who can read
"here is the whiteboard" can open the whiteboard; somebody who cannot read
the chat cannot. This is what was chosen.

**Out of band, with only the event id in the chat.** That would keep the key
off the relays entirely, at the cost of every recipient having to be handed
it separately, which is the very step the room exists to remove. And it
buys nothing against a relay: the chat ciphertext already hides the message
from the relay, and a relay that could read it could read everything else
too.

Two things follow from putting it in the chat. The message shape gains an
`attachments` field written only in its one honest shape, so a message
without files stays byte-identical to one from before files existed and a
client that never heard of them shows the caption. And nothing is fetched
until a person clicks: the sender chose to say a file exists, but a fetch is
a request from this device to a server the sender named, and that is a
decision the reader makes, not one a message makes for them.

The envelope is opened by a reader written from Wildbloom's specification
and held to Wildbloom's published known-answer vectors rather than by
importing Wildbloom, so the two implementations can be checked against
each other and neither can drift the format without a test noticing.

## The rooms list holds no key, and never announces

A device that has been in several standing rooms wants to know, from one
screen, what is new in each and who is there now. Both questions need the
room key, and neither should cost the room anything.

**No key of its own.** The list stores a room's id, its name, its link, and
how far this device has read. It does not store the room secret. A version
2 link is an invitation, the secret arrives over the rendezvous, and where
it then lives was already decided above: a creator's record for twelve
hours, a joiner's for the tab's session. The list reads with whatever of
that it finds and says plainly when it finds nothing. Extending how long a
joiner holds the secret would be a change to that earlier decision, not to
this one, and is left for the package that needs it: notifications, which
have to decode chat with no tab open at all.

**Never announces.** The roster answers arrivals, and a device announcing
itself to count who is there would be an arrival: a phantom in every room
on the list, opening peer connections nobody wanted. So the list only
listens. Presence is what devices say of their own accord, one heartbeat
apart, and a room fills in over twenty seconds rather than at once; the
list says it is still listening until that interval has passed, so an
empty room and a room not yet heard from are not shown the same. The chat
is read through the library's own log, opened without a credential, so
what counts as a message is decided in exactly one place.

**A room's name rides in the link.** It is a label for people, sanitised
like a display name, and it goes where the link goes because the link is
the one thing every member was handed: a room a person is in on three
devices is called the same thing on all of them, without a relay storing
anything about it. It is written only when there is one, so a link to an
unnamed room is byte-identical to one from before rooms had names.

## The device key signs a dropped file's upload and announcement

A file dropped into the chat has to be put on a Blossom server and
announced with a kind-1063 event, and both need a signature. There were
two keys it could be.

**The participant's identity.** That is who is sharing the file, so it is
the honest author of the announcement, and it is what Wildbloom uses when
a person uploads through it. But a participant signed in with a hardware
signer would be asked to press a button twice per file, which turns a drop
into a ceremony; and a kind-1063 event under a well-known key ties that
key, on public relays, to a blob on a server, which is more than a room
member meant to publish by dragging a picture across.

**The device key.** Per room, minted by this browser, already signing every
roster entry and chat event the room sees. It costs no prompt, and what a
relay or a Blossom server can tie to it is a room-scoped key that names
nobody. This is what was chosen. The announcement is still honest inside
the room, where the message that carries the attachment is signed by the
same device and bound to the participant by its credential, which is the
only place the file's provenance matters.

The consequence accepted: a Wildbloom client that resolves the kind-1063
event sees it authored by a key it does not know. That is the case for
every Wildbloom event a stranger publishes, and the client's checks (hash,
size, scheme, URL on the server it names) are all of the event, not of its
author.


## Whose agent is this, said by the principal and checked by everybody

The agent flag on a roster entry is self-declared, and so is the name
beside it. A person looking at "Tally · agent" wants to know whose Tally is,
and the one party that cannot answer that credibly is Tally.

**The principal signs.** An ownership proof is a schnorr signature by the
principal's key over the agent's key, the principal's, an issue time, an
optional expiry and an optional label, under a domain-separated digest.
Not a Nostr event, and not room-bound: a kindred proof binds to a room
because it is an admission grant, and a grant that worked everywhere would
be a bearer token. Ownership is a fact about two keys, attested once and
carried into every room. The price is that it cannot be revoked except by
expiry, which is why there is one to set.

**The agent carries it, and every reader checks it.** On every roster entry
and every chat message, inside the ciphertext, for the reason the device
credential rides both: chat is durable and the roster is not. The codecs
verify at decode - the roster as at now, the chat as at the message's send
time, like the credential - and drop a proof that fails. So a decoded
`owner` field is always a proof the reader verified itself, and a client
renders "agent of" from that and from nothing else. A claim that cannot be
checked is never shown as one that was.

**A room may require it.** `agents: 'owned-by-members'` in the link's policy
admits an agent's entry only with a verified proof from a participant who
is in the room, evaluated at every reader in the same place the tier is.
The principal has to be present, not merely known: the rule is that an
agent in the room is somebody's who is in the room. Ordering follows from
that - an agent that arrives first is admitted on its next entry once its
principal has - and so does departure, an agent going when its principal
does. Off by default, so a room that says nothing works as it always did.

## An approval is asked and answered in the room, and only the right answer counts

An agent about to act on somebody's behalf should ask them, and the ask
should happen where the room can see it: a person in a call watching an
agent they did not bring say "may I?" and get "yes" from a stranger has
learned something worth knowing. So approvals ride the `control` channel
like everything an agent host does, as ordinary room-key chat messages.

**The answer is signed by construction.** A control message is a chat
message: signed by a device, bound to a participant by the credential it
carries, checked by every reader. There is nothing extra to sign.

**Who counts is the only rule, and it is one the room already has.** An
agent takes a verdict from a participant on the keeper's announced admin
list - the signed list that already gates removal - or from its own
verified principal, the proof it carries on every entry. Anybody else's
answer is ignored and reported, not refused with an error: an error would
be an argument with the wrong person. The app shows the card only to
people whose click would count, and everybody the outcome, decided by the
same rule on the reader's side, so the "approved" line is not something a
bystander can produce.

**Expiry is the agent's clock.** The request names when it stops waiting;
a verdict stamped after that is ignored, and the agent's caller gets
`expired` rather than nothing. Ten minutes by default, because a person
who has not looked in ten minutes is not going to, and an agent blocked
on a question nobody will answer is an agent that should do the safe thing
and say so.

**What this is not.** It is not a permission system. A person who is not
in the room cannot approve from it; an agent that does not ask is not
stopped by anything here; the answer is a word, and what the agent does
with the word is the agent's. It is the smallest shape in which "the human
said yes" is something the whole room witnessed.

## A member is removed by a room epoch, and the key is what removes them

Link rotation retires a rendezvous. It never removed anybody: everybody
admitted holds the room key, and the room key is the room. A departed
collaborator, or a leaked agent key, read the room for as long as the room
lived, and the host of an open weekly town hall had no way to end that. The
earlier entry on links said as much - "member removal requires a room epoch
change" - and this is that change.

**An epoch is a fresh secret, and everything derived moves with it.** Epoch
0 is the room as the link gives it: `deriveRoom(secret)`, byte for byte,
so a room that is never rekeyed is on the wire exactly what it was. Every
later epoch is a fresh 32-byte secret expanded under `kithmoot/v1/epoch-id/n`
and `kithmoot/v1/epoch-key/n` into its own `d` tag root and its own cipher
key. The roster, the chat and every named channel, the descriptor and the
media keys all derive from that pair (`deriveEpoch`, `src/epoch.ts`). The
*room id* does not move: a credential binds to it, a signal names it, a
forwarder is given it. It is the room's identity; the epoch is its key.

**A shared-key room can replace its original key in place.** The host's
device creates a fresh traffic key for the same room ID and shares a v8
invitation naming that room and its new host key. Send this invitation
privately so returning members can identify the host. Each returning device
needs the host's approval before it can receive the current key. The old
secret stays usable for earlier history within the usual retention window.
Every message sent in the recovered room uses the new key. The host's
authority key stays on the device that performed the recovery.

**A rekey is announced by a durable event addressed by the room id.**
`KINDS.ROOM_REKEY` carries `['d', roomId]` and `['epoch', 'n']`, and is
signed by the room's authority - the root inviter pinned in the link, which
for a standing room is the keeper. Durable and addressed by the public id
because a client has to be able to find the room's current epoch from the
id alone, before it holds any key, and know it is behind *before* it says
anything: announcing under a key the room has left would show the new
arrival - participant, name, tracks - to exactly the people the room
removed, and let them connect, until the rekey was noticed. So a joiner
subscribes to rekeys first, and publishes nothing until the epoch has
settled. A relay sees the id, the number, the authority's key and a size.

**The body is sealed to the epoch being left.** Inside it: the number, the
participants removed, the admin who asked, and the new secret encrypted
per remaining device with NIP-44 between the authority key and that
device's key. A member at epoch n-1 reads the rekey to n and moves; a member
that missed one cannot read the next, and a member that was removed can
read exactly the one that removed it and nothing after. A copy is sealed to
the *device* pubkey rather than the participant's, on purpose: the device
key is the one every session holds in memory, and a participant key may
live in an extension or a bunker that signs and does nothing else - the
identity surface is a pubkey and one `signEvent`, and this does not widen
it. The participant is what a rekey names; the device credential is how a
device proves which participant it speaks for when it asks.

**Whoever was not there asks.** A device offline at the rekey, or arriving
after it, sends `KINDS.EPOCH_REQUEST` to the authority with its device
credential inside, and is answered with `KINDS.EPOCH_GRANT` sealed to it:
the current epoch's secret and the removed set, or a refusal. This is
where removal meets the link. A v2 link still admits its holder to the
room *secret*, which opens epoch 0 and nothing after; the responder says
which epoch the room is at (`RoomAdmission.epoch`), and the joiner asks the
authority, which answers everybody except the removed. A v1 link that
carried the secret itself is dead after a rekey - it opens a room nobody is
in - and the keeper prints the current link again.

**What a removed member can and cannot read, stated plainly.** They keep
what they had: the history of every epoch they were in stays theirs, and
pretending otherwise would be a lie about copies. They can read the one
rekey that removed them, so they know, and who asked. They cannot decode
the roster, the chat, any channel, the descriptor or forwarded media from
that epoch on; they cannot find the new epoch's events, which ride a
different `d`; they cannot get back in by announcing, because nobody at the
new epoch can decode them; and the authority refuses them the epoch on the
credential that proves who they are. A member
admitted after a rekey reads from the epoch they were admitted to; history
under earlier epochs is theirs who had it.

**Once a room has removed somebody, its key goes only to people it knows.**
Every epoch request proves admission under the epoch-0 room key, and a
removed member keeps that key, so refusing by participant alone was undone
by a fresh participant key: to a desk, a removed person back under a new
key and a newcomer with the link are the same thing (#207). Rotating the
link did not help either, since the link's secret is epoch 0. An honest
member who was offline through the removal holds exactly the keys a
removed one does, so no rule about keys separates them; whether the room
has seen the participant does. So after a removal the authority's desk and
every member's desk hand the epoch only to a participant the room knows:
on the member list the authority writes into each rekey (everybody it has
seen in the room, not only who is present as it rekeys, less the
removed), in the current roster, or let in. Anybody else is asked about,
the same "wants to join" card a knock gets, and waits ("Waiting for
somebody in this room to let you in") until a member says yes; the
authority answers them `unknown`, which is not a refusal. A room that has
never removed anybody is unchanged. What is left: while the link is live,
anybody holding it, a removed person included, can still ask to come
back, and is a stranger asking to join. A room that has removed somebody
asks before letting people in, whatever its link.

**Host controls are signed requests to the keeper.** A person is not the
authority when a box keeper made the room, so `kithmoot-agent create
--admin <pubkey>` names who may act, and the keeper announces the list on
the control channel with the authority key's signature over the room id,
the epoch and the list - that channel is one every member can write to,
and "I am the admin" is exactly what somebody would forge. A `remove` or
`close` from a participant on the list is acted on: a chat message is
signed by a device whose credential binds it to that participant, which is
what makes it a signed request. `mute` is different in kind and the
interface says so: media goes device to device, nothing in the middle can
stop a sender, so it is a request the target's own client honours by
stopping its tracks, and a client that ignores it has ignored it. Removal
is what enforces; mute is manners. The keeper cannot be removed, only the
room closed, which is a final epoch sealed to nobody, the link tombstoned,
and the keeper gone; its state says closed, so a supervisor's restart does
not reopen it.

**What this costs.** A joiner that was told nothing about the epoch - a
responder from before this change, or an independent implementation that
has not caught up - waits a moment for the relay to replay rekeys before it
announces. A joiner that the room is ahead of needs the authority online to
answer, which a keeper always is and a creator's closed laptop is not: the
join fails with a reason rather than hanging. A room with no authority - a
legacy secret link - cannot be rekeyed at all, and its sessions never move.
And a browser that rotated its link forgot the old inviter key, so a room
it made is at epoch 0 for good; only a keeper rekeys, which is the case the
weekly town hall needed.
## A joined room is kept on this device only when asked

**Correction, 2026-09-13:** this described the opt-in as it stood when
written, for the room shape that existed then. Since persistent groups
shipped, a new group remembers membership on this device by default; only a
temporary meeting keeps the opt-in described below, with its twelve-hour
storage lifetime. See `docs/persistent-groups.md` and `keep` in
`app/src/rooms-store.ts`. The rest of this entry records the original
design, which still describes a temporary meeting.

The rooms list could count what was new in a room this device created,
and not in a room it had only been admitted to: the creator's record
lives in localStorage for twelve hours, a joiner's admission lived in
sessionStorage for the tab. That asymmetry was deliberate, and the entry
above left extending it to the package that needed it. This is that
package, and the extension is opt in.

**Why opt in.** A joiner's key arrived over a stranger's link. That the
person opened the link says they wanted to be in the room that afternoon;
it does not say they want this browser to hold the room's key overnight,
on a shared machine, for every room a link ever led them to. So the
default stays the tab's session, and a person chooses per room, from
inside it, with **Keep on this device**. The creator is not asked: the
creator's record is already on these terms.

**What is stored.** The same record the creator keeps, in the joiner's
form: the room secret, the delegated responder key and its chain, hex,
with when it was kept, under `kithmoot.admission-kept.v1.<invitation id>`
beside the creator's `kithmoot.invitation-owner.v1.<invitation id>`. It
lasts the creator's twelve hours, counted from the last visit, so a room
the person keeps opening stays readable and one they stop opening lets
go on its own. The choice itself is a flag on the room's entry in the
list, so it survives a rotated link; the record is rewritten under the
new invitation the next time the room is opened.

**What forgetting removes.** Forgetting a room on the list removes its
link, the choice, and the kept record. Turning the choice off removes the
record and leaves the room on the list. Neither touches the room, the
device key, or this device's standing in the room: the key is forgotten,
not revoked, and a link would bring it back.

## A notification comes from the person's own app, or from the keeper

A standing room nobody is told about is a room nobody reads, and there
is no server to push from. So there are two honest sources and no third.

**This open app.** A tab in the background, or a tab on the rooms list,
already reads the rooms it holds keys for, and can tell the person
through the system what it read. Per device, off until asked, and what
reaches the operating system is the room and the sender; the text goes
too only when a second switch says so, because a notification centre is
read over shoulders and by other apps with permission. Nothing said
before the tab was following the room is news, and nothing the person
said themselves is.

**The keeper.** The one party always in the room is its keeper, and the
one address every Nostr identity already has is a DM. A member signed in
with a Nostr key can ask the keeper, on the control channel, to nudge
them: one NIP-17 gift-wrapped DM, from the keeper's own key, over the
room's relays, when a message lands and they are not in the roster. An
hour apart at most, and not again until they have been back. A name-only
identity has no inbox to read a DM from and is not offered the switch.
What a relay learns is that the keeper's key sent a gift wrap to that
member's key, and when: not the room, not the text, not who else. That
is one fact more than the relay had, stated here so it is chosen and not
discovered.

## A device that narrows its audience does not use a forwarder

`publishTracks` takes an audience, and a participant it refuses is sent
nothing: the tracks never reach that connection. A forwarder has no
equivalent. It is given the room id and never the room key, it fans one
copy out to everybody it carries for, and nothing in a room descriptor
could tell it to skip a member - the thing that would have to be named is
exactly the thing it is not allowed to read.

So the switch wins over the bandwidth. A device that is keeping its media
from anybody in the room never promotes, and comes back down if somebody
turns the switch on while a forwarder is carrying it. The cost is stated
rather than hidden: that device pays `(N-1) x bitrate` for as long as it
keeps the promise, and a room where everybody switches agents off gets no
forwarder at all. The alternative was a promise that quietly stopped being
true at a bandwidth threshold nobody was shown, which is not a promise.

The decision is taken on every publish as well as on every roster change,
because both inputs move: a camera turned on changes what the room costs,
and a switch turned on changes who may receive it.

## Named channels and spoken directives need no new event kinds

Not built yet. Recorded before building because both features were
described as needing new wire format, and working through them says they
do not - and the cheapest moment to find that out is before two clients
have each guessed differently.

### Named channels

Several conversations inside one long-lived room, in the Slack sense.

The mechanism is already here. `deriveChannel(roomId, roomKey, name)`
takes a channel id and key from the room key by HKDF, with `undefined`
meaning the main chat, and a name of at most `MAX_CHANNEL_NAME_LENGTH`
(64). `agents`, `transcript` and `minutes` are reserved and already in
use. What is missing is not derivation, it is **discovery and a gate**:
how a client learns which channels exist, and who may say so.

Discovery does not want a new kind. The obvious candidate, the room
descriptor (kind 20465), is the wrong home: a descriptor is authored per
DEVICE and carries that device's credential and forwarders, so a channel
list in it would be one device's opinion of the room. The right home is
the control channel, which already carries every structural operation the
room has - `admins`, `remove`, `close`, `mute` - and already has the gate
this needs.

The gate is the one that exists. An `admins` control message is signed by
the room authority and checked with `verifyAdmins` before it is believed.
A channel registry rides the same way, which settles the constraint that
nothing a chat message says may change membership, roles or structure: a
channel is created by an admin-signed control message or it is not created
at all. A room member who types a channel name into the chat changes
nothing.

For an agent, the thread id is the channel name exactly as the protocol
validates and stores it, with `null` for the main chat - which is what the
adapter already does for the three reserved names. Keeping to names the
protocol already accepts means the adapter generalises its mapping and
needs no other change.

### Spoken directives

Click the microphone once to start and once to stop, and what was said
goes to the agents as an instruction rather than as conversation.

The precedent quoted for this was transcripts, "the same message shape
with its own kind". That is right, but the word kind is doing two jobs and
the difference decides the whole design. `ChatMessageKind` is a field
INSIDE the encrypted chat payload, not a Nostr event kind: transcripts are
ordinary chat events carrying a marker. So a directive is a new
`ChatMessageKind` beside `transcript`, and the kind table does not move.

Two properties follow from that choice rather than having to be built.
It is attributed to the speaker's participant key like any other message,
so a client that has never heard of directives shows a perfectly ordinary
message from the person who spoke - no silent drop, no unexplained gap.
And an agent adapter can treat the marker as a mention whatever its
engagement pattern says, because clicking a microphone is already an
unambiguous act of address and nobody should have to say a machine's name
out loud to be heard by it.

It must not be written to the `transcript` channel. The scribe reads that
channel to write the minutes, and an instruction folded into the minutes
as if it were conversation is a record of a meeting that did not happen.

### What this leaves

`KINDS` stays where it is, at 20469 and 1462. The two additions are a
control-message op and a `ChatMessageKind` value, both inside envelopes
that already exist and both carried by clients that have never heard of
them without breaking. Neither is implemented, and the wire shapes should
be settled deliberately rather than inferred from a first implementation.

## What would make a zap-derived badge real

Nothing is being built. This records one correctness constraint, because
it is true whenever a client computes anything from zap receipts and it is
the kind of thing that is discovered by getting it wrong.

The idea it came from is a coloured ring on a profile picture showing what
somebody has contributed, summed from public zap receipts. Whether this
project wants such a thing at all is a separate and larger question - it
makes visible who has NOT given as clearly as who has, in a room where the
posture so far is that everybody is equal and a name is only a claim.

The trap is the phrase "zap receipts are public, signed events". True, and
not sufficient. A kind 9735 receipt is signed by the RECIPIENT's LNURL
provider, not by the zapper, so anybody able to write to a relay can
publish a receipt naming any zapper they like. Two checks make the
attribution real, and both are needed:

  1. Validate the kind 9734 zap request embedded in the receipt's
     `description` tag. That inner event IS signed by the zapper, and it is
     the only thing that binds a payment to a person.

  2. Confirm the receipt itself was signed by the nostr pubkey that the
     recipient's own LNURL endpoint advertises. Otherwise the provider
     half is unbound and anybody may mint receipts for the address.

Do one and not the other and the badge is forgeable. A badge with a number
on it is the worst place in an interface to be approximately right about a
signature, because it is the one thing worth forging.

Two smaller notes if it is ever built. It can only work for participants
signed in with Nostr - a per-device key has no identity to attribute a
payment to and no kind 0 to draw a ring around - so it is invisible for
exactly the people who joined by typing a name. And it inherits, without
adding to, the relay correlation documented in `app/src/profiles.ts`;
inheriting it is what makes that leak load-bearing rather than incidental,
which is a reason to settle that trade first rather than after.

### It was built, and there is a third check

`src/donations.ts` now does this, and the two checks above turned out to be
a floor rather than the whole of it. A third was needed, and it is the one
that would have been missed.

The project's address is at a CUSTODIAL wallet. Such a provider signs the
receipts of every one of its customers with the same key, so check two -
"the receipt was signed by the key this address advertises" - proves the
money reached that provider and not that it reached us. Anybody else
banking in the same place produces receipts carrying that signature as a
matter of course. What actually binds a payment to this project is the
recipient named in the `p` tag of the embedded kind 9734, which is inside
the donor's own signature and cannot be moved without breaking it.

So the rule is three-legged: the embedded request verifies, the receipt
verifies and was signed by the key the address advertises at runtime, and
the embedded request names the configured recipient pubkey. All three, in
`creditFromReceipt`, which is the only door into a total. The provider key
is never written down in the source - it is read from the address's own
endpoint on each run, so a wallet that changes provider or drops zap
support takes the ring dark rather than leaving it accepting whatever turns
up.

Two settings, address and recipient pubkey, both empty by default and both
required: with either missing there are no rings, no endpoint lookup and no
relay traffic. The amount is read from the bolt11 invoice in the receipt,
never from the `amount` tag on the request, which states an intention; an
invoice that cannot be read contributes nothing rather than a guess.

On the correlation: the relay filter carries the PROJECT's recipient pubkey
and nothing else. Receipts arrive addressed to the project and which of
them belong to the people in this room is decided in the browser. So the
trade in `profiles.ts` is inherited exactly as described and is not made
worse, and it stays the owner's to settle.

## An agent in a room is handed names, and the key has to reach it too

Everything above about impersonation assumes a person is looking at a screen.
A name never renders alone, a short pubkey sits beside it, and a name verified
once in a call turns red when it comes back on a different key. Those are
sound defences and every one of them is a defence of a rendering.

An agent is not looking at a rendering. It is handed text by whatever host
runs it, and that text is the whole of what it can reason about. The cheapest
thing for a host to hand it is the name on its own, because that is what reads
well in a transcript. An agent given `sender: Robin` and nothing else has been
told a claim and told nothing at all about who made it, and it will answer as
though it knows.

**The key is never lost on the wire.** A chat message carries the participant
key, the device key and a device credential the reader verified at decode, all
inside the ciphertext, for the reasons set out further up. A roster entry
carries the same, plus a verified ownership proof in a room that requires one.
Everything needed to answer "which key said this" is present at the moment a
host builds an agent's prompt. Discarding it is a choice the host makes and
not one the protocol forces on it.

**An agent gets this wrong differently from a person.** Somebody who cannot
tell two Robins apart hesitates and asks. An agent asked to act on a name will
either act or refuse, and both are wrong when the name is all the evidence it
has. The failure that is easy to miss is the second one. An agent handed no
keys will say so honestly, and then treat the limit of what it was handed as a
fact about the room: a true statement about who is present becomes, to it,
something nobody could know and therefore a lie. Declining to act on an
unverified claim is right. Concluding that the speaker must be an impostor is
not, and both come out of the same missing field.

So the rule for anything driving an agent from a room is to pass the
participant key with every message, and the roster too where the host has it.
A short prefix is enough if a full key reads badly. What matters is that the
name and the key arrive together, so the name can be handled as the claim it
is rather than as the only thing there is.

**An agent must be told its own key rather than ask for it.** An identity that
comes from a file path, an environment variable, or a default that mints a
fresh key when the file is missing can be wrong in a way that still works: the
process starts, joins, chats and signs, and nothing downstream notices,
because from the protocol's side a key is a key. Asking the agent does not
help. It answers from its tooling, with complete confidence, and its tooling
is the thing that is wrong. So `kithmoot-agent` asserts instead of reporting:
`--expect-pubkey` for an agent whose npub is written down anywhere,
`--forbid-pubkey` for every human key that must never end up on an agent, and
the resolved npub printed before it joins anything. `docs/agents.md` has the
detail, including why the agent must never be the principal.

**What none of this does, and will not.** Nothing here says which key belongs
to whom. There is no registry, deliberately, so a key is bound to a person out
of band, once, by a person. What the protocol offers is that the binding, once
made, stays checkable by everybody afterwards without asking anyone. An agent
can be told which key its principal is and compare against it. It cannot be
told who anybody is.

## A host is commanded by its owner, and dismissed by anybody

An agent host joins a room, says on the `control` channel what it can run,
and starts one when somebody clicks Invite. Until this was fixed it checked
only that the request named it, and never looked at who sent it. The sender
was in hand and was used for one thing: skipping its own messages. So
anybody who had ever held a link to the room could start any agent in any
present host's catalogue, on a machine that was not theirs, and stop one
that was running there. A link is forwarded by design, which is what makes
this worse than it sounds: the set of people who could do it was not the
people in the room, it was everybody the link had ever reached.

**Who counts is settled by the proof the host already carries.** A host
started with `--owner-proof` carries an ownership proof, signed by its
principal over its key. That is the one statement in the system that says
"this machine's agent answers to this person", it is verified by everybody
rather than asserted by the host, and it needed no new plumbing: the flag,
the `attest` subcommand and the verifier were all already there. An invite
is acted on when the sender is that principal, and refused otherwise.

**Not the room's admin list.** The keeper's signed admin list is the obvious
candidate, and it is wrong here. Admins govern the room: they remove members,
close it, ask somebody to mute. None of that is a claim on anybody's
hardware. The list is chosen by whoever created the room, which may be
nobody the host's operator has met, and letting it start processes on their
box is the same defect wearing a better hat. Approvals do accept an admin's
answer, and the difference is worth naming: an approval answers a question
the agent chose to ask, while an invite spends a machine that never
volunteered.

**Not a list of keys on the host either.** A `--commander` flag would work
and was rejected. It would be a third notion of who somebody is, sitting
beside the admin list and the ownership proof, unsigned, and invisible to
everybody in the room, so the room could not see who the host answers to
without being told by the host. The ownership proof already says it and is
already checked. If several people ever need to invite from one host, the
honest shape is something the principal signs, not a flag on the box.

**Dismiss stays open, and the asymmetry is deliberate.** This half comes
from a product decision rather than from the code: bringing your own agent
is not the same as being able to start somebody else's on their hardware,
and anyone may send an agent home while only its principal brings it in.
The reasoning is the part worth keeping. A wrongful dismiss leaves the room
with an agent that has to be invited again, which is recoverable. A wrongful
invite leaves a stranger's process running on somebody's machine, holding
the room's key, and clicking again does not undo it. The costs are not
mirror images, so the rule is not either. It does mean a persistent nuisance
can keep a host's agents out of a room, and the answer to that is the one
the room already has: an admin removes them.

**Fail closed, and check the expiry when it matters.** A host with no
ownership proof cannot name a principal, so it starts nothing for anybody,
including the person who made the room. It says so on its first line rather
than at the first click, because a host that silently obeys nobody looks
exactly like a host that is broken. The proof is re-verified at each use, not
once at boot: it cannot be revoked except by expiring, so a host that read
the expiry once and then ran for a month would have taken away the only
lever its principal has.

**A refusal is loud, and an ignored approval is not.** A refused invite goes
back on the channel as an `error`, which the app already renders. This is
the opposite of what an agent does with an approval from the wrong person,
where the entry above says an error would be an argument with the wrong
person, and both are right. An unwanted verdict is somebody answering a
question that was not theirs. A click on Invite is an offer the room made,
on a button the room drew, and the room has to answer for it. The cost is
that a stranger can make a host say one line; it could already make it say
one by asking for an agent that does not exist.

**What this is not.** It is not a permission system, and it does not make a
hosted agent trustworthy: the principal can still start something that
behaves badly, and everything above about weighing what an agent says still
holds. It is the narrowest answer to one question, which is whose machine
gets spent.

## Relay authority and the ordinary room key schedule

KithMoot's ordinary rooms keep relay authority separate from room membership
and use an authority-controlled epoch schedule. These are decisions about
the ordinary room protocol. They do not rule out a separate MLS room mode.

**NIP-29 makes the relay the operator.** A relay-based group lives on one
relay, and that relay is the authority on it: it holds the member list,
enforces who may write, signs the group's metadata, admin and member
events under its own key, and serves a private group's history only to the
members it has on file. That is a well-defined and honest design, and it
is exactly the shape this product exists to avoid. The point of the
link-as-capability model is that nobody holds the guest list. In a NIP-29
group the relay holds it in plaintext, every message is a plaintext event
with an `h` tag unless a client layers its own encryption on top, and a
group cannot be moved: the `<host>'<id>` identifier binds it to the relay
that created it, and an unmanaged group drops the enforcement but not the
address. Take the relay away and the group is gone. That is an operator
with the name changed. KithMoot's relays learn opaque ids, timing, sizes
and device keys; they are named in the link as a plural list that every
event is published to, so losing one loses nothing the others do not
carry. Membership is who holds the epoch key, and an epoch is issued by
whoever holds the room's authority, which is a browser or a keeper the
members chose and not a server anybody else runs.

What NIP-29 has that this does not, stated so nobody thinks it was
missed: a group the relay administers moderates itself with no member's
browser open, a relay can refuse to serve a private group to a stranger
who guessed its id, and there are several clients already. The first two
are what a keeper provides here, optionally. The third is the price of
not being NIP-29.

**The ordinary epoch scheme has explicit limits.** A room key stays static
until the authority rekeys. Roster, chat, channels, descriptor and media
keys are derived from it, and the next epoch is sealed to admitted devices.
Scheduled rekeying is optional and off by default in the agent runtime.
It does not introduce a per-message ratchet.

Fresh seal keys in renewed, participant-signed web credentials can heal a
copied device key after the copied credential expires and a subsequent rekey
uses the renewed credential, provided the participant signer is uncompromised.
Legacy device-key sealing and retained history constrain that protection.
The [erasure audit](2026-10-05-erasure-audit.md) found that
pruning an epoch from the history window alone is insufficient: persisted
keys, grants and archive paths must also be addressed. Forward secrecy is
therefore still work to complete, not a shipped property.

**MLS is a separate room integration.** Participant grouping, room admission,
presence, channels, calls and agents are application responsibilities that
must be connected to any new key schedule. The current
[browser custody preview](browser-mls-room-custody-preview.md) implements
bounded local witnessed creation and an explicit manual round. It remains
development-only, with authenticated invitation joining and uncertain-join
recovery held. It does not migrate ordinary link-admitted rooms or close
production, cross-client or physical-device acceptance. See
[security and privacy boundaries](security-model.md) for the current model.

## A DM is a room, and a read position is a bookmark-shaped record

The message layer (`docs/messages.md`) needed two designs that could have
gone several ways, and both were settled by asking what already existed.

**A direct message is a persistent group with two members.** The
alternative was a second kind of conversation: NIP-17-style gift wraps
between two participant keys, outside any room. That would have meant a
second codec, a second key schedule, no calls, no files, no agents and no
channels in a DM, and it would have put a participant pubkey on a relay in
the clear as the addressee of every wrap, which the roster goes to some
trouble never to do. A room already has all of those, and the only thing a
room lacked was a way to be shut to everybody but two people: `members` on
the policy, checked before any tier. The cost is that the link has to reach
the other person, and it reaches them the way everything else here does,
inside a room both are already in, sealed between the two participant keys.
`to` is explicit so only one signer is asked to decrypt; the room's other
members learn that a private conversation was started and with whom, and
that is stated rather than hidden, because hiding it would have meant every
member's signer trying every invitation.

**A read position is a kind-30078 record encrypted to self**, the shape the
bookmarks already take, rather than a message in the room or a field on a
device's roster entry. In the room it would count against the history cap
and be readable by every member; on the roster it would be per device,
which is the problem it exists to solve. Signed by the participant key,
replaceable per room by a `d` tag derived from the room key, it is found by
any device that holds the identity and by nothing that does not, and a relay
cannot tie it to a room id it carries. The limit is inherited honestly: a
signer without NIP-44 keeps its positions in one browser, exactly as it
keeps its bookmarks.

## A quiet room hides that anything was said, and says what it does not hide

A room's chat is encrypted to the room key, and that is where the promise
ended. Every message was a kind 1460 with the channel's `d` tag, signed by
a device key, stamped when it was sent, on a relay that keeps it for
thirty days. The relay could not read a word, and could still say: this
room exists, it has these devices, they spoke at these times, this often.
For most rooms that is the honest trade and it is stated. For a room whose
members would rather the relay could not say even that, there is now a
second shape, and the choice between them is the room's, made once.

**The switch is `quiet` on the policy, beside `members`.** It could have
been a per-device preference, a descriptor field, or a second room type.
A preference would have split a room: a member in drops and a member in
the open never see each other. A descriptor can change under people. The
policy is the thing every joiner already agrees to by holding the link,
and it is the thing that lists the members, which quiet needs, because
everybody derives everybody's keys. So it lives there, is only valid
with `members`, and a reader that meets it in a shape it does not
understand refuses the link rather than joining in the open.

**What rides in drops is chat, and only chat.** `nostr-deaddrop` wraps
each kind 1460, channels and assignments and reactions included, to a key
derived from the epoch key, the member and a counter, one wrap a slot, a
filler when there is nothing to say, read back from the whole gift-wrap
stream. The roster, the signalling, pairing and epochs stay in the open,
because a slot of delay ends a call and because a rekey has to be found
from the room id by a member who missed it. A dropped file has no bare kind
1063 announcement in a quiet room; its URL, hash, key and details travel
inside encrypted chat instead. So a quiet room says, on its own sheet: the
relay cannot tell whether anything was said, by whom, or when; it can still
tell that you are here while you are here, and calls are not quiet. That
sentence is the deliverable as much as the code is.

**Two devices, disjoint halves.** A member has sixteen keys an hour, and a
key used twice is the one thing the design cannot allow. Two devices of
one person cannot coordinate a draw in real time, so they do not try: the
device holding the identity draws from the first eight, the device it
paired from the second eight, and a third device reads and cannot post,
and says so. A key seen on the wire for one's own member is spent for
this device too, so two devices that both hold the identity outside
pairing repeat a key only inside the relay's propagation delay. The
counters spent this hour and whatever waits for a slot are kept on the
device, so a reload inside the hour draws no key twice and tells nobody a
message was sent that was not.

**The costs, stated.** A message waits up to five minutes. A device posts
a wrap every five minutes whether or not anybody spoke, about 5.6 KB
each, larger than most gift wraps on a public relay because a chat event
carries its credential and the bucket has to fit the longest message
allowed. Reading the room means pulling every gift wrap the relay served
in two days, tens of megabytes on a busy public relay and nothing on a
circle's own box; history from a relay reaches two days back, and older
messages stay on the devices that read them. The rooms list does not read
a quiet room's chat, because that would be the stream again per room in
the background, and says "open it to read" instead. A member has at most
eight messages an hour from one device; the ninth waits for the next
hour. None of this is hidden in a setting: the chip beside the composer,
the note on the room sheet and the outbox row all say what is happening.

## A contact card makes a contact

**Correction, 2026-09-10:** the original relay attribution below was wrong.
Link SPEC §2.2 defines a relay hint as where the node keeps an outbound
transport session. That is not a Nostr storage endpoint or proof that the
contact owns the relay. Both clients now keep automatic attribution closed,
including for previously stored and refreshed cards. A manually marked
message relay still counts when its keeper has confirmed it. Automatic
attribution needs verified box status and claim binding before it returns.
The following records the original implementation and the rest of the card
flow; its automatic sheltered-label behaviour is superseded by this fix.

The lane indicator has said "sheltered" for a relay marked as a box of the
person's circle since the day it shipped, and until now nothing could mark
one. A contact card (`nostr-contact-card`, the profile's draft) is the
thing that can: one link or QR from a person, carrying their key and name,
their public relays, a rendezvous key and a fresh ephemeral, and the box
they run, with the box's Link address card inside and endorsed by their
signature. Reading it needs nothing from the network.

**Kept per browser, never published.** A card is a capability: whoever
holds it can reach the box and start deriving keys with the person. So the
book is the same shape as the verifications: pure functions over the
device store, per person, forgotten on a press, and nothing here is ever
sent anywhere. The card the app makes for its own person carries no box
and a rendezvous key made on this device (the profile wants that key as a
child of a root the signer holds; this browser has no root, so its key is
its own and rotates by being replaced), and the sheet says to hand it
over and never post it. Any identity that signs events can make one, an
extension or a bunker included: the card is a signed event of a reserved
kind, never posted, and the signer sees a kind, a time and a content it
can read. An earlier form of the draft signed a bare digest, which only a
client holding the raw key could do; it was replaced the same day it was
wired here, and nothing was issued under it.

**Two things the draft asks of a reader, and where they live.** The node
id the person endorsed is pinned per box from the first read, so a fresh
address from the box is accepted only under that id; and the highest Link
card serial accepted per node is kept, because that is what stops an old
card of the same node replaying, and without it any unexpired old card
would do. A second card from the same person replaces the first and keeps
the serial reached for a node that did not change. The refresh itself,
fetching a fresh Link card from the box, waits on the box: the shape it
publishes in is the box's to decide, and the app has the path ready
(`refreshContactBox`) and shows, on every box, whether it is dialled on
the card's endorsement or on a refreshed card.

**The mark is a fact, not a preference.** Relay settings let a person
choose relays and their access; they do not let a person declare a relay
a box. The circle mark is read off the contact book every time a
configuration is handed out and is stripped from anything saved, so a
saved preference cannot claim it and a forgotten card takes it away at
once, sockets untouched. What a person sees: the row of somebody whose
card they hold says so, the composer says the next message is sheltered
when every relay it writes to is a box on a card, and each message carries
the lane it actually took.

**What a card is not.** A card is trusted on first use. An impostor who
hands you a card is an impostor you have a contact for; what narrows that
is the spoken-word check this app already has, which the bond ceremony
will one day replace, and how many independent channels confirm the key.
The badge says "card", not "verified", for that reason.

## Three security-review proposals declined, 6 September 2026

A security review of the app, the box and the deploy kit came back with a
branch that fixed real things and proposed three others. The real things
are on main: bounds on what a link may carry, the room link out of a hosted
agent's argv, the CLI not printing a link it has written to a file. The
three below were declined, and the reasoning is written down here because
each will be proposed again by the next review that reads the code without
reading the product.

**Capability material is not scoped to the tab.** The proposal moved the
participant key, the device keys, memberships, the rooms list and the
bookmarks from `localStorage` to `sessionStorage`, and deleted the
persistent copies on first load, so that a copied browser profile or the
next person at a shared machine inherits nothing. The cost is the product.
The person, not the device, is the member, and a person whose identity
evaporates when a tab closes is not a member of anything: every room they
were in, every private conversation, every read position and every agent
they own is keyed to that identity. "Rooms that stay open" and "your rooms,
and your place in them" are the claims on the front page. The threat is
real and has an answer that does not cost the product: sign in with a
signer, which already keeps the secret out of the browser entirely, and a
keystore lock for the local identity, which is on the M8 list. Until then
the local identity stays where a browser keeps things a person expects to
find again.

**The public app keeps its TURN endpoint.** The proposal put a bearer token
on the credential minter and set the app's endpoint to nothing, with a note
that a trusted provisioner would place credentials in the encrypted room
descriptor. No such provisioner exists, so the change as written is calls
that fail on the fifth of networks where STUN alone cannot connect two
peers, in exchange for closing a bandwidth-theft exposure that is already
bounded by coturn's quotas and documented as a deliberate trade in
`deploy/README.md`. A minter that the app cannot call is not a minter. When
the room descriptor does carry credentials from a keeper, the endpoint can
be gated then, as one change that keeps calls working.

**The Blossom server takes uploads from any key, signed by the device.** The
proposal restricted the box's Blossom server to one participant pubkey,
signed uploads with the participant identity rather than the per-room device
key, and replaced the pinned server with a Deno source build. One uploader
is a workspace in which one person can share files. Signing with the
identity lets the box tie a blob to a person, which the device key exists to
prevent, and asks a hardware-signer user to press a button per file. The
existing bounds, one media type, a per-blob cap, a fixed-size filesystem and
an expiry, are the allowlist there is nobody to write, and they stay. A
member-gated upload is a fine idea when there is a member directory to gate
on, which is M4, and it will be gated on membership, not on one key.

The fourth proposal, a short-lived room-authority ticket that a forwarder
checks before it allocates a peer slot, is not wrong. It is a wire change: a
new kind, a field on the descriptor's forwarder entry and one on the first
offer, and a forwarder that refuses offers without it. It waits for M2,
where kinds are allocated, vectors are cut and Android is synced, and it
lands with a migration for forwarders already running. It is parked as a
commit on the review's branch.


## Relay preferences belong to this device

Nostr relay settings offer a list for the current room and a separate default
list for new rooms and account synchronisation. Invitation hints remain the
starting point for an existing room until the reader saves an override.
Each relay can read and write, read only, or write only. Applying settings
rebinds existing subscriptions without leaving the room; removed sockets
close and already seen events are not delivered again. At least one readable
and one writable relay must remain. Permissions are local preferences, not
claims about what the relay server allows or settings imposed on other members.

Health reports the actual socket state and the last accepted write with its
acknowledgement time. A rejected write can coexist with a connected socket.
Reconnect retries the saved endpoints, including one unavailable at join time.
No synthetic room messages are published merely to test connectivity.

## No default STUN server outside this origin, 13 September 2026

The web client's ICE default, `stun:stun.l.google.com:19302`, had been
hardcoded since before this file starts: `DEFAULT_ICE_URLS` in
`app/src/main.ts`, repeated in the `#iceServers` input's value in
`app/index.html`, `DEFAULT_STUN` in `src/node/webrtc.ts` for a Node agent
or keeper started with `--listen`, and a bare `RTCPeerConnection` in
`server/forwarder.mjs`. A room's join URL always could name its own
STUN/TURN, the same as it names its own relays, but a person who never
touched the advanced settings box - which is everyone, on every call, by
default - had every connection attempt announce itself to Google: the IP
address making the attempt, and when. That sits badly beside this app's own
claim that the background-blur model is fetched from this origin rather
than Google's CDN "so enabling blur does not announce you to a third
party" (README.md) - the STUN default announced far more, on every call,
whether or not blur was ever touched.

The replacement is origin-relative, not a different hardcoded host. A room
still on the ICE defaults gets, in order: this origin's own STUN, derived
from wherever the minted TURN credential at `/turn` actually points
(`turn:host:port` becomes `stun:host:port`, since coturn answers a STUN
Binding request on the exact listener it answers a TURN Allocate on -
`deploy/coturn/turnserver.conf` carries no `no-stun`); failing that, a
same-host guess on the standard port 3478, but only for a non-loopback
`https:` origin; and nothing at all on `localhost` or a plain `http:`
origin, where two processes on one machine already connect on host
candidates alone. See `src/ice-defaults.ts` for the derivation and its
tests, and `resolveIceServers` in `app/src/main.ts` for where the TURN
credential fetch actually happens. A room that names its own ICE servers
is untouched by any of this, exactly as before.

**Existing links keep working, and are upgraded rather than left on
Google.** Every join URL made before this change that never named its own
ICE servers carries exactly one hint in its fragment:
`stun:stun.l.google.com:19302` - that literal string and nothing else,
because `encodeRoomUrl` never wrote anything else for a room on the
default. `isDefaultIceUrls` treats a link carrying exactly that one URL the
same as a link carrying none: the default, resolved to this origin's own
STUN/TURN at connect time rather than kept as Google's server. The
necessary and accepted consequence is that a room which had deliberately
and *only ever* named Google's public STUN server, with nothing else in
its list, is indistinguishable from a link made under the old default, and
is upgraded the same way. A room that named Google's server *alongside*
anything else keeps its whole list untouched - only the single-entry case
is ambiguous with the old default, and it is resolved in favour of leaving
this origin, not Google, in every call made from here on. New links stop
emitting any ICE hint at all when a room has not named its own servers -
see `DEFAULT_ICE_URLS` in `src/ice-defaults.ts`, now empty.

**The forwarder gets no default at all, and says so.**
`server/forwarder.mjs`'s `createWeriftStack` used the same Google STUN
server as its fallback when nothing was configured. It now defaults to no
STUN and no TURN, and logs one plain line at start-up saying so:
`KITHMOOT_STUN_URL` (added alongside this change) configures one
explicitly, and a forwarder is normally a small box with a public address
(deploy/README.md) that needs neither - see "Why no default STUN server"
there. A forwarder that does itself sit behind NAT needs `KITHMOOT_STUN_URL`
set; that is flagged as the owner's call in the PR that made this change
rather than guessed at here, because there is no way to know from this
repository alone which shape any given deployment is.

**Correction, 28 October 2026: werift still asked Google.** An empty
`iceServers` did not mean no STUN. werift replaces a missing STUN server
with `stun.l.google.com:19302` inside its ICE layer and always gathers
server-reflexive candidates from it, so every agent and forwarder run with
nothing configured kept sending STUN requests to Google (a unit test
recorded datagrams to 74.125.250.129). Both now hand werift a loopback
placeholder, `stun:127.0.0.1:9` (`NO_STUN_PLACEHOLDER` in
`src/node/webrtc.ts`), which answers nothing and never leaves the machine;
`src/node/webrtc.test.ts` checks that no datagram goes anywhere but
loopback.

**Node agents and keepers derive the same origin-relative default the web
app does - corrected 14 September 2026.** The first version of this change
also defaulted `src/node/webrtc.ts`'s `createWeriftFactory` to no STUN and
no TURN, on the reasoning above. That was wrong for this case, and never
shipped: agents and keepers are exactly the processes most likely to run
on an ordinary home connection behind NAT, not a box with a public
address, and losing their implicit STUN would have been a silent
regression for every one of them on their next restart, caught in review
before merge. `src/node/cli.ts`'s `create` and `join` now call
`resolveNodeIceServers` (`src/node/ice-resolve.ts`) whenever neither
`--ice`/`KITHMOOT_ICE` nor the room's own link names a server: it fetches
`<origin>/turn` from `--base` (`create`) or the room link's own origin
(`join`) - the same endpoint and response shape the web app's
`fetchTurnCredential` reads - derives STUN from the returned TURN host the
same way (`stunFromTurnUrl`), and falls back to a same-host guess
(`originStunGuess`) when the endpoint doesn't answer. `createWeriftFactory`
gained a `refresh` option so a long-running agent re-resolves on the same
40-minute schedule as the web app's own `ICE_REFRESH_MS`, against the same
hour-long minted credential. `kithmoot-keeper@.service`'s standard
invocation (`create --brain none`, no `--listen`) never opens a WebRTC
connection at all and is unaffected either way.

The `/turn` endpoint's CORS check (`applyCors` in
`server/turn-credentials.mjs`) treats a request with no `Origin` header as
not a cross-origin browser request and lets it through regardless of
`ALLOWED_ORIGINS` - already true of any non-browser caller, and unchanged
by this: a plain Node `fetch` has no `Origin` header to send in the first
place, so it is granted exactly the access a `curl` from the box always
had, and setting one explicitly would only risk a 403 on a box whose
`ALLOWED_ORIGINS` doesn't happen to list it. No server change was needed.

**Do not derive `stuns:` from a `turns:` URL - corrected 14 September
2026.** The first deployed version derived a STUN companion from every
TURN URL returned by `/turn`, including `stuns:` from the TURN/TLS URL.
Safari does not implement that optional ICE protocol and rejects the whole
`RTCPeerConnection` configuration before candidate gathering. A default
room therefore appeared briefly on the relays, then left with “ICE server
protocol not supported.” `stunFromTurnUrl` now derives STUN only from plain
`turn:` URLs. A focused WebKit constructor gate then exposed a second
incompatibility in the same live response: WebKit rejects
`turn:host:port?transport=tcp` as an invalid TURN query. Browser defaults
omit that redundant URL as well. The original credentialled `turns:` URL
remains available as encrypted TURN over TCP/TLS, alongside plain TURN over
UDP, so both useful transport routes are preserved; only the two rejected
alternatives are omitted.

Android is a separate client and a separate repository
(`kithmoot-android`); this change does not touch it. Its `RoomViewModel.kt`
carries its own literal `stun:stun.l.google.com:19302` default as of this
writing, tracked as follow-up work there rather than here.

## relay.trotters.cc rejoins the default list, third and last, 17 September 2026

`5d0ed9b` dropped the project's own relay from the default list on the
principle that a relay the maker runs becomes load-bearing for everybody who
never opens relay settings. The principle holds for a relay a room cannot do
without; it does not hold for one of three. A real joiner on an iPhone could
not get into a room because both `nos.lol` and `relay.primal.net` timed out
on publish ("publish timed out"), with no third relay to fall back to.

`RelayConnections.publish` (`src/relay-pool.ts`) sends to every writable
relay at once and succeeds the moment any one acknowledges. So
`relay.trotters.cc`, added after the two third-party public relays, only
adds redundancy against exactly the failure above: a default room keeps
working with it down, and it is never the only relay a room has.

A room's link still carries its own relay list, so every room already
running is unaffected by a change to the default; only a link written
without relay hints picks the new default up, and only for future joins. A
person who does not want the project's relay in their list can still remove
it, or add their own, in relay settings.

`relay.trotters.cc` runs strfry, does not require NIP-42 auth, and accepts
messages up to 131072 bytes, checked the day of this change.

## The project's own relay leaves the defaults, 25 September 2026

The third default relay, reinstated on 17 September, is replaced by
`wss://nostr.mom`. The redundancy argument for a third relay stands; the
argument for it being one the project runs does not. A relay the maker runs
and every client names by default makes the maker the operator of a public
store for everybody's rooms, with the duties that brings, for a benefit any
well-run public relay provides equally.

`nostr.mom` runs strfry, advertises no auth or payment requirement and a
131072-byte message limit in its NIP-11 document, and accepted kinds 1460,
1463 and 1059 from a throwaway key the day of this change. Of the other
candidates checked the same day, `offchain.pub` refused kind 1059 from a key
outside its web of trust and `relay.damus.io` was refusing the test machine
for earlier rate-limit violations.

As before, a room's link carries its own relay list. Rooms whose links were
written with the previous default still name the old relay until a new
link is written; the exact old pair of two public relays now gains
`nostr.mom` as its third route at use time instead. The forwarder and keeper
install scripts default to the same three relays.


## A private conversation lives where its two people said, 1 October 2026

A DM started on the default relays inherited their limits: measured the
same day, `relay.primal.net` returned room events for under a day and
`nos.lol` for under three, and a pair talking a lot was turned away. A
conversation meant to replace Signal cannot live on relays that forget it
by the weekend.

So a DM is started on the two people's NIP-17 DM relay lists (kind 10050),
with the room it was started from as the fallback; the rule is in
`docs/messages.md`, "Where it lives". This does not undo the 25 September
entry. That one refused to make the project the operator of a relay every
client names by default; here each person names a relay in their own
signed list, which is their choice about their own conversations, and a
person who names none gets exactly what they got before.

The list is public, as the standard makes it: anyone can learn which relays
a person uses for private conversations, not what is said there or with
whom. The other person's list is asked for only while public profile
lookups are on, because asking a public relay for it names their key to
that relay, which is the thing that switch exists to control.
## Dependencies that run in a call are pinned exactly, 18 September 2026

`@mediapipe/tasks-vision` `1.0.1` (installed under the `^1.0.1` range added
25 August) turned out to carry an ungated usage logger. Creating any task -
including the `ImageSegmenter` background blur and replacement use - starts
it: a start event on creation (OS family read from the user agent, library
version, task type, running mode, init latency), a stats event every 30s
(frame counts, latencies), both sent as protobuf to
`https://odml.pa.googleapis.com/v1/log` every 60s and on `close()`, with an
`x-goog-api-key` header carried in the wasm. Reproduced in a headless
browser against our own shipped wasm and model: one 136-byte POST on
`close()`. The CSP (`connect-src 'self' wss: https:`) does not block it.
Checked by packing and grepping the tarball: `0.10.14`, `0.10.21` and
`0.10.22-rc.20250304` do not contain `odml.pa.googleapis.com`; every
`1.0.1` and later, and the `1.0.1-rc.*` prereleases checked, do.

The dependency is now pinned to the exact version `0.10.35` - the newest
0.10.x release, checked clean of `odml.pa.googleapis.com`,
`x-goog-api-key` and `_mediapipeLoggerGetEncodedApiKey` in its published
tarball and in the wasm binaries themselves, not only its JS. No caret: a
routine `npm install` must not move it again without that check being
redone by a person, not by semver.

That check is now also automatic. `scripts/check-no-telemetry.mjs` scans
the built app (`app/dist`, and `desktop/web` for the desktop build) for
those same three strings and fails the build if any is found, wired into
`npm run build`, `desktop/scripts/build.mjs` and `.github/workflows/ci.yml`.
It exists because the pin alone is a fact about today; a dependency bump
made without rereading this entry is exactly how the logger arrived the
first time. `test/camera-effects-no-phone-home.spec.ts` is the third layer:
a real browser turns blur on, runs the segmenter for real, turns it off,
and asserts that no request left the app for anywhere but the app itself
and the local test relay.

This corrects, rather than merely adds to, an existing claim: README.md
already says the MediaPipe runtime is served from this origin "so enabling
blur does not announce you to a third party" - true of the 11.7MB WASM
download, and false of the logger regardless of where the WASM came from,
for as long as the ungated version was installed. No behaviour of the
segmenter itself changed - same confidence masks, same VIDEO running mode,
same GPU-then-CPU delegate fallback in `app/src/mediapipe-segmenter.ts` -
only the version pinned and the two checks added.

## The epoch desk answers holders of the room key, 22 September 2026

The 13 September privacy review found the one place an open room's current
key was handed out on request proved less than it looked. An epoch request
carried a device credential and, for a gated room, a kindred proof. A
credential is minted by whichever participant key signs it, and it binds to
a room id that rides in the clear on every rekey event beside the
authority's pubkey. So for an open-tier room kept by a keeper, anybody who
could read the relay could mint a participant key, sign a credential for the
room id, ask the desk, and be sealed the current epoch's secret: the roster,
the chat and every channel from the last removal on, with no link ever
having been handed to them. Removal by epoch was real against the removed
member's own key and open to a stranger.

**A request now proves admission.** Beside the credential it carries
`admission`: an HMAC under a key derived from the epoch-0 room key, over the
room id, the authority, the asking device and the event's own `created_at`.
The room key is what admission hands out and nothing else does, so holding
it is the proof, and the desk refuses a request without it before the
policy is consulted and without publishing a grant. A stranger learns
nothing, not even that a desk is there. The key is epoch 0's on purpose: the
device asking is the one that has fallen behind, and epoch 0 is the one key
every admitted device holds however far behind it is.

**What this does not change.** A removed member still holds epoch 0, so
they can still make the proof; they are refused by the credential that
names them, as before. If they also still hold the invite link they can
come back under a participant key the room has never seen, because
removal is by participant and an open link admits anyone: that was true
before, is written in "A member is removed by a room epoch" above, and the
answer is to replace the link when that matters. The Remove dialogue now
says so.

**Wire, additive in shape.** The body keeps `v: 1` and gains a required
field rather than moving to `v: 2`, so a responder from before this release
(an Android client answering for a room it created, a keeper not yet
redeployed) keeps answering new clients, and only a desk from this release
refuses a request from an old one. The cost of that choice is that an old
client cannot catch up after a removal through a new desk until it updates,
which for the web is one reload. The `epochRequestAdmission` vectors pin the
derivation, the message and the three refusals; the Android client moves in
step on its own branch.

## An epoch is not forgotten the moment it is left, 3 October 2026

The October review checked relay echoes, conflicting authority rekeys,
delayed chat and skipped epochs against the room's recovery rules.

**Forks.** Only the room authority rekeys, and a member follows only rekeys
it signs. That excludes unrelated committers, but the authority may run in
more than one place. Two gaps remained and are closed:

- The authority's own rekey, coming back from a relay while its publish was
  still out, was taken for one sealed to somebody else and sent the
  authority to ask itself for the epoch. It is now known by id before it is
  published and ignored when it returns.
- Two different rekeys for one epoch, both signed by the authority, were
  settled by arrival order: the later one silently replaced the earlier in
  the pending set. The authority's key may be held in more than one place
  at once (another open tab of the creator's browser, or a keeper beside a
  browser), so this can happen. Rekeys are now compared by event id, and a
  disagreement is reported as an `EpochConflict` and shown in the room. It
  is not resolved automatically: a device that has followed one side cannot
  step back, and the fix is for the authority to rekey from one place.

**Silent loss on catch-up.** A chat log stopped listening to an epoch the
moment it left it, so a message under the old key that reached the relay
after the rekey was never heard, and a device applying three rekeys in a
row on returning tore each subscription down before any relay had answered
for it. Only the newest epoch was ever read.

A log now goes on reading the epochs it has left: the four most recently
left, none older than the chat retention window, one relay filter each so
the newest cannot use up the others' `limit`. The rule for accepting a
message under a left epoch is that its sender was never removed. A
`created_at` cut-off at the rekey was considered and refused: it is the
sender's own claim and stops nobody. The remaining question was whether a
removed person, coming back under a fresh participant key with the old
epoch's key, could now be heard where before they could not. In a gated
room the admission policy refuses them under either epoch. In an open room
the epoch desk already hands a fresh participant the current epoch on the
epoch-0 proof the removed still hold ("The epoch desk answers holders of
the room key" above), so reading left epochs lets them in nowhere the link
does not.

**Lost rekeys and skipped epochs.** Relays keep events for days, not for
ever: the 1 October measurement found kind 1463 invitations gone from
`relay.primal.net` within a day. A rekey is sealed under the key of the
epoch it leaves, and only to the devices in the roster when it was made, so
a device that was offline at a rekey, or whose relays have let one go,
cannot follow the chain on its own. It asks, and since fold-kit 0.5.0 it
asks the room's current members as well as the authority ("member epoch
catch-up"): a member's answer carries the authority's signed rekeys as
proof, so any member online is enough. When the answer jumps the session
more than one epoch it records an `EpochGap`, and from any epoch above 0
the room says that messages sent in that time cannot be read on this
device. From epoch 0 it says nothing, because that is also every newcomer
to a room that has been rekeyed; a returning device whose last epoch was 0
is not told, which is the case this does not cover.

**Epochs a member's answer carries are read.** A member's answer carries,
and fold-kit checks, the secret of every epoch between the asker's and the
current one, each proven by the authority's rekey after it. Since fold-kit
0.5.1 they are handed over as `passed`, and the session reads them like any
epoch it left, keeps them for its own member desk to hand on, and reports
no gap for them. The authority's own answer carries only the current epoch
and still leaves one.

What that widens, stated so it is a decision and not an accident: a device
that catches up through a member can now read up to four epochs of
history it was not in the roster for, as far back as the thirty-day
window. For a returning member that is the point. For a newcomer it is
the history before they arrived, which epochs never existed to hide. For a
removed person who comes back to an open room under a fresh participant key
with a link that still works, it is what was said after their removal, up
to that window, where before they read only from the last rekey on. The
secrets were already in the grant fold-kit 0.5.0 sent them, so this was
never a cryptographic boundary, only one this client chose not to cross;
the answer is the same as before, to replace the link, and the Remove
dialogue already says so. Left epochs are held in memory, rebuilt on
opening from the rekeys the device has kept, and not written down on their
own. (Since phase 2a's readers, 5 October, the web writes down the history
window's secrets and opens the room from them, and reads up to 16 left
epochs within 30 days: `docs/2026-10-05-phase-2a-plan.md`.)

The Android client followed the same day (kithmoot-android #126): it reads
up to four left epochs, refuses a removed member's late message on them,
reads the epochs a member's answer carried it past, and shows gaps and
conflicts in the web client's words. It keeps left epochs only for as long
as the room is open, not from one opening to the next, and a quiet room's
dead drops are still opened only under the current epoch's key.

## Signet channel checks, a draft, 19 September 2026

The browser's word check now uses the contacts SDK's authenticated-channel
commit/reveal profile, over `signet-checks-v1` ChatLog messages. Device credential
verification authenticates each participant; possession of the room encryption
key does not suffice. The request binds the room ID. Starting, accepting and
confirming a human comparison are separate actions. Closing the dialog never
records a check. Saved transcripts survive reopening and cannot change the first
acceptance after a nonce has been revealed.

Whole transitions use a Web Lock, persist before sending and read back the
stored bytes. The local history is bounded at 256 transcripts / 1 MiB per
account and room, with 16 active requests and two per peer. No silent eviction.
Corruption or storage failure refuses to proceed. Unsupported browsers cannot
start checks. The legacy pure `verificationWords` export remains for callers,
but the browser does not silently fall back to it. This draft protocol needs
review before release; how the package is pinned is settled in the entry of
28 September below. Granted contact caches and return proposals remain
separate work.

## Granted contacts and local blocks, 19 September 2026

Signet pairing is explicit and account-bound. Directory and block access are
required; tiers and check records are optional. The consumer validates relay
signatures before identity decryption, serialises complete refreshes with Web
Locks, and reloads persisted replay floors before each fetch. Expiry and
revocation remove granted names and trust fields. Storage faults refuse granted
authority and preserve previously known blocks. Ephemeral pairing replies use a
live listener and bounded identity decryptions in the contacts SDK.

A fresh local block filters RoomSession roster views and ChatLog history and
incoming messages, including named channels. Refresh closes active mesh peers.
Check actions, box discovery and private invitations consult the current policy;
box replay evidence is retained while blocked. Existing room-key possession is
not revoked by this filter, and another participant's room view is unchanged.
Known blocked requesters cannot use this browser's invitation responder. This is
not an identity oracle: an anonymous or newly generated key cannot be linked to
a blocked identity. Authenticated creator/keeper tier admission and returning
check proposals remain separate protocol work.

## Check memory says where it came from, 19 September 2026

Local word comparisons are now stored under the observing participant key.
Unscoped legacy records remain on disk but are not silently attributed to a
signed-in identity. A tile distinguishes `checked here` from `Signet check` (a
dated shared method) or `Signet checked` (only a shared verification summary).
The tooltip names the method; a NIP-05 check is never described as an in-person
or spoken comparison. Only a ready scoped grant supplies these Signet labels.
Withdrawing its check scope, expiry or revocation removes that source's claim.
Local comparisons do not publish a proposal or upgrade tiers, and a successful
word exchange still requires explicit human confirmation before being recorded.

## Signet contacts go in without the ownership half, 28 September 2026

The three entries of 19 September above were written on a branch that also
moved agent ownership onto Signet's bot-ownership events. Only the contacts
half is taken here: the word check over the contacts SDK, granted contacts,
local blocks, and check memory that says where a check came from.

**Ownership stays as main has it.** On 22 September main bounded an ownership
proof to thirty days ("Bound agent ownership proofs to thirty days"). The
branch allowed one to ninety days with five minutes of allowance at expiry,
and added a registry and a revocation store. Those two answers disagree, and
which one holds is a decision of its own. `signet-protocol` is therefore not
a dependency yet.

**The package is pinned to a commit.** `@forgesworn/signet-contacts` is not
on npm: the first publication of a new name has to be seeded by hand, and the
package says its wire is still finding its shape. `package.json` names the
public repository at one commit, and npm builds it on install through the
package's own `prepare` script. A commit id is the content, so the pin cannot
move under us. Moving it is a pull request here, read against the package's
changelog.

**An approval is not a pairing until the code is confirmed.** The pairing
link can be photographed, and the first approval to arrive carries nothing
that says whose Signet sent it. So the panel shows a six digit code built
from values that exist only inside the real approval, and the person types
it into Signet, which compares it. Nothing is saved and nothing is fetched
until they say Signet matched. The code goes one way only; Signet never
shows one to copy. The wait for an approval is the SDK's own, which covers
the whole time Signet may still approve the link.

**A projection that carries more than its grant is refused whole.** The SDK
treats a field its scopes do not cover as a producer going beyond what the
owner approved, and refuses the projection. The view follows: no names and
no tiers are used from it, the covered ones included. The per-field checks
in `app/src/granted-contacts.ts` stay as a second line.

**A pairing meets on a relay that answers.** Signet replies on the one relay
the link names. The panel used to name the first read and write relay in
settings, up or not, and on 28 September that relay was returning 502: Signet
said it could not connect the app and this side said nothing. The panel now
asks every read and write relay at once, waits four seconds, and names the
first in the person's order that answered. When none does it says so and
shows no link. A relay that answers may still refuse the event; that case is
left to the wait for an approval, which ends by saying none arrived.

**Signet ticks names and keys alone.** Its approval screen leaves the other
four boxes for the person, the one for blocks among them, and this side still
requires blocks. An approval without them links nothing. The panel says
before the pairing which two boxes to tick, and afterwards which one was
left. Whether blocks should stay required is the owner's decision.

**Tried against the real thing, 28 September.** A throwaway identity in the
Signet web app and a throwaway key here, over public relays, driven by a
script: the pairing, the code, the contact arriving, the copy surviving a
restart, and a disconnect in Signet hiding it. Signet's Android app at 0.14.0
has no screen for the code, so this was the web app only.

**What this does not do.** A block is local. It filters this device's roster,
chat and invitations, and closes its media peers. It does not remove anybody
from the room, revoke a room key, or change what another member sees. Tier
gated admission and returning a check to Signet remain separate work, as
`docs/signet-contact-admission.md` sets out.

## On X11 the share frame and the redaction boxes are shaped windows, 28 September 2026

The area frame and the redaction boxes are windows with a see-through
middle. Until desktop 0.1.26 every platform made the middle click-through
the same way: the window was told to ignore the mouse while the pointer was
over the middle, and the main process polled `screen.getCursorScreenPoint()`
every 50 ms to take that back once the pointer had left.

On Linux that reading is not the pointer. It moves only while one of
KithMoot's own windows is receiving mouse events. Over another program's
window, or with KithMoot minimised, it stays at the last place one of our
windows saw. So the pointer entered the middle, the window went
click-through, no window of ours saw the pointer again, the poll went on
believing the pointer was in the middle, and the frame or box never took
input again. A tester met it as "after a short while you can't move or
control it". It did not show in our own runs because the KithMoot window was
beneath the box, and kept the reading fresh.

**Decision.** On Linux the frame and the boxes are given a window shape
(`setShape`): their controls, and not the middle. The X server then sends a
click in the middle to whatever is beneath, and nothing watches the cursor.
macOS and Windows keep the poll: `setShape` does not exist on macOS, the
cursor reading is true on both, and neither was reported broken.

**What it costs.** A shape cuts the middle out of the window altogether, so
nothing can be drawn there. The area frame's marks canvas fills the middle.
On Linux the marks are therefore visible in the frame only while Draw is on,
when the whole window is restored so the pen can land. They still show on the
sharer's own preview in the call window. Keeping them would take a second,
permanently click-through window over the hole; not built.

**What else the same work found.**

- A frame whose shared part was not wholly on one display was refused by the
  main process, the frame closed, and nothing was said: on Linux and Windows,
  and on macOS once Screen Recording is granted, the page takes a refusal for
  the person cancelling. The frame now says so before Start is pressed, keeps
  Start off until it is put right, and stays open if a request is refused all
  the same.
- A share waited for its first picture before starting. A window that sends
  none (one that has gone, or one macOS is not drawing) left the share neither
  started nor refused, again with nothing said. After three seconds it now
  starts without a picture and says so; the canvas stays black until one
  arrives, so nothing unplanned is drawn.
- At its smallest a box had no room left on its bar to take hold of. Its
  least width went from 120 to 160, and the bar always keeps a handle.

**Checked how.** `desktop/test/linux-x11/` drives the packaged app with the
real pointer on Xorg, two monitors, under Cinnamon's window manager. The
published 0.1.26 package fails it at the faults above and a package built
from this change passes. Not checked: a person's own Linux desktop, and
Windows, where nothing was changed but the box's least width.

## A share can be hidden on purpose, and a cover is a pattern, 28 September 2026

Two things the owner asked for after using redaction boxes on a call.

**Hide my share.** Until now the only way to stop showing a share was to
stop it, which ends the track and takes a fresh choice of screen, a fresh
frame and a renegotiation to come back. And when a box could not be placed
(a window share, an unknown screen) the whole picture went black without the
sharer having asked for that. Hiding is now a control of its own. It uses
the canvas every desktop share already goes through: the plan for a hidden
share covers everything, and a plan that covers everything never draws the
raw frame. The track stays live, so showing again needs nothing from the
network and nothing of the hidden picture goes out on the way in or back.
The share's sound is silenced with it. A share that ends while hidden does
not leave the next one hidden.

**The cover is a pattern.** Plain black reads as a fault: a dead camera, a
lost screen. The cover is a quiet diagonal hatch in KithMoot's own dark
colours, drawn in code. It is used everywhere black was: a box, a hidden
share, and every case where the page is not sure where a box falls.

**What the cover must never be.** It is never derived from the captured
picture. Blur and pixelation are both reversible enough to be worth a
researcher's afternoon, and both need the raw frame drawn somewhere first.
And it never falls back to the raw frame: if a pattern cannot be made the
cover is a solid colour.

**Not decided here.** A drawn pattern from an image model in place of the
hatch was asked for; it costs money to generate and waits for the owner's
word. `share-cover.ts` is the one place that would change. Hiding is not
offered on Wayland or in a browser, where a share does not go through the
canvas.

## A meeting is moderated by the room's authority, and enforced by the people listening, 4 October 2026

The owner asked for a meeting mode: whoever starts the meeting turns cameras
off and microphones off for everybody, chooses speakers who may talk and turn
their camera on, and may record the call so long as everybody knows. A room
has no operator, so two questions had to be settled first.

**Who moderates.** Three candidates: whoever started the call, people that
person names, or anybody holding an admin credential. The room already has an
answer that is signed rather than claimed: the authority key pinned in the
link, which already signs the room's relays, channels and admin list. The
meeting policy and the recording notice are signed by that key and nothing
else, so the person who made the room (or a keeper holding its key) runs the
meeting. Whoever started the call is not a signed fact, and any member could
claim it. An admin on the keeper's list cannot sign yet; letting one ask the
keeper to sign, as `channel` asks for `channels`, is the obvious next step and
is not built. Both records are versioned and repostable by anybody, like the
relay list, rather than bound to an epoch: neither grants access to anything an
epoch protects.

**Where it is enforced.** A mute request is manners: the target's own app
obeys or it does not. Meeting mode does not rest on that. The attendee's app
does lock its microphone, camera and screen share, but every other app in the
room also refuses to play the sound or show the picture of anybody who is not
on the signed speaker list, whatever arrives. A modified app can still send.
Nobody running an honest one hears or sees it. `test/meeting.spec.ts` checks
this with a page that pushes a camera and microphone into its senders after
its own app has locked them: the packets arrive and nothing is shown or played.
Bandwidth is not saved for a sender that ignores the policy, since the
receiver does not yet stop the stream at the transport; that, and the same rule
on Android and the desktop build, are still to do.

**Recording.** Only the authority records, and only after its signed notice is
out: a notice that fails to post is a recording that never starts. The notice
is reposted every five minutes while the recording runs (more often would push
the admin and channel lists out of the control log's 500 newest messages), and
every app shows it. If the reposts stop, the notice stays up marked
unconfirmed for twelve hours rather than coming down. The authority takes it
down on its next visit. Anybody joining the call while it stands is asked
before they join. The recording is one mix of what the recorder hears,
audio only: one file, about 14 MB an hour, already inside the size a room seals
and uploads. A voice kept off the stage is not in it. It stays on the
recorder's device until they share it into the room, through the same sealed
Wildbloom/Blossom upload and storage consent as a dropped file, or save or
discard it. The room then plays it inline like any shared audio. Nothing in
KithMoot can stop a participant recording with another app, and the notice
says so. G8's "no recording" default holds for every meeting that does not
start one.


## Signet contacts tried against Signet on Android, 4 October 2026

The 28 September run used the Signet web app, because Signet's Android app
had no screen for the pairing code. That screen shipped in 0.15.0, so the
pairing was run again against the Android app.

**What ran.** KithMoot was the live web app at `kithmoot.forgesworn.dev/j/`
(bundle `index-D9FpQ7yK.js`), signed in with a throwaway key. A second
throwaway key joined the same room. Signet was 0.18.1, a debug build of
signet-app `94ca789`, on an Android emulator: the Pixel was not attached. A
third throwaway key and the second were added in Signet as Ada and Bob, at
Ken. The pairing link reached Signet as a `signet-grant:` intent, which is
what tapping it does; nothing was scanned. The link named
`wss://relay.primal.net`. Signet kept the grant on `wss://relay.trotters.cc`.

**What worked.** Signet's approval screen ticked names and keys alone, and
the other four boxes were ticked by hand. The code KithMoot showed was typed
into Signet and matched. Both contacts arrived with their tiers. A block on
Ada in Signet reached KithMoot on the next refresh: she left the granted list
and the roster, and a message she sent showed on her side and not on the
owner's. A disconnect in Signet ended the grant on the next refresh: the
list emptied, the panel said the grant was revoked, and Ada stayed hidden.

**What failed: the relay check before the link.** Twice the panel said none
of its relays answered, while the room on the same relays carried chat. Two
of the three defaults, `nos.lol` and `nostr.mom`, are one host
(142.132.206.70), which took connections and never finished TLS that day.
The page kept retrying them, and while it did, every new WebSocket the page
opened took 1.4 to 4.8 seconds, against 0.1 to 0.6 seconds from a blank page
and from a KithMoot page whose relays were all healthy. The check gave each
relay four seconds, so a healthy relay that came in late was counted as
down. It also waited for the slowest relay before choosing. It now names the
first relay in the person's order as soon as that relay answers and every
relay ahead of it has failed, and gives up on a relay after ten seconds.
Run again the same day from a local build with `nos.lol` still down, the
link named `relay.primal.net` after ten seconds: the time it takes to give up
on the person's first relay, which keeping their order costs while it is
down. This replaces the four seconds of 28 September above.

**What also failed: a relay query that met a dead relay.** The same dead
relays threw `Cannot access 'c' before initialization` on every page. When
the pool turns away a relay waiting out its backoff, nostr-tools reports the
end of a subscription synchronously, from inside the call that creates it,
so `RelayPool.query` reached its handle and timer before either existed and
rejected with that error, instead of answering that the result is unknown.
A relay refused a moment later was worse: nostr-tools reports an end of
stored events just before it says the relay closed, and the query took that
as a complete, empty answer. Both are fixed in their own pull request,
since every caller of `query` sees the change.

**On a phone, 5 October.** Repeated on the Pixel, in its Signet test
profile, with the Signet release installed there, 0.16.0, against a local
build of this branch. `nos.lol` was still down and first in the relay
list: the link named `relay.trotters.cc` after ten seconds. Pairing,
contacts, a block and a disconnect behaved as on the emulator; the block and
the disconnect each reached KithMoot within fifteen seconds of the change in
Signet.

**What expiry does.** The grant was approved with Signet's shortest window,
an hour, and Signet was then sent to the background and the phone locked.
For the whole hour Signet published nothing: the copy kept its first issue
time. At the hour KithMoot hid the names and tier and said the copy had
expired; a refresh changed nothing. Bringing Signet to the front was not
enough either. Only unlocking Signet's contacts with its PIN restarted it,
and about ninety seconds later it published a fresh copy and the name came
back. So with the default six hour window, a person who has not opened and
unlocked Signet's contacts in six hours sees an empty list in KithMoot. This
is the input the plan's D2 asked for.

**Signet-side oddities**, for signet-app, seen on both 0.16.0 and 0.18.1: a
screen opened from another keeps that screen's scroll position, which hid
the code screen's instruction line and the "connected" message; and the
companion apps screen shows "No companion apps connected" under a live
contacts grant.

**Not decided.** Two of KithMoot's three default relays share a host, so one
outage takes out two thirds of a new person's relays. Early on 5 October the
third, `relay.primal.net`, was refusing WebSockets with 502 as well, and a
room could not be made on the defaults at all: "the relays did not save the
group invitation". Whether to change the defaults is a decision of its own.

## An expired Signet copy keeps its names, 5 October 2026

This changes one line of "Granted contacts and local blocks, 19 September
2026": expiry no longer removes granted names along with trust fields. What
an expired copy shows is now split by use.

- **Names stay** past the copy's `expiresAt`, under a line saying when
  Signet last shared it and that names may be out of date.
- **Tiers and checks go at expiry.** They are what people act on: answer
  this call, let this person in. The freshness window the owner chose in
  Signet is their limit on relying on the copy, so it applies to these.
  Room admission never uses an expired copy.
- **Names go 30 days past expiry,** and the panel says to open Signet and
  unlock its contacts. A copy nobody has refreshed for a month is an
  export, not a view. Thirty days covers a fortnight away with room to
  spare; it is a KithMoot constant, not on the wire, and can change.
- **Blocks always stay,** including one the expired copy carries and no
  earlier copy did.
- **Revocation** still clears everything except blocks, at once.

Why: the C1 run above showed that expiry almost always means Signet was not
opened, not that anything changed. Signet publishes only while its contacts
are unlocked, and a backgrounded phone does not keep its keepalive, so with
the six hour default, hiding at expiry empties the list most mornings. An
edit in Signet publishes at once, because Signet is running when it is made.
A stale name grants nothing, since tiers and checks have gone, and a label
the owner changed in Signet is shown, marked, for at most 30 days past
expiry. This is D2 of the Signet contacts plan of 3 October, as recommended.

## Calls restored on 1 November; Google STUN fallback removed on 2 November 2026

Commit `4aa6be8f` restored the same-origin `/turn` credential endpoint as the
web default, added Google alongside Cloudflare in `DEFAULT_STUN_URLS`, and
enabled host candidates again. Those runtime changes contradicted the
19 and 23 October entries below. The public TURN service remains running;
the Nostr relay default divergence is recorded separately on 2 November.

The 2 November correction removes Google from the automatic STUN fallback,
retaining Cloudflare and the working default TURN path. Without a device
relay or explicit room ICE settings, a successful mint supplies its own TURN
URLs and STUN derived from a plain TURN URL. When no login is available,
the fallback is `stun:stun.cloudflare.com:3478`. The array's order does not
promise an order of network requests. A legacy link naming only the retired
Google default is still recognised as a default and receives the corrected
behaviour. Explicit room and device choices keep their existing precedence.

The shared correction applies to newly built web, desktop and agent code;
it does not update an installed desktop app or Android's separate codebase.
Desktop 0.1.124/0.1.125 and Android from 0.6.132 can retain Google until those
clients are separately updated. The privacy and terms pages retain that
distinction. Removing Google neither shuts down `/turn` nor qualifies the
proposed KithMoot node. Its implementation and any migration off the public
TURN default have their own acceptance gates.

Regression checks exercise production HTTPS origins, missing/refused/malformed
issuers, network failure and retired-default links. The source guard still
allows the Google literal for legacy parsing, but now also inspects the
active default values so that exception cannot hide another default reversal.

## Nothing goes to Google, 19 October 2026

The owner's rule: KithMoot does not contact Google, by default or through a
library. The 13 September entry removed Google's STUN server from calls;
this one removes the last default contact found.

On Windows and Linux, Electron's built-in spellchecker fetched Hunspell
dictionaries from Google. A cold start of desktop 0.1.89 on Linux, logged
with `--log-net-log`, asked `redirector.gvt1.com` and then a `gvt1.com`
download host in its first second and saved `Dictionaries/en-GB-10-1.bdic`.
A window's `spellcheck: false` does not stop this: the download belongs to
the session, which starts it on its own.

`desktop/spellcheck.mjs` now gives every session on Windows and Linux a
dictionary address of `http://127.0.0.1:9/`, a port Chromium refuses to
open, no spelling languages, and spelling switched off. `main.mjs` applies
it to the default session and the app's own partition first thing in the
ready handler, before any window exists. macOS keeps its own spellchecker,
which downloads nothing. The same Linux cold start with the change contacts
only this project's update server, 30 seconds in, and leaves `Dictionaries`
empty. Windows runs the same code and was not tested. Desktop 0.1.91 is
the first release with it; a cold start of its own Linux tarball, logged
the same way, contacted only the update server.

What it costs: no spelling underlines or suggestions on Windows and Linux.
Spelling could come back without Google by shipping dictionaries inside the
app. They are other people's data under their own licences, so that is a
decision of its own.

Checked and left alone: Android's QR scanner uses Google's ML Kit, bundled
in the app and run on the phone, with its usage reporting replaced by local
stubs (kithmoot-android `app/build.gradle.kts`); it contacts nothing. ZXing,
already in that app for making QR codes, could also read them and would
take Google's code out entirely. A link that names only Google's old STUN
address is still upgraded to this origin's own server (13 September).

## People shows who you follow, 19 October 2026

The owner asked to see their contacts and message them when signed in with
their Nostr account. People (calm shell stages 2 and 6, `app/src/people.ts`)
lists Contacts (Signet grants and contact cards) and Following: the account's
own kind 3 follow list, read only, from the same public relays as profile
lookups and only while that switch is on (`app/src/follow-list.ts`). Those
relays learn that this connection asked for this account's follows. The list
is public already, so asking for the followed people's names afterwards adds
nothing; they are asked for in batches of a hundred. KithMoot never publishes
a follow list.

A private chat may now be started with someone the account follows, or whose
contact card was read on this device, as well as with a granted Signet
contact (`mayMessageContact`). A block still wins, and a Signet copy that
cannot be read still refuses everyone. Incoming invitations were already
filtered by blocks alone; that is unchanged. A message to someone who does
not use KithMoot reaches nobody, because private chats are not NIP-17 (D8).

Voice and Video open the private chat and start a call in it. The other
person's device rings only if it already holds that chat (D4). Invite opens
the private chat and sends the room there as the existing sealed in-room
invite: the private inbox's reader accepts private-chat invitations only, on
web and Android, so sending a group room through it would be a wire change.

Under each name, web and Android say the same: tier and "checked" when the
Signet grant shares them, otherwise where the contact came from ("Signet",
"Contact card"); for someone followed, their Nostr address once checked,
otherwise nothing. Starting a private chat now asks for the other person's
relay lists only while public profile lookups are on, as a room already did
(spec D9); without them the invitation goes to this account's own relays.

Invitations sit at the top of Chats (spec §6.3, `app/src/invitations.ts`):
"Bob invited you to a private chat", "Sealed for you · 2 minutes ago",
Decline and Accept. Only private-chat requests arrive there, because the
private inbox carries nothing else; an invitation to a group room still
arrives inside the private chat. The inviter is named by Signet, then their
contact card, then their own public profile, but that last only for somebody
already known or followed. A stranger is shown by their key and never looked
up, so nobody can arrive calling themselves "Mum" and no public relay learns
who wrote to this account. Decline clears the invitation on this device; the
sender is not told (D1). Accept opens the private chat straight away, with no
door. "Decline and block" (the row's ⋯) declines and blocks the sender on
this device: see the block entry below. Somebody you follow is named even before People has been
opened: a waiting invitation fetches the account's own follow list once,
which names nobody else.

Blocks are this account's, on this device, and never published (owner
decision, 20 October 2026). Not the NIP-51 mute list: its public tags tell
anybody who you have had trouble with, and writing it replaces whatever
mutes your other Nostr apps keep. The person is never told, and declining
never tells the sender either: that would prove the account is live to a
spammer, needs a wire change, and Signal tells nobody either. A block
refuses what a Signet block refuses (`contactIsBlocked`): their private
invitations, dropped as they arrive, their knocks and requests to join, and
starting a private chat with them; they leave People, as Signet's blocks
do. A private chat already open with them stays until it is left. Settings ›
Privacy › Blocked on this device lists blocks and undoes them, naming each
person only from what the device already holds. Each device blocks on its
own; syncing through the mute list's encrypted private part is possible
later and not built.

A private chat is called by the person (spec §6.2): "Rowan" in the list, as
the room title, in "Back to …" and in "Call with …", with their initial and
the colour People gives them, and "Private chat" under the title. A quiet
chat keeps "Quiet: Rowan", because it works differently (padded gift wraps,
two devices per person) and the word is how anyone tells the two apart. The
⋯ menu's private-chat items wait for stage 3, which rebuilds that menu.

## The default relays move to the curated list, 21 October 2026

Two of the three defaults, `nos.lol` and `nostr.mom`, have not answered from
the UK or from Germany since about 19 October. They are also one host, which
the 5 October entry above found already. Every room made since started on a
single working relay, `relay.primal.net`, which on 1 October kept an
invitation event for under a day. The owner accepted the choices in
`docs/relay-picker-design.md` the same day, and this change is its first
step.

**The measurement.** On 21 October each candidate's relay information
(NIP-11) was fetched, a `REQ` with limit 1 was sent for each room kind (1460,
1462, 1463) and a separate one for gift wraps (1059), and connect and EOSE
times were taken on two tries. The write test, which would publish one
expiring event of each kind and delete it, is not run yet: every entry says
`test: "read"` until it is.

**The criteria**, kept in the doc comment of `src/public-relays.ts`: run by
someone other than ForgeSworn or its maintainers; relay information names a
contact or an operator key; free, with no sign-in to read or write the room
kinds; NIP-40 expiry; connect and EOSE under two seconds on two tries; a
general relay, not a profile-only one. Three defaults from three operators
on three hosts, at least two entries that carry quiet rooms.

**The result.** Defaults: `relay.primal.net`, `nostr.oxtr.dev` and
`relay.nostr.net`. Listed but not default: `offchain.pub`, which refused a
stranger's gift wrap on 25 September and so is not marked for quiet rooms
until the write test decides, and `relay.damus.io`, which is large and
rate-limited the project's test machine in September. `relay.nostr.net`
needs sign-in to read gift wraps, so it carries room kinds but not quiet
rooms.

**Left out.** `nos.lol` and `nostr.mom` (unreachable, one host);
`nostr-pub.wellorder.net` (no contact); `nostr.bitcoiner.social` (3.2 and
3.5 seconds, only gift wraps seen); `nostr.data.haus` and `relay.angor.io`
(only gift wraps seen, and angor names no contact); `nostr.wine`,
`nostr.land` and `nostr21.com` (paid or sign-in); `relay.snort.social`,
`relay.0xchat.com` and `relay.nostr.band` (unreachable or errored);
`purplepag.es` (profiles only, still asked for profiles).

**What stays.** Saved choices are untouched: someone who saved `nos.lol`
keeps it, and it shows as not answering. Rooms made on exactly the old pair
(`nos.lol` and `relay.primal.net`) are still recognised, and now get
`nostr.oxtr.dev` in place of `nostr.mom` as their third route, added for the
person's own use and never written into the room. The keepers still dial
`nos.lol` for rooms fixed to it, and their crash on a relay that times out
is a separate fault with its own fix.

**Later the same day.** `relay.nostr.net` stopped answering from the UK and
from Germany a few hours after it became a default, so `relay.ditto.pub`
(Ditto Relay) replaced it. It names a contact, needs no sign-in or payment,
supports NIP-40, connected and reached EOSE in under a second on two tries,
and held all four room kinds. It also took a kind-1059 gift wrap from a
throwaway key, served it back by id without AUTH and accepted its deletion,
so it carries quiet rooms. All three defaults now carry quiet rooms.

## Replies show in time order with a quote (owner, 21 October 2026)

A reply used to sit indented under its root in a ruled group, so an answer
to an old message appeared far above the conversation's present, where
nobody was reading. The owner asked for the pattern every messenger uses:
a reply is a normal message at the bottom, in time order, with a small quote
of the message it answers inside its bubble, and pressing the quote takes
you to the original.

The wire format does not change. `reply` names the parent and `thread` the
root as before (see `messages.md`); only the display flattens. The quote is
built from the parent, or the root when only `thread` is sent, and shows the
original's current text, so an edit is reflected and a retraction reads
"Message deleted". An original that is not loaded is quoted by name when the
name is known and cannot be followed. Agents that post with `thread` now
interleave with everyone else in time order, each reply carrying its quote.
The "in a thread" and "replying to" chips are gone, because the quote says
both. The cost is that a long back-and-forth under one message no longer
reads as a block; the quote on each reply is what ties it back.

## Files go to a vetted public server by default (22 October 2026)

Nobody could send a file until they had picked a server, ticked a box and
pressed a button inside a panel that took over a phone screen. Uploads now
default to the first entry of `PUBLIC_FILE_SERVERS`, or a deployer's
`VITE_KITHMOOT_FILE_SERVER`. The 28 September position is unchanged: it is
somebody else's server, and no ForgeSworn host may be a default (the test
stays). ForgeSworn's own servers are closed separately, on the server side.

Consent stays an act: the first file on a device is held, a notice names the
server and what it sees, and pressing Send is the act that uploads and
records the choice (`kithmoot.file-storage.v1`, disclosure 3, with how the
server was chosen). A consent given to the default names that server, so a
later change of default asks again rather than moving uploads silently. One
function, `resolveFileDestination`, decides where a file goes and every
caller asks it. Where files go is chosen in Settings > Privacy, per device.

KithMoot no longer sends files to ForgeSworn's own storage. A stored choice
naming a ForgeSworn host, however it was made, is removed at start, the next
one-time notice says why, and typing one in Settings is refused. Files already
stored there are not touched by the app; closing the upload route on the
server is a separate step. Since 25 December 2026 there is one exception: a
node under a ForgeSworn name that has let the device in (see that entry).


## Calls use somebody else's STUN server by default (23 October 2026)

Since 13 September a room on the ICE defaults has asked the origin that
served the app for STUN, which on the public host meant ForgeSworn's own
STUN server. That reversed a Google default, but it left the publisher
running a server that every call on the defaults used. The position since
28 September, restated by the owner on 23 October, is that defaults may be
servers other people run and never ForgeSworn's.

So the stand-in is now Cloudflare's public STUN server
(`DEFAULT_STUN_URLS` in `src/ice-defaults.ts`), which needs no account. STUN
tells a device its own public address and carries no content, but whoever
runs it learns the IP address and timing of every call attempt on the
defaults, so the privacy page and Check it yourself name it. Cloudflare
rather than Google because nothing goes to Google (19 October 2026); a link
made before 13 September that carries only Google's STUN server still reads
as the default and now gets Cloudflare's. Localhost and plain http still get
nothing, which keeps development and tests off the network.

A deployment that mints its own TURN credential is unchanged: when its
`/turn` answers, STUN is derived from the minted relay and the stand-in is
not used. A room whose link names its own servers keeps exactly those.

There is still no default relay (TURN). Nobody gives one away without an
account, the open services that once did are gone, and a relay on a
ForgeSworn account would make ForgeSworn the one deciding who may use it.
A person or group brings their own. The former public STUN listener stopped
on 23 October 2026, confirmed by host readback. Desktop through 0.1.101 and
Android through 0.6.105 may still ask it until desktop 0.1.102 and Android
0.6.106 move to the same default: the desktop app serves its own bundled
copy of the web app, so a web deploy does not change it. A separate
authenticated private call relay remains for an arranged call; it is not
an app default or a public credential issuer. See the closure record and
call-transport position for the distinction and the open operator input.

## A member's own link names the room's authority (owner, 24 October 2026)

A room's authority is the key that signs its rekeys, removals and closing,
its relay list and its meeting rules. It was always the inviter of the link a
device joined with. On a temporary link only that inviter, or a member it
delegated, can let anyone in, and a delegation lasts at most twelve hours
from the inviter's own last answer. So a temporary room shut to new devices
twelve hours after the device that made its link left. A member could make a
link of its own, but its inviter then became the newcomer's authority: in a
room that had rekeyed, the newcomer's catch-up requests were refused and it
waited for ever. The owner's room The moot hit both on 23 October.

A member whose permission to answer has run out can now make a link from
its own device. The link's inviter is the member's fresh key, which answers
requests to join, and the link names the room's authority beside it (`o`,
link version 5, fold-kit 0.15.0). Whoever it lets in pins the key every
member pinned, so it follows the room's rekeys and catches up from any
member. The owner chose three things:

- A new link version rather than a new field on version 2, so an app that
  does not know it says it needs a newer version instead of joining and
  getting stuck. A link whose inviter is the authority is written exactly as
  before.
- The authority rides in the link, not in the answer that lets someone in.
  An answer can come from any delegated member, and a field there would let
  any of them name an authority of their own; in the link only the person
  who made it does, and they already hold the room.
- A member's own link only ever asks. A group link that admits by itself is
  the authority's to make, so a member cannot open an ask-first room to
  walk-ins, and Make this a group stays with the room's authority.

In a room where somebody has been removed, a member hands the key only to
people the room knows (#207). A newcomer let in with a member's link who did
not prove an account is not yet known, so the member is asked a second time,
"let them in?", when the newcomer asks for the key; saying yes brings them up
to date.

It does not reach a room whose latest rekey came before 3 October 2026, when
rekeys began carrying the commitment a member needs to hand an epoch on:
there only the authority can bring a newcomer past the first epoch. And
still only the authority can rekey, remove or close: a room whose authority
has gone for good can never remove anybody.

Found on the way and fixed first (#558): New link gave the room's link a
fresh inviter key, which split the room, since the creator then signed with
a key no member had pinned. New link now keeps the inviter and changes only
the bearer.

## relay.damus.io leaves the suggested and dialled lists (1 November 2026)

On 30 October relay.damus.io refused this machine's WebSocket upgrade with
HTTP 503; on 1 November it refused this machine's writes outright, "banned:
too many rate-limit violations", and the refusal cleared only when the
caller changed network address. It was still a listed suggestion, profile
lookup still asked it, and every saved choice, invitation hint and room
snapshot that named it kept dialling it: each dial from a shared address
deepens the ban that everyone on that address then carries.

**What changes.** damus leaves the curated list in `src/public-relays.ts`
(the list rules still hold: four entries, three defaults from three
operators on three hosts, at least two quiet-rooms entries one of them a
default). Profile lookups ask purplepag.es and relay.primal.net only. In
`app/src/relay-settings.ts` a guarded prune drops address-banned relays
from the configuration a pool is built on (saved device choices, link and
invitation hints, inherited snapshots and a room's own relays alike), but
never when that would leave nothing readable or nothing writable, and never
when it would take a room's only shared relay. A room pinned to damus alone
stays on it.

**The divergence.** The 21 October entry said saved choices are untouched.
This change prunes them at use time. Storage is not rewritten: the saved
list still holds damus, it is simply not dialled, and it would come back
into use only if it left the address-ban set. That is a deliberate policy
change, recorded here: the dial gate in `src/relay-dial-gate.ts` already
carries an address ban as the failure the whole relay client exists to
avoid, and a suggestion list that names a relay known to ban this client's
pattern is working against it.

**Evidence.** `src/relay-dial-gate.ts` names the same refusal message from
the earlier incident. The 1 November write refusal was reproduced with a
single pre-expired event from a throwaway key and cleared by changing
network address, which fixes it to a per-address rate-limit ban rather
than a blocked key. The privacy notice and the connections page now say
two profile relays, with release-dating so installed releases that still
carry the old list are not contradicted. The Android client is its own
repository and keeps its own list until it makes the same change.

## Default relay divergence across clients: blessed and bounded (2 November 2026)

**The fork settled.** The web app's documented rule for its suggestion
list (`src/public-relays.ts`, entry criterion 1) is that every entry is run
by someone other than ForgeSworn. On 1 November both clients came to lead
with the project's own relay: the Android client (main since 1 November)
starts a new device on four default public relays led by
`relay.trotters.cc` (`PublicRelays.kt`, test-pinned in `PublicRelaysTest`),
and commit `4aa6be8f` of 1 November (21:49 UTC, in the open window) put
`relay.trotters.cc` first in the web list too, mirrored in
`data/public-relays.json`, breaking criterion 1 and the three-default rule.
The position note's trigger was therefore touched on both clients.

**The relay's own position.** relay.trotters.cc closed again at 00:33 on
2 November after the recorded open window of 1-2 November (~21:40 UTC to
00:33 UTC, just under three hours): reads and ordinary writes sit behind
NIP-42 sign-in with allowlisted keys, which a stock KithMoot client cannot
answer; the only unauthenticated writes are sealed messages and signer
requests addressed to allowlisted keys. The project legal position note
names this exact trigger: revisit before "using the relay as a public or
default relay for any app…" (the bullet continues "…or letting strangers
read or write anything else", not at issue here).

**The decision: (a), taken by the owner on 2 November 2026.** The
divergence is blessed as a documented design state, not drift. The Android
client keeps `relay.trotters.cc` first because the client is under
development and its own test fleet holds the allowlisted keys; with this
entry the web list's 1 November default entry is reverted, restoring its
third-party-only rule for strangers (`src/public-relays.ts`,
`data/public-relays.json`, and the two pinning tests; a test now pins the
project's own relay out of the list so it cannot ride in with an
unrelated change again). This entry holds only while all three hold: the
Android client stays marked in development; the allowlisted keys its test
fleet holds stay held for, and used only in, project work; and the relay's
closed posture holds (the position note's conditions 1 to 4). If the client
ships publicly, or any of the three lapses, this entry lapses and the
question returns to the owner.

**Considered and not taken.** (b) Reverting Android to the web rule
(third-party defaults everywhere, ours as opt-in) was declined: the
in-development fleet gains nothing it does not already get from the three
conditions above, and the trigger stays answered by them. (c) Reopening
public read/write was the 22 October position reversed standing, which the
legal review of 1 November returned NO-GO for, with the conditions needed
for it; see the position note's in-and-out record.

**Held as true either way.** Our own signers reach the relay: the T-Display
signs in by NIP-42 (heartwood-esp32#251, proven live on 2 November), bray's
clients auto-auth (#134), the bridge tier has the merged support
(heartwood#24). The user's working software does not need the default.

## Bundled web background separation, 8 November 2026

Web and desktop's camera factory still threw "The owned foreground model is
not yet qualified", so Blur covered the person as well as the room and
replacement backgrounds covered the complete picture. Restore local foreground
segmentation with the same square Selfie Segmenter already shipped by Android.

Tasks Vision is pinned to 0.10.35. The four shipped SIMD/non-SIMD runtime assets
are SHA-256 pinned in `scripts/camera-vision-runtime.json`; the model is pinned
at `191ac9529ae506ee0beefa6b2c945a172dab9d07d1e802a290a4e4038226658b`.
The reviewed JS and WASM contain none of the old usage logger's endpoint,
encoded-key export or API-key markers. JS network calls load explicitly supplied
model/graph/runtime assets; the Emscripten filesystem loaders remain generic,
so static strings alone are not the runtime proof. The browser regression
observes inference past the old 60-second batching timer and through close,
rejecting any request outside the app and local test relay. Future runtime
updates require repeating the byte review and these checks.

Runtime and model are packaged locally, served from the app origin and included
in the service-worker precache. Increasing the precache per-file limit to 12 MiB
accommodates each 11 MiB WASM variant; it adds about 22 MiB of runtime files to a
fresh install. Apache-2.0 licence and provenance ship beside the model. No model
CDN or hosted inference is configured.

From 30 November 2026 the PWA still precaches the model but loads only the
runtime its browser selects when camera effects are first used. Those files
have content-addressed paths and stay available offline after use. An upgrade
copies installed runtime files from the previous precache for offline use.
Desktop continues to bundle both runtimes.

CPU inference uses IMAGE mode, so repeated timestamps and camera changes cannot
carry model state between frames. The returned foreground buffer is copied before
releasing its SDK result. Existing compositor rules still cover a missing,
loading, invalid or failed mask; Off remains the explicit raw-camera choice.
Portrait cropping remains after the privacy-safe composite. Face privacy's
unqualified detector is unchanged and still covers rather than exposing faces.

The public-domain NASA astronaut fixture checks foreground/background direction
and actual model inference; it is never shipped as app content or used for
training. It does not establish quality on the owner's moving camera, difficult
lighting, hair or held objects, or sustained-call performance.

## Detailed statistics are shared in the room, by the owner's switch (owner, 11 December 2026)

A call that would not connect on one desktop could only be diagnosed by
asking each person for a paste. The owner wanted one press to copy everyone's
view. Each device already copies its own scrubbed diagnostics; with detailed
statistics on, Copy also asks the room, and each device answers with a short
report of its own.

It is off by default, and only the room's authority turns it on. The switch is
a signed `stats` control op (docs/protocol.md, "Detailed statistics"), like a
recording notice, so every member sees the same state and an ordinary member
holding the room key cannot turn it on for everyone. An On carries `until`,
at most eight hours ahead, and the authority's device renews it hourly while it
is open: a replayed old On runs out, and a room whose owner has gone stops
sharing on its own. Each device decides whether to answer from the notice it
has verified itself, never from the asker's word.

Reports stay inside the room's encryption, on a channel whose messages expire
after ten minutes and are not archived or counted. A report is narrower than a
device's own paste: no problem messages (they can hold names), no call relay
the person added, no check results, no account. Every field is a number, a
short word, a hostname or an 8-hex id prefix, checked on receipt, so another
member cannot put words in front of the reader's agent. The paste labels each
report by the message's authenticated device and recomputes the hints itself.

Android does not yet show the state or answer, and an agent member cannot yet
ask; the paste lists every device that did not answer as "no report" rather
than read silence as a fault.

## Public STUN stays the default for ordinary calls, with an off switch (24 December 2026)

Ordinary calls keep a public STUN server out of the box: Cloudflare on web and
desktop, Google then Cloudflare on Android. Without one, two people on
different networks who have no call relay often cannot connect.

The cost is stated where the choice is made. Settings › Calls › STUN settings
names the server and what it sees, and offers the person's own server or none.
The privacy score gives a public server nothing, the person's own server part
of the points, and STUN off all of them.

Rooms whose calls go through a node, forwarded or not, use that node's relay
only and never ask a public server.

## A person's own file server knows one key per device (24 December 2026)

"My own server" saved any address and found out at the first upload whether it
worked. Wildbloom Node refuses uploads from keys its owner has not let in, and
KithMoot signs each room's uploads with a key made for that room, so the one
server written for this could not be used.

Use this server now asks first (BUD-06, `HEAD /upload`, nothing stored), with a
throwaway key. A server that takes files from any key is used as before, signed
by the room's key. One that refuses is asked again with the device's **file
key** (`kithmoot.file-key.v1`), if the device has made one, and otherwise the
page shows a line to paste into the node: the format its Friend grants box and
`--friend-grant` already take. Once the node accepts it the choice is kept as
`via: 'wildbloom'`, and only then does the file key sign uploads and deletes.

One key for the device, not one per room, because the owner would otherwise
paste a line for every room. The cost is that uploads from different rooms can
be linked to each other on that server, which the person runs. Signing with the
account instead would ask a hardware signer about every file. Public servers,
and any server that takes files from strangers, never see the file key.

The check never stops a server from being used only because it does not answer
BUD-06, or refuses the check's headers across origins: those are used, and the
page says it couldn't tell. ForgeSworn's own hosts were still refused; the next
entry changes that for a node that has let the device in.

## A node under a ForgeSworn name can be somebody's own server (25 December 2026)

Every name under forgesworn.dev was refused as a file server, because
ForgeSworn's shared storage closed in October and must not come back by default
or by a typed address. That also shut out a private node that happens to have
such a name, for the person who runs it.

Such a node is now used once it has let the device in: it refused a stranger's
key and accepted this device's file key, so its owner put that key there. A
ForgeSworn host that takes files from anybody, or doesn't say, is still
refused, and so is the shared storage that closed. None can be a default, on
the public list or a deployer's choice.
"This file is no longer on ..." is now said only of the shared storage that
closed, not of every ForgeSworn name.

## nostr.data.haus replaces offchain.pub as a default relay (26 December 2026)

On 26 December offchain.pub refused every new connection from a UK home line
while answering two servers. nostr.oxtr.dev, dropped as a default in
October for the same reason, still timed out from there. A device on that line
was left with two of its three starting relays.

nostr.data.haus is the third default. It names a contact, needs no payment or
sign-in, supports NIP-40 and reached EOSE in under half a second on two tries.
It is the first entry to pass the write test: a throwaway key published one
expiring event each of 1460, 1462, 1463, 1059 and 20462, the four stored ones
were served back by id without sign-in, and a NIP-09 deletion removed them.
The same operator runs the data.haus file server the app offers, so someone
who chooses that server as well shows one operator both sets of traffic.
nostr.stakey.net and nostr.bitcoiner.social passed the same test and are next
in line. How long each keeps room events is not measured.

offchain.pub and nostr.oxtr.dev stay listed for people whose connection they
accept. The inbox suggestions name nostr.data.haus in place of nos.lol, which
answered one of the two servers but not the home line.

The support inbox follows the support account's own published list and is not
changed here.

## Rooms made on earlier defaults also use today's (26 December 2026)

A room is fixed to the relays it was made on, so replacing a default did
nothing for the rooms already made on it. Only rooms on the exact pair nos.lol
and relay.primal.net got a third relay; those made on nos.lol, nostr.mom and
relay.primal.net, the defaults until October, were down to one that answered.

**The rule.** Every app and agent now adds today's defaults to a room made on
earlier ones, whatever pair or set they were (`missingDefaultRelays`). It is
worked out from the relays the room was made on, so members arrive at the same
relays with nothing signed and no maker needed. It applies only where nobody
can have chosen the relays: two or more public relays, all of them present or
former defaults, at least one former. A room with any other relay, on one relay
only, on a node, over Tor or behind a Bothy is left alone. The added relays are
this device's own for the room: they are listed, and removing one for the room
sticks.

**Nothing is taken away.** offchain.pub and nos.lol are still dialled where a
room names them. They refuse some addresses and answer others, so pruning them
for everybody could part members who meet there; the dial gate already backs
off. That differs from relay.damus.io, which banned this client's pattern.

**For everybody at once.** The maker's signed `relays` op reaches members on
older versions, and rooms on chosen relays. It was offered only as "Use these
relays for everyone", below a list the maker first had to edit. When a room
relay isn't answering but others are, the maker is now offered one button that
adds a default for everyone, keeping relays added before, and never one that is
failing here too. With nothing answering, the device is offline and nothing is
offered. The silent relay can't confirm the request, so one confirmation from a
relay members already use is enough, and the app names any that didn't answer. It stays a press, not automatic, because members are told their
room's owner asked for it.

**Saved lists are offered, not rewritten.** A device's own default list that
names a former default, and a published inbox list that names nos.lol, are each
offered the swap in place. An inbox list is signed by the account, so only the
person can save it.
