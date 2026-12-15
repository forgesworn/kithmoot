# Invited stage on the web

In a call, the room owner opens **Run this call as a meeting** and chooses
**Start invited stage**. Use the current web app for everyone in this call.
Older apps and the native Android client see a meeting with no speakers and
cannot play the stage. Ordinary meetings and live audio keep their existing
speaker rules.

The host has the first seat. Starting a stage turns off other devices'
outgoing call media. A host, admin or moderator can offer seats to people in
the call. A raised hand is a request, never permission to publish.

- Each invitation reserves one seat for a minute. At 16 seats including the
  host, two more people can queue. A vacancy offers the next person a seat.
- **Review invitation** opens a private preview. Each check needs its own
  press. Back, cancellation, expiry and joining stop those preview tracks.
  Joining leaves the microphone and camera off.
- **Leave stage** stops local capture immediately and asks the host to free
  the seat. **Move to audience** withdraws permission. After a call disconnect
  and fresh join, the host chooses **Invite again**. The same seat becomes an
  offer to the same guest, who reviews and joins from the new connection. The
  seat is not freed meanwhile, so nobody queued takes it, and only the
  guest's own answer binds it. Unanswered, it lapses after a minute like any
  offer. A moderator frees the seat and invites the guest again instead.
  Neither side is left to guess: the guest's app says their seat is with an
  earlier connection and asks them to raise a hand, and the host's list marks
  the seat as with an earlier connection, shows the hand and says so once. A
  guest who left the call is marked as having left it. A second device in the
  call says the seat is with their other device, which nothing needs to fix.
  The words come from the signed stage and the roster's call joins; nothing
  new is sent.
- While the owner is away, new invitations and changes to seats must wait.
  When the same owner rejoins the same call, choose **Resume hosting** in
  **Run as a meeting**. This moves the host seat to the new connection.
  The microphone and camera stay off. Speakers keep their seats, the audience
  stays muted and the queue keeps its order. Invitations keep their original
  deadlines. Expired offers free seats for the next people in the queue.
- A different call or membership epoch cannot take over the old stage.
  **End invited stage** returns everyone to an ordinary open call.

## Authority and compatibility

The base signed meeting policy is on and its speaker list is empty. An
additional signature covers the room, base version and signature, call,
membership epoch, start version, ordered seats and queue. A missing or invalid
extension cannot unlock a microphone. A verified extension can complete a
previously received copy of that same base policy.

A live seat names a participant and the SHA-256 digest of the fixed-width
device key and random call join identifier. The receiver checks the current
roster before playing media. An offer names a participant and the version at
which the seat was offered. Replies use the authenticated studio channel.
The host checks the sending participant, device, call, join, epoch, freshness
and offer before granting a seat. Moderator changes and owner clicks run on
the same serial queue. Only consecutive additions may use an earlier revision
to let simultaneous requests for the last seat enter the queue in order.

The room authority still needs a single active signing host. This does not
coordinate independently copied authority keys. The seat limit describes
the invitation policy. The current tests use a small call and a full
synthetic roster. A live 16-person panel with 2,000 viewers, automatic host
handover and transition from delayed programme playback remain separate
qualification work.
