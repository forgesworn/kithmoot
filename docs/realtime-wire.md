# Experimental realtime wire v1

This is the adapter wire format, not a change to the KithMoot room protocol
or RelaySwarm HLS wire. Current qualification covers the accompanying browser
endpoint and native Node operator; it does not establish Android/Swift call
endpoint interoperability or a stable published protocol. Room admission and
source/codec bindings must be exchanged through the application's authenticated
control path.

## Compressed media

Each publication carries one VP8 video or Opus audio source. Separate fresh
128-bit random IDs identify camera video/audio and protected screen video/audio.
The source binding authenticates the sender's 32-byte device public key,
publication ID, camera/screen role and fixed codec configuration. Operator
presence does not supply that binding. A receiver must bind the packet kind
to the expected publication before delivering decoded media.

The current codec profile uses VP8 and mono Opus at 48 kHz, with bounded
video dimensions, frame rate and bitrates. These parameters are explicit SDK
configuration, not values selected by the forwarder. The encoder's chunk
timestamp and duration are integer microseconds. Unsupported codec APIs fail
closed.

## Encrypted frame and datagrams

All multibyte integers and the timestamp use network byte order. The fixed
header is 54 bytes.

| Offset | Size | Value |
| --- | --- | --- |
| 0 | 4 | ASCII `KRF1` or `KRF2` for signed group frames |
| 4 | 16 | Random publication ID |
| 20 | 8 | Random per-sealer nonce salt |
| 28 | 4 | Non-wrapping unsigned sequence counter |
| 32 | 1 | Kind: 1 video, 2 audio |
| 33 | 1 | Key chunk: 0 or 1 |
| 34 | 2 | Zero-based fragment index |
| 36 | 2 | Fragment count |
| 38 | 8 | IEEE-754 binary64 integer timestamp, microseconds |
| 46 | 4 | Unsigned chunk duration, microseconds |
| 50 | 4 | Complete ciphertext length including authentication tag |

The timestamp must be a non-negative JavaScript safe integer. Compressed
payloads must contain 1 through 524,288 bytes. ChaCha20-Poly1305 adds a
16-byte tag. The publication key is HKDF-SHA256 with the room key as input,
no supplied salt and the UTF-8 info string
`kithmoot/realtime/v1/<lowercase sender hex>/<lowercase publication hex>`.

The nonce is the eight salt bytes followed by the four counter bytes.
Authenticate the complete header with its fragment index set to zero, then
encrypt the compressed payload. The ciphertext is split into chunks of at
most 12,234 bytes. Each datagram repeats the header with its own index and
contains one ciphertext chunk, for a maximum datagram length of 12,288 bytes.
Count and final-fragment size must exactly match the complete ciphertext
length. Never encrypt fragments independently under the same nonce.

The sender counter refuses to wrap. A new call/publication uses a fresh
random ID and salt. Transport replacement preserves the sealer and its
counter. Receiver key bindings never come from packet labels alone. The
header is authenticated but remains visible, including kind/timing and
fragment geometry; this is payload confidentiality, not traffic anonymity.

Receivers bound each publication to eight incomplete assemblies and a total
reservation of 1 MiB. Local assembly expiry is 120 ms for audio and 500 ms
for video. Complete authenticated frames enter a 64-sequence replay window;
the application reorders complete video frames for at most 40 ms in a four
frame/512 KiB buffer, delivers increasing decoded sequences and fences video
dependencies after an unresolved gap. Rejected future deltas do not advance
the decode cursor past a late keyframe. Unknown publications, malformed fragments, inconsistent headers,
failed tags and replays are dropped. Assembly expiry is local residence, not
a synchronised capture-to-playback deadline.

The key is shared-room-derived. It excludes an operator without the room
key, but another room member can derive the same publication key. Do not
describe this scheme as per-sender signatures or an MLS sender ratchet.

## Experimental signed group frames

An endpoint configured with `signedGroup` requires `KRF2` on every track.
The forwarding service recognises both markers. Each endpoint drops the
other profile before reassembly. Never switch profile based on an incoming
datagram.

The browser trial uses Fleetwing's signed sender and receiver with suite 4.
For each publication, form a UTF-8 string by joining the following fields
with a single slash, with no trailing delimiter. Use lowercase hex for all
binary fields and decimal without leading zeroes for the epoch.

1. `kithmoot/forwarded/fleetwing/v1`, room (32 bytes), call (16 bytes),
   epoch and generation (16 bytes).
2. For each member in ascending device hex order, the device (32 bytes)
   followed by its current join identifier (16 bytes). Include the publisher
   and the local device. Require 2–32 unique devices.
3. Publishing device, publication ID (16 bytes) and role (`mic`, `camera`,
   `screen` or `screen-audio`).

The SHA-256 digest of this string is the Fleetwing context. The first eight
publication ID bytes form the unsigned big-endian key ID. Also supply the
epoch and the full publication ID to Fleetwing. Issue a fresh 32-byte key
and a fresh signing seed per publication. Only the publisher holds the seed.
The grant contains the context digest in hex, the key and the public
verification key. The recipient must authenticate the issuing device
separately and check the expected binding before accepting a grant.

Set the marker to `KRF2`. Concatenate header bytes 0–33 and 38–49 inclusive
as 46 bytes of Fleetwing metadata. Seal the compressed frame with that
metadata first. The resulting body must fit the 524,288-byte limit, including
Fleetwing overhead. Apply the outer room encryption and fragmentation above.
The receiver checks the outer envelope and then opens the signed frame
with the same metadata before committing the outer salt or replay state.

### Device-addressed grant bundles

The experiment reuses KithMoot's signed, encrypted device signal wrap.
The inner event carries exactly one recipient and one room tag. Its JSON
body has exactly three fields, `type` set to `fleetwing-grants-v1`, `roomId`
and `grants`. The ordinary mesh reader declines this signal. Never publish
the inner event, log the grants or deliver them to the media operator.

Each publisher makes one bundle per generation, separately wrapped for
every other device in the authorised snapshot. `grants` maps 1–4 distinct
roles to 224 lowercase hex characters each. Concatenate the publication ID
(32 characters), binding digest (64), secret key (64) and public verification
key (64). The secret signing seed stays on the publisher. A receiver checks
the signed sender, freshness, address, room, independently approved set of
roles and publication IDs, unique IDs and every binding before accepting the
batch. A retry cannot reinstall an accepted batch.

The harness supplies authorised membership and the expected track map.
It moves the encrypted events in memory. Ordinary rooms still need an
agreed audience, live signal delivery and immediate withdrawal on changes.
Close the old group, drop its queues and create a fresh generation with
new publications and keys on rejoin, membership, epoch or permission
changes. Keep the admission decision independent of the media operator.

## Rendezvous and forwarding control

Use RelaySwarm session wire v3, `webrtc-live` transport and the selected
operator's pinned transport public key. Signals are signed and pairwise
NIP-44 encrypted. The separate random operator namespace is not a room key.
The independent Node operator initiates SDP and creates the data channel;
the browser endpoint answers. The operator uses RelaySwarm's native backend,
which loads node-datachannel/libdatachannel internally. This changes the
transport implementation and offerer role, not the participant media format.

1. `live-bind` carries bounded `publications` and `subscriptions` arrays of
   opaque IDs, under a fresh 32-hex-character request ID.
2. The operator applies its own transport client/capacity policy, constructs
   an initiator peer without starting negotiation and replies `live-bound`
   under that ID. Its payload must contain `offerer:"operator"` and
   `maxPacketLifeTimeMs:250`; the endpoint rejects an unsupported policy.
3. The endpoint installs and starts its answering peer, then sends
   `live-ready` with the same request ID and an empty payload. The operator
   starts the matching initiator exactly once after that signal. A binding
   without readiness expires and releases its transport slot after 15 seconds.
4. RelaySwarm offer/answer/trickle ICE retains the binding's request ID.
   The operator creates an unordered channel whose `maxRetransmits` is null
   and `maxPacketLifeTime` is exactly 250 ms. The browser checks those actual
   remote DCEP values. The native facade reports its own local creation
   request and refuses unknown incoming channels or remote offers; its
   attributes are not an assertion about an uninspected remote DCEP mode.
   There is no reliable or alternate-backend fallback.
5. `live-keyframe` names one publication. Forwarding requires a matching
   subscription, owner and connection generation. Requests and received
   callbacks are limited before invoking encoders/signalling.

An attachment permits at most four publications. The combined initial
subscriptions and camera pool can contain up to 66 distinct IDs, also
bounded by four times the configured peer capacity. The default capacity
of 16 peers therefore still permits at most 64. Older operators limited
to 64 can refuse a larger binding even with a smaller first page.
Retired bind IDs are remembered in
a bounded, expiring map to reject replay during the signalling replay window.
Subscribing does not confer decryption or room membership. Clients reject
unbound publications irrespective of what the operator forwards.

### Group picture recovery

When subscribing to multiple tracks a listener offers `keyframeBatch:1`
in `live-bind`. Only a matching echo in `live-bound` permits a signed,
pairwise encrypted `live-keyframes` request after readiness. The listener
collects distinct recovery requests for 25 ms and checks visibility again
before sending. Its `publications` array carries up to eight distinct
publication IDs. Larger bursts split into separate messages. Closing a
link cancels unsent feedback. An older service gets the original immediate
`live-keyframe` request.

The operator rejects a malformed list as a whole. For each valid ID it
checks the current subscription and page before asking the owner for a
picture. Both request forms share one limit per publication, one request
per 500 ms at the operator and one per second at the listener and encoder.
Publishers receive the original single-publication message.

### Live camera pages

A listener can offer `gallery:1` and a distinct `cameraPool` of 1–32
approved camera video publication IDs in `live-bind`. The union of the
pool and `subscriptions` must fit the existing routing limits. The initial
subscriptions include the visible cameras and every approved audio and
screen route. A participating operator echoes `gallery:1` in `live-bound`
and suppresses other pool videos from the first packet. A legacy operator
receives only the ordinary initial subscription request for routing.

After `live-ready` the listener sends `live-gallery` on the same link with
a positive safe integer `sequence` and a complete ordered `visible` array
of distinct pool IDs. Empty is valid. Reject a stale sequence, wrong link,
or invalid list without changing the selection. A newer accepted update
replaces the selection for this link until changed or disconnected.
Return `live-gallery-applied` with the same sequence. A duplicate with
the same sequence and identical list earns the same reply. The listener
retries twice at one-second intervals. Only the newest pending selection
can complete. Loss of a reply leaves the operator state uncertain.

The listener immediately drops incoming pictures from omitted cameras,
including those already in flight. The operator also omits keyframe
requests for hidden cameras. Temporary video pauses apply independently
on top of the selected page. Expiry of a pause never expands the page.
The operator can associate opaque candidate IDs, priorities, page changes
and their timing with this listener. No display names, tile coordinates,
room keys or audio measurements are needed. Paging confers no room rights.

### Temporary video pauses

A listener can offer `videoPause:1` in `live-bind`. A supporting operator
echoes that value in `live-bound`. After readiness, an authenticated
`live-video-pause` for this link carries a positive, strictly increasing
safe integer `sequence` and a `paused` array. Each array replaces the
previous one. Accept only distinct IDs from the bound subscription set
(including any camera pool, up to 66). Reject an invalid update as a whole, without consuming its
sequence. Suppress only video to the requesting link. An empty array
removes the temporary omissions on its current page. Ignore earlier sequences even after
expiry. Discard the state and timer on replacement or closure.

The listener sends a full update on change and refreshes a pause every
four active samples. Each accepted pause expires after 12 seconds without
renewal. Updates are best effort. A lost restore can delay recovery until
expiry. The operator sees which opaque video IDs relate to each pause,
its timing and the affected transport link. It may infer network pressure
or viewing priority. The listener keeps audio statistics, source roles,
room membership and keys local. Only the listener selects camera video
from its approved bindings. The operator cannot classify screen content.

### Optional audio batching

A receiver can include `audioBatch:1` in `live-bind`. The operator can echo
that integer in `live-bound` to enable batching on that receiver's link.
Absent or unsupported values use individual `KRF1` datagrams. The publisher
always uploads individual `KRF1` datagrams.

A batched channel message starts with ASCII `KRB1` and is followed by two or
more length-prefixed `KRF1` datagrams. Each length is an unsigned 16-bit
big-endian byte count. The complete message is at most 1,150 bytes. Each inner
datagram is single-fragment audio. Receivers validate the entire envelope
before handing its datagrams to the existing publication authentication and
replay checks.

The forwarder holds at most one such message per receiver. New batches
start with a 4 ms window. At 12 or more publishing peers, the default
adaptive policy measures the elapsed time to flush the queued receivers.
If two flushes each take at least 2.5 ms and finish within 20 ms of each
other, new batches use 8 ms for one second after the latest qualifying
pair. A drop below 12 publishers clears this state. Each publisher
counts once regardless of track count. Receive-only peers do not count.
Operators can also select a fixed 4 or 8 ms window for the full stage.

A batch keeps the window selected when it opens. The forwarder flushes
early if the next datagram would exceed the size limit. If timers are
delayed, the next valid incoming datagram also triggers
a due flush before its own fanout. A replaced publisher cannot contribute
queued audio through its old link. The forwarder discards entries beyond
the existing 80 ms local audio deadline and uses the earliest remaining
deadline for the channel send. Single queued datagrams, larger audio
datagrams, fragmented audio and video use `KRF1`.
An undelivered batch can lose several datagrams at once. Publication
encryption and the channel's 250 ms transport lifetime are unchanged.

### Service discovery

Signed `call-forwarder` presence is advisory and limited to explicitly pinned
operators, capability keys matching the event author, a short age window and
expiring hints. Older announcements cannot overwrite newer open/closed state.
No presence event grants room admission, media keys or a mandatory service.

Spry, when explicitly selected through ICE configuration, carries network
traffic requiring TURN. Sapflow's bounded ciphertext queue operates before
RelaySwarm sends these datagrams; its HLS/broadcast framing is not this wire
format. Native backend licence/source notices and build/runtime boundaries
are described in [the adapter integration guide](realtime-call-adapter.md).

## Signed group interop samples

`test/fixtures/forwarded-fleetwing.txt` is also exercised by the Android
protocol and native tests. The four synthetic rows contain the role,
binding digest, public verification key, signed body and complete single
datagram. The captured datagram includes its random salt. All binary
fields use lowercase hex. Run `npx vitest run test/realtime-signed.test.ts`
to check the browser receiver against the same bytes.

For these samples only, device IDs are the integers 1 through 32 padded to
64 hex digits. Joins are their final 32 digits. Device 1 publishes and
device 2 receives. The room is integer 40 padded to 64 hex digits. The
call and generation repeat hex bytes 12 and 23 respectively 16 times.
The epoch is 7. In zero-based row order, add the row index to hex A1,
10 and 20 to obtain the repeated bytes of the publication ID, test key
and signing seed respectively. The outer test key repeats hex 30. The
14 plaintext bytes count up starting at the row index. Each sample uses
a fresh sender at sequence zero. Never use fixture keys in a call.

`test/fixtures/forwarded-grants.json` holds a separate browser-generated
signal wrap and four signed datagrams for a two-device fixture. The device
test secrets repeat decimal 7 and 10 respectively for 32 bytes. The room
repeats hex CD for 32 bytes, with joins repeating hex 14 and 15 for 16
bytes respectively. The other context fields and publication IDs match
the first fixture. Use the wrap's creation time for the simulated clock.
The checksum is SHA-256 of the four concatenated key and verification
key pairs in microphone, camera, screen, screen-audio order. Kotlin checks
this digest and the web receiver opens each corresponding sample.
