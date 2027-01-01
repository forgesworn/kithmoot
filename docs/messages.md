# The message layer

Everything a message needs that Slack has, designed together because each
is a wire change, and the wire freezes in the next milestone. Every shape
below is an optional field inside the existing encrypted kind-1460 chat
payload, so a client that has never heard of it shows the message's text,
which the sender wrote to be readable on its own. Relays see nothing new.
This is the same discipline `docs/chat-reactions.md` set, and reactions are
the model for all of it.

The reference implementation is `src/messages.ts` (resolution),
`src/chat.ts` (the codec), `src/read-position.ts` and `src/dm.ts`. The
interop vectors are the groups `chatThread`, `chatEdit`, `chatOrder`, `chatRetract`,
`chatMention`, `chatInvite` and `readPosition` in
`vectors/kithmoot-vectors.json`, and `accessEvaluation` gains the
members cases.

## Order

`sentAt` is whole seconds, so on its own two messages sent in one second
fall to their ids, which is to say at random. `sentAtMs` is the same moment
in milliseconds, written beside it:

```json
{"sentAt":1799999900,"sentAtMs":1799999900900}
```

- It is for order only, inside the ciphertext; the event's `created_at`
  stays in seconds, so relays learn nothing finer.
- A reader keeps it only when it is an integer within `sentAt`'s second,
  and otherwise drops it and keeps the message. `sentAt` stays required.
- Messages order by `sentAtMs`, or `sentAt * 1000` without one, then by
  id, so every client in the room reaches the same order. A message from
  an older client orders as the start of its second.
- Every rule that says "latest" (edits, reactions) uses the same order.

## Naming a message

A message id is chosen by its sender, so an id alone is anybody's to reuse.
Every field that points at another message names it by **both** its id and
its author, the pair no third party can forge:

```json
{"messageId":"<1-128 characters>","participant":"<64 hex, the author>"}
```

`participant` is normalised to lower case. A reference to a message that is
not loaded is kept, not dropped: the reader shows what it can and fills in
when the target arrives. Reactions already name their target this way.

## Replies and threads

```json
{"reply":{"messageId":"m1","participant":"ada…"},"thread":{"messageId":"m1","participant":"ada…"}}
```

- `reply` names the message this one answers, its parent.
- `thread` names the root of the thread this one belongs to.
- A reply to a root carries both, equal. A reply deeper in a thread names
  the root in `thread` and may name the specific message in `reply`.
- `thread` absent and `reply` present means the parent is the root.
- A reply is shown in time order in the main stream, like any message,
  wherever its original is. Inside its bubble sits a quote of the message
  it answers (the parent named by `reply`, or the root when only `thread`
  is present): the original's sender ("You" when it was the reader's), and
  one line of the original's current text, or the kind of attachment it
  carried. Pressing the quote goes to the original and marks it briefly.
  When the original is not loaded the quote says so and goes nowhere;
  when it was retracted the quote says "Message deleted". A reply always
  starts its own bubble, so the quote stays with the right message.
- The wire format is unchanged. `reply` and `thread` still say what a
  message answers and which thread it belongs to, and another client may
  still show a thread as a group under its root. Only this display
  changed.
- A threaded message may carry attachments and mentions. It cannot carry
  a reaction, an edit, a retraction or an invitation, which are not
  messages.
- A malformed reference is dropped and the message stays, which is what an
  older client shows anyway.

## Edit

```json
{"replaces":"m1","text":"the corrected text"}
```

- `replaces` is the id of the **original** message, never of an earlier
  edit, so every edit of one message points at the same place and no chain
  has to be walked. A reader that receives an edit naming another edit
  treats it as naming that edit's original.
- Same author: the edit's `participant` must equal the original's, or the
  edit is ignored. Same channel is implicit, since the channel is the key.
- The edit is the whole new message: its `text`, its `attachments` and its
  `mentions` replace the original's. Its placement in a thread, its kind
  and its sender are the original's; `reply`, `thread` and `kind` are
  refused on an edit.
- Latest wins: the latest send time (see Order, below), then the greater id, exactly as
  reactions resolve. Readers show the latest and keep the chain, so what
  was said before can be shown on request.
- The text is required and is the new text, so an older client shows the
  correction as a new message from the same person, which is honest.
- In the web and desktop app, a message's actions offer Edit on your own
  ordinary messages that are not retracted, and Up in an empty composer
  loads the newest of them. With nothing of yours to edit, Up moves into
  the messages instead. Escape, Cancel or sending the text unchanged stops
  editing without sending an edit.

## Retract

```json
{"retracts":"m1","text":"Retracted a message"}
```

- An author-signed tombstone for the original. Same author, or ignored.
- Once retracted, always retracted: a retraction beats every edit whatever
  their times, and the original and all its edits are shown as a single
  "retracted" placeholder. Replies to a retracted root stay.
- Cooperative, like every deletion here. Every admitted device already
  holds the plaintext, relays hold the ciphertext, and nothing can make
  either forget. The interface says so.
- A retraction carries nothing else: no attachments, references, kind or
  mentions.

## Mentions

```json
{"mentions":["rowan…","everyone"]}
```

- The sender's declaration of who this message addresses: participant
  pubkeys, plus the literal `everyone`. At most 32, deduplicated,
  normalised. Invalid entries are dropped; more than the cap is refused.
- A reader marks the message as addressed to it when its participant is
  listed, or `everyone` is. This includes agents. What shows
  as a mention is exactly what an agent answers to, because both call the
  same function, `mentionedBy` in `src/messages.ts`.
- The text still carries `@Name`, inserted by the composer when a name is
  picked, so an older client shows who was addressed.
- A message with no `mentions` field is read by name, matched as a whole
  word against the roster, which is how every message before this field
  existed was read. That fallback is legacy and goes when the wire freezes.
- `@all` (also `@everyone`) writes the existing `everyone` wire value and
  addresses everyone in this room, including agents. The legacy text fallback
  recognises these explicit calls too. Ordinary prose and email addresses do
  not broadcast. Agent hosts still enforce their caller permissions before
  acknowledging or running a job; a mention grants no additional access.
  The composer also includes the keys of agents currently on the roster,
  within the 32-entry cap, so older agent clients can recognise the call.

## Direct messages

A direct message is not a new kind of thing. **A DM is a room**: a persistent
group whose link admits exactly two members, and the key never leaves the
pair.

**The policy.** `RoomPolicy` gains `members`, a list of participant pubkeys.
When present, a participant not listed is refused whatever the tier says,
by every reader of every room event. A DM's link is a v3 group link with
`{"tier":"open","members":["ada…","rowan…"]}`; `open` plus two members is
closed to the pair. Any room may use `members`; a DM is the room that uses
it with two.

**The invitation.** The link travels as a chat message in a room both
people are already in:

```json
{"invite":{"to":"rowan…","room":"<the DM's room id>","link":"<NIP-44 ciphertext>"},"text":"Started a private conversation"}
```

- `link` is the full join URL, encrypted with NIP-44 v2 under the
  conversation key between the sender's participant key and `to`'s. Only
  the two participant keys can open it, and the key is the same from either
  end, so the sender's own other devices open it too. A relay sees a chat
  event; the room's other members see that the sender started a private
  conversation with `to`, and nothing else.
- `to` is explicit so that only the addressee's devices try to decrypt.
  Without it every member's signer would be asked to decrypt every
  invitation in the room, which on a browser extension is a prompt each.
- `room` lets the recipient recognise an invitation it already acted on,
  and lets the sender's other devices recognise the room they should
  expect to find in their bookmarks.
- The text is a fallback for older clients, and names nobody.
- An invitation carries nothing else. It is refused with a reaction, an
  edit, a retraction, attachments, a kind or a reference.

**Who can open it.** A device that holds the participant identity: a local
key, or a signer with NIP-44 support. A paired secondary device holds a
credential and not the key, and cannot open an invitation; it joins the DM
the way it joins any room, by pairing. Signers without NIP-44 cannot send or
receive DM invitations, the same limit they have on bookmarks.

**Two at once.** If both people start a DM with each other before either
sees the other's, both clients keep the invitation with the earlier
`sentAt`, then the lower room id, and leave the other. One DM per pair.

**Quiet.** A DM's policy may carry `quiet: true`, in which case the room
of two is a quiet room: its chat rides the kind 1059 stream as dead drops
and a relay cannot tell whether anything was said, by whom, or when. It
is a different room from a plain DM with the same person, started with
"Message quietly", and a pair may have one of each. Everything in this
section applies unchanged; what changes is the carriage, described in
`docs/decisions.md` and `src/quiet.ts`.

**Where it lives.** A DM is started on the two people's own DM relay
lists: NIP-17's kind 10050, a replaceable event with one `relay` tag per
relay, signed by the person. The starter looks up both lists, its own and
(only while public profile lookups are on, the switch that decides whether
anybody's key is sent to public relays) the other person's, from the
relays everybody looks in, waiting no more than 2.5 seconds. Then
`relaysForPrivateConversation` in `src/dm-relays.ts`:

- the other person's relays and the starter's, alternating, theirs first,
  deduplicated in canonical form, at most six;
- neither has a list: the relays of the room it is started from, which is
  what every DM used before this;
- fewer than two between them: topped up from that room's relays, so one
  relay down is never the conversation down.

The invitation (kind 1463) is published to exactly those relays and the
link names exactly those, because a device that was never in the
conversation fetches the invitation from the relays the link names. A
person edits their own list in Settings, Connections, "Relays for private
conversations", which publishes the kind 10050. Only conversations started
after a list exists use it; an existing one keeps its relays until its
maker adds more for everyone.

**On screen.** A room whose policy lists two members, one of them you, is
labelled by the other member's name. The room is otherwise a room: files,
calls, agents and everything above work in it unchanged. In the web client
it is started from a person's row in Room details, and the recipient's chat
says who started one and that it is in their rooms.

## Read positions

Where a person has read to, per room and per channel, on the wire once per
participant so that unread is the same on every device that holds their
identity.

**The record** is a NIP-78 application-data event, kind 30078, signed by the
participant key, replaceable per room:

```
kind: 30078
tags: [["d", <HKDF-SHA256(roomKey, info "kithmoot/v1/read-position-id", 32 bytes) as hex>],
       ["l", "kithmoot.read.v1"]]
content: NIP-44 v2 to self of {"v":1,"room":"<room id>","read":{"":{"at":1799999999,"id":"m9"},"minutes":{"at":1799999000,"id":"m3"}}}
```

- The `d` tag is derived from the room's epoch-0 key, which every member
  holds and no relay does, so a relay cannot tie the record to a room id it
  carries. Members of the room can compute it and learn that a participant
  keeps a read position for the room; they cannot read it.
- `read` maps a channel name, `""` for the main chat, to the `sentAt` and
  id of the last message read there. `at` is what unread counts compare
  against; `id` breaks ties.
- Devices merge by taking the greater `at` per channel, and a device whose
  local position is ahead of the record it receives republishes. A record
  older than the local position is never applied backwards.
- Published by devices that hold the identity, the same set that can sync
  bookmarks. A paired secondary keeps its own position locally.
- This is the same kind and label pattern the bookmarks use, and it
  inherits their limit: a signer without NIP-44 keeps read positions in
  the browser only.

## What the vectors pin

Each shape has a positive case that reproduces exact bytes and decodes
through the real implementation, and the negative cases a reader must
refuse: the wrong author on an edit and on a retraction, a reference that
must be dropped, a mention list over the cap, an invitation with a
reaction beside it, a members policy that refuses a stranger, and a read
position under the wrong key. The Android client reads every positive case
and refuses every negative one.

## Tables

A table pasted into a message is drawn as a table on the reader's screen.
Nothing about it is on the wire: the text is sent and kept exactly as
typed, so Copy and Edit give back those characters, and a client that
does not draw tables shows them as they were written. The parser is
`app/src/message-tables.ts`; it runs when a message is painted.

- It recognises three shapes: box-drawing tables (light, heavy, double
  and rounded lines, as terminals and many tools draw them), ASCII grids
  ruled with `+---+`, and Markdown pipe tables, with or without outer
  pipes, `\|` for a literal pipe and colons in the rule for alignment.
- A drawn table's rules say where rows end. With more than two ruled
  groups, each group is a row and its lines join into one cell; the
  first group is the heading. Alignment comes from each cell's padding.
- A drawing that does not come apart into equal columns (a ragged row, a
  stray line, a diagram) is shown as typed in a fixed-width font, every
  character kept. A file tree or a lone rule stays ordinary text.
- At most 24 columns and 200 rows are drawn as a table; past that, or in
  a message longer than 20,000 characters, the text is shown as typed.
- Cells carry links and mentions like any other words, through
  `textContent`; no cell is ever read as markup.
- A wide table scrolls sideways inside its bubble and, while it does, can
  be reached with Tab and says "Table, scrolls sideways".
- A long message folds at whole rows: a row counts as a line, and the
  fold keeps the heading and as many rows as fit in about ten lines.
- Previews (the rooms list, reply quotes, notifications, the workspace
  inbox, search in a room, history search and screen-reader arrival
  lines) show a table as its rows, cells separated by " · ". Search
  matches the text as typed.
- Long tables can stay in the conversation. **Read more** opens the
  folded rows and **Copy** takes the whole message, including indentation.

The Android app shows the text as typed.

## Pasting a long prompt

Ordinary and node rooms can carry a prompt as one encrypted chat message
without a file server. The limit is 32,000 UTF-8 bytes, about 32,000 characters
of plain English. Emoji and many other characters take more than one byte.
A message with unusually heavy escaping or many attachments may hit the
encrypted envelope limit earlier. If that happens, split the message or
attach a text file. The draft stays in the composer.

Use **Copy** even while the message is folded. An older version shows the
opening lines and asks the reader to update. Larger pastes still use an
encrypted text document and a preview where file sharing is available.
Quiet, Nearby and Tor conversations retain their existing transport limits.

## Emoji, GIFs, stickers and participant details

Chat sender names open a participant card with their public key in npub form, a copy button and any verified NIP-05 address already permitted by profile lookup settings. Opening the card adds no profile lookup. A current participant's card offers Message privately under the same membership rules as People.

The quick reaction palette remains available; More emoji reactions opens the searchable Unicode 16 catalogue, including skin tones and flags. Reactions sit across the lower edge of the bubble with phone-sized tap targets. The composer can insert emoji or search Wikimedia Commons for licensed GIF and PNG images. Search is explicit and discloses the query/IP request. Artist, licence and source-page credit accompany catalogue files, which use the existing consent, encrypted attachment and room-expiry cleanup path.

The 600 community pack uses original Sunburst artwork with local animation. Unlock Nostr packs asks the current account signer for a fresh unpublished proof, then checks the public community registry without sending the account key in a URL or header. Only the picker is gated; received stickers and reactions remain visible to everyone. This is a picker preference, not room access control.
