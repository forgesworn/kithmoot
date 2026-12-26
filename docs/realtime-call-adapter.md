# Realtime call adapter

See the separate [signed RTP forwarding trial](forwarded-rtp.md) for native
WebRTC, room withdrawal and two-presenter evidence.

This experimental adapter combines KithMoot endpoint media, RelaySwarm
encrypted rendezvous/datagrams, Sapflow's bounded ciphertext queue and
operator-selected TURN such as Spry. It is a separate SDK path. Preparing it
does not switch the existing KithMoot website or Android application to it.

| Component | Role in this adapter |
| --- | --- |
| KithMoot | Participant admission, protected capture, VP8/Opus encoding, frame encryption/decryption and endpoint playback |
| RelaySwarm | Signed NIP-44 rendezvous, selected-operator discovery hints and bounded WebRTC datagrams; its native Node backend supplies the operator's ICE/DTLS/SCTP implementation |
| Sapflow | The actual Rust/WASM queue for complete ciphertext frames, with byte/frame/residence bounds and video dependency recovery |
| Spry | Optional operator-selected TURN reachability for paths requiring a network relay |

The native library runs inside the RelaySwarm operator backend. It is not
another hosted call service and supplies no room authority, camera or codec
implementation to this path. Sapflow's HLS origin is not used for these calls.

The packet and control contract is in [realtime wire v1](realtime-wire.md).

## Boundaries

Participants capture and protect their sources, encode VP8/Opus with
WebCodecs, seal compressed frames with ChaCha20-Poly1305, and put the complete
encrypted frame through Sapflow's actual Rust/WASM queue. RelaySwarm carries
bounded unordered datagrams with an exact 250 ms packet lifetime, negotiated
with its signed pairwise NIP-44
signalling. A selected independent Node operator fans out ciphertext using
RelaySwarm's native initiator backend, backed by node-datachannel/libdatachannel.
Each publisher has one outgoing publication path rather than a separate upload
for every receiver. Spry supplies NAT traversal when the endpoints select it;
there is no built-in relay account, root secret, credential endpoint or
ForgeSworn service default.

The operator receives opaque publication/subscription IDs and transport
identities. It has no room-key, media-decryption, capture or recording API.
It can refuse transport, suppress packets and observe connection/traffic
metadata. A subscription requests bandwidth; it does not admit someone to a
room. Membership and publication bindings come from the application's
authenticated room control path. Signed discovery is an expiring hint from
locally pinned operators, not a global directory or membership authority.

The room key derives publication keys using a distinct protocol domain,
sender and fresh random publication ID. Authenticated headers bind kind,
keyframe flag, timestamp, sequence and fragment geometry. Nonces use a random
session salt plus a non-wrapping counter. Replacing a transport preserves the
counter; a new publication needs a fresh ID. Receivers bound incomplete
assemblies and maintain a replay window. A forwarder without the key cannot
decrypt or create an accepted replacement frame. Every room-key holder can
derive other publication keys: this is not publisher-exclusive authentication
against a malicious room member. It is not an MLS sender ratchet.

Queue deadlines and reassembly limits use local monotonic clocks. They bound
local retention, not arbitrary network delay before first arrival or an
unsynchronised end-to-end age. The codec bridge bounds queued work, requires
fresh video keys after dependency loss, and limits audio scheduling. Keyframe
feedback is bounded before it reaches a Nostr relay. Unsupported codecs fail
closed; no HLS or raw-media fallback is selected.

Complete authenticated video frames also pass through a bounded reorder
stage: at most four frames/512 KiB and a 40 ms wait for a missing predecessor.
A late keyframe can unlock following deltas. Receiving an unusable future
delta never advances the delivered cursor past that keyframe. Lost chains
are fenced and request recovery rather than feeding incomplete dependencies
to a decoder.

A PCM listener can recover audio that arrives just out of order. After
authentication the adapter can hold up to three 20 ms packets per source,
at most 1,500 bytes each. It reserves 20 ms of scheduled sound for decoding
and handoff. Only the excess can be spent waiting, up to 40 ms from the
first overtaking packet. Expiry is serviced on arrival and the existing
5 ms adapter tick, which can run late under load. The first packet, in-order
sound and playback without spare PCM time go straight to the decoder.
Forwarder replacement and withdrawal discard the pending packets. The
adapter reports pending, recovered and skipped counts per audio publication.

The sender pairs each 20 ms Opus packet with its input capture time.
It keeps up to three times in submission order and discards output
older than 200 ms at publication. An encoder can count samples across
a capture gap, making subsequent speech look late. The [two-host
comparison](stage-listening.md#capture-gaps-and-opus-time) measures
this with generated audio.

When an Opus decoder is busy, the receiver gives up to three additional
compressed frames a 60 ms local decode deadline. It drops expired or
oldest waiting frames, drains the rest in timestamp order as the decoder
frees capacity and discards pending audio when a forwarder is replaced.
The snapshot distinguishes decoder backpressure from PCM scheduling drops.

The adapter and operator wrapper have no persistent call logger. Operator
startup/refusal messages are generic. Dependency debugging is refused before
connections because it can contain ICE credentials. Operating-system,
container, crash-dump, relay and hosting-provider logging require separate
configuration and assessment. Absence of an application logger is not an
assertion of zero transient state or infrastructure metadata.

## Build

Use Node 24 and the repository's locked npm dependencies. Relevant companion
source/build files must match `realtime-sources.json`; these are source revisions,
not published package/release claims.

```sh
npm ci
# Explicit native source preparation; see RelaySwarm's native build notes.
(cd ../relayswarm && node scripts/build-native-realtime.mjs)
npm run build:realtime
npm run build:lib
```

`build:realtime` builds Sapflow's pinned WASM with the installed matching
wasm-bindgen CLI and bundles the selected RelaySwarm source. It writes the
operator under `dist/`, browser assets under `app/public/realtime/`, and a
manifest of source revisions/file hashes and generated asset hashes. It
includes Sapflow, RelaySwarm and WASM dependency licence notices. The wrapper
build requires the explicitly prepared native artifact; it does not fetch
or silently substitute sources or binaries. Relevant dirty
companion files differing from the reviewed revision are refused by default.
Unrelated companion commits may advance HEAD; both that HEAD and the exact
reviewed dependency closure are recorded. Explicit
`--allow-working-tree` is for local qualification and records that state.

The Node build uses RelaySwarm's initiator-only native facade and an explicitly
prepared source build of the **node-datachannel 0.33.4** binding with patched
libdatachannel/libjuice. Its required native identifier is
**0.24.5-forgesworn-turn-close.1**. The patch sends authenticated TURN release
requests before destroying the native socket. The operator checks the prepared
sidecar's hash, platform and actual library identifier before creating peers.
It does not load an npm platform prebuild or select an alternate backend.
Native binaries, backend code and operator receipts are excluded from the
browser assets and PWA precache.

`dist/realtime-runtime/operator-backend.json` records the native package
versions, source revisions, patch hashes, platform and built facade/operator
hashes. `native/native-addon.json` records the prepared binary and source
inputs; `native/SOURCE_NOTICE.txt`, `native/LICENSES/` and `native/patches/`
accompany the separate native dependency and its modifications. Binary
distribution must preserve licence/notices and provide the covered source,
including the changes, as the applicable licences require. RelaySwarm/KithMoot's
MIT source does not make the combined native distribution MIT-only. Building
on macOS does not establish Linux runtime qualification.

The selected libjuice backend supports TURN over UDP. The native facade
refuses TURN/TCP and TURN/TLS configuration instead of ignoring unsupported
servers. This restriction is specific to this experimental operator backend;
the existing website/Android call engine has separate transport evidence.

`kithmoot/realtime` exports the SDK. Load prepared browser assets from the
application origin with `loadRealtimeRuntime(new URL(...))`; media operators
are not trusted suppliers of executable application code. WASM responses
have a size bound and a fetch timeout.

## Application integration

Before calling the adapter, the room's authenticated control path must
exchange `SourceBinding` values. A binding names its sender, camera/screen
role and separate fresh audio/video publications. It must be authenticated
with the room's existing admission rules, not copied from an operator's
advertisement. Codec configuration must likewise be participant-authorised.

For a smaller initial gallery, give `planRealtimeSubscriptions` only the
remote sources already authorised for this listener. Pass a set of **video
publication IDs** for the cameras on screen. An empty set keeps just audio
and approved presentations. Stale IDs cannot add a source. Use both outputs
from the same plan so the decoders match the operator request.

```ts
const { remote, subscriptions } = planRealtimeSubscriptions(
  approvedRemoteSources, new Set(visibleCameraVideoIds),
)
const adapter = await RealtimeCallAdapter.create({ ...mediaOptions, remote })
const connection = await connectRealtimeService({
  ...serviceOptions, subscriptions,
  audioPriority: { remote, sample: () => adapter.snapshot() },
})
```

### Live camera pages

A viewer in a 32-device trial can have 31 remote microphone/camera
bindings and two remote presentations, each with sound. Allow up to 33
remote bindings with at most 32 camera bindings. For this trial create
the listener mixer with `createRealtimeAudioMixer({ maxSources: 33 })`
and pass it as `audioMixer` to the adapter. The default stays at 32
inputs. Provision the operator for 32 peers and up to 66 subscription
IDs per viewer, including the off-page camera pool. Paging reduces
delivered video while reserving the routes needed for later pages.

The fixed plan above caps the gallery for this connection. For live
paging, build the adapter with **all approved remote bindings** and pass
its gallery controls to the service. Keep the initial subscriptions small.

```ts
const { subscriptions } = planRealtimeSubscriptions(approvedRemoteSources, firstPage)
const adapter = await RealtimeCallAdapter.create({ ...mediaOptions, remote: approvedRemoteSources })
const connection = await connectRealtimeService({
  ...serviceOptions, subscriptions, gallery: adapter.gallery,
  audioPriority: { remote: approvedRemoteSources, sample: () => adapter.snapshot() },
})
const confirmed = await connection.selectCameras(nextPageVideoIds)
```

Pass an array of camera video IDs in priority order, with a pin first.
An empty array keeps every microphone and approved share. The service
acknowledges only the routing change. Wait for fresh decoded pictures
before displaying a live tile. A false result can mean unsupported
paging, invalid input, a newer selection, closure or missing confirmation.
After a timeout send the complete desired page again. Keep the last
request pending in the UI until confirmed or superseded.

The endpoint releases off-page camera decoders and keeps each stream,
audio clock and publication sequence. It creates a decoder for a returning
camera on a new keyframe. The operator learns the candidate video IDs
and which page is visible. Use fixed subscriptions when the operator
should only learn about the initial selection. Enforce permissions and
membership changes separately, including when a presenter leaves.
See [live camera pages](realtime-wire.md#live-camera-pages).

The optional `audioPriority` setting lets one listener temporarily receive
fewer cameras without reconnecting. Order the approved sources with the
most important camera first. Each second, the listener counts late frames
and refusals at the decoder and playback queues. With PCM it also measures
gaps when playback resumes, in units of 960 samples (20 ms). Use the
larger of these two loss estimates because a refusal can cause a gap.
Count progress from rendered samples on PCM and decoded frames otherwise.
Only the resulting camera selection leaves the listener.

If at least three frames and at least 5% of played plus missed frames
are lost for two consecutive samples, keep only the first camera. Two more
bad samples can pause it too. A single camera pauses after the first pair
of bad samples. Microphones and presentations remain subscribed throughout.

Bring back one camera after five samples with audio progress, at most
2% missed frames across those samples and no current pressure. The existing
keyframe and picture ordering rules handle the gap. These are experimental
thresholds. They do not diagnose the cause of delay or measure audible
quality. A complete stall can leave all counters flat.
Audio priority needs a matching operator. It works with either fixed or live pages.
See the [temporary video pause protocol](realtime-wire.md#temporary-video-pauses)
for expiry and the metadata visible to the operator.

1. Use existing camera/privacy controls and protected screen/window/area
   sharing to produce local `MediaStream`s. The adapter accepts their
   processed output and never chooses a raw capture source on their behalf.
2. Create `RealtimeCallAdapter` with the room key, actual Sapflow
   `queueFactory`, local sources and validated remote bindings.
3. Start an explicit `RelaySwarmSession` with user-selected Nostr relays and
   transport identity. Discover only locally pinned operators, or select a
   known operator directly. Give `connectRealtimeService` the source IDs,
   subscription IDs and that device's independently issued ICE credentials.
   It binds the transport routes, verifies the operator-offerer/250 ms policy,
   installs the browser answerer and sends `live-ready` before the operator
   creates its SDP offer. All messages retain the same binding request ID.
4. Deliver received datagrams to `adapter.receive`, pass its keyframe
   requests through the connection, and call `adapter.replaceForwarder`.
5. Render remote video and use `createRealtimeAudioMixer` to mix remote audio
   into one playback sink per listener. Per-source gains and RMS meters remain
   independent, while codec/mixer processing uses null output sinks where
   available. This avoids allocating a hardware playback device for every
   processing/measurement graph.
   Close the adapter and owned playback resources when leaving. Caller-owned
   camera/share tracks are preserved for their existing owner to stop.

The SDK also offers a shared PCM playback path for qualification. Pass the
mixer as the adapter's `audioMixer` option to connect decoded audio directly
to one audio worklet. The adapter registers each input under its audio
publication ID and releases it when the decoder closes. The mixer still owns
per-source gain and RMS, and the application still owns the mixer and its
sink. In this mode `onRemoteStream` supplies video tracks only. An audio-only
source supplies an empty stream.

The interactive mixer schedules its first PCM block 28 ms ahead in a
foreground tab, 20 ms in the background. For a dedicated producer use
`createRealtimeAudioMixer({ playout: 'programme' })` to reserve another
60 ms for remote microphones and screen audio. Choose it when creating
the mixer, before attaching sources. It affects both the producer's local
monitor and authorised programme tracks. The local microphone and video
do not acquire this delay. Check lip sync before using a producer as a
speaker. The setting grants no permission to publish.

The extra time applies to the first block and after an explicit reset.
Both modes use the same restart timing after an underrun. The limit stays
at eight outstanding blocks per source and 150 ms to the next scheduled
start. At render time, a block that is still live can move up to 256
samples (5.33 ms) later to preserve its first samples. This also lets
the next block follow a recovered tail without overwriting it. The limit
is relative to each original start. A gap absorbs the shift. Fully expired
blocks stay expired.

With seven or eight blocks waiting at the onset, the worklet returns
the queue credit on the original schedule. The following block can
carry up to 256 unplayed samples from its predecessor. Each input has
one 1 KiB buffer for this. Carried samples count as rendered only when
copied to the output. A reset clears the buffer. The last block keeps
its credit until it finishes. See the [burst measurements](stage-listening.md#keeping-both-sides-of-a-speech-boundary).

More reserve leaves less room for incoming bursts. Use interactive timing
for normal conversation. See the [two-machine measurements](programme-listening.md#a-reserve-for-a-dedicated-producer).

With the built-in PCM mixer, each decoder snapshot includes `pcmRender`.
The worklet reports 48 kHz sample counts on its existing queue-credit
messages. `renderedSamples` counts samples copied to that output, including
digital silence. `missedSamples` counts scheduled samples that expired
before copying. `gapSamples` counts empty intervals **between** copied
spans. These can overlap missed samples, so do not add the two. `gaps`,
`gapsOver20ms` and `gapsOver150ms` count resumed interruptions. Initial
silence, an open-ended stall and a deliberate reset do not count as
resumed gaps. Check progress as well. Counts can lag until the next block
finishes. They carry no audio content and cannot verify sound after gain,
at the device output or in the room.

To replace an unavailable operator, connect to another explicitly selected
operator and call `replaceForwarder`. Neither operator receives the room
key, and the replacement does not require a software publisher lookup or
room re-admission. Callers remain responsible for distributing updated
bindings on join/leave/rekey; close and recreate the adapter with the updated
sources/key and fresh publication IDs. This SDK does not invent a second membership
protocol or change the existing KithMoot room wire format.

## Speech priority in ordinary web calls

Settings → Calls → Prioritise speech is on by default. This per-device
setting uses ordinary WebRTC reports for the outgoing microphone. It opens
no extra connection and does not enable the experimental transport.

- A fresh receiver report showing at least three packets missing and at
  least 5% loss reduces the camera on that connection to 120 kbit/s and
  10 fps. Two such intervals in succession pause it. Sender and receiver
  reports cover slightly different intervals, so this is an estimate.
- With one other person, the reduction is on trial. A VPN or a radio link
  can lose the same few packets however little is sent, so loss alone does
  not show that the camera is in the way. Once the whole picture has been
  sent for three reports without trouble, one bad report is taken for a gap
  and a cut needs two in succession, unless the bandwidth estimate is under
  1 Mbit/s and the connection is at least 12 seconds old. The estimate starts
  low on every link. The first report after a cut is ignored. From the second on, the loss since the cut has to be at most 2%,
  or at most half of what led to it. If it is not, the camera is sent as
  before and is left alone until the loss has doubled for two reports in
  succession. That comparison slowly follows the loss, never above
  what it was at the judgement, and is forgotten once
  the loss clears or the connection is replaced. If the cut helped, each step
  back up allows one and a half times the loss that it left. A pause is
  tried only when the largest estimate since the cut is under 1 Mbit/s, or
  the browser gives none, and is judged in the same way. Under 400 kbit/s it
  does not wait for the judgement: the next bad report pauses. With more
  people the other connections can keep the uplink full, so there a
  cut stands until its recovery below.
- If every active camera sender is at or below a target of 40 kbit/s and
  together they send at least twice their total target for two polls,
  the upload is congested. Pause the remaining cameras straight away.
- Either network pause can recover. Each step needs at least five fresh
  intervals covering at least ten seconds, each with microphone packets
  sent and at most 2% lost. Missing or invalid counters break the run.
  A paused sender tries 120 kbit/s at 10 fps, then 300 kbit/s at 15 fps,
  then the current group budget. Start at most one paused sender per ten
  seconds. If loss crosses the threshold again during a trial, pause
  immediately and double the required clear time up to 80 seconds.
- If a majority of measured connections send microphone packets at less
  than 60% of their expected rate for two polls, the camera pauses on all
  connections. Five polls at 80% or more can clear this device pause. Repeated
  pauses have a minimum hold time. The device pause expires if fresh reports
  stop. The app skips this rate check when discontinuous transmission is on.

Screen sharing continues. **Show camera anyway** overrides these rules for
the rest of this call.

## Independent operator

Create a private mode `0600` JSON configuration. Use your own transport key
and namespace and the intended clients' transport public keys. Neither the
namespace nor this transport key is a room/media key.

```json
{
  "relays": ["wss://relay.example.invalid/"],
  "namespace": "operator-chosen-random-rendezvous-namespace",
  "secretKey": "REPLACE_WITH_64_LOWERCASE_HEX_CHARACTERS",
  "allowedClients": ["REPLACE_WITH_CLIENT_TRANSPORT_PUBLIC_KEY"],
  "iceServers": [],
  "iceTransportPolicy": "all",
  "maxPeers": 16,
  "advertise": false
}
```

```sh
node dist/realtime-forwarder.mjs /private/path/operator.json
```

The default `"stageAudioBatchMs": "adaptive"` starts at 4 ms. When
at least 12 peers publish, two slow audio flushes in one 20 ms period
temporarily select 8 ms for new batches. This can reduce channel sends
at the cost of up to 4 ms more waiting and more speech affected by a
lost packet. Only receivers that negotiated batching are eligible.
To compare fixed windows, set `stageAudioBatchMs` to the number `4`
or `8`. Smaller stages always use 4 ms. See the
[wire rules](realtime-wire.md#optional-audio-batching) and
[measurements under load](programme-listening.md#adaptive-audio-batching).

For TURN, supply operator-issued `iceServers` and select `relay`; an empty
relay-only configuration cannot connect. Each browser receives its own
short-lived profile independently. No TURN credential is put into the room
link. The Node operator initiates SDP and creates its own unordered/250 ms
channel; the browser answers and validates the actual remote DCEP reliability.
The native facade exposes the configuration of its own locally created
channel and refuses remote offers or unknown incoming channels. It does not
fabricate negotiated attributes for a native answerer. The wrapper refuses
unknown configuration fields, including room keys, rather than acquiring a
room admission role. Configuration and source preparation do not start a
public credential issuer, directory, or managed service.

## Qualification

```sh
npm run test:realtime:unit
npm run typecheck
npm run test:realtime
REALTIME_TOPOLOGY=mesh npm run test:realtime
REALTIME_MEDIA=audio REALTIME_PARTICIPANTS=8,12,16 npm run test:realtime
REALTIME_AUDIO_PLAYOUT=pcm REALTIME_MEDIA=audio REALTIME_PARTICIPANTS=8 npm run test:realtime
REALTIME_MEDIA=audio REALTIME_PARTICIPANTS=2 REALTIME_AUDIO_BURST=6 npm run test:realtime
REALTIME_MEDIA=audio REALTIME_PARTICIPANTS=2 REALTIME_AUDIO_DELAY_MS=650 npm run test:realtime
REALTIME_MEDIA=audio-listener REALTIME_PARTICIPANTS=32 npm run test:realtime
REALTIME_MEDIA=audio-listener REALTIME_PARTICIPANTS=32 REALTIME_AUDIO_SUBSCRIPTIONS=listener npm run test:realtime
```

The finite integration gate uses actual compiled Sapflow WASM, actual
RelaySwarm/NIP-44/WebRTC, a separate Node operator and generated VP8/Opus
media. It checks continuing decoded audio/video and playback for every
source, protected sharing, induced loss and operator replacement. The mesh
comparison keeps codecs, encryption and datagrams constant. Reported upload
counts application datagram bytes, excluding IP/DTLS/TURN overhead; frame-age
measurements use checksummed synthetic pixel timestamps and same-host clocks.
Invalid markers are missing observations, not latency values.

### Decoded video delivery

The experimental adapter uses a generated video track when the browser
provides a writable `MediaStreamTrackGenerator`. It can send a decoded
picture at the configured size without drawing it to a canvas and then
capturing the canvas again. It stamps the picture on the listener's
clock. Other sizes still pass through the configured drawing surface.
Browsers without a writable generator use the canvas track.

Each output allows one picture write at a time. If the sink falls
behind, skip a display update and continue decoding dependencies.
On a discontinuity, queue black after the last write, discard any
previous recovery picture and require a new keyframe. Keep the first
new picture if black is still being written. Closing a track discards
any held recovery picture. The canvas path explicitly requests capture
of black and the first picture after recovery when supported.

Use `REALTIME_VIDEO_OUTPUT=frames` with an audio/video run to require
the generated track on every requested video. Use `canvas` to hide the
generator and verify the fallback in the same Chromium build. Without
this setting each browser chooses its available output. Per-decoder
`videoOutput` identifies the path. The checks for masking, advancing
pictures and sound still apply.

Run `node test/realtime-video.mjs` after installing Chromium for a
local comparison. One synthetic VP8 sequence drives 17 decoders at
320 × 180 and 12 fps. The test alternates the order across four pairs.
Each pass times 96 pictures per decoder including a final 300 ms drain.
It reports renderer thread time, presented frame callbacks, drops and
gaps. After timing, it checks the picture turns black on reset and
returns with just one replacement keyframe. The first canvas attempt
stayed black until we explicitly requested the recovery frame.

In [the M1 comparison](evidence/programme-video-20261213.json) all
6,528 expected frame callbacks arrived on each path. Median renderer
thread time was 111 ms with generated tracks and 268 ms with canvas.
This measures one renderer thread. Browser-wide CPU, battery life and
the delay between speech and facial movement need separate tests.

On the M4 Max both paths passed calls with two, four and eight
participants and a four-person stage with two protected presentations.
The four-person call included loss and forwarder replacement. The
eight-person picture age at p95 was 162 ms with generated tracks and
152 ms with canvas. Lower renderer cost alone does not establish
lower end-to-end latency. See the [combined stage results](programme-listening.md#video-delivery-and-stage-audio).

### Forwarded cameras and two protected presentations

For a quick receiver check run `node test/realtime-gallery-check.mjs`.
One Chromium page receives generated Opus and VP8 on 31 camera/microphone
bindings and two 720p presentations with audio. It checks PCM output,
selected camera playback, hidden decoder suspension, both presentation
colours and a return to page one. Samples are reused across publications.
This checks one receiver with in-memory forwarding and the SDK wire format.
It leaves capture, physical listening, membership, Fleetwing integration,
network behaviour and simultaneous playback on all devices untested.

A separate `npx vitest run test/fleetwing-forwarding.test.ts` check
carries one Fleetwing-signed sample for each media role inside the SDK
envelope. It supplies the grants in memory. All 31 receivers must open
the same sample and an endpoint in a different epoch must reject it.
That sample test does not exercise signed timestamps or withdrawal.

Run `node test/realtime-gallery-check.mjs --signed` for the
[experimental signed profile](realtime-wire.md#experimental-signed-group-frames).
The fixture passes `ForwardedFleetwing` as `signedGroup` at adapter
creation. Before startup the 31 publishers each create 31 encrypted
device envelopes with `wrapGrants`. The one running listener checks its
31 envelopes with `acceptWrapped` against 66 approved publications.
The remaining 930 envelopes have no running recipient. Setup is separate
from measured playback. Closing the group ends the adapter, including
pending setup, codecs and queued media. Close the group if setup fails.

On 23 December, Chromium 151 decoded all 33 audio sources in both profiles.
Camera pages showed 9, 9, 9 and 4 cameras, then 9 on return. Both 720p
presentations advanced. Neither run recorded a drop, rejection or audio
gap over 150 ms. This was one receiver with generated samples. The
`test/realtime-signed.test.ts` checks separately cover role, generation,
offline removal, joining, replay and mismatched profiles. The
[signed stage](#signed-stage-and-grant-exchange-on-23-december-2026)
below checks delivery to every member through a local WebSocket relay.

The following full-browser trials require the prepared native backend.
These are selectable workloads. See the measured results below before
choosing a supported configuration.

```sh
REALTIME_AUDIO_PLAYOUT=pcm REALTIME_PARTICIPANTS=6 REALTIME_STAGE_CAMERAS=4 REALTIME_STAGE_SECONDS=45 npm run test:realtime
REALTIME_AUDIO_PLAYOUT=pcm REALTIME_PARTICIPANTS=16 REALTIME_STAGE_CAMERAS=all REALTIME_STAGE_SECONDS=45 npm run test:realtime
REALTIME_AUDIO_PLAYOUT=pcm REALTIME_PARTICIPANTS=16 REALTIME_STAGE_CAMERAS=4 REALTIME_STAGE_SECONDS=45 npm run test:realtime
```

Choose 4, 6, 8, 12, 16, 24 or 32 participants, 4–120 seconds and either `all` or a
positive number of remote cameras below the participant count. Each listener
sees the next cameras in a circular order. With an audience, the
programme producer always receives the full approved gallery so that
paging on other devices does not remove a speaker from the programme.
The first and last participants
each add a protected share with audio. After setup, every requested video
and every audio decoder must advance in each sampling window. In PCM
mode every worklet output must also advance. The generated sources are
continuous, so a resumed gap over 150 ms fails this stage check. Reports
separate microphones and presentations under `measurement.render`. Check the
covered centre and visible edge of each share and reject delivery of any
unrequested publication. Then hide and restore one presentation while
checking picture and audio on the other. CI exercises four participants
and two remote cameras each. Loss and replacement run in the original suite.

With at least two cameras per listener and at least one omitted camera,
one non-presenter changes page, hides all cameras and restores the first
page on the same connection. Check for fresh pictures on the selected
page, released off-page video decoders, no incoming off-page camera packets
after a 350 ms drain, continuous audio progress and two protected shares.
Another listener must keep receiving a camera dropped by the first.
The timings in `gallery` include polling for two new decoded frames.

With two cameras per listener, one non-presenter opts into audio priority.
After the ordinary checks, release only that listener's generated audio in
440 ms bursts. Verify actual late discards, zero additional packets on the
paused video for 1.25 seconds after removing the delay, progress on every
audio decoder, the leading camera and both shares, and continued decoding
of the paused camera at another listener. Require fresh video on the
original link within ten seconds of that check. For PCM, repeat after
recovery by refusing every fourth decoded block at the mixer instead of
delaying packets. Require both refusals and render gaps. Keep these
observations separate from baseline rates. No physical playback is involved.

To split the load, use a second disposable Playwright Chromium server on
loopback with the matching build, headless, `--enable-automation`,
`--autoplay-policy=no-user-gesture-required` and `--disable-audio-output`.
Set `REALTIME_STAGE_PORT` and `REALTIME_RELAY_PORT` to free ports. Privately
forward both loopback ports from the second machine back to the runner
using the same port numbers. Forward the browser control socket in the
opposite direction, also on loopback. Set `REALTIME_SECOND_BROWSER_WS` to
its private `ws://127.0.0.1` endpoint on the runner and
`REALTIME_SECOND_BROWSER_DEVICES` to the number of trailing participants
on that browser. Set it to the full participant count to leave all
stage decoding off the operator host. A remote programme producer also
needs a private loopback port as described in the combined rehearsal.
Close the browser server and tunnels afterwards.

The split run uses direct ICE with generated participants. Media travels
through the operator independently of the control tunnels. Frame age uses
only cameras in the same browser process as the listener. The audio report
groups stalls and decoder drops by sender and receiver process. A path
between two participants on the second browser still visits the first
machine's operator.

#### Local gallery trials on 22 December 2026

The [trial measurements](evidence/realtime-gallery-20261222.json) cover
one Mac running Chromium, the native operator and generated media over
loopback. Each publisher used one link. Every trial included two protected
presentations with audio. All used PCM and four cameras per viewer except
the two-camera comparison.

| Browsers | Requested measurement | Result |
| ---: | ---: | --- |
| 6 | 45 s | All 30 mic and 10 presentation audio paths advanced. No gap over 150 ms in steady playback. Hiding a share and paging passed. |
| 8 | 12 s | All 56 mic and 14 presentation audio paths advanced. No gap over 150 ms in steady playback. Hiding a share and paging passed. |
| 12 | 12 s | One trial failed audio during paging and a repeat closed a peer during setup. Trials with two cameras and with normal process priority both had gaps over 150 ms during steady playback. |

Shorter gaps occurred even in the successful runs. Across the measured
12-browser runs the largest operator timer delay was 476 ms. To separate
host contention from operator and endpoint costs, repeat with the operator
and browsers on separate machines before increasing the load. These trials
establish neither real-network performance nor capacity in an ordinary room.

#### Twelve-publisher audio trials

The [follow-up trials](evidence/realtime-batching-20261222.json)
used the same Mac, four visible cameras per viewer and two presentations
with audio. The browser bundle stayed the same. The candidate measures
audio flushes at 12 publishers, down from 16. A six-publisher check passed
without opening any longer batches.

| Twelve publishers | Channel sends/s | Gaps over 150 ms | Outcome |
| --- | ---: | ---: | --- |
| Previous default | 2,763 | 599 | Failed |
| Fixed 4 ms | 2,768 | 554 | Failed |
| Fixed 8 ms, two runs | 2,297 and 2,232 | 0 and 0 | Both passed |
| Adaptive, two runs | 2,283 and 2,283 | 64 and 0 | Failed then passed |
| Adaptive, longer repeat | 2,281 | 1,024 | Failed |

The short trials requested 12 seconds of measurements. One 45-second
trial lost a peer during setup before receiving media. The longer repeat
measured 59.6 seconds including sampling delays. The 48 selected camera
paths and 22 share videos kept advancing. The operator timer ran up to
607 ms late. Counts sum gaps across 132 microphone and 22 share audio
paths, so one interruption can affect many counts. The automatic policy
reduced send volume under pressure. Further work needs to separate the
operator and clients and measure audible speech on independent hosts.

#### Two Macs on 23 December 2026

The [eleven split runs](evidence/realtime-two-hosts-20261223.json)
used direct ICE, four visible cameras per viewer, two protected shares
with audio and generated speech. The M1 ran the operator. A second Mac ran
all or part of the browser workload. All clients used the SDK room key
with `KRF1`. The signed feedback in these runs covers control messages
only. The `KRF2` receiver check above ran separately.
The machines shared other work. The network and load varied between runs.

| Clients on M1 + M4 Max | Build | Audio gaps over 150 ms per run | Result |
| --- | --- | --- | --- |
| 0 + 6, then 0 + 8 | Previous | 0, 0 | Passed |
| 0 + 12 | Previous | 423, 0 | Audio stalled, then a share check failed while paging |
| 0 + 12 | RelaySwarm 0.6.0 | 13 | Failed |
| 0 + 12 | With signed feedback batches | 1, then 289 with fixed 8 ms audio batches | Failed |
| 2 + 4 | With signed feedback batches | 7, 0 | Failed then passed |
| 2 + 6 | With signed feedback batches | 0 | Passed |
| 4 + 8 | With signed feedback batches | 794 | Failed |

The dependency update reuses RelaySwarm's session-scoped conversation
keys. The first twelve-client run with feedback batching sent 18 messages
for 18 picture requests. The fixed audio comparison sent 44 for 57.
Neither change demonstrates reliable speech at this size. The last run
had gaps even on paths confined to the M1. The slowest operator tick took
806 ms of elapsed time and 65 ms of thread CPU. Other trials recorded
gaps before the operator received audio despite regular browser sends.
Probe the route, native queues and scheduling separately. Keep playback
and video checks independent of operator packet counters.

For a paged stage set `REALTIME_TRACE_AUDIO=gallery` to follow both
presenters' microphones and screen sound to the listener changing pages.
`audioContinuity` covers the usual stage run. `galleryContinuity` adds
one summary per source and page, retaining completed steps on failure.
Each step starts with the last decoded sequence at the previous sample
and ends with the last decoded sequence at the end of the step. The other
machines match these same sequences. Timing cannot be assigned to a step
that has no decoder progress. Traces contain aggregate timings and counts.
The independent worklet gap check still decides the playback result.

#### Signed stage and grant exchange on 23 December 2026

Two separate checks use generated keys and the pinned Fleetwing Wasm.
The controller supplies a synthetic authorised membership and track list.
Each browser resolves the expected tracks by the authenticated publisher
inside the envelope. Grant events travel through the local test relay to recipients.
The media operator receives opaque publication IDs and encrypted media. No camera,
microphone, display or physical audio output is used.

Run `node test/realtime-grants-check.mjs` for the 32-device exchange.
Each isolated Chromium context opens a loopback WebSocket subscription,
then publishes one signed, encrypted bundle per other device. A round
ends only after each recipient accepts 31 bundles and opens one signed
marker per remote track. Each page withdraws its group. The controller
then replaces one page and repeats with a fresh generation and fresh
publication IDs. The other 31 devices keep their identities.

Two runs each delivered 992 bundles per round. After subscription, first
delivery to the whole group took 4.77 and 4.74 seconds. The replacement
rounds took 3.76 and 2.96 seconds. Each round verified 2,108 copies of
68 markers across the 32 contexts. Only the bundles travelled through
the test relay. The controller passed the markers in memory. This checks
the grant exchange independently of codecs and sustained media.

For a signed audio and video trial with the prepared backend, run

```sh
REALTIME_STAGE_SIGNED=1 REALTIME_AUDIO_PLAYOUT=pcm REALTIME_PARTICIPANTS=6 \
  REALTIME_STAGE_CAMERAS=4 REALTIME_STAGE_SECONDS=20 REALTIME_TRACE_AUDIO=gallery \
  npm run test:realtime
```

The default standalone fixture uses direct ICE and local test signalling.
Use the split browser settings above to move all clients to another Mac.
For isolated relay-only qualification, add
`REALTIME_LOCAL_SPRY_BINARY=/absolute/path/to/spry-turn` to the command
above on one host. This profile refuses external profiles and split
browsers. It starts a loopback listener and issues temporary TURN
credentials to each browser and the operator. All selected pairs must
show two relay candidates over UDP before publishing and after the
measurement. No direct fallback is allowed.

The fixture checks the signed media format at both ends of each client
link. Each client signs and encrypts its generated streams once. Each
listener opens signed frames before decoding. At teardown, withdrawing
the group must close the adapter and its link before explicit cleanup.
The four-camera setting tests paging on one listener. With two cameras
the same listener also undergoes two deliberate faults after paging.

The [measurements](evidence/realtime-signed-stage-20261223.json) include
failed runs. The M1 ran the forwarding service. All clients ran in one
Chromium browser on the M4 Max except for the M1 control. The generated
stage used 320 by 180 video at 12 fps for cameras and both protected
presentations. This workload cannot establish screen readability.
The table counts steady PCM interruptions longer than 150 ms across
individual paths. A single disruption can affect many paths. Hiding
one share, restoring it, paging and deliberately impairing a listener
are separate checks. A zero still allows shorter gaps and refused blocks.

| Signed clients | Cameras per listener | Steady gaps per run | Outcome |
| --- | ---: | --- | --- |
| 6 on M4 Max | 4 | 0, 134, 0 | Passed once. Audio stalled in the second run. Four sources failed on the return page in the third. |
| 8 on M4 Max | 4 | 0, 263 | Passed once. Audio stalled in the repeat. |
| 12 on M4 Max | 4 | 26 | Two listeners each had 13 long gaps. No frozen video in steady playback. |
| 6 on M1 | 4 | 0 | Passed, including all six local withdrawals. |
| 6 on M4 Max | 2 | 0 | Passed both deliberate faults, then all six withdrawals. |
| 8 on M4 Max | 2 | 0 | Passed both deliberate faults, then all eight withdrawals. |
| 12 on M4 Max | 2 | 0, 38 | A picture froze in the first run. The repeat failed both audio and video. |

At six and eight the two-camera trials each passed one short steady
interval, independent share hiding and three page changes. Subsequently
the test delayed incoming audio at one listener in 440 ms batches, then
separately made the PCM output refuse blocks. In both cases the second
camera stopped consuming downlink while the leading picture, both shares
and another listener's view continued. It resumed on the original link.
The steady counts exclude these deliberate faults.

At twelve the slowest camera delivered 279 frames in the first
two-camera trial. Every other visible camera and share delivered at
least 363. That build did not track pause requests. On repeat, two
of 16 frozen paths overlapped a local camera pause request at both ends
of a sampling window. Eleven of the 16 were screen paths. A request
alone cannot establish delivery to the operator. The original freeze
check counts all 16. All 38 long audio gaps in the repeat were recorded
in one observation window across nine listeners, with 28 microphone
gaps and ten share audio gaps.

In the six-client stall, all 40 paths reported a long gap in one
observation window. The longest interval between camera callbacks in
that window was 55 ms. The four presenter paths had browser sends at
most 28 ms apart and operator receipts up to 433 ms apart. In the
eight-client stall, the largest gap between browser receipts was
656 ms. The longest gap between decoder submissions was 3.74 seconds.
Across the four traces, 1,353 received packets never reached submission.
Every submitted packet in the comparable range produced decoder output.
All 70 paths together recorded 23,402 late drops in steady playback.
Repeated late arrivals can prevent fresh speech from reaching a decoder
even while traffic continues. These measurements leave the cause of the
delivery delay unresolved.

Earlier `KRF1` runs in the same file tested the bounded audio reorder
queue. Before the change all 24 reordered arrivals on the four traced
paths in the six-client run missed submission. After the change 3 of 3,
0 of 16 and 11 of 15 reached submission at six, eight and twelve clients
respectively. Twelve also passed once before the change. Network
conditions varied. The queue can use spare playback time for small
arrival inversions. It cannot cover a prolonged interruption.

These trials leave live room admission, automatic membership changes,
the private TURN route, independent devices, Android and sustained
32-way media open. They do not change ordinary room calls.

#### Finding pauses in generated stage audio

For a forwarded stage with 12, 16, 24 or 32 publishers and batching enabled, compare
`REALTIME_STAGE_AUDIO_BATCH_MS=adaptive`, `4` and `8`. Read the selected
policy in `stage.stageAudioBatchMs`. For each counter under `forwarding`,
subtract `operatorSamples.measurementStart` from
`operatorSamples.measurementEnd`. The ratio of `extendedAudioWindows`
to `audioWindows` gives the fraction of opened windows that selected
8 ms. These counts measure window choices. A full packet can leave
early and a delayed timer can flush late.

An audience run records `measurement.audienceTiming.producerCadence`
throughout playback, even after the packet trace fills. Match its arrays
to `producerInputs` by index. Each input has three peak callback intervals
in milliseconds. The browser observes receipt before authentication,
successful decoder submission and decoder output. An interval includes
time since the last callback if no new one has arrived by the sample
boundary. For the first 12 sampling windows containing a producer playout
gap over 150 ms, compare counts and longest intervals with the preceding
window. The first preceding window can include setup. A long receipt
interval can reflect browser scheduling as well as a delayed sender or
forwarder. These measurements cannot establish network transit time.

For the worst operator delay, inspect `measurement.operatorTimer.peakTick`.
`wallMs` includes the expected 10 ms period. `calls` counts synchronous
send attempts and `sendMs` sums their elapsed time. On Node versions
with per-thread accounting, `threadMs` measures user and system CPU on
the operator thread over the same tick. It excludes other native threads.
The measurements overlap. A long send can include time waiting to run.
The summary omits this detail when the tick began before measurement.
A tick can cross the boundary between five-second snapshots.

Add `REALTIME_TRACE_AUDIO=presenters` to either stage command above.
This works with one or two browsers and direct ICE. It follows the first
and last participants' microphones and protected presentation audio in
both directions. For a single local microphone with elapsed times between
points, use `REALTIME_TRACE_AUDIO=1` on one machine.

Read `audioContinuity` in each result group. It covers setup through the
end of sampling. Each point measures intervals between successive frames
on its own clock. Capture uses the timestamps of sent packets. The other
points observe the sender, operator input and accepted send, browser
receipt, decoder submission and output. The fixture matches one Opus
output per accepted input in decode order. It keeps at most 8,192 packets
per traced publication in memory and writes only aggregate timing data.

Use `sequence` to distinguish omissions from changes in arrival order.
The comparison uses only the sequence range common to all seven points
and returns `null` when there is no overlap. At each point, `absent` counts
frames seen at the previous point but missing here. A `reordered` frame
arrived after a higher sequence. Of those frames, `notSubmitted` counts
ones missing at decoder submission. `maxBehind` measures the largest
sequence difference and `maxWaitMs` the longest interval from the first
overtaking frame to the delayed arrival at the same point. Check
`truncated` before interpreting the totals.

For the measurement window alone, `measurement.audioPaths` groups all
sources by sending and receiving browser. For example, `first-second`
covers sources on the first browser playing on the second. Check
`decoderQueue` for compressed audio dropped before decoding and
`playoutQueue` for refused output blocks. In PCM mode each route also
has `render` counters. A gap on several paths can count several times
even when it happens to one listener at the same moment.

For decoder pauses over 80 or 150 ms, `firstObserved` counts where that
pair of frames first exceeded the threshold and stayed above it through
decode. Only consecutive sequences adjacent at all seven points count
towards `complete`. Other pauses count as `unmatched`. With at least
three pauses over 80 ms, `medianRepeatOver80Ms` gives the median time
between their ends. These intervals include scheduling effects. They
cannot measure one-way network delay. Check `measurement.render` for
gaps in actual PCM output during the measurement window across all
sources. See the [two-Mac comparison](stage-listening.md#tracing-both-presenters).

To exercise one producer and ten or more independent viewers during the same
measurement, use the [combined rehearsal](../experiments/meeting-audience/README.md#forwarded-stage-and-audience-in-one-run).
The producer requests one post-gain audio track for each permitted source
with `programmeTrack(id, signal)`. Revoking the signal, detaching the
source or closing the mixer ends that route. The caller checks permission
and selects what enters the programme. The listener mix can include
private sources and must never be used as the broadcast input.

### Forwarded audio

The forwarded audio-only profile generates one Opus source per client.
It checks every speaker-to-listener path for audible playback, progress in
each of eight half-second windows and at least 40 of the expected 50
scheduled Opus frames per second. It accepts groups of 2, 4, 8, 12, 16, 24
or 32, and exits on the first failure. Run a larger group separately to
measure it when a smaller one fails.

The two-participant burst fixture delivers each sequence of six incoming
audio packets together at the decoder. It applies the same audible-playback
and per-path cadence requirements to both participants. On the same M4 Mac
mini, the slowest path scheduled 33.1 frames per second with the previous
decoder and 49.7 with the bounded wait. The previous decoder failed the
40-frame threshold. The revised decoder passed both paths and all windows.

The delayed-audio fixture holds one browser's incoming packets for 650 ms
after playback starts, then releases them together. Each source tracks delay
relative to its fastest arrival. The decoder rejects packets more than 200 ms
behind that baseline and clears expired decoder work before resuming after a
long gap. The estimate allows for clock drift and rebases after a sustained
change in delivery delay. The fixture requires stale packets to be discarded,
fresh playback to recover and both directions to meet the normal cadence gate.

A steady new route can follow a period of increasing delay. If one second
of arrivals carries less than 800 ms of speech, the receiver keeps its
existing delay limit and starts measuring progress again at the latest
packet. Otherwise a slow first second can prevent recovery indefinitely
even when fresh packets arrive at playback speed. A gap over 250 ms still
breaks the run. The [recovery comparison](programme-listening.md#recovering-after-a-growing-audio-delay)
covers both a controlled slowdown and a separate delivery stall.

The optional PCM mixer transfers decoded blocks from multiple sources to
one AudioWorklet in a short batch. The foreground path reserves 8 ms for
the transfer, within the existing per-source queue limit. When the lead
falls to 640 samples (the batch interval plus two 128-sample quanta), the
mixer sends the waiting batch immediately. After missing a boundary the
source uses the following restart times.

| Time since scheduled audio ended | Next scheduled start |
| --- | --- |
| Up to 12 ms | 20 ms after the missed boundary, leaving at least 8 ms for transfer |
| Over 12 ms and under 80 ms | 20 ms from now |
| 80 ms to under 120 ms | 12 ms from now |
| 120 ms or more | 8 ms from now |

With the shortest lead, the last of eight 20 ms blocks arriving together
can start 148 ms ahead. The 150 ms scheduling ceiling and eight outstanding
block limit still apply. Earlier starts leave less time to absorb another
delay. See the [burst tests](stage-listening.md#recovering-a-full-burst).
New sources and resets keep their startup reserve. Hidden pages transfer
immediately because browsers may throttle their timers. Playback still
applies each source's own gain and measures its level independently.

With 31 generated inputs in one Chromium mixer, about 6,400 Opus-sized
blocks crossed to the worklet in 413 to 414 transfers over 4.1 seconds.
The previous immediate path needed about 6,400 transfers. All 31 sources
were audible at every sample. In a separate full 16-browser loopback call,
all 240 playback paths advanced in each window. The slowest scheduled
48.8 frames per second with the batched PCM mixer. All 24 links opened in
the next full-browser run, which timed out waiting for audible playback
from every source.

When using this mixer, the adapter selects `attachPcm(id, 1, 'speech')`
for microphone audio and `'unchanged'` for presentations. Direct callers
default to `'unchanged'`. Only 20 ms mono speech blocks at 48 kHz qualify.
The mixer can adjust the duration of a repeating sound within a block.
It leaves presentation audio untouched.

- At 40 ms of queued sound or less, the mixer starts earning an allowance
  to extend speech. It remembers this low point through up to 30 intervening
  blocks (600 ms of input) so a brief refill does not erase it. Only a block
  starting at most 16 ms ahead can be extended. A close waveform match is
  required to avoid repeating sharp sounds.
- At 120 ms or more, the mixer starts earning an allowance to shorten speech.
  It needs at least 125 ms of queued sound to shorten a block.

Both directions earn 1 ms per qualifying block and need 10 ms of credit
before spending 2.5–10 ms on a crossfade. Credit is capped at 10 ms.
Changing direction, resetting the input, receiving a different block size
or failing to find a match clears the credit. No waveform is retained
between blocks. The eight-block cap and 150 ms start limit still apply.
Measure output gaps alongside refused blocks when assessing listening quality.

The single-listener profile runs one complete browser playback pipeline.
The other peers publish pre-encoded fixture Opus through separate real
encrypted packet streams and count fresh datagrams from every peer they
subscribe to. Up to four lightweight peers share a browser page. At 32
connections, the gate measures 31 authenticated and played audio paths and
961 other directions at the browser data channels.
It uses the same cadence threshold at each boundary. Run the full audio
profile to qualify simultaneous playback at every endpoint.

The listener-subscription control retains every publisher and measures
31 played audio paths and 31 return data-channel paths at 32 connections.
Each lightweight peer subscribes only to the full browser. This isolates
the playback workload from the demand of routing each publication to
every other peer.

The forwarded audio fixture opens its links in groups of four before
starting simultaneous publication across all the links.
Its test operator uses the same forwarder and native backend as the regular
CLI. A private parent process pipe records aggregate ingress, forwarded and
dropped datagrams, accepted channel sends, CPU time and event loop samples.
With [negotiated audio batching](realtime-wire.md#optional-audio-batching),
one channel send can carry several separately authenticated datagrams.
Set `REALTIME_AUDIO_BATCHING=0` for the individual-datagram control.
The fixture saves the browser cadence even when an operator diagnostic
reply times out. It records the failed sample and requires both playback
and operator measurements for the full gate.
After a failure, the fixture records live playback first, then pauses the
synthetic publishers and requests a final operator snapshot. Counters taken
after pausing can include traffic still being delivered from the live test.

On 9 December 2026, the experimental audio-only profile passed on one M4
Mac mini with headless Chromium and direct loopback ICE at eight and twelve
speakers. In both twelve-speaker runs, all 132 paths advanced in every window.
The slowest path scheduled 43 to 44 frames per second. At sixteen, all links
came up but the fixture timed out waiting for audible playback from every
source.
Publishers each sent about 3,000 frames. Listeners authenticated about
18,200 to 19,400 frames each, around 40% of the frames sent by the other
fifteen publishers, and scheduled fewer still. The receiver's input queue
recorded zero drops. These results locate some of the loss before playback
scheduling. The run has yet to establish the first bottleneck or qualify
32 simultaneous speakers. A separate four-client audio/video run passed
protected share hide/resume, changed-source confirmation, induced loss and
operator replacement with the shared playback clock.

In the instrumented run on the same shared Mac, all sixteen links opened
before publication. At the playback timeout, the browsers had sent about
48,000 datagrams and received about 263,000 across all listeners. They
received about 38,000 more during the first six seconds after the publishers
paused. The operator's first five-second periodic sample arrived about
29 seconds after process start, and the final operator snapshot timed out.
A separate eight-client run under concurrent host load delivered all 24,345
accepted datagrams by the time of the final browser snapshot, yet failed
the live playback gate. Transport totals and the timing needed for playback
both need to pass. Repeat on isolated machines to distinguish operator
capacity from same-host scheduling contention.

Before batching, the single-listener test passed at sixteen connections.
Across the two local runs, the slowest of 15 playback paths scheduled 41 to
45 frames per second and the slowest of 225 other data-channel directions
received 46 to 47 per second. Every path advanced in each half-second window.
At 32 connections and full subscriptions, all links opened in both runs
and each of the 961 lightweight routes carried some data. The one full
browser failed the audible playback gate both with one page per peer
and with four lightweight peers per page.

The 32-connection listener-subscription control passed. All 31 playback
paths and 31 return directions advanced in all eight windows. The slowest
path at each boundary delivered 49.5 frames per second over 4.24 seconds.
The result shows that one browser played all the incoming sources with
the lighter subscription set. Full distribution was the failing workload
on this host before batching.

With batching enabled on the same M4 Mac mini, the 32-connection
single-listener test passed with every peer subscribed to every other
publication. All 31 playback paths and 961 other data-channel directions
advanced in each of eight half-second windows. The slowest path at each
boundary delivered 49.6 frames per second. During measurement, the operator
accepted 216,504 logical datagram deliveries in 34,812 channel sends, 84%
fewer sends than one per datagram, with zero operator drops. This used
generated Opus, Chromium and the prepared macOS arm64 native operator over
direct loopback ICE.

The full playback profile passed at 16 browsers on the same host. All 240
directed playback paths advanced in every window. The slowest scheduled
48.6 frames per second. At 24 and 32 full browsers all connections opened,
then both runs timed out waiting for audible playback across the whole room.
At 24, the browsers authenticated 993,720 frames and scheduled only 85,810
by the timeout. At 32, they authenticated 77,558, and the operator stopped
producing periodic snapshots after publication started. These same-host
runs leave the first saturated resource unresolved. Playback at all 32
endpoints and an independent network run remain open. A separate four-client
camera and protected-share run passed with batching on and off, including
induced loss and operator replacement.

Two later 24-browser runs instrumented the decoder and PCM queues. Before
the short decoder wait, the browsers authenticated 360,324 frames, dropped
178,844 at decoder submission and scheduled 63,220. With the short wait and
the reduced-copy PCM path, browsers authenticated 339,548 frames, dropped
51,977 at the decoder queue and scheduled 70,607. The PCM scheduling limit
accounted for another 216,964 drops in the second run. Both ran on the shared
Mac and timed out at the audible-playback gate. The 16-browser comparison
was inconclusive. The previous decoder's run failed during peer setup. The
revised decoder's run reached media and timed out at the playback gate.
The revised decoder passed the eight-browser run, with all 56 paths advancing
in every window and the slowest scheduling 49.5 frames per second.

The [combined qualification report](research/realtime-adapter-qualification-20261024.md)
records the exact backend receipts, group results and remaining gates. Older
Werift or unpatched-native results do not establish the prepared replacement
binary's teardown or media performance. A generated-binary transport check
alone does not establish multi-participant media or WAN performance.

An explicit private `REALTIME_PROFILES_DIR` supplies a separate profile per
browser and per operator for the Spry run. Without it, the finite test uses
explicit loopback direct ICE and makes no TURN claim. Traces, screenshots,
camera/screen recordings and credential exports are not part of this gate.

Browser software support, native Android integration, physical no-Play
GrapheneOS acceptance, independent client networks, real OS capture pickers,
WAN loss/jitter, long-duration reliability and battery use need their own
evidence. Nothing here establishes an Online Safety Act exemption; the
combined offering's legal classification remains unresolved in
[the existing assessment](research/combined-call-transport-20261023.md).

### Local Spry and the signed RelaySwarm transport

[Three isolated trials](evidence/rtp-relayswarm-private-20261223.json)
failed the selected route requirement. The first checked after media.
Six clients verified signed streams. There were no observed steady
render gaps across the 40 synthetic audio paths. The p95 measured
picture age was 153 ms on 320 by 180 sources. Chromium classified
the local candidate as relay and the operator candidate as peer
reflexive on every link. These observations cannot establish either
an approved relay at the far end or a direct connection.

The next two trials withheld media until every link passed. Each
browser saw a single operator relay candidate in signalling. None
could confirm it as the selected remote candidate, even when delivered
before the offer. Both trials stopped before sending generated media.
The normal signalling order is retained. This separate transport has
no approval to replace the native RTP trial or to forward room traffic.
