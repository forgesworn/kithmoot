# KithMoot audience meeting prototype

A local audience page with optional live video, moderated chat and a signed poll.
Yes/No, True/False and longer lists use the same option IDs and tally format.
The prototype runs on loopback with its own SQLite state. The audience page
connects only to that server.

## Open the demo

Use Node 24 or later from this directory.

```sh
npm ci
npm start
```

Open the Audience, Voter, Writer and Moderator links printed in the terminal.
All of the demo passes are synthetic. The example asks a seven-option question
and closes two minutes after launch. Use the Voter link to prepare a ballot
and choose one answer. The results show all seven totals and verify the host
signature. The Writer link can post to the same audience stream. The Moderator
link can hide a message for all readers or mute its writer. Stop the demo
with Ctrl-C to clear that run's state.

## Watch a local Sapflow programme

For a disposable public test programme already publishing to a local Sapflow
server, supply the HTTP port and one event ID when starting the demo.

```sh
SAPFLOW_PORT=8888 SAPFLOW_EVENT=event-rehearsal npm start
```

Choose **Watch with sound** to load the player and request live video. Use
the video controls for volume and fullscreen. **Back to live** resumes near
the live edge after a pause. With one-second segments and low-latency
parts, the HLS.js player targets 2.5 seconds behind the stream for RTMPS
and 3.25 seconds for the local WHIP rehearsal. It keeps
that target after buffering and can catch up at up to 1.02× when there
is enough media ahead. Pausing, rewinding or choosing a different speed
disables catch-up. Use **Back to live** at normal speed to resume it. For longer
segments and whole-segment origins it targets four seconds. Native HLS
can use different buffering. **Stop watching** releases the media and leaves
chat and the poll open. Joining the audience requires no capture permission.

For **Listen only**, publish the same permitted mix as a separate AAC-LC
event on that Sapflow server. The [Sapflow receiver](../../docs/call-studio.md#offer-listen-only-alongside-video)
can do this with `--sapflow --audio-stream-key-file /path/to/audio-event-key`.
Use a distinct key for the same programme. Supply both public event IDs
when starting the demo. Keep stream keys and credentials out of these IDs.

```sh
SAPFLOW_PORT=8888 SAPFLOW_EVENT=event-rehearsal SAPFLOW_AUDIO_EVENT=event-sound npm start
```

The operator must check that all feeds cover the same meeting and
consent. The player checks Sapflow's single AAC variant before playing
audio. It never chooses video automatically if audio fails. Switching
stops the current feed and rejoins near live with the same volume and
mute setting. Expect a short gap. Ending the programme stops all feeds
for this audience. The upstream publishers remain under operator control.

### Offer a smaller picture

Publish a second, lower-bitrate H.264/AAC-LC version of the same programme
on the same Sapflow server. Use identical consented inputs, protection
masks and audio, and check that the feeds end together. Choose distinct
event IDs. The audio-only event remains optional. KithMoot's
[programme receiver](../../docs/call-studio.md#publish-both-sizes-for-save-data)
can produce both pictures from one incoming video feed.

```sh
SAPFLOW_PORT=8888 SAPFLOW_EVENT=event-rehearsal SAPFLOW_LOW_EVENT=event-small npm start
```

**Full detail** is selected initially. Choose **Save data** before pressing
**Watch with sound** to request only the smaller stream. Switching during
playback rejoins near live with a brief interruption. Switching while
paused returns to the join screen and keeps the sound off until you press
Watch. Returning from **Listen only** uses your last video choice on this
page. If the smaller feed fails, you choose whether to retry or use more
data. The player never upgrades on its own.

The smaller feed must advertise a single Sapflow H.264/AAC-LC variant
with average bandwidth at most 1 Mbit/s and peak at most 1.5 Mbit/s.
Check the encoder settings and the actual traffic. Sapflow derives these
figures from recent segments and can advertise minimal values before the
first complete segment. The initial check cannot guarantee future
bandwidth, slide readability or matching consent.

### Media access and limits

The watch panel and media route are absent by default. This loopback
prototype gives anyone who can reach the page access to the selected
programme. It has no viewer authorisation. Keep private meetings off it.
Use an event ID starting with `event-` followed by 1–122 lowercase letters,
digits or hyphens. The server reads only the selected events’ playlists and MP4
fragments from 127.0.0.1. It sends no browser credentials to Sapflow,
follows no redirects and stores no media cache. Overlapping requests for
the same object share one read, including the exact playlist query string.
The route removes the entry before sending the complete object. Each new
request after that starts a fresh read. The last departing viewer cancels
an unfinished read.

The feeds share 96 distinct reads and 8,192 open media responses. The server
counts up to 64 MiB of shared payloads, including objects still being
sent. The per-object limits are 512 KiB for playlists and 8 MiB for MP4.
These limits exclude HTTP, socket and runtime overhead. The source gets
20 seconds to complete. Each viewer socket has a 25-second idle timeout.
The meeting prepares gzip copies of its fixed scripts before admitting
viewers. It serves those copies on an explicit full-preference gzip
request. Other clients can still use the uncompressed scripts. This
optimisation covers no chat, voting, event or media responses.

A full or failed read returns 503. Missing objects return 404. The player uses local hls.js 1.7.4
([Apache 2.0](https://github.com/video-dev/hls.js/blob/v1.7.4/LICENSE))
with a native HLS fallback. No peer assistance is enabled.

### Spread out playback starts

Set `KITHMOOT_AUDIENCE_STARTS_PER_SECOND` on the demo or rehearsal
to try a rate from 1 to 2,500 new players per second. Omit it for
immediate starts. For example, use 50 to give 50 simultaneous requests
slots 20 ms apart. This adds up to 980 ms to the last request when
all 50 arrive together. Include that time in the three-second budget
from pressing Watch to getting picture and sound. Measure the stage
and players on your equipment before choosing a rate.

With pacing enabled, Watch makes an empty same-origin POST to
`/watch-start` before loading the decoder or playlist. The meeting
returns a relative delay. The player offers Cancel while it waits.
A delay above 1,250 ms gets HTTP 429 with a two-second retry suggestion.
The user can try again or stay in chat. Cancellation leaves the short
slot unused. Losing the event stream or ending the programme cancels
the wait. Existing viewers keep their usual media requests.

This is cooperative pacing. A client can skip the request. It grants
no access and sets no hard limit on the number of viewers. The server
remembers one next-start time and aggregate counts per meeting. It
needs no viewer identifier. A delay can reveal that other viewers are
joining. The forwarded rehearsal records the rate, accepted, deferred
and refused requests and longest assigned delay in `audience.starts`.
If a scene fails, check `audienceSceneFailure.starts`. The original
Watch clicks can still happen simultaneously.

## Data and trust boundaries

- Watching the chat establishes one receive-only event stream. Writing is an
  explicit separate request using a meeting-scoped chat pass. Slow readers
  reconnect using a cursor, with a bounded snapshot as fallback. The active
  chat buffer lives in memory. A complete service restart clears that buffer.
- The issuer checks a synthetic eligibility pass and signs one blinded
  credential scoped to this poll. A browser that has claimed a credential
  submits only the credential and its selected answer. The issuer and ballot
  stores are separate SQLite files. The ballot store records only a random
  serial, option and receipt.
- The issued response and the accepted vote can be recovered after a lost
  reply. Reusing a spent token for the original choice returns the same
  receipt. The vote store rejects a changed choice. After the deadline the
  host signs the committed totals and stores that exact signed result.
- The browser checks the host key supplied by the viewer's explicit link.
  The host signature authenticates the operator's tally. A single operator
  controls eligibility and tallying in this prototype. An operator can still
  observe connection IPs and timing. A deployment that needs protection
  against operator correlation must arrange separated issuance and redemption
  and qualify its admission policy.
- The browser uses the pinned RFC 9474 blind RSA library locally. The issuer
  uses Node's native RSA operation and checks its result with the public key.
  Tests compare that result with the reference library.

## Verify

```sh
npm test
npm run test:browser
ulimit -n 8192
npm run rehearse
```

The browser test needs Playwright Chromium and WebKit. For the rehearsal,
provide `TMPDIR` for temporary SQLite files under your workspace. An opt-in
smaller run can use `KITHMOOT_AUDIENCE_VIEWERS=40`.

The default rehearsal connects 2,000 readers, issues 2,000 credentials with
readers attached, then casts 2,000 ballots across seven answers within five
seconds while 20 different writers post. It reconnects 200 readers during the
burst and requires all 40,000 deliveries. After restarting the service with
the same poll keys and SQLite files it retries all 2,000 ballots and checks
that the signed tally and receipts remain identical.

This serves a standalone audience page for local qualification. Integration
with the KithMoot room experience, actual eligibility, TLS, a public origin
and physical mobile devices each need their own qualification.

## Check audio-only playback

From this directory, install the pinned dependencies and Playwright
Chromium. Put FFmpeg with libx264 and AAC, and `srt-live-transmit`, on
your PATH. Use the [Sapflow build below](https://github.com/forgesworn/sapflow/tree/8546dd3abdd682e282ee73a53794096adcf52f08).

```sh
KITHMOOT_SAPFLOW_BIN=/absolute/path/to/sapflow npm run test:listen
```

This launches disposable loopback publishers and a silent Chromium
viewer. It checks a generated tone, the absence of video requests while
listening, switching to a 720p picture and back, withdrawal and chat in
both low-latency and whole-segment modes.

Two checks compare simultaneous 640 × 360 and 1280 × 720 playback of
the same generated picture and tone over 12 seconds. They require both
players to present over 240 frames and advance by more than ten seconds,
with the smaller picture using less than half the MP4 bytes. Run this pair
with `node --test --test-name-pattern='two video qualities' listen.test.mjs`
and the same Sapflow environment variable.

Two further checks each measure 75 seconds of playback. One starts a
video viewer one second behind the normal live target. The other holds
back media requests until playback has been waiting for 1.3 seconds.
It checks that the original 2.5-second target survives the interruption
and starts measuring once picture and sound return.

In both checks the player must gain at least 400 ms of media time,
keep the final five-second median delay within 500 ms of that target
and never exceed 1.02×. Every sample must contain all 16 generated tones.
A seek or wait during the interval fails the check. Run the pair separately
with `node --test --test-name-pattern='behind live|network stall' listen.test.mjs`
and the same Sapflow environment variable.

## Rehearse programme delivery with chat and voting

Start a continuously publishing, disposable Sapflow event with two-second
segments on the same machine. Use the event name and port from that
publisher. Allow enough descriptors for both ends of the chat and media
connections. From this directory run

```sh
ulimit -n 16384
SAPFLOW_PORT=8888 SAPFLOW_EVENT=event-rehearsal KITHMOOT_AUDIENCE_SEGMENTS=30 npm run rehearse
```

To include playback start requests, add
`KITHMOOT_AUDIENCE_STARTS_PER_SECOND=1600` to that command. Each reader
requests a slot on its own warmed connection, waits and fetches the
master playlist. A refusal fails the wave. The reported startup time
includes waiting and receiving the initial playlist. The subsequent
segment requests are still synchronised to exercise peak demand.
[See the combined measurements](../../docs/programme-listening.md#pacing-new-viewers-while-chat-and-voting-continue).

Omit both Sapflow variables for the original chat and voting rehearsal.
The optional media test requests 2 to 30 consecutive whole segments
(default 2). Each HTTP reader warms one connection, checks each playlist
for the chosen segment and hashes every initialisation and media response
against an independent read. A control reader selects the next segment in
sequence. Its origin requests finish outside the measured bursts.

The report counts upstream requests for each burst and measures completion
from the start of the burst, including client-side hashing. Readers run in
a separate Node process on the same host as the server. This tests synchronised demand.
It cannot establish decoded playback, real network costs, de-synchronised
arrival patterns or the supported size of a meeting.

## Rehearse the full video path

Use Node 24, OpenSSL, FFmpeg 8.0.1, Playwright Chromium and a local
[Sapflow checkout](https://github.com/forgesworn/sapflow/tree/8546dd3abdd682e282ee73a53794096adcf52f08).
From the KithMoot repository root, with that checkout alongside it, run

```sh
(cd ../sapflow && cargo build --locked --release -p sapflow)
npm ci
npm run build:lib
npm --prefix experiments/meeting-audience ci
npm --prefix experiments/meeting-audience run build
KITHMOOT_SAPFLOW_BIN="$PWD/../sapflow/target/release/sapflow" \
  npx playwright test -c playwright.programme-capture.config.ts \
  --project=chromium --project=chromium-mp4 -g 'through Sapflow'
```

To run these Chromium and moderated meeting checks through the
[direct RTMPS publisher](../../docs/call-studio.md#publish-with-sapflow),
build the operator module and set `KITHMOOT_TEST_SAPFLOW_RTMPS=1`.
Use the chromium project. The browser needs H.264 and AAC encoders.
The capture check then uses one-second keyframes by default. Use
`KITHMOOT_AUDIENCE_KEYFRAME_SECONDS=2` for a comparison. The separate
independent decoder test in the capture suite still needs FFmpeg to
listen at the far end. No FFmpeg process is needed for the two Sapflow
audience checks.

For a mixed audience, set `KITHMOOT_AUDIENCE_SAVE_DATA=5` alongside
`KITHMOOT_SAPFLOW_BIN`. The first five viewers choose Save data before
joining. The others keep Full detail. The rehearsal checks each viewer's
requests, decoded dimensions, picture changes and both audio channels.
Leave it unset to publish only the original picture.

The test starts a disposable Sapflow server and a local TLS terminator.
A synthetic KithMoot programme travels through a single-use ingress ticket
and one RTMPS publisher. Ten separate browser contexts on one machine
join before publication. Each checks advancing frames, alternating picture
levels and changing frequencies in each stereo channel over a common
15-second window with hardware output disabled. The test also checks
chat delivery, pause and return to live, release of media requests and
rejoining. The narrowest viewport is 320 CSS pixels. The synthetic source
does not exercise room consent or a live panel.

To reproduce a late publisher, add `KITHMOOT_AUDIENCE_PUBLISH_DELAY_MS=16000`
to the command. This waits after the narrow player displays the waiting
message. The default is zero and the maximum is 20,000 ms. To isolate
the publisher, follow [the separate browser setup](#count-simultaneous-decoders-on-separate-machines)
with one loopback browser assigned all ten players. Omit the stage
settings. Compare one and two seconds with
`KITHMOOT_AUDIENCE_KEYFRAME_SECONDS` and the same capture profile.

The `startup` result counts missing playlist responses at the viewers.
`beforePublishMs` includes the initial Watch clicks, waiting for the
message and the requested delay. The other times start when the runner
asks for publication. They record the capture connection, each player's
first successful master playlist and each player's first observed
playback. Use the stage rehearsal for Watch-to-gallery timing.

To put HTTP demand on the same programme while measuring the ten players,
run the Playwright command above with `KITHMOOT_AUDIENCE_HTTP_READERS=1990`
and `ulimit -n 8192`. The extra readers fetch seven consecutive whole
segments. Only the ten browser contexts decode media. The synthetic HTTP
readers use the same loopback origin and programme. They have no chat
subscriptions in this test. Use the separate voting rehearsal above for
the combined HTTP, chat and vote checks.

See [programme measurements](../../docs/programme-listening.md) for the
observed results and open qualification work.

## Rehearse a moderated screen switch and withdrawal

Use the prerequisites and builds above. From the root, run the Chromium
meeting test with the local relay. The desktop preview is unused and
the environment variable skips its second build.

```sh
ulimit -n 16384
KITHMOOT_SAPFLOW_BIN="$PWD/../sapflow/target/release/sapflow" \
  E2E_DESKTOP_BASE_URL=https://localhost:4174/j/ \
  npx playwright test test/meeting.spec.ts --project=chromium \
  --workers=1 -g 'moderated stage reaches'
```

To rehearse **Listen only** with the same moderated stage, build the
[operator module](../../docs/call-studio.md#publish-with-sapflow) and set
`KITHMOOT_TEST_SAPFLOW_RTMPS=1 KITHMOOT_TEST_SAPFLOW_LISTEN=1` for this
command. Five players choose Save data and five keep Full detail. An
eleventh requests only audio. It checks both presenter tones and the
selected screen's sound on each side of the switch. It pauses with audio
buffered before withdrawal. All three event routes must refuse previously
served fragments. For whole segments add `KITHMOOT_AUDIENCE_HLS_MODE=whole`.

The moderator promotes two synthetic presenters. Both share their screens
and approve the broadcast on their own devices. The test uses the existing
Go live controls with a dummy channel ID and a disposable local receiver.
No stream goes to YouTube. Ten players check the first picture and sound,
then the second. Set `KITHMOOT_AUDIENCE_HTTP_READERS=1990` to request seven
successive segments during the switch. The extra readers stop before
withdrawal.

One player pauses with buffered video. The selected presenter withdraws
permission. The local receiver calls `meeting.endProgramme()` on abort or
publisher exit. This permanently closes the audience route for this
meeting process. A viewer needs a connected event stream to start playback.
Losing the stream clears the player. Reconnection requires a fresh click
if the programme is still available. The test checks the players, a
previously delivered fragment, reload and a new chat message.

The standalone demo has no link to a producer's consent signal. Operators
must supply that link before using this outside a rehearsal. The signal
cannot recall copies already delivered or stop access to a separate origin.

## Forwarded stage and audience in one run

Use the [realtime setup](../../docs/realtime-call-adapter.md#forwarded-cameras-and-two-protected-presentations),
including the pinned RelaySwarm operator and the Sapflow realtime WASM.
The HLS origin is a separate Sapflow executable. Run from the KithMoot
root with Node 24 and an absolute path to that executable. The generated
stage [sends directly to Sapflow](#publish-directly-from-chromium-to-sapflow)
by default. Install Playwright Chromium including the full browser.
Use disposable synthetic media on loopback.
The producer is the second participant. Keep it on the origin machine
for WHIP. For a ten-player start, use the direct example below.
The older whole-segment load comparison here explicitly exercises the
RTMPS receiver and requires OpenSSL and a compatible FFmpeg publisher.

```sh
npm run build:lib
npm --prefix experiments/meeting-audience ci
npm --prefix experiments/meeting-audience run build
ulimit -n 16384
REALTIME_AUDIO_PLAYOUT=pcm REALTIME_PARTICIPANTS=16 \
  REALTIME_STAGE_CAMERAS=all REALTIME_STAGE_SECONDS=60 \
  KITHMOOT_AUDIENCE_INGEST=rtmps KITHMOOT_AUDIENCE_HLS_MODE=whole \
  REALTIME_STAGE_AUDIENCE=1 KITHMOOT_SAPFLOW_BIN=/absolute/path/to/sapflow \
  KITHMOOT_AUDIENCE_HTTP_READERS=1990 KITHMOOT_AUDIENCE_SEGMENTS=30 \
  npm run test:realtime
```

To run a four-camera page on each ordinary stage device while keeping
the entire gallery in the broadcast, set `REALTIME_STAGE_CAMERAS=4` at
16 participants. The producer receives all 15 remote cameras and adds
its own. The other participants keep all approved audio and both remote
presentations where applicable. This makes 75 remote camera paths, 30
screen paths and 270 audio paths. Check `stage.producerCameras`,
`stage.camerasPerListener` and `measurement.video`. With `all`, every
stage participant receives all 15 remote cameras.

Set `KITHMOOT_AUDIENCE_SAVE_DATA` to the number of viewers who should
choose the smaller picture before joining. It defaults to zero. Allocation
starts with the first browser and continues in the order listed. Any
positive count publishes both sizes from the same
stage. The report records the count in `audienceStartup.saveData` and
each player's decoded width and height in every confirmed scene.
The runner checks the 16 camera codes, microphone tones and screen masks
on the selected feed. Withdrawal must clear every player and retire
both playlists and a known fragment from each watched feed.
Extra HTTP readers still request the full stream.

To compare FFmpeg encoders on a Mac, keep `KITHMOOT_AUDIENCE_INGEST=rtmps`.
Run with
`KITHMOOT_AUDIENCE_VIDEO_ENCODER=x264` (the default) and then with
`KITHMOOT_AUDIENCE_VIDEO_ENCODER=videotoolbox`. The latter requires
hardware H.264. The stage report records `audienceStartup.videoEncoder`.
See the [receiver setup](../../docs/call-studio.md#encoder-and-rtmps-publisher).

For a cold start with ten simultaneous players and no extra readers,
omit the RTMPS, whole-segment mode and HTTP reader settings in the example.
Set `KITHMOOT_AUDIENCE_KEYFRAME_SECONDS=1` and
`KITHMOOT_AUDIENCE_SAMPLE_SECONDS=60`. For a gradual start also set
`KITHMOOT_AUDIENCE_JOIN_BATCH=1` and
`KITHMOOT_AUDIENCE_JOIN_INTERVAL_MS=400`. Watch for stalls during
joins as well as once everyone sees the gallery. The hls.js player
waits for at least 1.55 seconds of media when a cold low-latency
playlist starts with one-second segments and the live target falls in
a gap. In that case it requests complete segments for RTMPS and keeps
fetching parts for WHIP. With longer segments it still uses parts
until the target becomes playable. Whole-segment
origins and the native HLS fallback keep their previous behaviour.
For the 50-viewer comparison, set `KITHMOOT_AUDIENCE_PLAYERS=50`,
select full Chromium on both Macs and put ten on the second machine
using the distributed setup below.

To isolate the operator from every stage decoder, follow the
[second browser setup](../../docs/realtime-call-adapter.md#forwarded-cameras-and-two-protected-presentations)
and set `REALTIME_SECOND_BROWSER_DEVICES` to the full participant count.
If that browser hosts the producer on a different machine, select
`KITHMOOT_AUDIENCE_INGEST=rtmps`. The WHIP media endpoint is local to
the origin host. For RTMPS on the second browser, set `REALTIME_PRODUCER_PORT` to
another free port such as 48484. Privately forward that loopback port
from the stage host to the same port on the runner, in the same direction
as the stage page and signalling relay. Use distinct ports for the
meeting page, stage page, relay and producer. Keep all listeners on
127.0.0.1. Leave the producer port unset for a local producer or WHIP.

Use separate browser processes for the stage and audience. Assign all
viewers to remote browsers to remove their decoding cost from the runner.
The operator, programme encoder and origin still share the runner.
Confirm `stage.remoteProducer`, `stage.secondBrowserDevices` and the
audience cohort sizes in the report. Dispose of the browser servers
and tunnels after the run. Never include private control URLs in evidence.

For a stage run, `groups[].measurement.operatorTimer.sends` counts
synchronous transport attempts, including refusals. It reports elapsed
milliseconds in those calls, the slowest call and counts above 1 and 20 ms.
Missing measurement intervals make the summary unavailable. A long call
may include time waiting to run. Check the forwarding and playback
counters independently to establish delivery.

For a stage running on one host, add `REALTIME_TRACE_AUDIO=1` to follow
the first presenter's generated microphone to the second participant
(the producer). The audience can still run elsewhere. A second stage
browser or external ICE profile disables the shared clock assumption
and is rejected. This option only instruments the disposable browser
and operator processes.

Read `groups[].audioFlight` alongside playback and operator counters.
`sent` counts accepted sends from the first unpaused packet through
collection, including setup. `complete` counts samples matched at all
seven points. Each pair of points has its own sample count, median,
95th percentile, maximum and count over 200 ms. Packets discarded before
decode contribute to earlier measurements. Compare the counts before
interpreting the percentiles. A fast decoder can coexist with late input.

| Interval | What the probe times |
| --- | --- |
| `captureToSend` | Estimated microphone capture through encoding and the sender queue to an accepted send |
| `sendToOperator` | Browser send to the operator's incoming datagram callback, including channel and callback scheduling |
| `inOperator` | Arrival through batching and fanout to the producer's accepted send |
| `operatorToBrowser` | Operator send to the producer's datagram callback after unpacking |
| `browserToDecode` | Receipt through authentication and queuing to WebCodecs submission |
| `inDecoder` | Submission to WebCodecs output, including callback scheduling |

`captureToBrowser` and `captureToDecode` measure end-to-end intervals
on the same packets. Neither includes speaker playout or audience HLS.
The 200 ms count measures elapsed time. The receiver's late-packet
test instead measures excess delay relative to that source's fastest
arrival. The probe cannot distinguish network delay from an application
waiting to receive a callback.

The harness joins the first 8,192 single-fragment microphone packets by
sequence and matches Opus output in submission order between resets.
It retains only aggregate timing in the results file. Check `truncated`
for a full sample table and `invalid` for reversed clock readings over
1 ms. A clock shift over 5 ms suppresses the interval summary. Treat a
missing summary as unknown. The report does not contain any packet
bytes, absolute timestamps, participant IDs or publication IDs.

Use `KITHMOOT_AUDIENCE_HLS_MODE=whole` for complete segments or omit
it for Sapflow's low-latency mode. For the ten-player control, omit `KITHMOOT_AUDIENCE_HTTP_READERS` and
set `KITHMOOT_AUDIENCE_SAMPLE_SECONDS=60`. With HTTP readers, use 20–2,000
extra readers and 2–30 consecutive segments. The stage runs for at least
the requested number of half-second windows and through audience shutdown.
Inspect `groups[].audience` and `groups[].measurement` in the result file
and retain the individual HTTP wave summaries from stdout. The HTTP
readers accept compressed playlists and check each decoded playlist
against the selected segment. They digest media bytes without decoding
sound or picture. Their waves can finish early. Browser sampling still
runs for the requested duration. Check the last window's elapsed time.

`groups[].audience.traffic` counts programme requests up to the end of
playback sampling. It includes the extra HTTP readers when enabled.
Each playlist, segment, part and initialisation count distinguishes
accepted requests from those that joined an existing read (`shared`).
`originReads` counts attempts including startup retries. `originBytes`
counts response body bytes accepted from Sapflow. `queuedBytes` counts
bytes queued for viewers, excluding headers and transport overhead.
It cannot confirm arrival. `refused` counts requests rejected by the
route's concurrency limits. The totals carry no viewer or event IDs.

The route offers gzip for 1–32 KiB playlists, using at most one
compressed copy per shared read. For the same responses without gzip,
add `playlistBytesSaved` to `playlists.queuedBytes`. Compare these
figures alongside actual playback. Parts can require several playlist
requests per second even with small responses.

For a sustained run, omit `KITHMOOT_AUDIENCE_HTTP_READERS` and
`REALTIME_TRACE_AUDIO`. The fixed reader workload and packet trace
cover short trials only. Set `KITHMOOT_AUDIENCE_SAMPLE_SECONDS=300` for
five minutes or `3600` for an hour. The interval starts after every
player has confirmed the gallery. Leave `REALTIME_STAGE_SECONDS` at its
usual setting. The stage continues to run through withdrawal, keeping
the previous snapshot for comparison and summarising each interval.

Up to 120 seconds the producer shows each protected screen once. For
longer trials it shows both in turn at the start of each full minute.
`roundStartsMs` records when each pair began. Each change must separately
reach 95% of players within five seconds. For an hour, check for 60 rounds,
120 changes and a final `windows[].elapsedMs` of at least 3,600,000.
A final sample completes the last interval when the duration timer expires
between observations.

Once sampling starts, `groups[].audienceContinuity` summarises the
completed checks even when a later screen change times out. Read
`all` for the entire audience and `cohorts` for each browser in page
order (local first if used, then the configured remote browsers).
`minimum` is the lowest observed count of advancing players, or null
before the first observation. `drops` counts intervals with at least
one failed player. `firstDropMs` marks the end of the first such interval.

Each failed interval resets `currentMs` for the affected browser and
the whole audience. `longestMs` records the longest uninterrupted span
of passing intervals. These use the controller clock. Check
`maxIntervalMs` and `maxSampleMs` for gaps between observations and
slow collections. The summary cannot establish what happened between
samples. A partial run or a run with a failed interval still fails.

The proxy shares a 4 MiB write budget across all pending groups before
allowing two milliseconds for I/O. It finishes a response that crosses the threshold. A
single fragment can be up to 8 MiB. This limits the work between yields.
It does not bound all bytes in network buffers.

The producer receives the two remote protected screens and all the other
cameras through the forwarder. The production compositor uses those decoded
tracks plus the producer's own camera. The producer mixes individual audio
sources through the programme graph. Synthetic lease messages exercise
withdrawal on the generated stage. The separate moderated UI test above
uses actual room approvals. Neither test authorises a public broadcast.

By default ten independent browser contexts decode a gallery and successive named
shares. The player checks each camera index and its complement in the
gallery, the covered centre and allowed edge of each screen, each mic tone
and rejection of unselected screen audio. Each settled scene must pass
on every player. During the load, sample all tones every 100 ms, count
presented frames and measure progress over roughly one-second windows.
A window advancing at most 350 ms, a paused player or a sample missing any
microphone fails the run. Record complete silence separately.
An additional HTTP reader verifies object bytes and playlist membership.
It cannot establish that another viewer heard or saw the event.

Read `groups[].audience.screenChanges` alongside `quality.galleryP95Ms`
and `quality.bufferingP95Percent`. For each share, the runner starts
a monotonic timer before telling the producer to switch. It records
`confirmedMs` for each player when it gets the matching picture and
sound measurement back. Each change has its own p95, maximum and count
over five seconds. This includes polling at 100 ms and control traffic,
even for remote browsers. It measures a scene change through to decoded
media. It cannot measure physical capture, speaker or display delay.

The stage rehearsal also enforces the [watch targets](../../docs/experience-and-level-11.md).
A gallery p95 over three seconds, either screen change p95 over five
seconds or buffering p95 over 0.5% fails the run even when every player
keeps playing. The report retains the measurements for diagnosis.

### Publish directly from Chromium to Sapflow

The generated stage uses browser H.264 and Opus over WHIP by default.
Keep the producer on the Sapflow host. No FFmpeg executable or RTMPS
receiver is needed. Leave `KITHMOOT_AUDIENCE_VIDEO_ENCODER` unset.

We tested [Sapflow f76e970](https://github.com/forgesworn/sapflow/commit/f76e970e5f3c81bc9187a9858094ecafb834d50d)
with [fmp4-kit c49a8ed](https://github.com/forgesworn/fmp4-kit/commit/c49a8edb57e71c4b51c01cda921adfba00fb9ac3)
embedded in its HLS writer. Build in a clean checkout of that Sapflow
revision with `cargo build --release --locked -p sapflow`. Point
`KITHMOOT_SAPFLOW_BIN` at the resulting `target/release/sapflow`.
The stage records `artifacts.sapflowOriginSha256`. To repeat with
the same binary, set `KITHMOOT_SAPFLOW_SHA256` to its lowercase SHA-256.
A mismatch stops the rehearsal before the browsers launch. This digest
is separate from the realtime WASM source revision.

This example starts ten independent viewers together, five at each size.

```sh
REALTIME_AUDIO_PLAYOUT=pcm REALTIME_PARTICIPANTS=16 \
  REALTIME_STAGE_CAMERAS=4 REALTIME_STAGE_SECONDS=30 \
  REALTIME_STAGE_AUDIENCE=1 KITHMOOT_SAPFLOW_BIN=/absolute/path/to/sapflow \
  KITHMOOT_AUDIENCE_SAVE_DATA=5 KITHMOOT_AUDIENCE_SAMPLE_SECONDS=60 \
  npm run test:realtime
```

The browser encodes the authorised mix once per requested size. Two
sizes use two WebRTC uploads from the producer. The controller exchanges
offers with a temporary local WHIP listener and keeps the password and
session addresses out of the audience. There is no fallback to another
encoder. `audienceStartup.ingest` reports the selected path. For WHIP,
the keyframe interval controls requests to the browser. Actual frame
spacing depends on the encoder.

To measure decoding work, repeat the example with
`KITHMOOT_AUDIENCE_SAVE_DATA_FPS=15`. This optional limit applies only
to the 360p video sender and requires at least one Save data viewer.
The 720p video sender and both audio senders keep their settings.
Omit the variable for normal motion. Compare the first
`audienceStartup.saveData` entries of `audience.playback` with the rest.
Divide each player's `frames` by `wallMs / 1000` for presented fps.
`audience.traffic.queuedByRendition` counts response body bytes after
playlist compression for full, low and audio feeds, including repeat
deliveries. It excludes headers and transport overhead. Fewer frames
can still cost about the same number of bytes.

For a constrained Full detail trial set
`KITHMOOT_AUDIENCE_FULL_KBPS=1000`. This requires WHIP and at least one
Full detail player. It caps only the 720p video sender, keeps the same
picture size and leaves Opus alone. The default remains 3 Mbit/s.
`audienceStartup.fullKbps` records the ceiling. Choose it independently
of the simulated link so a comparison can change one variable at a time.

For this lower ceiling, a Full detail player joining on whole segments
aims 150 ms later than its ongoing live target. It keeps at least two
seconds behind the complete edge where available. Within that bound it
can start at the next segment if it is at most 400 ms away. Otherwise
it backs up to leave up to 800 ms in the first segment while fetching
the next one. Save data and low-latency part playback are unchanged.

The audience fixture sends each protected share at 1280 by 720, 12 fps
and up to 1.6 Mbit/s on stage. Cameras stay at 320 by 180. Look at
`audience.scenes` after the gallery. Each share reverses the order of
two-row light and dark bands. At 720p the WHIP check requires at least
128 levels of separation in the decoded green channel on every cut.
This catches an enlarged thumbnail even if the output size is correct.
Keep the mask and microphone checks enabled.

On this loopback connection, Chromium gets a local H.264 starting
bitrate hint matching the chosen 720p ceiling or 500 kbit/s for 360p. The hint applies only to the local copy of
Sapflow's answer. It makes no request to an external service. Keep
congestion control enabled. There is no evidence for starting this
fast over a real uplink.

When the live target precedes the first playable short segment, WHIP
viewers keep fetching low-latency HLS parts. This lets audio keep
playing if an early keyframe leaves Sapflow waiting for the following
keyframe to close a segment. It also means more requests per viewer.
Check origin load before increasing the audience. Viewers joining with
a full reserve use complete segments. Their initial position allows
two seconds of complete media where available. The live edge alone
can include parts they cannot play in this mode. On short WHIP segments
the target is 3.6 seconds behind live if that much media is already
available when choosing the starting position. Earlier arrivals keep
the 3.25-second target. When joining Save data on whole segments,
the player can start at the next playable segment if it is within
200 ms and at least two seconds of complete media would remain.
Otherwise it keeps up to 650 ms of the opening segment to allow time
for the next download. Full detail keeps its existing position. [Check both renditions](../../docs/programme-listening.md#holding-a-little-more-speech-for-late-joiners)
for waiting events and scene-change latency.

The producer checks outbound H.264 and Opus bytes before announcing the
mix. On withdrawal it stops the composed tracks. The meeting retires
the feeds and the controller requires Sapflow to acknowledge removal of
each session. Check `audience.withdrawnWhipSessions` alongside the player
clearance and old fragment checks.

Keep WHIP on loopback with generated sources. This trial does not
qualify a public origin, other browsers or hardware encoding. The separate
MediaRecorder capture exercise still requires RTMPS. See the
[comparison](../../docs/programme-listening.md#publishing-directly-to-sapflow).

### Count simultaneous decoders on separate machines

The forwarded stage can use several disposable Chromium servers. Each player
has its own browser context, chat connection, HLS player, audio analyser and
video element. The runner starts audience Chromium separately from the stage.
The default is ten local players in full Chromium for WHIP and Chromium
Headless Shell for RTMPS. HTTP readers remain a separate count.

To exercise the full browser, install the matching Playwright Chromium
build and set `KITHMOOT_AUDIENCE_LOCAL_BROWSER=chromium` on the runner.
Use `channel: 'chromium'` in the remote launch below for the same choice
on another host. Run headless and disable audio output. To compare
with the shell, omit the channel and use `KITHMOOT_AUDIENCE_LOCAL_BROWSER=shell`.
Leave the stage browser unchanged. The runner prepares up to four viewer
pages at once to limit CPU bursts during navigation. This still measures
stage audio throughout preparation. The join settings independently control
when viewers press Watch.

On each authorised viewer host use the same Playwright and Chromium builds
as the runner. Start a disposable browser from the repository root and
keep its control URL private. Anyone who holds it can drive that browser.

```sh
node --input-type=module <<'JS'
import { chromium } from '@playwright/test'
const server = await chromium.launchServer({
  host: '127.0.0.1', headless: true,
  args: ['--enable-automation', '--autoplay-policy=no-user-gesture-required', '--disable-audio-output'],
})
console.log(server.wsEndpoint())
JS
```

If a Mac also runs the stage, you can start a dedicated viewer server
on it using `nice -n 19 node --input-type=module` in the command above.
Select `channel: 'chromium'` for the full browser. Include its loopback
endpoint in the browser list below. Give the stage, operator and encoder
their usual priority. Compare frame drops and sound at both ends. A
lower scheduling priority can starve viewers on a busy host.

Choose a free meeting port such as 48481. Privately forward it from
127.0.0.1 on every viewer host to the same loopback port on the runner.
Forward each browser control port in the other direction to its own free
loopback port on the runner. Keep the path in each control URL when
substituting the forwarded port. Supply the following variables alongside
the forwarded stage settings above. Use the actual private endpoint in
place of the example. Omit the HTTP reader and segment variables when
measuring players alone.

```sh
export KITHMOOT_AUDIENCE_PORT=48481
export KITHMOOT_AUDIENCE_PLAYERS=10
export KITHMOOT_AUDIENCE_BROWSERS='[{"players":2,"endpoint":"ws://127.0.0.1:48483/replace-with-private-path"}]'
export KITHMOOT_AUDIENCE_SAMPLE_SECONDS=60
```

Choose 10–2,000 total players, with 1–50 per listed browser. The remaining
0–50 run locally. These are configuration limits. Each host needs spare
CPU and memory for the decoders. Use a separate browser for each entry.
The meeting still binds only to loopback. Close the disposable browser
servers and tunnels afterwards and unset the test variables.

To compare cold and established programmes, start with the default
zero delay. Repeat with `KITHMOOT_AUDIENCE_WARMUP_MS=9000` to let the
producer run for nine seconds before anyone presses Watch. The limit is
15,000 ms. This is a fixed delay, so check the actual startup timings
before attributing a result to a live stream.

With Sapflow's low-latency parts the proxy checks a missing first
`index.m3u8` every 100 ms for about three seconds. Whole segments return
the first miss immediately. After a miss, overlapping viewers share a
check every 250 ms for up to four seconds per request group. This stops
on the first success, independently for video and audio. Withdrawal or
the last viewer leaving cancels the wait. Completed replies are never
replayed.

Set `KITHMOOT_AUDIENCE_KEYFRAME_SECONDS` to 1 or 2. The default is
one second for WHIP and two for RTMPS. More frequent keyframes
can cost picture quality at a fixed bitrate. Compare slide detail and
steady playback before changing that default. Segment counts may now
cover different amounts of time. For timed comparisons omit extra HTTP
readers and use the same sample duration. The report records the requested
delay, keyframe interval and packaging mode in `audienceStartup` even
when no player reaches the gallery.

For a paired comparison of audience connections on the generated stage,
repeat the same run with `KITHMOOT_AUDIENCE_LINK=control` and then
`KITHMOOT_AUDIENCE_LINK=limited`. The latter sets an 80 ms latency and
a 2 Mbit/s download limit per player on the meeting's `/programme/`
playlists and media. Chat, start admission and the stage keep their
normal connections. This Chromium simulation does not reproduce packet
loss, radio handovers or contention on a shared mobile connection.

Both settings record the profile in `audienceStartup.link` and the first
128 completed non-empty media part or segment downloads per player in
`playback[].transfers` as a count and p50 and p95 durations in milliseconds.
The run fails if a player has no samples or the limited median falls
below the requested delay (allowing 1 ms rounding). Compare the control
to see how much the network changed. Leave the option unset to disable
both instrumentation and emulation.

By default all players press Watch together. To measure a gradual start,
set `KITHMOOT_AUDIENCE_JOIN_INTERVAL_MS=1500` to wait 1.5 seconds between
groups of ten. Set `KITHMOOT_AUDIENCE_JOIN_BATCH=1` for individual
joins. Use at most 5,000 ms per interval and 60 seconds of total delay.
For the 38 / 12 trial, set the total to 50, assign 12 to the remote browser,
set the batch to one and the interval to 400 ms.
The stage checks run through setup, every scene change and shutdown.
Each player starts measuring when its gallery first has the expected
camera markers and microphone tones. The shared sampling period starts
when everyone has decoded the gallery. The second stage participant
produces the programme with 60 ms of additional PCM startup reserve.
Other stage participants use interactive timing.
Report a join burst and a gradual start separately.

The report's `clientNetwork` covers the stage. `audienceBrowsers` lists the
local browser choice and player counts even if setup fails.
In `groups[].audience`, `cohorts` gives player counts in order, starting
with the local browser if used. `joins` is a snapshot of each player's
counters just before the common sampling period. `firstGalleryMs` measures
from clicking Watch to the first verified gallery. `firstMediaMs` is its
position on the player's timeline. Stalls or missing tones after that
first gallery during the join period also fail the run. `playback` includes
the join counters, so do not add them together. `acceleratedTicks`
counts tone samples taken above normal speed. `maxRate` records the
highest sampled speed and `rateChanges` counts rate change events.
Check these alongside the buffer and tone readings. A player that
runs out of data cannot catch up by playing faster.

Each viewer records the Chromium video decoder flag as `platform`,
`software`, `mixed` if it changes, or `unknown` if absent. A platform
decoder alone cannot establish hardware use or energy savings.
`totalVideoFrames` and `droppedVideoFrames` are browser counter changes
since the first verified gallery. `frames` counts presentation callbacks.
`waitingMs` includes the final unfinished wait until measurement stops.

`quality` gives the 95th percentile of time to the gallery, the percentage
of each viewer's measured time spent waiting and the percentage of frames
dropped per viewer. It also gives the lowest presentation rate and longest
frame gap among viewers. Inspect frame loss and gaps separately. Use
each screen change to assess delay through the broadcast path.

`windows` samples all players roughly every
second between gallery approval and the end of the sample period. Each
player must present fresh frames, advance both the media clock and audio
context by over 350 ms, stay unpaused and record fresh tone checks with no
misses. `failed` contains zero-based player indices. `sampleMs` measures
how long the controller took to collect that round. Differences use the
same player's counters across rounds. Host clocks need no synchronisation.
Individual playback checks also cover time outside complete rounds.
An underfilled window or failed stage check fails the run. Inspect the
round durations and per-player gaps alongside the concurrent count.

If a scene check fails, inspect `groups[].audienceSceneFailure`. The
`screen` value is −1 for the gallery, 0 for the first share or 1 for the
second. Each entry in `players` is a partial reading in the original player
order. A null entry means the player could not be read within two seconds.
A null `firstGalleryMs` means the meter had not started. The last picture
and tone observation can predate the failure. These readings never count
as a completed audience run.

In `groups[].measurement.audienceTiming`, the controller marks producer
setup, the start of the join process, the verified gallery for everyone,
withdrawal and cleanup. Times are in milliseconds since stage measurement
began. `gapWindows` lists intervals where the stage reported a resumed
audio gap over 20 ms. The producer counts are a subset of the stage counts.
An interval can span a phase change, and the worklet can report a gap
after it ends. Use these times to narrow the search for a stall.

With PCM playout, `producerInputs` keeps one row per remote input for
the full stage measurement. Match the zero-based `sender` and `role` to
the stage plan. A presenter has separate microphone (`camera`) and share
(`screen`) rows. Each row counts resumed gaps over 20 and 150 ms, gap
and missed samples, and drops due to lateness or queue limits.
`firstGapOver20ms` is the first reporting interval or null. A resumed
gap can start before that interval.

Each viewer's `missesByMic[i]` counts failed checks for the generated
microphone at position i (440 + 80 × i Hz). The total equals
`missingTones` even when `toneMisses` has reached eight examples.
The counters start at that viewer's first verified gallery. A scene
timeout keeps the counts where available. A null reading means no
measurement. Position 1 is the producer's local microphone, so it has
a viewer count but no remote input row. A missed check does not measure
the length of a silence.

Use `severeAudio` alongside `measurement.operatorTimer` to investigate a
stage audio gap longer than 150 ms. `windows` counts all affected sample
intervals. The first twelve examples keep the start and end offsets and
one row per affected audio path. Each row holds the zero-based listener
and sender positions, source role (`camera` for a microphone or `screen`
for presentation audio), number of resumed gaps over 150 ms and number
of late decoder drops in that interval. Several gaps can occur on one
path. The producer occupies position 1.

For each stage page, `cameraIntervalMs` gives the longest interval between
generated camera callbacks ending in the sample. The callback normally
runs every 50 ms. `previousCameraIntervalMs` covers the preceding sample
because the gap report arrives when audio resumes. A null value means
there was no reading. The first sample excludes setup. These durations
come from each page's own monotonic clock. They can help distinguish
one delayed page from a wider forwarding problem. They cannot establish
the cause of an interruption on their own.

`operatorTimer.peakInterval` gives the start and end of the operator
snapshot interval containing its longest timer slip, with the number
of datagrams dropped during that interval. Times are relative to the
operator's measurement start. The controller starts its stage clock
after receiving that snapshot. The intervals are useful for comparison
but their boundaries need not align. The count includes any drops before
and after the slip within the same interval. Missing or decreasing
counters leave the interval out of the summary.
