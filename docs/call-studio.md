# Call studio

## Using two devices nearby

Keep sound on just one device. On the other, choose **Join without audio**
on the invitation before entering the room. This keeps the speaker off even
if a call is already playing and skips the usual microphone request when
joining. The camera and screen share are still available. You can also choose
**Join without audio** when a call rings or from the ongoing call banner.

During a call, **More → Use beside another device** silences both directions
and stops any voice preview. **Turn sound on** restores listening alone.
Turning on the microphone brings the speaker back too. Leave resets the
choice for the next call. These controls apply to the web and desktop apps.

## Mic setup

Open **Mic setup** before joining or beside mute during a call. Select
**Test microphone** if the input meter is idle. Choose **Calibrate automatically**
and stay quiet for three seconds while KithMoot measures the background noise
and sets the threshold. Speak softly and check that the gate opens. You can
adjust the threshold directly or choose **Reset to default**. KithMoot uses
your saved setting in every room on this device.

On web and desktop, **Record a soundcheck** plays back a short sample of
your outgoing microphone, including its gate and voice effect. The sample
stays in memory and is discarded when you close the panel.

The gate reduces quiet sound between phrases. Background sound above the
threshold still passes while the gate is open. The outgoing track retains
its existing mute, voice masking and WebRTC noise-control settings.

## Room mixer

Open **More → Room mixer**. When you run a meeting you can also open
**Mixer** beside the live microphone levels.
Choose **Whole room** or one of
the microphone and screen-audio sources. The **Channels** list puts each
source's gain and mute beside the master. A person's mix mute silences their
channel in the room and programme. The caller controls whether their microphone
is live. Each source and the room mix have
gain, a gate, three-band EQ, compression and mute. The equaliser shows the
combined filter response on a logarithmic frequency scale. Drag a band point
up or down or use its labelled slider for one-decibel adjustments.
Call members see shared
changes and who made them. **Undo** restores the previous value for that
control.

Ordinary calls have one mix that every caller can edit. Choose **Moderated call**
when creating a room to make callers join as audience until invited to speak.
The room owner can assign the following moderation roles under **Room mixer**.

| Role | Access |
| --- | --- |
| Admin | Mix, programme recording, speaker controls and delegated role assignment |
| Moderator | Speaker controls and shared mix mutes |
| Host and Co-host | Mix and programme recording |
| Participant | View the mix and adjust their own microphone |

The owner signs role changes. Delegated speaker and role changes go through
the owner while their room is open. There are separate mixes for ordinary
and moderated mode. In a moderated call, publishing a new role roster
resets the shared controls so edits from the old permissions cannot be
replayed. The shared settings apply to updated web and desktop clients.
Each listener's headphone volume remains a device setting.

## Live audio rooms

Select **Live audio** under **Call mode** when creating a room on desktop, web
or Android. In a call you own on desktop or web, open **More → Run as a
meeting** and choose **Start live audio**. People join with their microphone off and see live microphone
levels in place of the gallery. **Show gallery** opens the pictures when you
need them.

Listeners can raise a hand from the call surface. The room owner, Admins
and Moderators can open **Moderation** there to see raised hands and move
people between the audience and the stage. Hosts and Co-hosts can run the
mix and programme recording through **Mixer**.

Clients without the audio layout still enforce the room's speaker list.

## Programme

Select **Gallery**, **Speaker** or **Screen share** under **Programme scene**.
**Preview programme** shows a muted video preview on your device. For a
screen scene, choose whose shared screen to see.

**Record programme** opens the existing recording confirmation with the
shared scene selected, when available. The chosen layout and screen device
are fixed for that recording. Shared audio changes are applied as they
arrive. The programme targets 1280×720 at 30 fps, 3 Mbit/s video and
192 kbit/s audio, with a soft sample-peak ceiling on the mix. Actual quality
depends on the inputs and browser encoder. The existing in-memory capture
limit can end a programme recording sooner at these settings.

The signed recording warnings, late-join consent and local Save and Share
controls apply to recordings. Broadcasting uses its own notice and permission.

### Prepare a YouTube broadcast

On desktop or web, the owner, an admin, a host or a co-host can open
**More → Room mixer → Prepare YouTube broadcast**. Enter the YouTube channel
ID or its channel URL. The call shows the exact destination and lets each
device allow its media, stay private or withdraw. The person preparing the
broadcast can see how many devices have agreed and cancel the request.

A request lasts five minutes. It and its answers travel in an encrypted
room channel with relay expiration and no local chat archive. Permission is
specific to the request and a device's current attendance. A device that
joins or rejoins starts private. Ending meeting mode or changing its signed
stage or role policy invalidates preparation.

Once a device agrees, the producer can choose **Go live** on the call's
broadcast notice. Enter the operator's programme receiver address and
single-use receiver ticket, then choose **Start broadcast**. The receiver
holds the YouTube stream key. The room shows **Sending** once the receiver
acknowledges the first media frame. Use YouTube Studio to confirm when the
event is live on YouTube. Choose **Stop broadcast** to finish sending the feed.

The `kithmoot-programme-receiver` command starts an operator-owned receiver
without a custom server application. Run it on a host that can reach the
provider and can serve WebSockets behind a TLS proxy. Put the stream key
from YouTube Studio in an operator-only file. Use the channel ID from
**Prepare YouTube broadcast** as the destination, and the RTMPS application
URL from YouTube Studio as `--rtmps`.

```sh
kithmoot-programme-receiver \
  --origin https://kithmoot.app \
  --destination UCAAAAAAAAAAAAAAAAAAAAAA \
  --rtmps rtmps://a.rtmps.youtube.com/live2 \
  --stream-key-file /path/to/youtube-stream-key \
  --receiver wss://broadcast.example.org/programme
```

Configure the TLS proxy to forward the WebSocket upgrade on `/programme`
to `127.0.0.1:9040`, preserving the path and Origin header. Use the exact
origin where the producer opens KithMoot. The installed desktop app uses
`https://kithmoot.forgesworn.dev`. Add `--check` to validate the local setup
without binding a port or connecting to the provider. For a source
checkout, run `npm run build:lib` and invoke
`node bin/kithmoot-programme-receiver.mjs` with the same options.

On a Mac, add `--video-encoder videotoolbox --check` to test hardware
H.264 compression locally. The receiver encodes a generated black frame
before connecting. If the check passes, keep `--video-encoder videotoolbox`
when starting the receiver. If it fails, omit the option to use x264.
Hardware encoding can leave more CPU time for the call. Check both
picture detail and delay on your equipment before a live event.
[Compare the two encoders](programme-listening.md#hardware-encoding-on-a-mac).

When the producer is ready, enter `ticket` in the operator's private
terminal. Copy the receiver address and the single-use ticket into
**Go live**. The ticket expires after two minutes. Enter `quit` to close the
receiver and end any active feed.

### Publish with Sapflow

For authorised video broadcasts you can run the receiver without FFmpeg.
The producer's browser needs H.264 and AAC WebCodecs encoders and
`MediaStreamTrackProcessor` for audio and video on the main thread.
Test both tracks in a rehearsal. Support depends on the browser and
operating system.

From a KithMoot source checkout use Node 24, Rust 1.94 or newer and the
matching wasm-bindgen CLI. Build the operator module locally.

```sh
npm ci
npm run build:lib
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.129 --locked
sh scripts/build-sapflow-rtmp.sh
node bin/kithmoot-programme-receiver.mjs --sapflow \
  --origin https://kithmoot.app \
  --destination UCAAAAAAAAAAAAAAAAAAAAAA \
  --rtmps rtmps://broadcast.example.org/live \
  --stream-key-file /path/to/event-key \
  --receiver wss://broadcast.example.org/programme --check
```

Replace the example values with the authorised event settings.
`--check` loads the local module and checks the configuration without
contacting the provider. Omit `--check` to start. Enter `ticket` and pass
the entire code privately to the producer. Paste it in **Single-use
receiver ticket**. A code beginning with `sf1-` selects a 720p video
encoder. Add `--low-stream-key-file` for an `sf2-` code and a second 360p
encoder. Both use the same encoded stereo AAC. The second picture uses
more producer CPU and upload bandwidth.

The browser sends the authorised picture and mix to your receiver. It
requests a keyframe every second and keeps the source frame rate up to
the programme's 30 fps. The receiver's Sapflow RTMP client publishes
through Node's certificate and hostname checked TLS connections. The
operator holds the stream keys and can access the programme. A failure
of any connection ends the feed. Existing audience permissions,
withdrawal and the need to confirm live status at the provider still apply.

The Sapflow client supports the original RTMP handshake. Test the actual
destination before going live. If the browser lacks a codec or the provider
requires a digest handshake, restart the receiver without `--sapflow` on a
host with the [standard encoder](#encoder-requirements) and issue a fresh
ticket. There is no automatic fallback. The standard receiver also handles
audio-only container feeds.

#### Offer Listen only alongside video

With `--sapflow`, add `--audio-stream-key-file /path/to/audio-event-key`
to the receiver command. Use a separate event on the same RTMPS application
for the **same authorised programme and audience**. Give the key file the
same protection as the video key. If you use the receiver API, pass
`audioStreamKey` to `sapflowPublisher()`. Rebuild the operator module after
updating KithMoot. Use `--check` to catch a missing binding or duplicate
event before connecting.

The receiver forwards the same AAC bytes and timestamps to a separate
audio-only stream. This works with either picture ticket. The producer
still sends video and pays no extra encoding or upload cost for the
audio version. The receiver needs one more connection and enough uplink
for the audio. A failed output ends all renditions. To drop Listen only,
remove the audio key, restart the receiver and use a new ticket.

In the [local audience prototype](../experiments/meeting-audience/README.md#watch-a-local-sapflow-programme),
set `SAPFLOW_AUDIO_EVENT` to the audio event ID without the key's query
parameters. The player requests that feed only when someone chooses
**Listen only**. The operator must also wire withdrawal to the audience
server and restrict origin access. Ending publication cannot recall
delivered fragments.

### Choose the broadcast picture

**Go live → Broadcast picture** offers **Gallery**, **Speaker** and named
screens from approved devices. The mixer can suggest Gallery or Speaker.
For a screen, pick the presenter explicitly, even if only one is available.
The producer sees a device suffix to distinguish two screens with the same
name. The outgoing picture uses display names and a KithMoot title.

During transmission, use **Switch picture** on the broadcast notice.
The current picture stays on air while you choose. Confirm to change it or
choose **Back** to cancel. The local mixer preview stays independent.
Approved microphones follow the room mix throughout. Only the selected
screen contributes shared audio. Gallery and Speaker exclude shared audio.

If the producer receives a screen stop or a new capture ID, the old choice
shows as unavailable. Pick another picture to continue showing video.

Permission covers the device for this broadcast. After choosing a new screen
or adding a window on an approved device, check the channel in **Share during
a broadcast?** before sending it. **Cancel** discards the new capture and
leaves any existing windows alone. Changes within a running capture, such as
changing the contents of a window, can still go straight to the audience.

Media and availability updates can arrive in different orders. A fast
replacement on the same device can reach a reused video or audio track before
the producer sees the change. For sensitive material, withdraw permission
and confirm the broadcast has stopped before sharing it in the call.
Withdrawal stops the feed. Media already delivered can persist.

### X Spaces

A host starts a Space from the X app on iOS or Android. The published Spaces
API provides lookup and search for existing Spaces. X's external RTMP and
HLS ingest is part of Media Studio's live video feature. X lists Media
Studio under Premium and Premium+. [Hosting a
Space](https://help.x.com/en/using-x/spaces) · [Spaces API](https://docs.x.com/x-api/spaces/introduction) · [Live Producer](https://help.x.com/en/using-x/how-to-use-live-producer) · [X Premium](https://help.x.com/en/using-x/x-premium)

Use a separate audio interface to feed a Mac or browser's output into the
phone hosting the Space. The phone must recognise that audio as its microphone
input. Keep normal call playback in headphones and monitor the Space from
a separate device with its own microphone muted.

1. On the phone, open the Space and copy its link.
2. In the moderated KithMoot call, open **Room mixer** and choose
   **Prepare X Spaces audio**. Paste the link and ask for permission.
3. Each participating device sees the exact linked Space and explicitly
   approves sending its microphone. The output carries those microphones
   only, and uses the room mix and existing moderation controls.
4. Choose **Choose broadcast audio output**, select the interface, then
   **Send audio**. The browser must support explicit audio output.
5. Use **Stop X Spaces audio** to cut the feed. End the Space in the X app.

The local audio handoff uses the X app's microphone input. A physical
interface and a regular X account still need end-to-end qualification.

### Live permission

On Android, tap the broadcast request in the call to see the destination and
review which media the producer is requesting. Choose **Allow this broadcast**
or **Stay private**. To withdraw, tap the active permission notice and choose
**Withdraw permission**. The producer starts and stops the output from
KithMoot on desktop or web.

The live control channel carries a producer announcement and short-lived
device renewals for one broadcast run. Each announcement names the call,
policy revisions and exact destination. Each renewal is signed by a device
in its current attendance and tied to that run. Clients can renew every five
seconds. An announcement or renewal expires after sixteen seconds. The
channel uses the current room encryption key and skips the chat archive.
Web, desktop and Android renew permission for this attendance while the
broadcast remains active.

An output pins its producer, destination and admitted devices when it starts.
Use `BroadcastPermission` to check that set on room updates and before
sending each frame. Share its abort signal with capture and transport.
A withdrawal, expired renewal or policy change ends the whole feed, as encoded
data waiting to be sent may already contain that person's media. A late or
rejoining device starts private. A missed renewal ends that run even if a new
renewal arrives later.

### Shared browser audio

Browser applications can import `ProgrammeAudio` from
`kithmoot/programme-audio`. Serve the package asset
`kithmoot/programme-worklet.js` from the application's origin and pass its
URL as `processing.workletUrl` to enable the same channel and master
processing as the KithMoot recorder. The processing failure callback lets
the consumer stop or report a failed feed.

Call `resume()` from the producer's gesture, pass the authorised audio
tracks and their channel settings to `setTracks()`, and attach `stream`
to a local consumer. Replacing inputs or applying a mute keeps the same
stereo output track and carries silence when nobody is feeding the mix.
Call `close()` on teardown to stop the output and release its audio context.
The application owns the microphone and remote input tracks.

For a consented audio handoff, pass the bundled worklet URL in
`permission.workletUrl` and call `permitOutputUntil()` with the current
permission expiry in Unix milliseconds. The worklet holds silence before
permission, checks the deadline on the audio thread, and stays silent when a
deadline is missed. Stop the consumer when the permission signal aborts.
`playProgrammeAudio()` from `kithmoot/programme-audio-output` routes the
stream to an explicitly selected output and tears down playback on abort or
when that device is lost.

### Live encoder input

Browser applications can pass the mix's output track and an optional composed
video track to `ProgrammeCapture` from `kithmoot/programme-capture`. The capture
selects a browser-supported WebM (Opus, with VP8 for video) or fragmented MP4
(AAC, with H.264 for video). Use `mimeType` to configure the receiving encoder.
Read `stream` in order and in full for each session. Its chunks belong to one
container stream and may depend on earlier bytes.

Keep reading through EOF after `stop()` to flush the encoder input. Abort the
supplied signal when permission changes or when the consumer fails. Aborting
discards unread bytes and errors the stream. If unread media exceeds 8 MiB by
default, capture ends with an error so a slow destination cannot build an
unbounded backlog. Both tracks remain under the caller's ownership.

### Browser-to-publisher transport

An operator can mount `createProgrammeIngress()` from
`kithmoot/programme-ingress` at an HTTPS WebSocket upgrade route. Configure
the exact application origin, a destination identifier such as a YouTube
channel ID, and the `publish(input, mimeType, signal)` callback. The callback
can forward the feed to `publishProgramme()` with operator-managed credentials
and must release its resources when the signal aborts. Call `close()` when
shutting down the receiver.

Issue a ticket with `issueTicket()` from trusted application code after
checking who can publish. It expires after two minutes, replaces any unused
ticket, and admits one feed to that origin and destination. Give the ticket
to the authorised browser over an authenticated connection. The browser
passes it with the destination, `wss:` address, capture MIME type, stream and
signal to `sendProgramme()` from `kithmoot/programme-output`. Keep tickets and
provider keys out of URLs and logs. Plain WebSockets are accepted on loopback
for local use.

The sender waits for admission before reading capture and for acknowledgement
before sending each frame. This bounds the transfer queue when the receiver
is busy. The receiver aborts its publisher on disconnect or inactivity.
Share the browser signal with capture and abort it if broadcast permission
changes. On a normal finish, call `capture.stop()` and await `sendProgramme()`
to drain the receiver. Receiver admission precedes provider readiness.

### Encoder and RTMPS publisher

Ordinary calls and [Sapflow video tickets](#publish-with-sapflow) work
without FFmpeg. The standard receiver uses FFmpeg to
decode the browser's WebM or MP4 mix, resize video, encode H.264 and
AAC, and publish the result. Selecting VideoToolbox still uses FFmpeg.
In the [local audience rehearsal](programme-listening.md), Sapflow
takes the encoded RTMP feeds and packages them for low-latency HLS
playback. Running Sapflow alone does not convert the browser capture.

The [generated stage rehearsal](../experiments/meeting-audience/README.md#publish-directly-from-chromium-to-sapflow)
defaults to `sendLocalWhipProgramme()` from `kithmoot/programme-whip`.
This experimental sender runs on the Sapflow host. Chromium encodes
H.264 and Opus before container capture. Sapflow packages the streams
with fmp4-kit. WHIP and the RTMPS ticket flows are separate.

For a loopback trial, pass dedicated audio and video **output** tracks,
a live permission check and a controller bound to the authorised event.
The controller handles one offer per size and keeps the Sapflow password
and session URLs. It must finish pending offers and confirm deletion of
every session on withdrawal. The sender stops both output tracks as
soon as permission ends. Never pass a participant's original tracks.
See the [generated producer](../test/realtime-whip.browser.ts) and
[controller](../experiments/meeting-audience/whip.mjs) for the interface.

Node applications can import `encodeProgramme()` and `publishProgramme()` from
`kithmoot/programme-publisher`. Both accept an ordered Node readable stream and
the browser capture's MIME type. `encodeProgramme()` takes a Node writable
stream for live FLV. `publishProgramme()` sends live FLV to the operator's
RTMPS application URL with a separate stream key. The publisher checks the
receiver's certificate and hostname and supplies the key over a private
process pipe. The audio-only feed encodes stereo AAC. A video feed adds H.264
at 1280×720 and 30 frames per second with a two-second keyframe interval.

#### Publish both sizes for Save data

For a Sapflow receiver, configure two distinct event keys for the
**same authorised video programme and audience** on the same RTMPS
application. Add `--low-stream-key-file /path/to/smaller-event-key` to
the receiver command or set `lowStreamKey` in `publishProgramme()`.
Keep each key in an operator-only file. Omit the second key for audio-only
broadcasts and services such as YouTube that already make smaller versions.

With a standard ticket the producer sends one mix. FFmpeg produces the usual
720p picture and a 640×360 picture at 30 fps targeting 500 kbit/s. Both
have 128 kbit/s stereo AAC and the same keyframe interval. The receiver
needs extra encoding capacity and upload bandwidth. Use `--check` first.
On a Mac with VideoToolbox selected, it exercises both encoders together.
Check access to the two events and the actual streams in a rehearsal.

Both connections share the lifetime of the programme. Withdrawing permission
closes both. A blocked or failed output can interrupt both sizes. Stop the
receiver and remove the extra key option and the audience's `SAPFLOW_LOW_EVENT`
before restarting with only the original picture. See the
[local player setup](../experiments/meeting-audience/README.md#offer-a-smaller-picture).

#### Encoder requirements

For incoming video, the receiver asks FFmpeg to decode slices within a
picture so it can publish without waiting for a queue of future frames.
[Receiver measurements](programme-listening.md#removing-delay-from-the-incoming-video-decoder)
cover both browser capture formats. Check that the intended host can
keep up with live input, especially with single-slice video.

Both functions default to `videoEncoder: 'x264'` with FFmpeg's `libx264`.
Choose `videoEncoder: 'videotoolbox'` for hardware H.264 on macOS.
This requires `h264_videotoolbox` and disables software fallback. The
local publisher check also needs the `lavfi` colour source. Audio-only
feeds use the same AAC path with either choice.

Use a trusted FFmpeg installation. The RTMPS publisher runs on a
POSIX host with `mkfifo` and requires FFmpeg 8.0.1. FFmpeg 8.1.3 reads the private
preset but drops its RTMP stream key, so the publisher checks the encoder version
before connecting. The calling application chooses the programme inputs,
obtains permission to broadcast and supplies the operator's destination.

`npm run test:programme-capture` checks browser capture, ticket admission,
and encrypted publishing to a local receiver using synthetic audio and video.
The permission fixture checks that a signed withdrawal or expired renewal
closes the browser capture and provider connection while the caller's track
stays live. The tests need FFmpeg 8.0.1, OpenSSL and the installed Playwright
browsers.
