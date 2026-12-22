# From programme capture to an audience

On 13 December 2026 a single generated KithMoot programme reached ten
browser players through Sapflow on one Mac. The players were independent
Chromium contexts with separate network requests and decoders. No cameras,
hardware microphones, external relays, public services or peer distribution
were used. This is a local integration result. The combined rehearsal below
connects sixteen generated stage participants to ten players. Two thousand
independent viewers and real moderated events remain unverified.

## What each viewer received

The producer generated a changing picture and changing tones in the left
and right channels. KithMoot mixed the audio, captured the programme and
used a single-use ingress ticket. The publisher transcoded once with stock
FFmpeg 8.0.1 to H.264 at 1280 × 720 and 30 fps with stereo AAC at
44.1 kHz. One RTMPS connection terminated at a disposable local TLS proxy.
Sapflow ingested RTMP and packaged low-latency HLS. The audience page
served the chosen event through its own loopback origin.

Players requested no playlist, fragment or HLS library before an explicit
click. They joined before publication and retried while the origin was
waiting for media. The measurement began once all ten were playing.
Each player sampled the decoded picture and both audio channels, with
physical sound output disabled. The test observed playback time 15 times
at one-second intervals. The following figures are minima across players.

| Chromium capture | Viewers | Playback advance (s) | Smallest advance between polls (s) | Presented frames sampled | Picture transitions | Tone changes per channel |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Default | 10 | 15.73 | 1.008 | 460 | 192 | 15 |
| Forced MP4 | 10 | 16.07 | 1.007 | 466 | 196 | 16 |

A writer sent a message during playback. A 320 CSS pixel viewer received
it, paused and returned to within five seconds of its local seekable edge.
That distance does not measure glass-to-glass delay. All ten players then
released their sources and made no further media requests for two seconds.
The narrow viewer rejoined the live programme. The Chromium capture suite
passed 26 tests, including separate withdrawal and lease expiry tests.
The ordinary chat and voting tests passed in Chromium and WebKit. The
ten-player tests used Chromium 151.0.7922.34 only.

## Check against stock packaging

A separate diagnostic sent the same 13-second encoded KithMoot test
programme to two loopback RTMP listeners in a single stream-copy tee.
One ran Sapflow in whole-segment mode. The other ran stock FFmpeg with
HLS output, two-second fragmented MP4 segments and codec copy. For each,
we concatenated the initialisation segment and the first four completed
media segments, skipping advertised gaps. We decoded both with the same
FFmpeg binary and compared decoded frame hashes and AAC packet hashes.

- All 240 decoded video frames matched in order.
- Sapflow included 343 AAC packets and stock FFmpeg 346. All 343 payload
  hashes matched starting at the third stock packet. The first AAC
  timestamps were 0.030 s and 0.000 s respectively. Decoding from those
  different boundaries did not produce identical PCM. Check the initial
  audio cut and synchronisation before claiming equivalent sound.
- The stock RTMP listener logged an input/output error at disconnect and
  exited with code zero. The four segments were collected while both
  publishers were still connected.

The comparison covers native Sapflow ingest and packaging. Encoding used
the same Homebrew FFmpeg 8.0.1 executable throughout. No separately built
team FFmpeg executable was identified for this run.

[Per-player measurements and build hashes](evidence/programme-sapflow-20261213.json)
and [rehearsal instructions](../experiments/meeting-audience/README.md#rehearse-the-full-video-path)
record the exact scope. Private diagnostic receipts are under
`kithmoot-sapflow-20261213` in `capture.log`, `compare.py`, `packet.json`
and `packet.log`.

## Shared reads under audience load

On 13 December a second rehearsal used one M4 Max, Node 24.21.0 and
Sapflow 8546dd3a. In a baseline run with the original route from ea9bf306,
96 of 2,000 simultaneous requests for the same playlist succeeded. The
others hit the upstream request ceiling. The updated route shares a
pending read within one event and removes it before delivery. A viewer
who disconnects leaves the others listening. No completed object is cached.

### Ten players and 1,990 HTTP readers

The KithMoot publisher sent the same synthetic 720p picture and stereo
markers as above. While the ten Chromium players decoded low-latency
HLS, 1,990 additional HTTP readers fetched seven playlists, the
initialisation file and seven successive complete segments from the same
route. Each mode verified 29,850 HTTP responses. Each burst took one
matching Sapflow read. The players' other requests for low-latency parts
and the control reader's requests are outside those counts.

| Capture | Fewest frames | Fewest tone changes per channel | Smallest playback advance per poll (s) | Slowest HTTP burst p95 (ms) |
| --- | ---: | ---: | ---: | ---: |
| Default | 451 | 15 | 1.002 | 228 |
| Forced MP4 | 455 | 15 | 1.001 | 243 |

The first default run had a connection timeout during setup. The harness
now opens sockets in batches of 32, waiting for each batch to finish.
All readers still request each object together. Both capture modes
passed on the same build with the publisher's required FFmpeg 8.0.1.

### Two thousand HTTP readers with chat and a poll

A separate synthetic source used stock FFmpeg 8.0.1, 640 × 360 testsrc2
at 24 fps, H.264 at a 640 kbit/s target, two-second keyframes, and
stereo AAC at 96 kbit/s. Those simpler source bytes went directly to
Sapflow over loopback RTMP. Each reader used a persistent HTTP connection
alongside a chat stream. In 58.161 seconds, all 2,000 readers verified
30 consecutive two-second media segments, 30 playlists and an initialisation
file. Each playlist had to advertise the expected segment. Every MP4
length and SHA-256 digest matched an independent origin read.

All 122,000 responses completed with 61 measured upstream requests.
The slowest burst's p95 was 604 ms and the longest response took 619 ms.
The route still sent 11,288,356,000 bytes of MP4 payload to the readers.
Sharing work at the origin does not remove that bandwidth requirement.

During playback demand, 20 writers generated 40,000 chat deliveries
with a p95 of 275.4 ms. Two hundred chat readers reconnected. The final
vote acknowledgement arrived at 4.708 s. Replaying all 2,000 ballots
after restarting the meeting preserved the receipts and signed tally.

[Measurements and exact build hashes](evidence/programme-load-20261213.json)
and [run instructions](../experiments/meeting-audience/README.md#rehearse-programme-delivery-with-chat-and-voting)
cover these two configurations. Private logs are under
`kithmoot-fanout-20261213` in `before.log`, `mixed-final.log` and
`final.log`. The HTTP timings include hashing and local scheduling. The
readers and meeting server ran in the same process. Synchronised demand
favours sharing. Arrival jitter, slow networks, 2,000 independent decoders
and one hour with a moderated stage remain unmeasured.

## A moderator switches screens, then a presenter withdraws

On 13 December 2026 a moderator and two synthetic presenters used the
KithMoot meeting controls on one M4 Max. Both presenters were promoted,
shared screens and granted permission separately. The moderator sent one
approved screen through the local receiver, FFmpeg and Sapflow, then
switched to the other on the same publishing connection. There was no
external channel. Ten Chromium players each sampled both microphone tones
(440 and 660 Hz), the chosen screen colour and its matching tone (970 or
1,370 Hz). At each sample the other screen colour was absent and its tone
was at least 18 dB below the weakest expected tone. These two settled
samples per player cannot rule out brief interruptions during the switch.

Two early attempts with 1,990 additional HTTP readers failed on the first
large segment. The HTTP parser reported errors and only 1,988 and 1,989
readers respectively verified that segment. The route now yields to I/O
after each 16 MiB of queued payload per shared read. This gives withdrawal
and draining connections a chance to run while the server is still sending
the same fragment. The parser failure's precise cause remains unconfirmed.

| Additional HTTP readers during switch | Responses verified | Slowest burst p95 | Receiver stopped | Ten players cleared |
| ---: | ---: | ---: | ---: | ---: |
| 1,990 | 29,850 | 1,163 ms | 51 ms | 85 ms |
| 1,990 | 29,850 | 1,010 ms | 65 ms | 97 ms |
| 0 | — | — | 138 ms | 176 ms |

Each loaded run requested seven playlists, the initialisation file and
seven consecutive complete segments. Each wave used one matching origin
read. The additional readers finished **before** withdrawal. One of the ten
players paused with buffered media. The selected presenter then withdrew.
Times start immediately before Playwright clicks Withdraw permission and
include test scheduling. They are individual observations on loopback.

All ten players had empty buffers, no source and no playback controls.
The playlist and a previously fetched fragment returned empty HTTP 410
responses. Reload showed the ended state. A viewer sent a new message
and the reloaded viewer received it. Both presenters remained in the
call. Separate Chromium and WebKit checks disconnected the event stream
before withdrawal and verified the terminal state on reconnection.

[Measurements and source hashes](evidence/programme-stage-20261213.json)
cover this local receiver only. The receiver ends distribution for the
whole programme. It cannot revoke copies already delivered, remove files
at a separate origin or guarantee when an offline device detects a lost
connection. The demo alone has no consent connection to a room.

## Sixteen forwarded cameras and two protected shares

The second participant produced one 720p programme from a local camera,
15 remote cameras and two remote protected screens. All 16 participants
subscribed to the full stage. The production compositor and audio graph
used individual inputs. Each of ten headless Chromium players identified
all 16 camera markers in the gallery, then each selected screen's allowed
edge, covered centre and unique tone. The unwanted screen tone was at
least 18 dB below the weakest expected tone at those settled samples.
These measurements cannot exclude a brief leak during a transition.

We used generated media, disabled hardware audio and simulated presenter
leases. The earlier moderated UI run exercised actual permission controls.
Here a simulated withdrawal ended one publication, cleared playback even
on a paused player and left chat working. The 1,990 extra HTTP readers had
already finished. They checked playlist membership and exact MP4 hashes.
Only the ten browsers decoded the programme.

### What went wrong under load

The first split run (12 M4 Max seats and four M1 seats) completed seven
segments but recorded 280 stage audio gaps over 20 ms. At 30 segments
one player stopped showing frames for 8.15 seconds. We kept low-latency
parts and set the HLS.js playback target to three seconds behind live.
The seekable edge cannot measure camera-to-screen latency.

With that target the 12/4 and 14/2 splits still recorded 279 and 199
stalled decoder windows respectively. Every affected path ended on the
M1. Median system idle CPU there was 0.3% and 2.9% respectively, including
unrelated workloads. Several paths can stall in the same half-second
window. The 14/2 run also had a 3.48 s audience frame gap. The exact
cause on the second host remains open.

The M4 Max alone had no gaps over 20 ms in the first three runs.
The ten-player control passed for a minute. Adding HTTP readers passed
once, then a repeat recorded a 3.33 s audience frame gap despite clean
stage audio. We now fail the rehearsal on any missing microphone tone
sampled every 100 ms, even with the other 15 still present.

We separated the bulk downloads and hashing from the server event loop.
Three attempts using a worker thread and then a child process ended
in a Playwright pipe parse error on the first large segment. They produced
no complete report. Staggered requests can create multiple overlapping
origin reads, each previously allowed to queue 16 MiB before yielding.
Sharing a 4 MiB threshold for the meeting and yielding immediately
still failed. Allowing two milliseconds for I/O at that threshold let
the run complete, with 325 matching upstream reads in 61 bursts. The
pipe errors alone cannot establish a cause. Two players still recorded
frame gaps of about 3.26 seconds at the three-second playback target.

We next tried a four-second playback target. The first run coincided with
unrelated load on the M4 Max. Idle CPU fell to 1.36% at one sample. The
stage recorded 21 frozen video paths and four players stalled. The first
waits occurred at the end of the buffered media. A separate four-camera
diagnostic disabled low-latency playback in HLS.js while the server
still advertised parts. No player displayed the gallery within 30 seconds.
Restoring the player and repeating with 16 seats on an unloaded stage
still left two audience players stalled. The first wait in each case
was within 2 ms of the end of the buffered media. We then changed the
packaging mode at the Sapflow origin.

The whole-segment origin initially failed to start. A four-camera trace
showed seven initial gaps. HLS.js targeted 12 seconds when the first real
segment started at 14. It aborted its first download and kept refreshing
the playlist without playing video. An immediate retry failed too. The
player now waits until the target reaches playable media and restarts
loading once if it has neither buffered nor played any video.

### Check the combined path

The table counts actual decoders separately from HTTP load. Each loaded
row requested 30 consecutive complete segments, 30 playlists and the
initialisation object on every additional connection. Measurements start
after all ten players verified the gallery and stop before withdrawal.

| Run on one M4 Max | Extra readers | Verified replies | Longest frame gap | Stalled players | Missing mic samples | Stage gaps over 20 ms | Players cleared |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Control, 3 s | 0 | 0 | 117 ms | 0 | 0 / 96,000 | 0 | 14 ms |
| Original load, 3 s | 1,990 | 121,390 | 192 ms | 0 | 0 / 94,048 | 0 | 24 ms |
| Original repeat, 3 s | 1,990 | 121,390 | 3,333 ms | 4 | 2,016 / 94,080 | 0 | 25 ms |
| Separate readers, 3 s | 1,990 | 121,390 | 3,266 ms | 2 | 1,024 / 93,120 | 69 | 34 ms |
| Separate readers, 4 s under load | 1,990 | 121,390 | 6,415 ms | 4 | 7,607 / 94,560 | 2,976 | 40 ms |
| Separate readers, 4 s | 1,990 | 121,390 | 4,208 ms | 2 | 1,309 / 92,640 | 0 | 15 ms |
| Whole segments, 4 s | 1,990 | 121,390 | 151 ms | 0 | 0 / 94,240 | 0 | 16 ms |
| Whole segments, 4 s under load | 1,990 | 121,390 | 150 ms | 0 | 2,342 / 100,480 | 6,119 | 44 ms |
| Whole segments, 4 s repeat | 1,990 | 121,390 | 142 ms | 0 | 0 / 94,560 | 2 | 27 ms |

With whole segments and a four-second target, all ten players advanced
for at least 58.93 seconds on the first run. Their sampled distance from
the seekable edge was 2.06–4.01 s. All 94,240 microphone observations
passed. Across 270 incoming stage audio paths there were nine gaps,
none over 20 ms. A repeat with only 8.1% median idle CPU had **zero**
audience playback stalls but 2,342 missing microphone observations and
34 frozen video paths on stage. One indicator alone would have missed it.
Missing tone counts include multiple listeners sampling the same
interruption. They cannot be read as distinct incidents.

With spare CPU again, all ten players advanced at least 59.18 seconds
without missing a mic sample. Two stage gaps exceeded 20 ms, neither
exceeded 150 ms. After withdrawal the players cleared within 27 ms.

The results support testing whole segments on the next distributed run.
First isolate the producer, forwarder and viewer load, then measure with
independent clocks, network impairment and separate capacity on each
host. Verify speech and screen detail on actual devices.

[Aggregate measurements and build hashes](evidence/programme-forwarded-20261213.json)
include the failed runs that produced reports. The [rehearsal instructions](../experiments/meeting-audience/README.md#forwarded-stage-and-audience-in-one-run)
describe the current checks. Retain the raw run logs and results privately
under `kithmoot-combined-stage-20261213`.

## Two machines and 50 independent browser players

On 13 December 2026 the M4 Max ran a 16-seat generated stage, full camera
subscriptions, two protected screen shares, a producer, a RelaySwarm
forwarder and the Sapflow origin. A second Chromium server on an M1
received the audience page and HLS over a private SSH tunnel bound to loopback.
Every viewer had a separate browser context, decoder, chat connection
and audio analyser. No download-only readers ran alongside them.

The runner sampled all players together roughly once a second for a
requested 60 seconds after everyone saw the gallery. It checked a new
presented frame, both clocks and fresh microphone measurements on each
player. A miss on any one player fails the run. Each player also checked
the 16 camera markers, the covered centre and visible edge of both shares,
and the presence of the selected screen audio with the other suppressed.
The generated stage used simulated permissions. Withdrawal had to clear
every player, including a paused one.

| M4 / M1 players | Join pattern | Lowest simultaneous count | Missed microphone checks | Result |
| --- | --- | ---: | ---: | --- |
| 8 / 2 | Together | 10 | 0 / 96,000 | Pass |
| 46 / 4 | Together | 0 | 3,010 / 480,000 | Fail |
| 36 / 14 | Ten at a time, 1.5 s apart | 42 | 38 / 481,152 | Fail |
| 40 / 10 | Ten at a time, 4 s apart | 36 | 29 / 481,440 | Fail |
| 38 / 12 | One at a time, 400 ms apart | 50 | 0 / 480,800 | Pass |
| 38 / 12 | Identical repeat | 34 | 1,278 / 480,800 | Fail |
| 38 / 12 | Individual joins, separate media and control connections | 25 | 244 / 480,000 | Fail |
| 38 / 12 | Separate connections repeated | 50 | 0 / 480,000 | Pass |

The first passing 50-player run had 57 complete rounds, at least 1,494
presented frames per player and no missing microphone tones. The slowest
viewer advanced 59.89 seconds. The 270 stage audio paths still had 168
gaps over 20 ms, none over 150 ms. After withdrawal all players cleared
within 162 ms. The repeat had seven waiting events on the M1, a maximum
frame gap of 1.85 seconds and one sample that took 2.1 seconds to collect.
Several players on both machines also missed tones near 34.45 seconds of
programme time. Those misses warrant checking the producer mix.

The last two runs kept the 400 ms interval and used two independent SSH
connections. Neither had a player stall. In the first, all 38 local and
12 remote players missed at least one microphone tone between 63.046
and 63.146 seconds of media time. The per-player logs retain a bounded
sample of misses, with timestamps for 234 of 244 in this run. The repeat
passed all 57 rounds and cleared the players in 85 ms.

Two of the four runs with individual joins passed. **We cannot claim
reliable playback for 50 viewers.** The machines also had other work.
Compare the producer mix before encoding, the decoded segment and the
browser measurements at the same media timestamps. Repeat on dedicated
hosts with both gradual joins and a burst before increasing the load.

[All 14 runs with reports and build hashes](evidence/programme-viewers-20261213.json)
include the early receiver disconnect. In the first trials local viewers
shared the stage browser (`shared`), then moved to another browser
(`isolated`). From `sound-first` the check waits for the expected audio
before checking the picture. The `ramp` and `paced` runs used groups of
ten. The `individual` and `distinct` runs checked all markers on a single
captured frame and started players one at a time. Only `distinct` used
separate connections. `maxCollectionMs` is the longest time to collect
one round across all players. The lowest simultaneous count includes
only players meeting every picture, clock and tone check in that round.
Keep raw reports private under `kithmoot-audience-decode-20261213`.

## Where the audience lost microphone tones

On 13 December 2026 we traced the [two-machine rehearsal](#two-machines-and-50-independent-browser-players)
from the producer's incoming PCM to the browser recorder, the encoded
segments and the players. We added probes to a private copy of the
generated fixture only.
The test used a simulated grant and generated pictures and sound.

We logged gaps longer than 5 ms on the producer's audio worklet, then
decoded the recorder's Opus stream as it reached the encoder. We also
decoded Sapflow's AAC segments in sequence. We scanned
the resulting 48 kHz mono signals every 10 ms after the first second,
using a 4,096-sample Blackman window and the strongest of the three bins
centred around each microphone frequency. The threshold was −48 dB.
Withdrawal interrupted the recorder's last packet. We used complete
decoded samples only. These scans can miss brief dips. Their time origin
differs from the player's HLS timeline, which includes leading gaps.
A missing tone is evidence about a single input, even when the other
microphones remain audible.

When 46 local and four remote players joined together, the longest gap
at the producer was 373 ms. Thirteen of the sixteen microphone tones
fell below threshold in the same window, about seven seconds into the
recording. We found the same loss before and after transcoding. All 50
players kept their video moving, with 2,669 missed tone checks. The
producer's local microphone was still audible in the affected window.

In a slower trial with 38 local and 12 remote players joining one at
a time, the old audience check passed despite 17 gaps over 20 ms at the
producer. Both taps showed losses around 13.4 seconds. Early viewers
could already be watching then. The test now starts a meter for each
viewer as soon as that viewer sees a verified gallery with all 16 tones.
It checks for losses during the join period as well as the full minute
after everyone has joined.

### A reserve for a dedicated producer

The experimental PCM mixer now lets the producer reserve three additional
20 ms frames when starting a source. This also delays that producer's
monitor. The other fifteen participants keep interactive timing.
The [mixer guide](realtime-call-adapter.md) describes the queue limits
and the trade-off on busy machines.

We repeated the gradual 38 / 12 run twice with the reserve. Neither run
showed an incoming gap over 5 ms at the producer or a missing tone in the
two scans. The first passed. In the second, 11 M1 players reported waiting
while they still had at least 1.4 s of buffered media. The M1 had almost no CPU time free. The trial cannot
attribute those interruptions to the network or prove that the reserve
alone accounted for the cleaner mix.

We also [replayed the earlier two-host arrival times](stage-listening.md#replay-with-identical-arrival-times)
through the same scheduler, switching all inputs to each mode in turn.
The model uses a 256-sample handoff, ideal batch timers and a 160 Hz
signal. Durations sum across 270 paths. A refusal means the scheduler
could not queue a decoded block.

| Trace | Interactive gap time | Producer gap time | Interactive refusals | Producer refusals |
| --- | ---: | ---: | ---: | ---: |
| Short | 58.078 s | 44.144 s | 1,211 | 1,161 |
| Long | 211.455 s | 203.357 s | 4,894 | 5,088 |

The longer replay refused 194 more blocks. The reserve takes space
that a burst of arrivals might need. Keep this mode specific to the
producer. Real speech, local monitor latency and lip sync need independent
measurement.

### Fifty players including the join period

For the following runs we removed the probes, used 46 players on the
M4 Max and four on the M1 and retained the stricter start checks. Each
run requested 60 seconds with all 50 players. The gallery column is
the 95th percentile from clicking Watch to the first verified picture
and sound. The misses include the join period.

| Producer | Joins | Gallery p95 | Missing tones / checks | Stage gaps over 150 ms | Result |
| --- | --- | ---: | ---: | ---: | --- |
| Producer reserve | 400 ms apart | 6,109 ms | 0 / 567,696 | 0 | Pass |
| Producer reserve | 400 ms apart | 6,203 ms | 0 / 566,096 | 0 | Pass |
| Producer reserve | Together | 7,254 ms | 602 / 486,048 | 15 | Fail |
| Interactive | 400 ms apart | 6,202 ms | 157 / 570,256 | 0 | Fail |
| Producer reserve | 400 ms apart | 6,202 ms | 0 / 566,544 | 487 | Fail |
| Producer reserve | Together | 7,460 ms | 2,944 / 485,712 | 352 | Fail |
| Producer reserve | 400 ms apart | 6,204 ms | 1,442 / 567,360 | 43 | Fail |
| Producer reserve | 400 ms apart | 6,204 ms | 146,817 / 593,968 | 13,851 | Fail |

The first two runs each passed 57 rounds with all 50 players advancing.
Withdrawal cleared the players within 85 and 81 ms respectively. In the
first simultaneous start, 200 of the 602 misses occurred during the join
period. In the next pair, interactive timing missed 157 tone checks. With
the reserve, no player missed a tone but 487 stage gaps exceeded 150 ms.
Passing the viewer checks alone would have hidden that failure.

For the final three trials we logged the intervals in which the
worklets reported long gaps. In the simultaneous start all 352 severe
gaps were reported between 10.285 and 11.850 seconds into measurement.
The last viewer verified the gallery at 11.546 seconds. In the next
gradual start the 43 severe gaps were reported between 78.743 and
80.234 seconds, well into playback. These are the controller's
observation times. In the last trial the M4 Max had 2.32% median CPU
idle. There were 89 frozen stage video paths and 13,851 stage gaps over
150 ms.

**Fifty viewers remain unqualified.** Even the two passes exceeded
three seconds to a verified gallery at p95 and missed the 25% spare CPU
target. Separate the producer and stage from the player machines. Repeat
gradual and simultaneous joins, measure startup with the programme
already live as well as from cold and verify actual speech and lip sync
before increasing the audience.

[All 13 reports, including failures, and replay totals](evidence/programme-audio-20261213.json)
identify the binaries and fixture bundles. The first five runs used
the probes and started audience counters after everyone saw the gallery.
The other eight included the earlier checks. See the [rehearsal guide](../experiments/meeting-audience/README.md#count-simultaneous-decoders-on-separate-machines).
Private counters, scan results and build logs are under
`kithmoot-audio-continuity-20261213`. The generated media was discarded.

## Cold and live starts

We measured from Watch to the first picture with every camera marker
and microphone tone. All ten Chromium players joined together on the
same M4 Max as the generated stage and Sapflow. The live comparison
gave the producer nine seconds before anyone pressed Watch. We kept
the startup delay separate from each player's timer.

The first cold whole-segment player saw two missing manifests. At
3.10 seconds its playlist contained seven gaps and one playable
two-second segment. It played at 3.41 seconds, ran out of media at
5.29 seconds and received the next playlist at 6.10 seconds. Some
players only started after that update. The live control started in
610 ms or less. Simply halving the keyframe interval and trying to
start earlier with whole segments left at least one player without a
verified gallery after 30 seconds.

With low-latency parts, the prototype proxy now shares the first wait
for a manifest across the event. It checks Sapflow locally every
100 ms for about three seconds on a 404. The same cancellation rules
apply to the wait and to the media. The player keeps its usual retry
policy and four-second live target. Two seconds remains the default
video keyframe interval. One second is an explicit publisher option.
We have yet to measure the cost in picture quality at a fixed bitrate.

The four-seat runs requested 15 seconds after everyone joined. The
sixteen-seat runs requested 60. The gallery column gives p95, which is
the slowest of ten players. CPU is median idle across the host. The
host also ran unrelated work, so these comparisons cannot isolate
the effect of one change.

| Stage | Packaging and keyframe interval | Join | Gallery | Missing tones / checks | CPU idle | Result |
| ---: | --- | --- | ---: | ---: | ---: | --- |
| 4 | Whole, 2 s | Cold | 6,408 ms | 32 / 6,152 | 11.8% | Fail |
| 4 | Whole, 2 s | Live | 610 ms | 0 / 6,004 | 5.42% | Pass |
| 4 | Parts, shared wait, 2 s | Cold | 2,854 ms | 0 / 6,000 | 32.22% | Pass |
| 4 | Parts, shared wait, 1 s | Cold | 2,098 ms | 0 / 6,008 | 38.8% | Pass |
| 4 | Parts, shared wait, 1 s | Live | 705 ms | 0 / 6,072 | 40.76% | Pass |
| 16 | Parts, shared wait, 1 s | Cold | 2,098 ms | 30,459 / 96,400 | 4.93% | Fail |
| 16 | Parts, shared wait, 1 s | Live | 1,208 ms | 16,984 / 98,160 | 9.3% | Fail |

Both sixteen-seat trials lost audio after the gallery appeared. The
stage recorded 8,756 and 6,029 gaps over 150 ms respectively across
its audio paths. Each reported 270 frozen video paths. Starting the
programme earlier did not restore continuity. The next comparison
needs separate stage and audience machines with measured spare CPU.
The three-second startup target alone cannot qualify a room.

[Run summaries and build identities](evidence/programme-start-20261213.json)
include the failed trials and the earlier experiments with client
retries. The [rehearsal guide](../experiments/meeting-audience/README.md#count-simultaneous-decoders-on-separate-machines)
covers both controls. Private counters and logs are retained under
`kithmoot-audience-start-20261213`.

## Video delivery and stage audio

We tested the [generated video track](realtime-call-adapter.md#decoded-video-delivery)
with all 16 participants on the M4 Max. Each run requested 240 remote
camera paths, 30 presentation paths, ten simultaneous Chromium viewers
and 60 seconds of playback after everyone saw the gallery. The producer
used one-second keyframes and Sapflow low-latency parts. The remote
viewers ran on an M1 through private loopback forwards. Hardware
playback was disabled. Other workloads shared both computers.

| Video path | Viewers | CPU idle M4 / M1 | Stage gaps over 150 ms | Frozen video paths | Audience tone misses |
| --- | --- | --- | ---: | ---: | ---: |
| Generated trial | M1 | 2.37% / 2.67% | 5,911 | 270 | 61,502 / 96,960 |
| Canvas trial | M1 | 0.35% / 5.66% | 2,287 | 270 | Timed out |
| Generated trial | M4 Max | 3.7% / — | 4,217 | 0 | 8,440 / 96,832 |
| Generated final | M1 | 13.11% / 6.92% | 1,485 | 26 | 10,906 / 96,528 |

The first two attempts left under 3% median spare CPU on the stage
host. The canvas run timed out before all viewers confirmed the
gallery. Four stage observations also lacked the expected visible
edge of a presentation. No private red centre was observed. In the
same-host trial all stage video paths advanced while the audio still
broke up. Neither a quick first picture nor advancing video establishes
audio continuity.

In the final run the slowest viewer verified the gallery after 2.591
seconds. We recorded 15 missing edge observations, 26 frozen video
paths and 1,485 stage audio gaps over 150 ms. No red centre was
observed. All four runs failed. Repeat with spare capacity on both
machines before increasing the number of viewers.

The [run summaries and checksums](evidence/programme-video-20261213.json)
distinguish the development trials from the final build. The renderer
comparison uses the same input on both paths. The conference trials
saw different machine loads and cannot establish a relative capacity.
Private counters and logs are under `kithmoot-stage-budget-20261213`.

## Checking brief pauses during a full stage

A five-second average can hide a pause longer than the operator's 80 ms
audio deadline. The test operator now schedules a 10 ms timer and counts
callbacks more than 20, 80 or 150 ms overdue. Each callback counts once
per threshold crossed, even if it missed many ticks. These are scheduling
delays, not measurements of packet age or proof that the operator caused
a dropout. No timer runs in the production operator.

For an audio or stage run, compare `measurement.operatorTimer` with
`measurement.audienceTiming.gapWindows` when available. The peak time
marks the delayed callback relative to the operator's start snapshot.
The browser checks begin after that snapshot returns over IPC. Worklet
reports can arrive in a later sample. Look for overlapping intervals,
without assuming exact clock alignment. A missing interval, including
a gap after the 24 retained periodic snapshots, gives a null summary.

We repeated the full gallery with 16 speakers and two protected shares
on the M4 Max. Each trial requested a cold simultaneous join, one-second
keyframes, low-latency parts and 60 seconds after the last verified
gallery. The first two trials preceded the timer. The following two
used the same operator timing code with the summary computed afterwards
from the saved intervals. No media settings or pass thresholds changed.

| Audience | Median CPU idle M4 / M1 | Gallery p95 | Longest timer delay | Stage gaps over 150 ms | Missing tones / checks | Result |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| 10 on M1 | 48.75% / 0% | 2,672 ms | — | 0 | 6,872 / 97,024 | Fail |
| 10 on M4 | 42.69% / — | 2,110 ms | — | 131 | 236 / 96,176 | Fail |
| 10 on M4 | 33.70% / — | 2,108 ms | 20.39 ms | 0 | 0 / 96,016 | Pass |
| 10 on M4 | 30.73% / — | 2,003 ms | 53.70 ms | 0 | 0 / 96,176 | Pass |
| 25 on M4 | 4.44% / — | 2,206 ms | 6,636.38 ms | 7,199 | 132,995 / 241,712 | Fail |

The remote run lost audience sound while the stage had no late audio or
long gaps. With ten local viewers the first trial lost sound, followed
by two passes. Even the second pass had 34 stage gaps over 20 ms. Both
observation windows containing those gaps overlapped a timer delay over
20 ms. Neither pass had a missing audience tone, a stalled player, a
frozen stage path or a callback over 80 ms late.

With 25 viewers the first verified gallery still arrived quickly. During
playback 41 callbacks ran more than 80 ms late. All 270 stage video paths
froze at least once. There were 105 missing presentation edge observations
and no exposed red centre. Other tasks shared the M4 Max. We cannot
attribute the change to the viewer count alone or infer a safe capacity.
Repeat with separate, lightly loaded viewer hosts before advancing to 50.

[Five trial summaries and checksums](evidence/programme-operator-20261213.json)
cover generated media only. Private results are under
`kithmoot-forwarded-speech-20261213`.

## Speech during bursts of camera traffic

When the native transport delivers a long series of callbacks in one
turn, the 4 ms batching timer can run after the 80 ms speech deadline.
The forwarder now checks the same due time on each valid incoming
datagram. If a batch is due it flushes before the next fanout. A quiet
link still uses the timer. Video stays synchronous and keeps its deadline
from the original arrival. If a publisher leaves, queued speech from the
old connection is discarded, even when a new connection uses the same IDs.

We compared the original and revised forwarders in Node on an M4 Max.
One microphone queued speech for 15 recipients before 16 simulated
cameras each sent a 50,000-byte sealed keyframe in five fragments.
Each fragment went to 15 recipients. We alternated the order of the two
implementations across six repetitions. The slow case used a synchronous
80 microsecond wait per send. This exercises one sustained callback burst
without a network or decoders. Times are medians to the last successful
send in each burst.

| Work per send | Flush trigger | Speech delivered | Video delivered | Last speech | Last video |
| --- | --- | ---: | ---: | ---: | ---: |
| None | Timer | 90 / 90 | 7,200 / 7,200 | 4.43 ms | 0.81 ms |
| None | Timer or arrival | 90 / 90 | 7,200 / 7,200 | 4.80 ms | 0.84 ms |
| 80 µs | Timer | 0 / 90 | 7,200 / 7,200 | — | 106.49 ms |
| 80 µs | Timer or arrival | 90 / 90 | 7,200 / 7,200 | 6.60 ms | 109.88 ms |

The [regression test](../src/realtime/forwarder.test.ts) advances just
the forwarding clock during a burst and checks each recipient's deliveries
and original deadlines. The change cannot interrupt an individual slow
send, unblock a saturated host or recover speech delayed before arrival.

The initial stage health check timed out in **all five combined trials**.
The ten requested viewers never started. The machine also ran unrelated
workloads. Median spare CPU was 0.65% with the original operator and
0.67% with the revised one. We discarded three other implementations
that deferred video or both media types to later event loop turns.
In those runs the median path decoded four video frames or fewer before
timeout. The [results and checksums](evidence/programme-audio-burst-20261213.json)
include those failures.

A separate 16-seat run reached measurement with 3.9% median CPU idle
and failed with 495 stalled audio path observations. All 270 video paths
froze at least once. Both video output modes passed the two-, four- and
eight-person browser calls and the four-seat protected stage. Repeat
the full stage on an idle machine before drawing conclusions about
conference quality. Private logs are under
`kithmoot-stage-dispatch-20261213`.

## Following one microphone into the producer

On 13 December we followed the first presenter's microphone through
the second participant's Opus decoder. The
[optional timing probe](../experiments/meeting-audience/README.md#forwarded-stage-and-audience-in-one-run)
matches individual packets on a single stage host. It includes startup.
Audience measurements begin separately on each viewer's first verified
gallery. Both share changes and all 16 microphones stayed in the test.

On the first 25-viewer trial, **538 of 3,355** sends took more than 200 ms
to reach the forwarder's receive callback. All 3,355 reached the producer
browser. Only 2,817 entered its decoder. The slowest matched send took
1,433.7 ms to reach the operator. After that callback the longest measured
wait to hand a packet back to the channel was 39.6 ms. These are different
intervals. An operator can meet its own 80 ms residence deadline while
speech is already stale on arrival.

With ten viewers on the other Mac, the producer decoded all 3,438 traced
packets. Capture to decoder output took 33.8 ms at p95. No stage path
froze or had a resumed audio gap over 150 ms. The audience still had 20
stalled playback windows and 5,614 missing microphone tones. The audience
Mac had 3.78% median CPU idle. The trace covers only the stage input.
It cannot establish what a viewer heard.

### Comparing batch intervals

The stage ran on the M4 Max. Each cold join requested 60 seconds of
playback after the last viewer verified the gallery. The table shows p95
durations for the same generated microphone. The first interval includes
the sender channel, transport, native processing and scheduling of the
incoming callback. The second ends at the forwarder's accepted send.
The third ends at delivery to the producer browser. The last covers
WebCodecs submission to output for surviving packets. Do not add these
percentiles.

| Viewers M4 / M1 | Batch | CPU idle M4 | Send to operator | Inside operator | To browser | Decode | Stage gaps over 150 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 / 10 | 4 ms | 51.27% | 3.8 ms | 4.6 ms | 0.5 ms | 0.3 ms | 0 |
| 25 / 0 | 4 ms | 4.48% | 377.5 ms | 6.3 ms | 2.2 ms | 0.7 ms | 11,010 |
| 25 / 0 | 8 ms | 11.36% | 1,341.3 ms | 8.7 ms | 1.2 ms | 0.4 ms | 6,628 |
| 25 / 0 | 4 ms | 3.33% | 1,253.4 ms | 7.4 ms | 1.3 ms | 0.5 ms | 7,161 |
| 25 / 0 | 8 ms | 16.02% | 13.5 ms | 8.7 ms | 1.0 ms | 0.4 ms | 84 |
| 8 / 2 | 4 ms | 34.70% | 7.9 ms | 5.1 ms | 0.7 ms | 0.3 ms | 222 |
| 10 / 0 | 4 ms | 29.09% | 9.6 ms | 5.1 ms | 0.8 ms | 0.3 ms | 0 |

The 8 ms experiment reduced accepted sends from 6,103–6,181 per second
to 5,592–5,633. All four 25-viewer trials failed. The machines had other
workloads, and none of these four trials retained 25% idle CPU. Keep the
4 ms window. To separate channel delay from native callback scheduling,
time ingress before the handoff to JavaScript on an isolated operator.


### Checking stage and viewer results separately

Splitting the viewers eight and two gave a clean audience sample but
222 resumed stage audio gaps over 150 ms. The M1 had 0.29% median CPU
idle. Moving all ten viewers to the M4 gave one passing minute with
no stage gaps over 150 ms, frozen video paths, stalls or missing tones.
The producer decoded all 3,323 packets from the sampled microphone.
The gallery opened in 2,204 ms at p95. The hosts were shared and load
changed between runs. This does not establish a viewer limit.

An early four-person check matched only 22 of 496 decoder outputs by
timestamp. WebCodecs can reconstruct the output clock. Matching each
generated 20 ms Opus input to the next output in order matched all 496
on repeat and all 697 in the four-seat, two-camera check. This assumption
is specific to the generated stream.

[Measurements and checksums](evidence/programme-flight-20261213.json)
cover all eight full-stage trials, including the untraced baseline.

## Separating the transport callback from the stage

On 14 December we tested the gap before the operator handles an incoming
packet. In two 16-seat trials with 25 Chromium players on the M4 Max,
the native callback received every sampled microphone packet within
43 ms of the sender handing it to the channel. The longest waits from
that callback to the JavaScript router were 346.8 and 299.4 ms.

| Trial | Packets timed | Send to native p95 | Callback to router p95 | Inside router p95 | Callback waits over 200 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Native timing | 3,373 | 3.0 ms | 40.8 ms | 5.7 ms | 13 |
| Native timing and send cost | 3,363 | 3.2 ms | 30.8 ms | 5.4 ms | 14 |

The disposable binding recorded a monotonic clock reading on receipt
of a binary message and computed elapsed time while preparing the
JavaScript arguments. The fixture subtracted this duration at JavaScript
entry. Any intervening scheduling delay is charged to the first interval.
This measures callback backlog on this host. It does not distinguish CPU
scheduling from transport work, or establish behaviour over the internet.

In the second trial the operator spent 31.94 of 39.70 active event loop
seconds in synchronous send calls. This includes pauses during a call.
The rehearsal now measures that cost with the ordinary pinned binding.
The native timing patch was only used for diagnosis.

### Experiments rejected

- Sending video to eight recipients per event loop turn left 8,410
  speech gaps over 150 ms. All 270 video paths froze during the run.
- Combining small video and audio frames in 1,150 bytes still left 870
  long gaps. Increasing the envelope to 4,096 bytes roughly halved the
  send count in one trial. It still missed 446 tones. A repeat under load
  missed 31,047 and failed the clock check. Extending the wait to 8 ms
  missed 4,469. These formats were confined to the trial.
- Four transport processes with a single router refused 70,440 sends
  during measurement. A further 3,672 accepted packets failed or expired
  in the workers. Counting submissions alone would hide this loss.

Keep the current wire format, four millisecond audio window and single
operator. None of the experimental alternatives qualified. The trials
ran under different background loads, so the counts cannot rank their
steady-state capacity.

### Moving all stage browsers off the runner

The [combined rehearsal](../experiments/meeting-audience/README.md#forwarded-stage-and-audience-in-one-run)
can now put all the stage clients, including the producer, on a second
browser. On two Macs the four-person stage passed. With the M4 running
16 stage clients and 25 viewers the M1 still had to run the operator,
encoder and origin. Every viewer reached the gallery. A later check
timed out. Median idle CPU was 0.47% on the M1, and the operator missed
a timer by 23.7 seconds. A complete playback report was unavailable.

On the M4 alone, using a separate stage browser, both ten-viewer runs
passed. Both 25-viewer runs failed. The final pair used the checked-in
send timer with the reviewed native sources. Each viewer checked 16
tones every 100 ms, starting on its own first verified gallery. We
continued for a minute after the last verified gallery.

| Viewers | Gallery p95 | Time inside sends | Slowest send | Missing tones / checks | Stage gaps over 150 ms |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 2,009 ms | 19.93 s | 5.96 ms | 0 / 96,128 | 0 |
| 25 | 2,405 ms | 34.39 s | 78.11 ms | 8,600 / 241,568 | 1,968 |

No viewer stalled in this pair. Neither run froze a video path. A
playback progress check alone would have missed the audio failure.
Separate the encoder and origin from the operator on hosts with spare
capacity before drawing conclusions about sustainable audience size.

[Aggregate results and checksums](evidence/programme-ingress-20261214.json)
include setup failures. The transport experiments and original native
trace remain private in the run evidence under
`kithmoot-stage-ingress-20261214`. The temporary builds were discarded.

## Forwarder on a separate Mac

On 14 December we put only the forwarding service and its test controller
on the M1. The M4 Max ran all sixteen generated stage clients, both
protected presentations, FFmpeg, Sapflow and 25 simultaneous Chromium
viewers. Signalling used a private tunnel. Media used direct ICE. The
temporary controller passed generated client public keys and a disposable
namespace to the M1, which generated its own operator key. Both machines
were shared.

Every viewer reached the gallery. The first screen check timed out.
Median idle CPU was 5.97% on the M1 and 16.84% on the M4. One operator
timer ran 9.76 seconds late. The slowest individual send was 55 ms. In
the interval containing the longest slip, 46,430 sends took a combined
88 ms, including refusals. The router reported 77,868 dropped datagrams
in that interval. We still need to establish where the rest of that
interval went. A four-person run with ten players had no long stage
gap but every viewer missed the same two microphone tones together.

### Keeping the evidence from a failed scene

The stage now reuses one cleared canvas per listener for video checks.
In 120 pairs of 17 generated Chromium feeds the median time to sample
the pictures fell from 1.2 ms to 0.4 ms. All 270 video paths still get
checked. A failed scene retains partial per-player readings, including
players that never saw the gallery. On the M4 alone, a first-share
timeout left readings for all 25 players. Every one had waited for media at
least once. Median idle CPU was 1.71%.

We also tested [shorter mixer restarts](stage-listening.md#recovering-after-a-long-gap)
on the M4. The following runs used one-second keyframes, low-latency
parts and a full minute after the last verified gallery. Each player
listened for every microphone from its own first verified gallery.

| Players | Restart | Median idle CPU | Gallery p95 | Missing tones / checks | Stage gaps over 150 ms |
| ---: | --- | ---: | ---: | ---: | ---: |
| 10 | Original | 31.28% | 1,994 ms | 36 / 96,016 | 11 |
| 10 | Original | 6.85% | 2,343 ms | 7,267 / 96,272 | 3,998 |
| 10 | Shorter | 36.00% | 1,909 ms | 175 / 96,000 | 0 |
| 25 | Shorter | 1.69% | 2,403 ms | 106,728 / 241,040 | 17,569 |

All four runs failed the audience sound check. None reported a viewer
stall. Changing background loads prevent a comparison of the mixer
settings here. Use the matched replay for that comparison. Before
increasing the audience, repeat on machines with measured CPU reserve
for the operator, encoder and viewers throughout the run. Include short
interruptions in the producer inputs even when stage gaps stay under
150 ms.

[Results and checksums](evidence/programme-operator-20261214.json) include
all attempts. The temporary two-host scripts, original reports and mixer
replay are retained privately under `kithmoot-stage-operator-20261214`.

## Keeping the broadcast complete while the stage pages

In the [local audience rehearsal](../experiments/meeting-audience/README.md)
we sent the producer all 15 remote cameras. The other 15 people each
received the next four cameras. This kept all 16 faces in the broadcast
and reduced the number of remote camera feeds from 240 to 75. All 240
microphone paths and 30 protected share paths, including share audio,
remained active. After the measurement a listener changed page, hid all
cameras and restored the first page while a second listener kept watching.

The M4 ran a separate browser for the stage, the operator, the encoder
and local viewers. Each viewer checked every generated microphone tone
every 100 ms from its first verified gallery. These simultaneous starts
used the original player, one-second keyframes and low-latency parts.
We measured at least a minute after the last viewer saw the gallery.

| Viewers | Other listeners' cameras | Stage download | Gallery p95 | Missing tones / checks | Median idle CPU |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 15 | 36.91 Mbit/s | 2,106 ms | 0 / 96,000 | 22.33% |
| 10 | 4 | 22.43 Mbit/s | 1,905 ms | 0 / 96,000 | 45.47% |
| 25 | 15 | 36.89 Mbit/s | 2,190 ms | 141 / 240,464 | 15.56% |
| 25 | 4 | 22.44 Mbit/s | 2,266 ms | 43 / 240,688 | 23.20% |

Paging saved about 39% of aggregate stage download. Both 25-viewer
runs still failed the sound check. CPU load varied between runs.

We then admitted one viewer every 400 ms. On a cold start the
four-second live target could land in a gap before the first playable
fragment. In a ten-viewer trace three players stalled. Choosing the first
playable fragment before hls.js starts loading cleared all three stalls
in the repeat. A Chromium regression checks both that case and a playlist
where the normal live target is already playable.

With 15 viewers on the M4 and ten on the M1 over a private tunnel,
two runs missed 1,850 and 2,084 tones. Choosing the first playable
fragment brought that down to 928 and 685 in two further runs. In
those two runs all misses were on the M1. In a separate trace, new
media appeared in the playlist while some players stopped requesting
it for about six seconds. A run with all 25 on the M4 still saw an
early viewer stall. An earlier local attempt stopped during setup
when a peer closed.

A three-second buffer cap still missed tones in both runs. Restarting
an idle player passed once and failed on repeat. Loading a single
complete segment during recovery also failed. Starting every player
in whole-segment mode against the low-latency playlist left some
viewers without a gallery. We discarded those approaches.

For a viewer who can already start four seconds behind live, we tried
fetching complete segments from the start. That cleared the later
stalls on the M1 in two runs. Early viewers still stalled on the M4.
A browser trace showed the hls.js interstitial scheduler replacing the
chosen first fragment with a gap when the media element attached late.
The rehearsal carries a single programme with no interstitials, so we
disabled that scheduler. We kept the original wait for whole-segment
origins after an early start there led to a pause in both capture formats.

Both 25-viewer repeats with the revised player passed. All 25 players
advanced in every concurrent sampling window. Across the two runs
they missed none of 525,904 tone checks. The 95th percentile time to
the first complete gallery was 1,208 and 1,209 ms. Withdrawal cleared
the players in 83 and 65 ms, including the paused viewer.

At 50 viewers we kept ten on the M1 and put 40 on the M4. Neither
run had a playback stall. The first missed eight of 574,992 microphone
checks, with as few as 45 players advancing together in one window.
The repeat missed four of 576,000 during joins. The producer measured
three and four audio gaps over 20 ms respectively. These runs failed.

Moving five more viewers to the M1 gave 35 on the M4 and 15 on the
M1. We missed 3,926 of 580,112 checks and then 36,237 of 577,792.
The stage recorded 3,441 audio gaps longer than 150 ms on the second
run. Median idle CPU on the M4 was 16% and 13%. The two Macs shared
other work. We need independent capacity for the operator, encoder
and players before drawing a limit from these measurements.

[Aggregate results and build identifiers](evidence/programme-gallery-20261214.json)
include unsuccessful trials. The ten-viewer instrumented checks used
15 seconds and the longer runs requested 60. The stage used synthetic
media and simulated permissions. We did not test physical microphones,
speakers, public delivery or audience admission. Private reports are
under `km-producer-gallery-20261214`.

## Fifty viewers with browser decoder measurements

We used the paged sixteen-person stage above with one-second keyframes,
low-latency Sapflow and stock FFmpeg 8.0.1. For 50-viewer trials the
M4 Max ran the operator, stage, origin and 40 audience players. The M1
ran ten more. We checked each player for 1280 × 720 video, all 16
microphone tones and both protected shares in turn. We requested a minute after the last gallery.
The tests kept the audio output disabled on both Macs.

### Encoder placement

A temporary adapter sent only the generated programme to a publisher
on the M1 over private loopback tunnels. RTMPS returned to the same
Sapflow on the M4. The first 50-viewer run and a control with everything
except ten viewers on the M4 passed. The second split run missed 611
tone checks. The M1 had 3.92% median idle CPU and all ten viewers there
reported waiting with more than three seconds buffered. Three early
viewers on the M4 ran out of media. We kept the encoder on the M4 for
the remaining tests.

### What the players displayed

Chromium Headless Shell reported software decoding on both hosts.
On the M4, the 40 viewers dropped 12,501 of 89,336 video frames in a
run that passed the continuity checks. In full headless Chromium the
decoder reported platform playback. The corresponding losses were
164 of 89,242 and 35 of 88,605 in two runs. The decoder flag does not
measure energy use. We did not change the player, source bitrate,
resolution or viewer count between those three runs.

All 50 players advanced without a missed microphone check in each of
the three runs. Both full-browser runs still failed the stage check.
All 150 and 225 audio gaps over 150 ms occurred during viewer setup,
before the producer began. Peak operator timer delays reached 218 and
283 ms. The rehearsal now prepares up to four pages at a time while
the stage continues running. This limits simultaneous navigation and
meter setup. It leaves the timing of Watch clicks under separate control.

Two initial repeats with that change passed. We then added a timer for
buffering, including any unfinished wait when sampling stops. The
following runs used the [full browser on both hosts](../experiments/meeting-audience/README.md#count-simultaneous-decoders-on-separate-machines).
Gradual joins were one click every 400 ms. A burst issued all 50 clicks
together after preparing the pages.

| Join | Scripts | Gallery p95 | Buffering p95 | Lowest fps | Longest frame gap | Missing tones | Result |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| Gradual | Plain | 914 ms | 0.00% | 26.7 | 93 ms | 0 / 572,944 | Pass |
| Gradual | Plain | 915 ms | 0.00% | 28.0 | 101 ms | 0 / 571,168 | Pass |
| Burst | Plain | 2,428 ms | 7.91% | 27.1 | 4,975 ms | 4,127 / 483,024 | Fail |
| Gradual | gzip | 912 ms | 0.00% | 28.8 | 101 ms | 0 / 573,648 | Pass |
| Gradual | gzip | 911 ms | 0.00% | 28.4 | 107 ms | 0 / 572,256 | Pass |
| Burst | gzip | 2,463 ms | 7.54% | 27.6 | 4,634 ms | 5,038 / 489,824 | Fail |
| Burst | gzip | 2,545 ms | 7.71% | 27.3 | 4,724 ms | 5,344 / 485,280 | Fail |

In the first burst, five players waited for new media for about five
seconds. A separate trial began publication six seconds before the
burst. The first attempt lost a peer during setup. On the repeat, no
player waited but 766 tone checks failed. Another experiment waited
for nearly two seconds of complete segments before starting the cold
stream. Both bursts still missed tones and the gallery p95 exceeded
3.7 seconds. We dropped that experiment.

The server now compresses the three fixed JavaScript files once before
the meeting opens. On the final build their combined size went from
753,174 to 226,502 bytes per new viewer when gzip was accepted. That saves
about 1.05 GB at 2,000 fresh loads. The media rate is unchanged. The
comparison cannot establish a causal effect on sound.

A longer gradual run reached all 50 players in all 114 common sampling
windows over two minutes. It missed none of 1,053,360 tone checks.
With the same startup policy, two of ten Headless Shell players ran
out of buffered media in a separate test. They waited up to 3.87 s.

### Keeping the first viewers playing

With one-second segments the player now lets the playlist advance
until it contains at least 1.55 seconds of playable media at startup,
then requests complete segments. With a part every 200 ms that usually
means one full segment and three parts. This only changes cold starts
where the normal four-second target still falls in a gap. Long segments
can still use parts. A browser regression starts with just 1.5 seconds
available and checks the first request after the next playlist update.
It also checks a mature stream and a cold stream with two-second segments.

Two preliminary bursts showed no buffering after this change but lost
687 and 1,410 microphone checks respectively. A third attempt lost a
peer during setup. The final build used the same 1.55 second threshold.
The first row used Headless Shell with six viewers on the M4 and four
on the M1. Both machines used full Chromium for the 50-viewer rows.

| Viewers | Join | Gallery p95 | Buffering p95 | Lowest fps | Missing tones | Result |
| ---: | --- | ---: | ---: | ---: | ---: | --- |
| 10 | Gradual | 2,204 ms | 0.00% | 29.2 | 0 / 98,608 | Pass |
| 50 | Gradual | 1,410 ms | 0.00% | 25.7 | 0 / 574,512 | Pass |
| 50 | Gradual | 1,413 ms | 0.00% | 27.1 | 0 / 574,848 | Pass |
| 50 | Cold burst | 3,430 ms | 0.00% | 29.1 | 596 / 496,288 | Fail |
| 50 | Live burst | 2,009 ms | 0.00% | 27.1 | 1,635 / 489,648 | Fail |

The live burst gave the publisher six seconds before the Watch clicks.
We still lack sustained headroom. On the final gradual 50-player repeats
the M4's median idle CPU was 19.89% and 18.14%, below the 25% target.
These machines also ran unrelated work. The next test needs dedicated
viewer capacity separate from the live stage and origin.

[Aggregate results including failed runs](evidence/programme-encoder-20261214.json)
give the builds, browser observations and per-host totals. Private reports
are under `km-split-encoder-20261214`. These generated sources and simulated
permissions cannot establish live speech quality, physical-device playback,
real audience authorisation or sustained capacity.

## How long a screen change takes with fifty viewers

The meeting can sound continuous and still lag behind the stage. We now
time each change separately from the command to the producer until each
player confirms the new picture, covered centre, selected screen tone,
absence of the previous screen tone and all sixteen microphones. The
controller uses one clock. Its times include the 100 ms polling interval
and the return journey from remote players. They measure the delay in
changing the programme scene. Camera capture, speaker playback and
physical display timing need separate measurements.

We kept the paged sixteen-person stage, two protected shares, 720p
programme, stock FFmpeg 8.0.1, low-latency Sapflow and full headless
Chromium. We used generated media with sound output disabled and
simulated permission to broadcast. The M4 Max ran the stage, forwarding
service, producer, encoder and origin. The M1 ran a second viewer
browser via a private tunnel. Other workloads varied on both Macs.

### Separating audience work from the stage

With all ten viewers on the M1, a one-minute simultaneous start passed
96,704 microphone checks. The gallery p95 was 3,363 ms, above the
three-second goal. At 50 we initially put 40 viewers on the M4 and ten
on the M1. In two 45-second bursts, the default launch missed 553 tone
checks and launching just the M4 viewer browser at nice 12 missed 20.
Preloading the player script before Watch still missed 35, 125 and
1,323 checks in three shorter tests. The script remains opt-in.

Clamping all 40 viewers on the M4 to the macOS utility class left no
producer gaps over 20 ms, but those players recorded 197 and 278 stalls.
Restricting the clamp to ten viewers still left 310 and 275 stalls,
all on those ten. We also tried the light player bundle. All three
trials missed tones, and M4 median idle CPU fell as low as 0.3%.
We kept the full bundle. The trials cannot isolate the effect of
the bundle from other work.

### Moving closer to live

With the M4 viewer browser at nice 19 and a six-second head start
for the producer, 50 simultaneous viewers passed the 30-second sound
and picture checks. Both screen changes took over six seconds for all
50 viewers. A 2.7-second playback target brought both p95 times below
five seconds. The player now targets 2.5 seconds behind live on short
segments with low-latency parts. The startup reserve stays at 1.55
seconds. Longer segments and whole-segment streams keep the four-second
target. The browser test checks the actual fragment selected in each
short and long low-latency case.

For the following one-minute tests we launched a separate full Chromium
server on the M4 using `nice -n 19`. The M1 viewer server ran at normal
priority. Cold and live joins clicked Watch simultaneously. Live joins
gave publication six seconds to start. Gradual joins were 400 ms apart.
Timing requires a gallery p95 within three seconds, each change p95
within five seconds and p95 buffering at most 0.5%. Continuity covers
the stage and every viewer, including early arrivals.

| M4 / M1 | Join | Gallery p95 | Share p95, first / second | Missing tones / checks | Continuity | Timing |
| --- | --- | ---: | ---: | ---: | --- | --- |
| 40 / 10 | Cold | 2,837 ms | 3,234 / 3,299 ms | 0 / 483,616 | Pass | Pass |
| 40 / 10 | Live | 1,384 ms | 4,683 / 4,716 ms | 377 / 485,984 | Fail | Pass |
| 40 / 10 | Gradual | 1,412 ms | 3,889 / 3,873 ms | 0 / 570,336 | Pass | Pass |
| 34 / 16 | Live | 1,635 ms | 4,616 / 4,637 ms | 81 / 489,856 | Fail | Pass |
| 34 / 16 | Cold | 3,043 ms | 3,464 / 3,510 ms | 0 / 485,776 | Pass | Fail |
| 34 / 16 | Live | 1,984 ms | 5,279 / 5,263 ms | 456 / 488,016 | Fail | Fail |
| 34 / 16 | Cold | 3,376 ms | 3,991 / 3,923 ms | 103 / 489,888 | Fail | Fail |
| 30 / 20 | Live | 2,246 ms | 5,180 / 5,197 ms | 7 / 489,296 | Fail | Fail |
| 30 / 20 | Cold | 3,557 ms | 4,061 / 4,177 ms | 174 / 497,040 | Fail | Fail |
| 40 / 10 | Live | 1,728 ms | 4,681 / 4,707 ms | 153 / 484,496 | Fail | Pass |
| 40 / 10 | Cold | 2,918 ms | 3,376 / 3,310 ms | 1,454 / 482,976 | Fail | Fail |
| 40 / 10 | Gradual | 1,512 ms | 3,851 / 3,910 ms | 0 / 570,976 | Pass | Pass |

Both gradual runs passed all 1,141,312 microphone checks between them.
One simultaneous cold start met both targets. We have yet to repeat
that result reliably. The two live 40 / 10 runs confirmed both changes
within 4.8 seconds on every viewer. They also had 16 and 12 producer
audio gaps over 20 ms respectively, with missed tones on both machines.

On the last cold start, all six stalls and 1,454 missed tone checks were
on the M1. Its median idle CPU was 6.37%. The producer had no audio gap
over 20 ms. Buffering p95 was 1.73%. A single average across the audience
would obscure the difference between these failures.

[Aggregate measurements and build identities](evidence/programme-burst-20261214.json)
include the failed playback trials. Two earlier launcher errors stopped
before playback and are excluded. The private reports are under
`km-burst-20261214`. Follow the [viewer setup](../experiments/meeting-audience/README.md#count-simultaneous-decoders-on-separate-machines)
to repeat these checks. Keep simultaneous cold and live joins at 50
open until tested with sustained capacity on independent viewer hosts.
No run here qualifies physical speech, audience admission or a public event.

## Pacing new viewers while chat and voting continue

On 15 December we tested an optional way to spread out the work of
starting players. Viewers can all click at once. Each gets a start time
no more than 1.25 seconds ahead or a suggestion to try again. The
[setup guide](../experiments/meeting-audience/README.md#spread-out-playback-starts)
covers the trade-off, cancellation and limits. Pacing is off by default.

### Two thousand HTTP readers

The M4 Max ran local Sapflow in whole-segment mode with a generated
720p24 picture, AAC sound and two-second segments. Stock FFmpeg 8.0.1
encoded the programme. Each HTTP reader had its own warmed connection
and a chat stream. The start requests ran alongside voting and chat.

At 1,600 starts per second all 2,000 slot requests succeeded. The
longest assigned wait was 1,216 ms. The initial playlist arrived within
1,237 ms at p95 and 1,298 ms at worst, including the wait. The readers
then checked a playlist for each of 30 consecutive segments, one
initialisation object and all 30 media objects. All 60,000 segment
hashes matched. The slowest segment wave took 350 ms at p95.
The media test took 59.034 seconds including startup.

All 40,000 deliveries from 20 writers arrived with 200 readers
reconnecting. Chat p95 was 54.1 ms. All 2,000 ballots were acknowledged
within 4,702 ms. Replaying them after restart preserved every receipt
and the signed result with no duplicates. The readers checked bytes.
They did not decode pictures or sound.

### Fifty simultaneous browser players

The M4 ran the 16-person stage with a four-camera page, all 15 remote
cameras at the producer, two protected presentations, low-latency Sapflow
with one-second segments and 40 full headless Chromium players at nice
19. The M1 ran ten more. Devices shared other workloads. We used
generated media and simulated broadcast permission with sound output
disabled. The stage and player checks continued during startup.

Cold runs started publication just before the Watch clicks. Live runs
gave it six seconds. Every row issued all 50 clicks together. Duration
is the requested time after all players verified the gallery. Rate is the
configured starts per second. Gallery and share times are milliseconds
at p95, using the slower of the two changes for the share column. Idle
is median CPU idle on the M4. The final column shows which checks failed.
Timing covers a three-second gallery, five-second changes and at most
0.5% buffering at p95. Continuity includes the stage and all players.

| Duration | Join | Rate | Gallery | Share | Missing tones / checks | Idle | Result |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | --- |
| 30 s | Live | Off | 2,247 | 4,950 | 855 / 246,320 | 18.2% | Continuity |
| 30 s | Live | 40 | 2,824 | 5,005 | 0 / 254,880 | 23.9% | Timing |
| 30 s | Cold | 40 | 3,111 | 4,153 | 9,758 / 244,992 | 4.3% | Both |
| 30 s | Cold | Off | 3,595 | 4,597 | 6,673 / 246,208 | 4.1% | Both |
| 60 s | Live | 50 | 2,017 | 5,055 | 18 / 486,352 | 13.2% | Both |
| 60 s | Cold | 50 | 2,928 | 3,418 | 0 / 485,136 | 10.8% | Pass |
| 60 s | Live | 40 | 3,303 | 6,091 | 181 / 492,976 | 8.1% | Both |
| 60 s | Cold | 40 | 3,200 | 3,795 | 144 / 485,040 | 5.9% | Both |
| 60 s | Live | 50 | 3,037 | 5,626 | 3,979 / 505,232 | 8.4% | Both |
| 60 s | Cold | 50 | 3,220 | 3,819 | 0 / 491,312 | 9.8% | Timing |
| 60 s | Live | 50 | 3,210 | 5,966 | 920 / 488,656 | 4.6% | Both |
| 60 s | Cold | 50 | 3,304 | 3,948 | 3,204 / 485,392 | 6.7% | Both |

Only one burst met both targets. Even then the M4 had 10.8% median
CPU idle against a target of 25%. In the last four runs the server
accepted all 50 starts each time, yet none repeated that result. The
changing load means we cannot isolate the effect of pacing.

We also ran two checks with all ten viewers on the M1 and the stage
on the M4. At one start per second, the server admitted two and asked
eight to retry. The rehearsal correctly failed. At 50 starts per second,
all ten joined. The gallery appeared in 1,551 ms at p95. The two
changes took 4,709 and 4,735 ms at p95. There were no stalls or missed
tones in 97,344 checks.

[Aggregate results and build identities](evidence/programme-starts-20261215.json)
include the failed runs. Repeat the 50-player bursts with dedicated
viewer machines separate from the stage and encoder before increasing
the audience. Real permissions, physical devices and listening tests
remain open.

## Hardware encoding on a Mac

The [programme receiver](call-studio.md#encoder-and-rtmps-publisher)
can ask FFmpeg to use Apple's VideoToolbox H.264 encoder. It first
checks that the Mac can encode a frame with those settings. Software
fallback is disabled in that mode. The existing x264 encoder remains
the default. This affects only the machine encoding the broadcast.

### Same input, two encoders

We ran stock FFmpeg 8.0.1 on an M4 Max three times per encoder with
the same 20-second fragmented MP4. It contained a generated moving
test pattern at 1280 × 720 and 30 fps, and a 440 Hz tone. We sent the
file to `encodeProgramme` as fast as it would read. Each run requested
4 Mbit/s, a two-second maximum keyframe interval and stereo AAC at
128 kbit/s. CPU time includes input decoding, audio and muxing.
Wall time is for processing the file, separate from live delay.

| Encoder | Median CPU seconds | Median wall seconds | Video Mbit/s | Structural similarity |
| --- | ---: | ---: | ---: | ---: |
| x264 veryfast | 3.87 | 0.60 | 4.13 | 0.9973 |
| VideoToolbox | 1.54 | 1.69 | 2.81 | 0.9946 |

The hardware path used 60% less FFmpeg CPU time on this clip. It took
longer to finish and produced a lower bitrate and slightly lower picture
similarity. The AAC bytes matched across all six files. None had B frames
or more than 60 frames between keyframes. The first input frame lasted
about 55 ms. The 30 fps filter produced 601 frames from 600, so we
compared all 601 decoded frames against the source with the same scale
and frame rate filter. These results cannot establish battery life,
speech quality or the legibility of a shared screen.

### Simultaneous Watch clicks

On 15 December we repeated the [start pacing setup](#pacing-new-viewers-while-chat-and-voting-continue)
with 50 starts per second, a one-second keyframe interval and both
protected shares. The M4 ran the 16-person stage, producer, encoder,
Sapflow and 40 full Chromium viewers. The M1 ran ten more. The first
row used just the ten M1 viewers and requested 30 seconds. All other
rows requested one minute after the last gallery confirmation.
The media was generated and the broadcast permissions simulated.
There was no hardware audio output.

VT means VideoToolbox. Live joins gave the producer six seconds before
the clicks. Cold joins did not wait. Target is the requested playback
distance from live in seconds. Gallery and share times are milliseconds
at p95. Share shows the slower of the two changes. Idle is median CPU
idle on the M4. A peer closed during one setup. The result column
identifies the failed checks.

| Encoder | Players | Join | Target | Gallery | Share | Missing tones / checks | Idle | Result |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | --- |
| VT | 10 | Live | 2.5 | 1,637 | 5,011 | 0 / 49,968 | 35.8% | Timing |
| VT | 50 | Live | 2.5 | 2,421 | 5,167 | 0 / 490,512 | 21.9% | Timing |
| x264 | 50 | Live | 2.5 | 2,202 | 4,883 | 0 / 488,112 | 17.6% | Pass |
| VT | 50 | Live | 2.1 | 2,355 | 5,095 | 97 / 487,632 | 22.8% | Both |
| VT | 50 | Cold | 2.1 | 3,106 | 3,585 | 0 / 486,704 | 21.5% | Timing |
| x264 | 50 | Live | 2.1 | — | — | — | — | Setup |
| x264 | 50 | Cold | 2.1 | 3,087 | 3,604 | 0 / 490,480 | 16.3% | Timing |
| VT | 50 | Live | 2.5 | 2,460 | 5,154 | 0 / 489,152 | 27.5% | Timing |
| x264 | 50 | Cold | 2.5 | 3,118 | 3,593 | 60 / 483,280 | 14.3% | Both |
| x264 | 50 | Live | 2.5 | 2,502 | 5,131 | 36 / 487,552 | 7.6% | Both |
| VT | 50 | Cold | 2.5 | 3,419 | 4,077 | 0 / 486,688 | 9.7% | Timing |

Only one 50-player run met the playback targets and the repeats did
not reproduce it. Moving the player closer to live did not reliably
shorten the slower screen change. We kept the 2.5-second target. The
M1 had less than 7% median CPU idle throughout these trials. We cannot
attribute the differences between live runs to the encoder alone.

The [measurements and build identities](evidence/programme-mac-encoder-20261215.json)
include both `runnerPassed` and `metPlaybackTargets`. In the first seven
trials the runner checked continuity and we assessed timing separately.
In the last four it also failed on a gallery p95 over three seconds,
either screen change p95 over five seconds or buffering p95 above 0.5%.
The same timing limits apply to every row in this table. Both hardware
runs in the final four passed continuity but failed timing. Repeat the
comparison on independent viewer hosts before scaling the audience.

## Removing delay from the incoming video decoder

A publisher can queue pictures before encoding a single output frame.
FFmpeg's default input decoder can work on several frames in parallel.
That adds a wait for future frames, which can also delay the audio when
the two tracks are combined. We now request `-thread_type:v slice` on
the video input. A decoder can still parallelise work within a picture.
The setting leaves the output encoder, keyframes, player buffer and
audio-only input unchanged.

### Measuring the receiver on its own

On 15 December 2026 we fed the same eight-second generated 720p30
picture and 440 Hz sound through `encodeProgramme` on the 16-core M4 Max.
We used stock FFmpeg 8.0.1 with x264 output and ffprobe 8.1.2 for packet
positions and timestamps. We grouped source packets by presentation time
in 250 ms intervals and sent file bytes in order through each group.
For each output packet from second one up to second six we subtracted its
presentation time from the elapsed time when the pipe reader had the
complete FLV tag. This includes the wait for the next input group.
We tested the original decoder first and then repeated in reverse order.

| Input | Decode | Median picture delay (ms) | Picture p95 (ms) | Sound p95 (ms) |
| --- | --- | ---: | ---: | ---: |
| WebM, VP8 and Opus | Default | 680 / 678 | 784 / 785 | 800 / 802 |
| WebM, VP8 and Opus | Slice | 232.5 / 233.5 | 322 / 322 | 311 / 311 |
| Fragmented MP4, H.264 and AAC | Default | 632 / 627 | 736 / 735 | 755 / 751 |
| Fragmented MP4, H.264 and AAC | Slice | 200.5 / 195 | 292 / 292 | 285 / 284 |

For each input the decoded pictures before re-encoding, output video
timestamps and AAC bytes matched across all four runs. The 30 fps
filter produced 240 frames from WebM and 241 from MP4. The first MP4
comparison produced different compressed pictures. Structural similarity
to the filtered source was 0.997981 and 0.997974. The repeat matched
frame for frame. Checking the generated WebM file separately produced an
Opus header warning at the end. It decoded all 384,000 mono samples at
48 kHz and the publisher completed with FFmpeg's exit-on-error setting.

### Repeating the full stage with 50 viewers

We repeated the [simultaneous starts](#simultaneous-watch-clicks) with
the same 2.5-second playback target. Sixteen generated participants
published sound and cameras, the producer switched between two protected
shares, and 50 full Chromium players joined together. Forty ran in a
separate browser at nice 19 on the M4 alongside the stage and origin.
Ten ran on the M1. Live starts allowed six seconds of publication before
the clicks. Cold starts allowed none. The start queue admitted up to
50 players per second. Broadcast grants were simulated and hardware
sound was off.

The first six rows used VideoToolbox output and requested 60 seconds
after all players confirmed the gallery. The last two used the default
x264 encoder for 120 seconds. Each time is a separate p95 in milliseconds.
The limits are three seconds for the gallery and five for each screen.
Checks count individual microphone tones across all viewers.

| Decode | Start | Gallery | Share 1 | Share 2 | Missing / checks | Result |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| Default | Live | 2,097 | 4,900 | 4,900 | 0 / 488,272 | Pass |
| Default | Cold | 3,121 | 3,578 | 3,689 | 0 / 485,056 | Gallery late |
| Slice | Cold | 2,580 | 3,002 | 3,048 | 0 / 486,528 | Pass |
| Slice | Live | 1,808 | 4,413 | 4,413 | 0 / 487,168 | Pass |
| Slice | Live | 1,773 | 4,382 | 4,414 | 0 / 484,736 | Pass |
| Slice | Cold | 2,549 | 3,079 | 3,056 | 0 / 483,088 | Pass |
| Slice | Cold | 2,286 | 2,834 | 2,867 | 0 / 966,464 | Pass |
| Slice | Live | 1,889 | 4,122 | 4,130 | 0 / 968,384 | Pass |

All six runs with slice decoding passed. Every viewer advanced in every
sample window, with no stalls and no misses in 3,876,368 microphone
tone checks. The last gallery appeared within 2,619 ms and the slowest
protected screen change took 4,437 ms. The lowest average presented
frame rate was 28.36 fps. Some frames still dropped. One player dropped
5.46% over its run and the longest observed frame gap was 162 ms.

Other workloads varied. Clip checks also ran on the M4 during the
original live start. The M1 had only 2.40% and 3.43% median CPU idle
in the two longer runs. Those conditions limit comparisons. The
[aggregate results and build identities](evidence/programme-input-decoding-20261215.json)
cover all eight trials including the failed cold start. Keep private
reports under `km-switch-20261215`. Repeat on independent viewer machines
with sustained spare capacity. Phone playback, speech, screen readability
and an hour under load still need separate tests.

## Sustained playback with 50 viewers

**The hour failed.** A short rehearsal missed the drift in screen
changes and the burst of stage audio gaps. Keep the capacity claim
open and repeat with more spare capacity on the viewer hosts.

We repeated the cold start above with VideoToolbox, one-second
keyframes and the same 40 / 10 split. Every minute, the producer
selected the first protected screen and then the second. All 50
players confirmed each picture before the next selection. The
[rehearsal](../experiments/meeting-audience/README.md) sampled the
players together about once per second. The stage checked all 270
directed audio paths and 105 visible camera and share paths throughout.
Sound came from generated tones with hardware output disabled.

| Requested | Common observation | Gallery p95 | Slowest change p95 | Incomplete windows | Missed tones / checks |
| --- | ---: | ---: | ---: | ---: | ---: |
| 5 minutes | 299.658 s | 2,516 ms | 3,900 ms | 0 / 286 | 0 / 2,402,304 |
| 1 hour | 3,600.893 s | 2,422 ms | 8,376 ms | 22 / 3,406 | 1,932 / 28,809,472 |

The preliminary five-minute run passed the original checks but its last
common sample ended 342 ms early. The runner now completes the final
interval and checks its duration. Only the hour used that revision.
The longest interval between common samples was 2.99 seconds in the hour.

**Screen delay.** In the hour, 67 of 120 changes exceeded five seconds at
p95. All 570 late confirmations and all 72 player waiting events came from
the ten M1 viewers. The first late confirmation came on change 27, about
13 minutes in. Their maximum observed distance behind the seekable end
was 6.987 seconds. The M4 players confirmed all changes within 2.958
seconds. Median CPU idle was 11.14% on the M1 and 39.83% on the M4.
Browser load, host differences and the remote path are confounded.
Repeat across smaller viewer groups and measure drift against the live
edge before tuning playback speed.

**Audio.** Every viewer missed at least one tone check, even though
no player met the one-second stall criterion. About 53 minutes into
common playback, two adjacent stage samples counted 111 gaps longer
than 150 ms across audio paths, including 17 on producer inputs.
Those counts can include many paths affected at the same time.
All 40 M4 players failed the same common check shortly afterwards.
Investigate the producer and stage scheduling around that burst
separately from the earlier screen delay. Tone detection cannot
establish speech quality.

No stage picture froze or exposed a protected centre in the samples.
Withdrawal cleared all players within 202 ms. The
[aggregate measurements and build identities](evidence/programme-sustained-20261215.json)
include both trials. Private results are under `km-soak-20261215`.
This exercise used simulated approvals on two Macs. Independent hosts,
real phones, speech and two full runs with 2,000 players remain open.

## Keeping a viewer close to live

Short live segments start 2.5 seconds behind the live edge. Once the
player selects complete segments, hls.js 1.7.4 no longer adjusts
playback speed. A viewer can keep playing smoothly while falling
several seconds behind the speaker.

The private player now averages drift over a second of playback.
When the average exceeds 350 ms with at least 1.2 seconds buffered,
it plays at 1.02×. It restores normal speed within 150 ms of the
target on average or when the buffer runs low. This correction never
seeks. A pause, rewind or manual speed change suspends it. **Back to
live** allows it to resume if the viewer uses normal playback speed. Whole-segment streams, longer segments and native HLS keep their
previous behaviour.

### Single viewer

The [live-feed check](../experiments/meeting-audience/README.md#check-audio-only-playback)
started one Chromium player on the M4 one second further behind than
usual. It used FFmpeg 8.0.1 with x264, one-second keyframes, 16
generated tones and Sapflow 8546dd3 in low-latency mode. The delay
below is relative to the player's target, measured over the last five
seconds of each 75-second run. It excludes capture and delivery time.

| Correction | Initial delay | Final median delay | Rate limit | Result |
| --- | ---: | ---: | ---: | --- |
| Original | 1,216 ms | 1,231 ms | 1× | Late |
| Sustained | 1,015 ms | 541 ms | 1.02× | Late |
| Averaged | 1,020 ms | 159 ms | 1.02× | Pass |
| Averaged | 1,015 ms | 134 ms | 1.02× | Pass |
| Averaged | 1,018 ms | 151 ms | 1.02× | Pass |

All five kept playing without seeks or waits. In the three averaged
runs, all 34,464 individual tone checks passed. Each gained over
900 ms of media time relative to elapsed time. Before this comparison,
a 0.03 gain placed the weakest tone below the detector threshold even
before encoding. We regenerated the input at the stage's 0.1 gain for
both players and kept the −48 dB threshold. Hardware sound was off.
The readings cannot establish speech quality or lip sync.

### Full stage under load

Six 20-minute cold starts used the same generated stage, 50 viewers
and both protected shares each minute as the hour above. The first
revision adjusted speed on a single observation. The next required
sustained drift but stopped on one reading. Each late change missed
five seconds at p95.
The CPU columns give median idle percentages across the whole host.

| Player | M4 / M1 viewers | M4 idle | M1 idle | Late changes / 40 | Incomplete windows | Stage gaps over 150 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Original | 40 / 10 | 40.73 | 0.85 | 32 | 87 | 0 |
| Immediate | 40 / 10 | 38.95 | 24.61 | 38 | 99 | 0 |
| Original | 46 / 4 | 17.87 | 30.17 | 23 | 74 | 0 |
| Immediate | 46 / 4 | 13.16 | 31.30 | 26 | 142 | 0 |
| Sustained | 40 / 10 | 16.66 | 3.94 | 38 | 188 | 1,031 |
| Sustained | 46 / 4 | 8.83 | 21.52 | 28 | 136 | 145 |

**All six failed.** Other workloads changed during the runs. At least
one host in every trial had less than 25% median CPU idle. Failures
included exhausted buffers, missing tones and stage audio gaps. In
the last trial just three of 46 M4 players registered accelerated
playback. A speed adjustment requires buffered media. It cannot
recover absent audio or frames. We have no evidence of a group
improvement under load. Isolate the stage from the audience machines
and measure delivery headroom before repeating the hour.

The averaged revision then attempted the 46 / 4 split twice.
Both trials ended early when a player failed to confirm a screen
within 30 seconds. The M4 had 2.48% and 2.04% median CPU idle.
The group remains unqualified with this revision.

In separate ten-player checks starting before publication, both
Chromium profiles passed both delivery modes on the M4. The M1 also
had startup failures. With the original player all ten requests for
the first playlist exhausted their 404 retries. In a diagnostic run
with extra retries, the playlist arrived about 26 seconds after the
publisher started, beyond the test timeout. The retry policy and test
timeout remain unchanged. Investigate cold publication separately.

[Aggregate results and source hashes](evidence/programme-drift-20261215.json)
include the early failure and the individual playback checks.
Private measurements are under `km-drift-20261215`.

## Joining before publication

On 15 December 2026 we held publication for 16 seconds after a narrow
viewer displayed the waiting message. With the previous proxy, each
of ten players received seven missing playlist responses and gave up.
This happened in both the low-latency and whole-segment trials.

The proxy now shares another short wait when players retry a missing
master playlist. The wait ends on success, withdrawal or the last
viewer leaving. Each later request group gets up to four seconds.
The original browser retry count, playback timeout and checks remain
in place. Audio and video start independently.

We ran one synthetic capture on the M1 with FFmpeg 8.0.1, VideoToolbox
and Sapflow. Ten Chromium contexts ran together on the M4 with hardware
sound disabled. We allowed 40 starts per second. Each passing run also
checked advancing pictures, alternating stereo tones, chat, pause,
return to live and rejoining. Both capture profiles ran with no extra
delay. The delayed two-second tests used the default Chromium profile
for parts and the MP4 profile for whole segments. Both profiles ran
with delayed publication and one-second keyframes.

| Delivery | Keyframe interval | Extra delay | Last player after publication request |
| --- | ---: | ---: | ---: |
| Low-latency parts | 2 s | 0 s | 4.23 and 4.67 s |
| Whole segments | 2 s | 0 s | 6.57 and 7.20 s |
| Low-latency parts | 2 s | 16 s | 4.33 and 4.38 s |
| Whole segments | 2 s | 16 s | 7.10 and 9.40 s |
| Low-latency parts | 1 s | 0 s | 3.38 and 3.97 s |
| Low-latency parts | 1 s | 16 s | 3.49 and 3.98 s |

The clock starts when the runner asks the producer to start. It
excludes time spent waiting before publication. The full stage test
starts at Watch and checks every gallery marker. Even this narrower
measurement exceeded three seconds. Keep two-second keyframes as
the default pending further timing and picture quality measurements.
This test isolates late publication. It leaves the original overloaded
single-machine failure and full-stage capacity open.

[Run data and source hashes](evidence/programme-startup-20261215.json)
include the original failures and the wait before publication.
Private logs are under `km-startup-20261215`.

## Locating a shared audio interruption

On 15 December 2026 we put the 16 stage pages, two protected shares,
operator, producer and viewers on the same M4 Max. This removes the
M1 and its tunnel from the test. The shared machine ran other workloads.
Each viewer used a separate full Chromium context at nice 19. The stage
kept its four-camera pages, with all 15 remote cameras at the producer.
We kept one-second keyframes, VideoToolbox, low-latency Sapflow, cold
simultaneous Watch clicks and a limit of 50 starts per second. All media
was generated, broadcast approvals were simulated and speakers were off.

### Checking the measurements

The [stage report](../experiments/meeting-audience/README.md#count-simultaneous-decoders-on-separate-machines)
now records which audio paths resumed after a gap longer than 150 ms.
It keeps the longest interval between camera callbacks in each stage
page for that sample and the one before it. A separate operator reading
counts datagrams dropped in the interval containing its worst timer slip.

For a control, a temporary test driver held stage page 6's main thread
for 450 ms seven seconds after everyone verified the gallery. That
page had a 496 ms camera interval in the preceding sample. All 32
affected paths involved page 6. Its microphone was interrupted at
15 listeners and its own 17 incoming feeds were interrupted. The
operator dropped no datagrams. The run correctly failed. The driver
used for the other trials contains no injected delay.

### Five minutes on one machine

Each five-minute run checked both presentations every minute. Gallery
and slowest screen timings are p95 milliseconds. Missing tones count
individual microphone checks. One pause can affect many stage paths.

| Run | Viewers | Median CPU idle | Gallery | Screen | Missing tones | Gaps over 150 ms | Failed windows |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Original | 50 | 17.45% | 2,988 | 3,531 | 35 | 0 | 3 / 291 |
| With path measurements | 50 | 12.92% | 3,008 | 10,642 | 64,616 | 1,450 | 15 / 290 |
| One response listener | 50 | 5.17% | 3,101 | 11,777 | 299,188 | 0 | 76 / 289 |
| One response listener | 10 | 38.90% | 2,120 | 2,495 | 0 | 0 | 0 / 299 |

**All three 50-viewer trials failed.** In the second trial, the
first severe interval included all 270 audio paths. Across the seven
affected intervals and their preceding samples, no observed camera
interval exceeded 126 ms. The operator timer slipped 1,631 ms. It
dropped 426 datagrams in that snapshot interval and 180 in the next.
These observations locate a shared interruption. They cannot establish
why the operator was delayed.

The last two trials collected the fragment for the withdrawal check
from the paused viewer alone. Every viewer still had to play and
then clear media. In the third trial all 50 viewers stalled despite
zero severe stage gaps. Background load varied. The runs cannot
establish a performance benefit from reducing response listeners.
Ten viewers passed with 480,992 tone checks and no missing tones.

### An hour with ten viewers

**The hour failed.** The ten players shared 3,600.333 seconds of
observation. The initial gallery took 2,104 ms at p95. The first
incomplete check came about 467 seconds in. Overall, 202 of 3,573
shared checks failed and 87 of 120 screen changes missed five seconds
at p95. The slowest change took 15,263 ms at p95. The stage reported
24,583 resumed gaps over 150 ms across 97 intervals. These are counts
across audio paths. The first affected interval included all 270 paths.
The first twelve examples showed no camera interval longer than 62 ms
in the affected or preceding samples.

Median host idle CPU over the trial was 34.95%. It fell below 25% in
387 of 1,109 readings. All eleven readings between 610 and 647 seconds
from the start of host sampling had between 0.24% and 1.90% idle CPU.
The first severe stage interruption was around 612 seconds on the
stage clock. The host sampler started during setup.

| Worst operator timer slip in a snapshot | Snapshots | Severe stage windows | Gaps over 150 ms | Median time inside synchronous sends |
| --- | ---: | ---: | ---: | ---: |
| Over 150 ms | 57 | 94 | 24,140 | 70.85% |
| Up to 150 ms | 664 | 3 | 443 | 23.26% |

We matched the end offset of each stage window to the operator interval
covering the same offset since its measurement start. The clocks start
on opposite sides of an IPC exchange and each worklet reports a gap on
resumption. This is an approximate comparison. Send time includes any
time the process was descheduled. The operator's longest timer slip was
1,596 ms, yet its snapshot interval recorded no drops. A low drop count
alone cannot verify timely delivery. Isolate forwarding from competing
work and measure how much time each native send takes under load before
repeating the hour. Keep both the stage and independent player checks.

[Measurements, failures and build hashes](evidence/programme-stage-pauses-20261215.json)
include the earlier trials with the operator interval calculated from
their saved snapshots. The hour used the final report directly.
Private logs are under `km-sampling-20261215`.

## Recovering the live target after buffering

In the hour above, all ten players stopped catching up after about
eleven seconds of accelerated playback each. In the final minute they
still trailed elapsed time by 3.28 to 4.10 seconds. The final switch to the first
share took 6.51 seconds at p95. The hour did not record the decoder's
target or the reason for each seek, so it cannot identify the cause of
each late change.

### Holding back media requests

In a [single-player Chromium test](../experiments/meeting-audience/README.md#check-audio-only-playback)
we let a live feed play, then held its MP4 requests until 1.3 seconds
after the player began waiting. Playlists kept arriving. The decoder
reported a buffer stall and hls.js 1.7.4 increased the target delay from
2.5 seconds to 3.5 seconds. The player stopped catching up near this
later target.

For short live segments the player now keeps the 2.5-second target.
It still needs 1.2 seconds of buffered media before speeding up. If
hls.js moves the playhead to recover from a stall or a hole in the
buffer, the matching seek can resume catch-up. A viewer's pause, seek
or speed choice still takes precedence. The browser test exercises
both repair events with a simulated clock. The live test below
exercises a real stall with no seek.

The final column measures the median extra delay relative to the
original target over the last five seconds of 75 seconds of recovery.
These times exclude capture and encoding.

| M4 trial | Target after stall | Initial extra delay | Final extra delay |
| --- | ---: | ---: | ---: |
| Before | 3.5 s | 1,399 ms | 1,197 ms |
| Fixed target | 2.5 s | 956 ms | 225 ms |
| Fixed target and seek handling | 2.5 s | 955 ms | 229 ms |

All three recovered without another wait, seek or missing tone.
The last trial made 716 checks of all 16 tones at up to 1.02×.
The generated programme used x264 in stock Homebrew FFmpeg 8.0.1,
one-second keyframes and low-latency Sapflow 8546dd3. The fixed
player also recovered from starting a second late without a stall,
finishing 276 ms behind target. These checks do not measure the
quality of real speech.

### Separating the forwarder

Before changing the player, we ran two one-minute trials with the
same synthetic stage as the hour. Ten Chromium players, the 16 stage
pages, two protected shares, VideoToolbox encoder and Sapflow ran on
the M4. Only the first trial moved the native forwarder to the M1.
A disposable controller used a private tunnel for signalling and
direct ICE for media. No phone or speaker was used.

| Forwarder | M1 median idle | M4 median idle | Worst timer slip | Stage gaps over 150 ms | Missing tones | Slowest screen change at p95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| M1 | 12.46% | 58.79% | 99 ms | 0 | 71 | 2,401 ms |
| M4 | — | 55.71% | 14 ms | 0 | 0 | 2,463 ms |

Only the M4 run passed. Neither forwarder reported drops. The M1
trial had 218 audio gaps over 20 ms across the stage and four
incomplete viewer checks. The M1 reached zero idle CPU. Moving the
forwarder changed both the network and available CPU. This pair
cannot isolate their effects.

### Fifty viewers with the revised player

**The five-minute run failed.** All 50 players on the M4 waited once.
Median waiting time was 1,929 ms and ten of 291 shared checks failed.
The gallery opened in 3,377 ms at p95. The stage recorded 505 resumed
audio gaps over 150 ms across two sampling windows. The longest
forwarder timer slip was 927 ms. Idle CPU fell below 25% in 92 of
96 readings.

Every player accelerated at some point. All ten screen changes met
the five-second target at p95, with the slowest taking 4,963 ms. The
last incomplete check was at 32.38 seconds. Recovery cannot replace
the 22,514 missed tones out of 2,407,280 checks. These trials ran under
different loads and do not establish a capacity improvement.

### A longer outage

**The following hour failed.** The M4 ran ten players with the
fixed stall target and buffer repair handling at 781cbb8e. All ten
waited at about 18 minutes 30 seconds. None ever accelerated. After
3,600.395 seconds of common playback, elapsed time exceeded media
progress by 4.88 to 5.02 seconds per player. The run missed 77,886
of 5,760,640 tones. Of 3,576 shared checks, 138 failed. Of 120 screen
changes, 82 exceeded five seconds at p95. The stage also recorded
17,806 gaps over 150 ms across audio paths. Median CPU idle was
43.36%, with 237 of 1,123 readings below 25%.

We reproduced the loss of catch-up with a single Chromium player by
holding media requests until 8.7 seconds after playback began waiting.
In this run, the live target stayed at 2.5 seconds. When the playlist
reached 24 seconds and the playhead was still at 16.003 seconds,
hls.js sought to 21.5 seconds to stay inside its seven-second live
window. The player interpreted the decoder's seek as a viewer action.
It stayed at normal speed for 25 seconds after playback resumed,
ending 3.41 seconds behind target. The hour recorded no seek reasons,
so this reproduction cannot attribute every late change to that cause.

The player now checks for the decoder's synchronous move to the live
target during a playlist update. It only exempts the matching seek.
A scrub to the same target on a later turn still disables catch-up.
With the same request hold, hls.js moved from 17.003 to 22.5 seconds.
The player resumed 3.44 seconds behind target and accelerated to
1.02×. After 235 seconds of recovery, the last five seconds had a
median extra delay of 193 ms. All 2,287 samples contained all 16
tones, without another wait or seek. This does not recover speech
already skipped by the decoder. Repeat the hour with this change and
measure the stage and audience separately.

[Measurements and build identities](evidence/programme-live-recovery-20261215.json)
cover the two placements, live recovery and the full-stage trials.
Private results are under `km-isolation-20261215`.

## Moving native sends off the operator thread

**Keep the current transport.** A separate send thread reduced delays in
two short trials. In the hour attempt, the stage lost audio and a screen
change timed out after about 11 minutes. The test ran on a shared Mac, so
it cannot tell us how either transport would perform with dedicated CPU.

On 16 December 2026 we ran 16 generated publishers and two protected
shares on one M4 Max. Each listener subscribed to four cameras and the
producer received the full gallery. A separate Chromium instance ran
the audience at reduced scheduling priority. We used low-latency HLS,
one-second keyframes and stock FFmpeg 8.0.1 with VideoToolbox. There
were no physical phones or public viewers.

The pinned build passed three minutes with 50 players, including
1,448,752 tone checks without a miss. For the comparison we added timing
to the native binding and ran the same experimental build four times
in the order below. Direct sends ran on the operator thread. Queued
sends copied the sealed packets to one worker in arrival order, with
at most 512 outstanding sends and at most 64 sends or 64 KiB per peer.
The worker checked the remaining deadline before sending. Audio kept
its four-millisecond batching and 80 ms deadline. Video kept 200 ms.

| Three minutes, 50 players | Median CPU idle | Worst timer delay | Incoming callbacks delayed over 20 ms | Missing tones | Slowest screen change at p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Direct A | 32.84% | 87.88 ms | 394 | 167 | 3.203 s |
| Queued A | 29.76% | 10.87 ms | 0 | 0 | 3.207 s |
| Queued B | 31.94% | 14.52 ms | 0 | 0 | 3.313 s |
| Direct B | 33.11% | 36.24 ms | 130 | 0 | 3.204 s |

All four runs had zero stage audio gaps over 150 ms. No native sends
were refused, expired or failed during the measured intervals. Nine
remained in flight at the end of queued A. All queues drained on exit,
with some closed channels and send errors outside the measured intervals.
The worker used about 35 seconds of CPU inside sends per trial, against
32 to 33 seconds for direct sends. Packet counts varied.

### Where the hour failed

With 50 players and the worker, the last sample at 587.483 seconds
showed zero refusals, expiries or incoming callback delays over 150 ms.
The first severe audio window began at 588.757 seconds. The last 14
host readings spanned 50 seconds, all below 1% idle. The operator
timer slipped by up to 1.119 seconds and 25,990 incoming callbacks
waited over 150 ms before reaching JavaScript. Moving sends to another
thread still leaves incoming packets dependent on that event loop.

In 640.965 seconds of stage measurement, 47 windows contained 6,287
audio gaps over 150 ms across 270 paths. All 105 visible video paths
froze at least once. A timeout waiting for the first screen (index 0)
ended the test. Audience totals are partial.

The worker refused 56,600 submissions. It began with nine outstanding
and accepted 2,770,409 more. Of those, 13,574 expired in the queue and
2,756,844 returned from the send call, including 166 after deadline.
None remained outstanding. A successful return does not prove playback.

### Four deliberate operator pauses

We blocked the operator for 300 ms every 14 seconds, four times in
each one-minute trial with ten players. Each pair of changes ran
between controls on the same build. Host load varied between trials.
The first change counted time waiting to enter JavaScript against
each packet's deadline. The second kept the original deadlines,
reserved 96 global slots and eight slots and 8 KiB per peer for audio,
and served up to four audio packets before a waiting video packet.

| Trial in run order | Missing tones | Stage gaps over 150 ms | Frozen video paths | Refused audio sends |
| --- | ---: | ---: | ---: | ---: |
| Deadline control A | 1,731 | 1,200 | 42 | Unmeasured |
| Earlier expiry A | 4,411 | 2,322 | 105 | Unmeasured |
| Earlier expiry B | 5,294 | 3,149 | 105 | Unmeasured |
| Deadline control B | 1,700 | 1,204 | 28 | Unmeasured |
| Priority control A | 1,356 | 1,080 | 12 | 605 |
| Audio priority A | 2,152 | 1,572 | 79 | 532 |
| Audio priority B | 1,600 | 1,155 | 35 | 372 |
| Priority control B | 1,396 | 1,092 | 20 | 546 |

Earlier expiry more than doubled missed tones in both trials. Audio
priority reduced audio refusals, yet both trials still missed more
tones and froze more video paths than either control. Even the two
controls differed in median CPU idle (64% and 25%). Neither change
earned a rollout. Repeat the pinned hour with the viewers on a separate
host and record CPU headroom on both machines before increasing load.

[Aggregate measurements and build identities](evidence/programme-native-drain-20261216.json)
separate native admissions from outcomes. `late` counts queued sends
that expired before the send call. `completedLate` is a subset of
`sent`. Two operator calls in earlier expiry A were outside the native
counters. Every native snapshot reconciled, including outstanding
work. Private reports and experimental patches are under
`km-drain-20261216`.

## Tracking a drop across two Macs

We repeated the trial with the pinned transport on 16 December 2026.
The M4 Max ran the generated 16-person stage, the forwarder, producer
and Sapflow origin. Listeners received four cameras each. The producer
received all 15 remote cameras. Both protected shares stayed on the
stage. We used one-second keyframes and low-latency HLS with the
stock FFmpeg 8.0.1 VideoToolbox encoder. Each player had a separate
Chromium context, a media decoder and an audio analyser. The M1 used
private loopback tunnels. Both Macs had other work running.

A timeout during a screen change used to discard the earlier audience
observations. The runner now keeps the number of advancing viewers
and the longest run of passing checks per browser and overall. A
failed interval resets the affected clocks. The same stage, playback,
withdrawal and timing checks still decide the result.

With all ten players on the M1, all 85 checks passed across 89.067
seconds of common observations. The audience missed none of 144,384
microphone checks. The stage had no audio gap over 150 ms or frozen
video path. Median CPU idle was 34.17% on the M4 and 9.48% on the M1.

The first 50-player run placed 40 viewers on the M4 and kept ten
on the M1. All 50 started. Both browsers recorded a drop in the
first interval, ending at 1.103 seconds. The longest run of checks
with all 50 advancing was 29.738 seconds. The M4 had 1.14% median
idle CPU. The M1 had 37.10%. The stage recorded 18,409 audio gaps
over 150 ms across 270 paths. A screen change timed out. We retained
81 checks, of which 53 failed. These are partial results.

The repeat completed the three-minute sample but failed 87 of 165
checks. The first failed interval ended at 24.342 seconds for the M4
viewers and 31.129 seconds for the M1 viewers. The M1 viewers reported
zero waits, yet missed 69,412 microphone checks between them. Checking
player buffering alone would have missed that loss. The M4 had only
4.21% median idle CPU, against 53.78% on the M1.

Moving 15 viewers to the M1 reversed the order. With 25 viewers on
each Mac, the M1 first dropped at 1.576 seconds and the M4 at 6.743
seconds. The longest passing span was 39.665 seconds. One collection
took 2.045 seconds. We cannot infer continuous playback between checks.

| Viewers on M4 / M1 | Median idle CPU on M4 / M1 | Gallery p95 | Slowest change p95 | Stage gaps over 150 ms | Result |
| --- | --- | ---: | ---: | ---: | --- |
| 0 / 10 | 34.17% / 9.48% | 2.702 s | 3.334 s | 0 | Pass |
| 40 / 10 | 1.14% / 37.10% | Incomplete | Timeout | 18,409 | Fail |
| 40 / 10 repeat | 4.21% / 53.78% | 2.641 s | 20.197 s | 35,031 | Fail |
| 25 / 25 | 8.74% / 0.84% | 4.435 s | 6.625 s | 1,660 | Fail |

For the last two trials we sampled the rehearsal process trees and
other work separately. On the M4 the median CPU estimates for other
work were 5.92 and 6.19 cores respectively. These are smoothed process
estimates, so they do not sum to the separate system idle readings.
We cannot isolate the effect of changing the viewer split.

Across the two completed 50-player samples, the largest increase in
any seat's mean transport payload rate from the ten-player baseline
was 1.53%. This excludes transport overhead and the separate programme
output. The samples differed in duration and both failed playback.
Repeat with dedicated viewer hosts and measure network egress and
operator CPU headroom before increasing the audience.

[Aggregate results and build identities](evidence/programme-cohorts-20261216.json)
use browser order, with the M4 viewer group first when present. The
private reports are under `km-scale-20261216`.

## Listening without downloading video

On 15 December 2026 we published one generated 440 Hz AAC track both
on its own and alongside a 1280 × 720 test picture. One headless Chromium
viewer on the M4 selected **Listen only** at 320 CSS pixels wide. Speaker
output was disabled. We used FFmpeg 8.0.1, srt-live-transmit 1.5.7 and
Sapflow 8546dd3. [Repeat the test](../experiments/meeting-audience/README.md#check-audio-only-playback).

| Sapflow mode | Audio MP4 bytes before switching | Video requests before switching | Peak bin |
| --- | ---: | ---: | ---: |
| Low latency | 69,711 | 0 | 445.3 Hz |
| Whole segments | 122,218 | 0 | 445.3 Hz |

The player advanced at least three seconds with the tone detected at
both ends. The byte counts include prefetch and initialisation and
exclude playlists. They measure startup and brief playback. In both
runs we switched to video and back, checked the old player had emptied
and mute and volume carried across, then unmuted and detected the tone
again. Withdrawal stopped playback, both playlists returned 410 and
the viewer could still post in chat.

The operator supplies the matching audio event. Changing feeds restarts
near live and can interrupt sound. There is no automatic quality change.
The rehearsal does not measure switching delay, prove matching consent
or establish phone playback, bandwidth savings over a full event or
audience capacity.

## Choosing a smaller picture

On 16 December 2026 we sent one generated test pattern at 30 fps and a
440 Hz tone through stock FFmpeg 8.0.1, srt-live-transmit 1.5.7 and
Sapflow 8546dd3 on an M4 Max. Two headless Chromium contexts watched
simultaneously, with speaker output disabled. The viewer at 320 CSS
pixels selected **Save data** before joining. The other viewer chose
**Full detail**. We encoded 360p at 500 kbit/s and 720p at 2,500 kbit/s
with the same 128 kbit/s AAC track.

| Sapflow mode | 360p MP4 bytes | 720p MP4 bytes | Reduction |
| --- | ---: | ---: | ---: |
| Low latency | 1,064,872 | 4,308,943 | 75.3% |
| Whole segments | 981,676 | 3,978,412 | 75.3% |

The sample began after both players decoded the requested picture
size and detected the tone. We summed the declared lengths of successful
MP4 responses over 12 seconds, including any prefetch in the window.
This excludes startup, playlists and network overhead. Both playback
clocks advanced over ten seconds, with over 240 frames presented and
the tone still detected at the end. The smaller player never requested
the full feed until the viewer explicitly switched.

The viewer switched to full detail and back, kept the selected volume,
listened without video and returned to the smaller picture. Switching
while paused required a fresh press of Watch. Withdrawal emptied both
players and all three playlists returned 410. In a separate failed-start
test Chromium and WebKit kept the lower-data selection and made no
full-video request.

[Run the comparison](../experiments/meeting-audience/README.md#check-audio-only-playback)
with disposable media. This checks manual selection between separately
published feeds. It does not establish sustained savings, automatic
adaptation, slide readability, device power use or conference capacity.

## Two pictures from a single stage

On 16 December 2026 we sent one authorised mix to KithMoot's programme
receiver over loopback. It used one FFmpeg 8.0.1 process and two local
RTMPS connections to publish full and smaller pictures on Sapflow
8546dd3. The audience chose its quality before joining. Only the
receiver needed a second output. Each stage participant still uploaded
one copy of each source.

Two software encoding trials with x264 covered WebM and fragmented
MP4 input. In each, five viewers selected Save data and five kept
Full detail. All ten decoded the expected dimensions and changing
pictures and stereo tones. Each requested only its chosen rendition.
Both trials passed pause, return to live, stop and rejoin checks.

For the stage trials the M4 Max ran 16 generated participants, four
camera subscriptions per listener, all 15 remote cameras at the producer,
two protected shares, the forwarder, VideoToolbox encoding and the
origin. We used the [stage setup](../experiments/meeting-audience/README.md#rehearse-the-full-video-path)
with low-latency HLS, one-second keyframes, simultaneous Watch clicks
with no warm-up and up to 50 starts per second. A separate full Chromium
browser ran at nice 19 on the M4 with one context per viewer and sound
output disabled. The first trial instead put all viewers on the M1
over private loopback tunnels.

The mixed groups used five viewers at each resolution. The 360p trials
also published 720p. The full-only trial used the default single output.
Every gallery check required all 16 camera markers and microphone tones.
Each switch required the selected screen's sound, colour and mask.
The 90-second trials included two switches and each three-minute trial
included six. Timing columns give the gallery p95 and slowest per-switch
p95 in milliseconds. Frame loss is the p95 of per-player drop percentages.

| Viewers | Gallery | Switch | Frame loss | Missed tones / checks | Result |
| --- | ---: | ---: | ---: | ---: | --- |
| 10 mixed on M1, first build | 2,336 | 2,818 | 1.63% | 449 / 144,480 | Fail |
| 10 mixed on M4, first build | 2,105 | 2,470 | 0.04% | 0 / 144,080 | Pass |
| 50 at 360p, first build | 2,827 | 3,248 | 5.03% | 0 / 1,442,864 | Pass |
| 50 at 720p | 2,837 | 3,483 | 5.00% | 0 / 1,451,712 | Pass |
| 10 mixed on M4 | 2,090 | 2,464 | 0.04% | 0 / 144,032 | Pass |
| 50 at 360p | 2,920 | 3,413 | 4.54% | 773 / 1,449,712 | Fail |

The first build preceded a fix for the second receiver hanging up during
startup. None of these trials injected a disconnect. Separate tests
checked that losing the second connection released the first and that
signed withdrawal stopped both. In the final mixed trial the receiver
observed withdrawal after 5 ms and every player cleared within 16 ms.
Both playlists and a previously fetched fragment of each size returned
HTTP 410 with empty bodies.

The M1 reported 5.8% median idle CPU and 17 buffering events. On the
M4 the three short 50-viewer runs had 24.70%, 24.19% and 24.20% median
idle CPU respectively. All reported zero player waits and no stage
audio gap over 150 ms. Yet in the final short run all 50 viewers missed
tones in each of the first two common intervals. The remaining 178.944
seconds passed. Count the whole attempt as a failure. The smaller feed
can save viewer bandwidth. These trials show no clear improvement in
decoder capacity.

### Attempting an hour with 50 Save data viewers

The stage and 50 players shared the M4. We requested an hour and two
switches per minute. **The run failed.** The first common interval
already missed audio or picture. Of 961 intervals over 989.340 seconds,
39 failed. The longest uninterrupted interval with all 50 advancing
was 525.258 seconds. The sixteenth minute ended with 32 completed
switches. Seven missed the five-second p95 budget, starting with
switch 19. Switch 33 timed out after 30 seconds.

The partial report includes 222 waits and 246,008 missed microphone
checks. The stage reported 2,324 audio gaps over 150 ms and 15 frozen
video paths. In the last eight host samples idle CPU fell to 0.1% or
lower. That coincides with the timeout but cannot explain the earlier
misses on its own. The host also ran other work.

Keep the two output sizes optional. Separate the operator, the stage and
the players on dedicated hosts with spare CPU before repeating the hour.
Check microphone continuity from the first gallery onwards and measure
screen delay throughout. A short pass cannot establish a room capacity.

The [aggregate results](evidence/programme-dual-video-20261216.json)
include the build identities, viewer placement and continuity for all
seven trials. The private reports are under `km-dual-20261216`.

## Following each microphone through the producer

We wanted to know whether a player lost the whole programme or just the
voices that had crossed the forwarder. The 16 generated microphones each
use a different tone. Microphone 1 enters the mix locally. The producer
receives the other 15 microphones and two protected screen audio feeds
through the forwarder. The screen feeds have their own counters and do
not count towards the 16 microphone checks.

The same M4 Max ran the stage, producer, both video outputs, Sapflow and
all Chromium players. Each player chose Save data (360p) and checked the
tones every 100 ms from its first verified gallery. We used one-second
keyframes and low-latency HLS. For the M1 rows a temporary controller
connected the forwarder across the private LAN. Only signalling went
through the tunnel. All five runs used matching operator and programme
builds. The order below is the test order.

| Forwarder | Players | Target | Local misses | Remote misses | Player waits | Late drops at producer | Stage gaps over 150 ms | Result |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| M1 | 10 | 90 s | 0 | 10,466 | 0 | 5,469 | 656 | Fail |
| M4 | 10 | 90 s | 0 | 0 | 0 | 0 | 0 | Pass |
| M1 | 10 | 90 s | 0 | 9,309 | 0 | 4,690 | 491 | Fail |
| M4 | 50 | 180 s | 0 | 2,952 | 0 | 215 | 412 | Fail |
| M1 | 50 | 180 s | 0 | 108,789 | 0 | 10,020 | 4,003 | Fail |

In both ten-player M1 runs, **every viewer missed all 15 remote voices
at some point**. All kept hearing the local tone. Across the remote
microphones the producer reported 6.94–7.16 seconds of cumulative gaps
per input in the first run and 6.12–6.28 in the repeat. That figure
comes from the 48 kHz output counters. It does not imply one continuous
interruption. The all-M4 control had zero missing tones and zero stage
gaps over 20 ms.

The M1 still forwarded at least 20 Mbps averaged over each roughly
five-second interval in those two runs. These averages can hide a short
pause or a burst. Changing the host also changed the network path.
The producer counts cover the whole stage measurement, including setup
and cleanup. The viewer checks cover playback. A late packet and a missed
tone cannot be matched one to one.

Both 50-player runs lost remote sound. The first failed interval came
about one second into the all-M4 run and 38 seconds into the split run.
All six screen changes in each run met the five-second p95 target.
The M4 had less than 25% idle CPU in 54 of 58 samples when it ran
everything. Moving the forwarder to the M1 freed some CPU on the M4
but increased missed tone checks from 2,952 to 108,789.

Keep the existing audio limits. Before another hour, repeat the
ten-player pair on a wired path. Measure arrival gaps, late drops
before and after decoding, and output recovery on the same time axis.
This should distinguish a sustained delivery stall from a decoder
that keeps rejecting frames after delivery recovers. Give the players
their own host before increasing the audience.

[Aggregate results and build identities](evidence/programme-producer-audio-20261216.json)
include the counts by microphone. The private reports are under
`km-timing-20261216`. All sound and pictures were generated. No phones
or public rooms took part.

## Recovering after a growing audio delay

We found two ways for speech to disappear. In the first, the decoder
kept refusing new audio after the delivery rate had recovered. In the
second, the producer received no packets for over a second and then
received a burst of old audio. Only the first case changed here.

### Controlled route change

Chromium 151 encoded a generated 500 Hz tone into 301 Opus packets of
20 ms each. Two decoders received the same packets at the same time.
The first ten arrived at playback speed. Packet 11 arrived at 480 ms,
then the next 25 arrived every 40 ms. From 1,480 ms onwards delivery
kept pace with playback. The resulting extra delay stayed at 780 ms.
We counted decoded PCM blocks containing a sample above 0.02 in absolute
value. This measures decoder output before the speakers.

| Decoder | Non-silent blocks | Late drops | First output after slowdown |
| --- | ---: | ---: | --- |
| Original, both runs | 10 | 291 | None before the test ended at 6.88 s |
| Revised, first run | 225 | 76 | 2,502 ms |
| Revised, repeat | 225 | 76 | 2,501 ms |

The revised receiver starts a new observation window if the previous
second fell too far behind. It still requires sustained arrivals at
roughly playback speed before adopting a new delay. The separate
650 ms burst test released 32 packets, rejected 23 late packets and
recovered. The six-packet burst test also passed.

### Delivery stalls on the LAN

Before the change we recorded timing only for generated packets at
the producer. Ten Chromium players chose Save data. The M4 ran the
16-person stage, two protected shares, publisher, Sapflow and players.
The M1 ran the forwarder. During a three-minute run, all 2,992 late
drops across the 17 remote inputs occurred before decoder submission.
The worst input went 1,580 ms between arrivals. Replaying its 9,280
arrival times and sender timestamps through both versions gave the
same decisions on every packet. No microphone recordings were kept.

With the normal build and the revised timing code, ten players passed
all 144,000 tone checks over a 90-second trial on the M4. Moving the
forwarder to the M1 still failed 324 of 144,000 checks. No player
reported a buffering wait. The producer reported ten late drops and
294 playout queue refusals. The tests changed both host and network
path. They cannot establish whether the split improved. Before adding
more players, compare the forwarder's send timing and the producer's
arrival bursts over a wired path. Private test reports and the controlled
comparison are under `km-recovery-20261216`.

## Publishing directly to Sapflow

The [generated stage can now publish over WHIP](../experiments/meeting-audience/README.md#publish-directly-from-chromium-to-sapflow).
Chromium sends H.264 and Opus from the composed picture and authorised
audio mix. Sapflow receives WebRTC and packages low-latency HLS. This
bypasses MediaRecorder, the KithMoot RTMPS receiver and the external
FFmpeg executable. The browser still encodes the media. We verified
the outgoing codecs but did not measure hardware encoder use.

We kept this on loopback. All 16 speakers, two masked screen shares,
the forwarder, Sapflow and ten Chromium viewers shared one M4 Max.
Ordinary stage listeners received four remote cameras. The producer
received 15. Mixed trials had five viewers at 720p and five at 360p.
Full trials had ten at 720p. The controller requested one-second
keyframes. For the direct runs a stand-in first on PATH would record
and fail any FFmpeg invocation. It recorded none. The control used
Homebrew FFmpeg 8.0.1 with VideoToolbox and the same Sapflow origin.

### Starting the stream and joining it

The gallery target is three seconds from the viewer's click at p95.
The last column measures from the producer command until every gallery
was verified, including any deliberate wait before viewers joined.

| Ingest and viewers | Wait before joining | Sample | Gallery p95 | Missed microphone checks | Result | Producer to all galleries |
| --- | ---: | ---: | ---: | ---: | --- | ---: |
| RTMPS mixed | 0 | 50 s | 2,095 ms | 0 | Pass | 2,445 ms |
| WHIP mixed | 0 | 50 s | 3,114 ms | 80 | Fail | 3,359 ms |
| WHIP mixed | 5 s | 90 s | 413 ms | 0 | Pass | 5,635 ms |
| WHIP full | 5 s | 90 s | 420 ms | 0 | Pass | 5,618 ms |
| WHIP mixed | 5 s | 180 s | 416 ms | 0 | Pass | 5,697 ms |

A separate trace showed Sapflow waiting about 2.5 seconds for sender
reports to align audio and video. Short WHIP segments can also stretch
while waiting for the next keyframe. At the existing 2.5-second playback
target, the two 90-second trials lost 48 and 600 tone checks. We changed
the short-segment WHIP target to 3.25 seconds. Both repeats then passed.
The screen change cost rose from about 3.1 to 3.8 seconds. Resource
contention varied between runs. The RTMPS target stays at 2.5 seconds.

All ten players advanced together for 180.965 seconds in the longer
trial. All 289,680 tone checks passed. Six protected screen switches
took 3,620–3,671 ms at p95. Sapflow acknowledged both session removals.
Every player cleared within 37 ms and the meeting refused the old
playlists and fragments. These checks do not establish public access
control or permanent deletion of previously downloaded media.

The first direct implementation missed the cold-start budget.
The [nine comparison runs](evidence/programme-direct-sapflow-20261216.json)
include the earlier playback target. Private reports are under
`km-sapstage-20261216`. These were generated sources on one machine,
with no phones or public broadcast.

### Cold starts with the direct publisher

We traced a fresh start with no deliberate wait. Sapflow aligned audio
and video from sender reports and made the streams available about
2.5 seconds after publication. In one 720p player the first frame
arrived 2,473 ms after the click. The analyser still saw silence at
2,988 ms. The player verified all voices and cameras at 3,105 ms.

We gave Chromium a local H.264 starting bitrate hint equal to each
rendition's existing ceiling. With that change alone, Sapflow received
30 full-size video frames in the first second, up from eight in the
previous trace. Gallery p95 fell from 3,112 to 2,621 ms. Both streams
still used sender reports. The faster start left a playback problem.
A keyframe came about 967 ms after the previous one, too early to
close a one-second segment. All ten players ran out of buffered media
and one missed 16 microphone checks.

The player now keeps fetching HLS parts for short live WHIP segments.
This costs more requests but lets the audience hear the next audio
while the segment is still open. The startup reserve, live target,
measurement clocks and acceptance thresholds are unchanged. RTMPS
continues to use complete segments for this case.

We first used parts for everyone watching short segments. Both mixed
cold starts passed. On the full-resolution run, all ten players lost
tones together. The stage recorded 606 microphone gaps over 20 ms
including gaps at the producer. On a warm join, one player ran out
of media and stopped showing new frames for 3.66 seconds. The final
policy keeps parts only for viewers whose initial live target precedes
the first playable short segment. Viewers who can start with the full
reserve use complete segments as before.

The same M4 Max ran the generated stage and ten Chromium players.
We requested one-second keyframes. Mixed runs split the players evenly
between 360p and 720p. Full runs used 720p throughout. The warm joins
waited five seconds. The table includes that wait in producer time.
The FFmpeg stand-in recorded no invocations.

| Viewers using parts | Join | Sample | Gallery p95 | Producer to all galleries | Missed checks | Result |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| All | Cold mixed | 180 s | 2,688 ms | 2,866 ms | 0 | Pass |
| All | Cold full | 90 s | 2,791 ms | 3,014 ms | 193 | Fail |
| All | Warm mixed | 90 s | 448 ms | 5,625 ms | 576 | Fail |
| All | Cold mixed | 90 s | 2,686 ms | 2,884 ms | 0 | Pass |
| Cold only | Cold mixed | 180 s | 2,626 ms | 2,854 ms | 0 | Pass |
| Cold only | Cold full | 90 s | 2,615 ms | 2,837 ms | 0 | Pass |
| Cold only | Warm mixed | 90 s | 413 ms | 5,654 ms | 0 | Pass |

The last three runs passed all 577,504 microphone checks with no waits
or stalls. All ten players advanced together. Screen switch p95 ranged
from 2,691 to 3,642 ms. Each withdrawal cleared every player within
32 ms and removed all WHIP sessions. The change for late joiners cannot
explain the difference between the two full-resolution cold runs.
Neither the earlier stage gaps nor playback over a network are resolved
by this test.

The [seven runs](evidence/programme-whip-start-20261216.json) include
the player and producer hashes. Private reports are under
`km-cold-20261216`. Keep the direct publisher on loopback. Test
independent hosts, longer sessions and the extra part requests before
considering a change to the default.

### Direct Sapflow on two Macs

The M4 Max ran the generated 16-person stage, two protected shares,
Chromium publisher, Sapflow origin and a group of full Chromium
players. A second group ran on the M1, with the meeting and browser
connections forwarded privately over SSH. The publisher and WHIP
listener stayed on the M4's loopback interface. A failing FFmpeg
stand-in was first on the rehearsal path. We requested one-second
keyframes and admitted up to 50 starts per second.

#### Playlist traffic

Ten players on the M4 used about 13.36 MB of playlist bodies during
the uncompressed comparison. On a separate run gzip reduced 13.51 MB
of playlist bodies to 2.47 MB. That saved 81.74% of playlist bytes
and 23.26% of all programme body bytes in that run. It still took
3,285 playlist requests and 3,370 part requests. Shared reads reduced
those to 701 playlist attempts including retries and 697 part reads
at Sapflow. These are response body counts before withdrawal. They
exclude connection and header costs.

Both comparisons passed. An earlier uncompressed attempt missed
5,268 microphone checks. The stage recorded 2,168 microphone gaps over
150 ms. We cannot attribute audio results to compression. Load on both
hosts varied during the trials.

#### Concurrent browser playback

Each player checked the gallery, all microphone tones and both
protected screen changes. The time column uses the last common
observation after all players saw the gallery. A failed check interrupts
the continuous playback clock. Gallery time starts with Watch. The
producer column includes any wait before clicking and the time to
verify the gallery on the last player.

| Players M4 + M1 | Save data | Wait | Observed | Gallery p95 | Producer to all | Worst switch p95 | Missed checks | Result |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 8 + 2 | 5 | 0 | 64.657 s | 2,957 ms | 3,530 ms | 3,195 ms | 0 | Pass |
| 16 + 2 | 8 | 0 | 89.246 s | 2,957 ms | 3,886 ms | 3,359 ms | 0 | Pass |
| 24 + 2 | 12 | 0 | 180.877 s | 2,943 ms | 3,462 ms | 3,639 ms | 0 | Pass |
| 48 + 2 | 24 | 0 | 180.799 s | 3,385 ms | 3,956 ms | 3,659 ms | 13,416 | Fail |
| 42 + 8 | 24 | 5 s | 180.580 s | 2,137 ms | 8,207 ms | 4,269 ms | 3,578 | Fail |
| 42 + 8, 200 ms apart | 24 | 5 s | 180.300 s | 423 ms | 17,328 ms | 4,442 ms | 37 | Fail |
| 40 + 10, 300 ms apart | 40 | 5 s | 180.912 s | 509 ms | 22,856 ms | 4,272 ms | 31 | Fail |
| 40 + 10, 300 ms apart, revised start | 40 | 5 s | 180.567 s | 839 ms | 28,264 ms | 6,811 ms | 1,758 | Fail |
| 42 + 8, 250 ms apart, revised start | 50 | 5 s | 180.379 s | 338 ms | 19,148 ms | 5,315 ms | 0 | Fail |
| 40 + 10, 300 ms apart, revised start | 40 | 5 s | 181.009 s | 438 ms | 22,273 ms | 4,297 ms | 0 | Pass |
| 40 + 10, 300 ms apart, ten-minute repeat | 40 | 5 s | 600.855 s | 425 ms | 22,057 ms | 4,213 ms | 88,720 | Fail |

The 26 players advanced together through all 754,832 microphone checks
and six screen switches. The stage recorded 148 microphone gaps over
20 ms and none over 150 ms. Passing the sampled audience checks still
leaves room to improve stage audio.

At 50 cold starts, 14 of the full-resolution viewers on the M4 ran
out of buffered media. At most 36.184 seconds passed without an
audience drop. The route refused no requests. On the established
stream we also moved six players to the M1. One player waited. The
two failed windows were both in the first four seconds of the common
sample. Every viewer lost tones. The producer's own microphone missed
one check and the stage recorded 382 microphone gaps over 150 ms.
The next 177.387 seconds of uninterrupted playback cannot cancel
those losses.

Spacing the clicks by 200 ms on that same split reduced the misses
to 37. Of those, 34 were recorded before the last player joined.
The common interval then dropped to 48 advancing players in its first
window. This is why we check both the early listeners and the entire
group. The reported spacing is the pause between click commands, so
the elapsed join time also includes browser control overhead.

With 40 Save data viewers, one full-resolution listener on the M1
ran out of buffered media 1.459 seconds into playback, during joins.
All 31 misses were on that player. The previous run had a similar
interruption at 1.428 seconds. A live edge can include nearly two
seconds of parts that a player loading whole segments cannot read.
For an established WHIP stream we tried starting with two seconds of
complete media where available, still targeting 3.25 seconds behind
live. The first repeat had no early misses. Later, all ten M1 viewers
waited and one controller sample took 4.771 seconds. The stage had no
microphone gaps over 20 ms.

With every viewer at 360p, the 50 browsers advanced together and missed
none of 1,501,216 microphone checks. The last two screen changes still
took 5,215 and 5,315 ms at p95. All eight M1 players fell behind
despite trying to catch up at 1.02×. That leaves a failed run even
though the audio checks passed.

We repeated the revised 40 + 10 setup with the M1 browser at normal
scheduling priority. The first two revised runs used a niceness of
four on that host. On the repeat, the 40 M4 viewers used 360p and
all ten M1 viewers used 720p. No player stalled or missed any of the
1,520,064 microphone checks. All six screen switches passed. The stage
reported no microphone gaps over 20 ms. Sapflow acknowledged both WHIP
deletions and all players cleared within 173 ms. Scheduling and other
work on each host varied, so these comparisons cannot isolate the effect
of the revised start.

The first attempt at ten minutes stopped when a real-time peer
closed during setup. There was no audience measurement for this run.

On the repeat, all 20 screen changes passed. No player reported waiting
or stalling. The first 377.840 seconds passed without an audience drop.
At 378.885 seconds every player failed the same interval. We counted
20 affected intervals and 88,720 missed tones in 4,877,920 checks.
The producer's local microphone accounted for 43 misses. Each remote
microphone accounted for 5,711 to 5,997.

The first severe stage gaps came 405.705–406.272 seconds into the stage
clock. Subtracting the 30.729 seconds before the audience was ready
places them about three seconds before the first audience drop. All 17
remote inputs at the producer had a gap over 150 ms in that window.
The stage recorded 3,028 such microphone gaps across all participants
over the run. Other work on the M4 was heavier around the losses. That
coincidence cannot identify the cause. Isolate the stage from viewer
load and trace remote audio arrival, decoding and playout together
before trying an hour.

#### Checking downloads alongside playback

We found that the original reader test stopped sampling as soon as
the HTTP waves and screen switches finished. It recorded a requested
65 s but its last observation was at 6.040 s. Even without HTTP readers,
short runs could stop between samples. The first three rows above used
that earlier timer and report the observed intervals. We now enforce
the requested duration on every timed run and complete the final
sample. The fixed download workload still ends after its last segment.

On the repeat, ten M4 players advanced together for 65.336 s and
passed all 104,480 microphone checks. Another 1,990 HTTP readers
verified the named segment in each decoded playlist, the initialisation
object and seven media segments. Those 29,850 checks took 5.697 s.
The slowest wave's p95 was 501 ms. No request hit the concurrency
limits. Only the ten browsers rendered the programme.

The [run summaries](evidence/programme-whip-traffic-20261216.json)
include failed trials and the original short sample. Raw reports
are private under `km-origin-20261216`. These were generated sources
on shared Macs, without a public endpoint or phones.

## Speech delivery at the producer

The 50-player failure can start before the programme is encoded. In a
ten-minute direct Sapflow run the first severe producer gap fell between
130.755 and 131.582 seconds of stage measurement. All 17 audio inputs
had a long interval between browser receipt callbacks (277–343 ms).
Decoder output also paused (287–353 ms). The forwarder's timer ran
350 ms late at 131.209 seconds. These intervals overlap. They do not
identify which process or thread lost CPU first.

We checked the diagnosis on a temporary diagnostic build. Blocking
the forwarder's event loop once for 187 or 250 ms, 20 seconds into
stage measurement, produced delays of 260 and 308 ms. All ten viewers
missed sound in each trial. The undisturbed 35-second control passed.
The forced pause is absent from the operator and the checked-in tests.

### Cost of a longer batch

We replayed 400 encrypted 20 ms packets per microphone through the
forwarder with a simulated clock. Each of the other 15 participants
received every packet exactly once, with the original bytes and
earliest deadline. For evenly spaced arrivals, allowing 8 ms instead of
4 ms reduced channel sends from 25,600 to 14,640. For simultaneous
arrivals both needed 12,800 sends. The 95th percentile wait rose from
4 to 8 ms in both cases. At eight and fifteen publishers the two
settings gave identical results.

On the shared M4 Max, four 90-second trials in order (4, 8, 8, 4 ms)
averaged 4,273 versus 3,651 sends per second including video. Both
8 ms runs avoided severe stage gaps. All four failed the viewer
listening test. The longer runs below also failed. Changing the viewer
browser's scheduling class to utility protected the stage but left
3,207 viewer stalls in 91 seconds. We kept 4 ms for the next comparison.

| Viewers | Batch | Observed | Median host idle | Worst timer delay | Stage gaps over 150 ms | Missing tone checks | Result |
|---:|---:|---:|---:|---:|---:|---:|---|
| 50 | 4 ms | 600.961 s | 5.68% | 5,657 ms | 37,406 | 629,273 / 4,872,096 | Fail |
| 50 | 8 ms | 600.181 s | 2.82% | 5,782 ms | 22,812 | 736,640 / 4,869,632 | Fail |
| 10 | 4 ms | 60.238 s | 47.70% | 8 ms | 0 | 0 / 98,544 | Pass |
| 50 | 8 ms | 120.390 s | 6.58% | 393 ms | 409 | 6,374 / 1,030,352 | Fail |
| 25 | 8 ms | 90.086 s | 20.60% | 29 ms | 0 | 0 / 375,600 | Pass |

The last three trials used the final configurable operator and a
separate player browser launched with `nice -n 12`. Earlier builds
tested the original operator and a version that selected 8 ms
automatically at 16 publishers. The hosts were shared and CPU load
varied. The shorter passes do not establish sustained capacity.
Use separate machines with spare CPU for the next 50-player repeat.

### Repeating the listening check

Start with the [direct WHIP rehearsal](../experiments/meeting-audience/README.md)
and the [stage timing guide](realtime-call-adapter.md#finding-pauses-in-generated-stage-audio).
Use 16 generated participants and two protected shares. Set
`REALTIME_VIDEO_OUTPUT=frames`, `KITHMOOT_AUDIENCE_PLAYERS=50`,
`KITHMOOT_AUDIENCE_SAVE_DATA=40`, `KITHMOOT_AUDIENCE_JOIN_BATCH=1`,
`KITHMOOT_AUDIENCE_JOIN_INTERVAL_MS=300`,
`KITHMOOT_AUDIENCE_WARMUP_MS=5000` and
`KITHMOOT_AUDIENCE_SAMPLE_SECONDS=600`. Repeat with
`REALTIME_STAGE_AUDIO_BATCH_MS=4` and `8`. A tone check is one
microphone at one player's sampling tick. Inspect missed tones even
when video advances and stall counters are zero.

[Aggregate results and build hashes](evidence/programme-stage-arrivals-20261216.json)
include the failed trials. The three interval values are the minimum,
median and maximum across the producer's inputs. Raw reports are private
under `km-stage-audio-20261216`. The failing FFmpeg stand-in was never
called. This tests local Chromium WHIP ingest into Sapflow. The external
RTMPS publisher still uses FFmpeg.

## Holding a little more speech for late joiners

One ten-minute run with 50 independent players on two Macs passed.
The repeat failed. The difference matters because a player can run out
of media while the stage is healthy, or faithfully play a gap that was
already in the mix. A larger playback reserve can help only the first
case.

We used [direct Chromium WHIP to Sapflow](../experiments/meeting-audience/README.md#publish-directly-from-chromium-to-sapflow)
with the same 16 generated participants, two protected shares, 4 ms
forwarder window and one-second keyframe requests. The first 40 players
chose Save data on the M4 Max. The ten Full detail players used the
same Mac or the M1 over private SSH tunnels. We waited five seconds
before the first join and spaced clicks by 300 ms. No FFmpeg process
was requested. The fail-on-use stand-in stayed untouched.

### Playback timing

At the original 3.25-second target, seven Save data viewers missed
tones near media time 32 seconds. The buffer ended at the point they
were trying to play. No producer playout gap over 20 ms was recorded
during the run. In another trial we gave those viewers 350 ms more
reserve. All ten Full detail players, still using the earlier target,
had two waits each. Either stream can run short of complete segments.

The player now uses 3.6 seconds for either short WHIP feed when it has
that much media at startup. Cold starts retain the existing behaviour.
This trades up to 350 ms of target latency for more time to fetch a
complete segment. Keep checking every screen change against five seconds.

In the table, each target pair gives Save data then Full detail in
seconds. The optional cap affects only Save data. Waits count player
waiting events. The last timing column gives the worst individual
screen change at p95.

| Macs | Targets | Cap | Observed | Waits | Missed tones / checks | Worst switch | Result |
|---:|---|---|---:|---:|---:|---:|---|
| 2 | 3.25 / 3.25 | 15 fps | 100.456 s | 19 | 94 / 879,952 | 3,996 ms | Fail |
| 2 | 3.25 / 3.25 | Off | 100.239 s | 0 | 659 / 874,384 | 4,104 ms | Fail |
| 2 | 3.6 / 3.25 | 15 fps | 181.344 s | 0 | 1,931 / 1,540,752 | 4,429 ms | Fail |
| 2 | 3.6 / 3.25 | Off | 181.365 s | 0 | 0 / 1,519,808 | 4,457 ms | Pass |
| 1 | 3.6 / 3.25 | 15 fps | 600.878 s | 20 | 245 / 4,871,264 | 4,211 ms | Fail |
| 1 | 3.6 / 3.6 | 15 fps | 600.346 s | 0 | 521 / 4,866,976 | 4,156 ms | Fail |
| 2 | 3.6 / 3.6 | 15 fps | 600.828 s | 0 | 0 / 4,882,208 | 4,302 ms | Pass |
| 2 | 3.6 / 3.6 | 15 fps | 600.014 s | 3 | 553 / 4,878,832 | 5,108 ms | Fail |
| 1 | 3.6 / 3.6 | Off | 600.650 s | 0 | 8,724 / 4,870,480 | 4,287 ms | Fail |

### Motion and host load

The test cameras encode at 12 fps, but the compositor captures up to
30 fps. With the optional 15 fps cap, the passing ten-minute run
presented a median 15 fps at 360p and 27.81 fps at 720p. In the two
short pairs the M4 GPU processes used less CPU with the cap, while
queued bytes per second barely changed. These measurements cannot
establish battery life, motion quality or savings on other devices.
Keep the full frame rate by default.

### When every player hears the same gap

In the first single-Mac run at 3.6 seconds on both feeds, no player
buffered. All 50 still missed tones at 543.138 seconds. The producer's
browser went about 191 ms between receipt callbacks on its first input
while the operator's timer was 188 ms late.

On two Macs the next run passed all 4,882,208 microphone checks,
all 20 screen changes and withdrawal of both streams. It had no stage
playout gaps above 20 ms. The M4's lowest sampled idle CPU was 30.42%.
On the repeat it reached zero. Even before publishing began, the
forwarder's longest timer tick took 2,188 ms. It attempted 6,485 sends
taking 1,969 ms of elapsed time. Its thread used 298 ms of CPU during
the tick. The two measurements overlap and cannot distinguish scheduling
from blocking inside the transport. Further delays occurred during joins
and playback. Two screen changes also exceeded five seconds at p95.

[Aggregate reports and hashes](evidence/programme-viewer-reserve-20261216.json)
include the failed trials. The final builds record
[CPU time for the worst tick](realtime-call-adapter.md#finding-pauses-in-generated-stage-audio).
Private reports are under `km-viewer-power-20261216`. Repeat with
dedicated capacity for forwarding and a separate load test for competing
work. The results do not establish a sustained room size.

## Sapflow with the embedded fmp4-kit writer

The generated stage now defaults to [direct browser publishing](../experiments/meeting-audience/README.md#publish-directly-from-chromium-to-sapflow).
Chromium sends H.264 and Opus to a loopback WHIP listener. Sapflow
[f76e970](https://github.com/forgesworn/sapflow/commit/f76e970e5f3c81bc9187a9858094ecafb834d50d)
uses [fmp4-kit c49a8ed](https://github.com/forgesworn/fmp4-kit/commit/c49a8edb57e71c4b51c01cda921adfba00fb9ac3)
to write fragmented MP4 for HLS. The browser still does the encoding.
Both the previous origin and this one report version 0.2.0-rc.1. The
[rehearsal report](evidence/programme-sapflow-fmp4-kit-20261217.json)
records the binary hash separately from the Sapflow realtime WASM pin.
A deliberately incorrect hash stopped startup. The FFmpeg stand-in on
PATH recorded no calls.

On one M4 Max we generated 16 participants and two protected shares.
Ten viewers joined simultaneously from cold. With all ten at 720p,
gallery time was 2,706 ms at p95. With five at 360p and five at 720p
using the reusable sender, it was 2,722 ms. In each one-minute trial
the players passed 96,480 microphone checks, switched to both screens
and reported no stalls. Sapflow confirmed removal of every session.
These runs exercise the integrated writer. They cannot isolate its
performance from the encoder, forwarding or host load.

At 50 viewers we allowed five seconds of warmup and spaced joins
300 ms apart. With 40 at 360p and ten at 720p, the full frame rate
trial timed out waiting for the gallery. All 40 players with meter
readings had missed microphone tones. Ten had no readings. The
forwarder's worst tick took 2,017 ms including 1,709 ms in 8,087
send calls. Median CPU idle time was 2.79%.

With the optional 15 fps limit on the 360p stream, all 50 players
completed ten minutes with no stalls. Both streams were withdrawn.
The audio check still **failed** with 627 misses in 4,868,160 checks.
The producer saw 98 input gaps over 150 ms. Investigate forwarding
under load before repeating on independent hosts. Keep full frame
rate as the default. Private reports are under `km-due-batches-20261216`.

## Adaptive audio batching

At 12 or more publishing peers the operator normally gives microphone
packets 4 ms to share a channel send. If two audio flushes each occupy at least
2.5 ms and finish within 20 ms of each other, new windows use 8 ms for
one second. A further qualifying pair renews that second. The operator
uses elapsed time because waiting inside a transport call can hold up
speech even when the thread uses little CPU. Smaller stages stay at
4 ms. [Fixed settings](realtime-call-adapter.md#finding-pauses-in-generated-stage-audio)
remain available.

### Replaying a busy stage

The [regression test](../src/realtime/forwarder-load.test.ts) models four
seconds of staggered speech, camera and presentation traffic. With 16
participants and a simulated service cost of 0.22 ms per send, the
worst delay before processing an arrival fell from 160.35 to 9.36 ms.
Both builds forwarded all 59,040 subscribed datagrams. Sends fell from
18,863 to 14,567. At 0.15 ms per send, both builds had the same result.
At 0.30 ms the adaptive forwarder still fell more than 400 ms behind.
A larger batch cannot make an overloaded operator reliable.

At 12 publishers and 0.30 ms per send the same model measured 11.89 ms
maximum processing delay with a fixed 4 ms batch window and 7.82 ms
with adaptive batching. At 32 publishers and 0.08 ms per send these
delays were 122.03 ms and 8.97 ms. Both policies eventually delivered
all 221,216 subscribed datagrams at 32 publishers. The model deliberately
varies the send cost. At 0.21 ms per send the adaptive case fell 6.17 s
behind in just four seconds. A queue deadline set only when the operator
processes a packet cannot detect time spent waiting for that callback.
The [browser trials](realtime-call-adapter.md#twelve-publisher-audio-trials)
measure playback separately.

### Testing slower sends with 50 players

We ran Chromium on one M4 Max with 16 generated presenters, two
protected shares, 40 Save data viewers and ten full-resolution viewers.
We used [direct WHIP to Sapflow](#sapflow-with-the-embedded-fmp4-kit-writer)
with no frame rate cap, a five-second warmup and joins 300 ms apart.
A disposable diagnostic build made synchronous sends take at least
0.18 ms including the underlying call. It applied this floor from 40 to
44 and 65 to 69 seconds into stage measurement. This delay is absent
from the repository code.

| Forwarder | CPU idle median | Worst timer delay | Stage gaps over 150 ms | Missed tone checks | Result |
|---|---:|---:|---:|---:|---|
| Previous 4 ms | 25.50% | 383 ms | 1,677 | 19,131 / 546,496 | Fail |
| Previous 4 ms repeat | 27.52% | 465 ms | 2,469 | 22,021 / 548,048 | Fail |
| Fixed 8 ms | 28.52% | 50 ms | 0 | 0 / 548,208 | Pass |
| Adaptive | 33.18% | 45 ms | 0 | 0 / 545,616 | Pass |
| Adaptive repeat | 25.45% | 70 ms | 0 | 0 / 550,192 | Pass |

The adaptive trials used the longer window for 49% and 64% of batches.
Neither needed the additional wait on every batch. We also tried
including a newly arrived microphone packet in an already due batch.
That version missed 88 and then 23,112 tone checks under pressure at
4 ms. We discarded it. The [aggregate report](evidence/programme-adaptive-audio-20261217.json)
includes the unsuccessful trials, build identities and simulated costs.

### Ten minutes without an artificial delay

| Forwarder | Sends/s | 8 ms windows | Worst timer delay | Missed tone checks | Result |
|---|---:|---:|---:|---:|---|
| Previous 4 ms | 4,177 | 0% | 42 ms | 0 / 4,866,960 | Pass |
| Previous 4 ms repeat | 4,047 | 0% | 48 ms | 0 / 4,866,896 | Pass |
| Adaptive | 3,757 | 67% | 35 ms | 0 / 4,866,416 | Pass |
| Adaptive repeat | 3,779 | 66% | 39 ms | 0 / 4,865,088 | Pass |

All four trials passed 20 screen changes, withdrawal of both feeds and
the listening checks. No player stalled. The adaptive runs averaged
about 8% fewer accepted channel sends per second at similar datagram
rates. Host load varied and the adaptive runs had more spare CPU.
The longer window adds up to 4 ms of intentional waiting and can put
more voices in a lost packet. No speaker or network impairment trial
has established the audible effect.

Private results are under `km-stage-forward-20261217`. These runs cover
one host with generated media. Repeat with separate load hosts and real
network conditions before increasing the audience size.

## Slower audience connections across two Macs

The [direct Sapflow test](#sapflow-with-the-embedded-fmp4-kit-writer)
now has a [repeatable connection limit](../experiments/meeting-audience/README.md).
We ran the 16-person stage on an M4 Max with both protected shares.
Fifty Chromium players used Save data on that Mac. Ten more on an M1
used Full detail or Save data over a private tunnel. We left both renditions at full frame rate. Joins began five seconds after
publication and were spaced 300 ms apart. Each player was checked
from its first verified gallery, including while others joined.

We kept the origin at Sapflow f76e970 and checked its executable digest.
The FFmpeg stand-in was never called. We also regenerated the embedded
writer in a scratch copy of [Sapflow a323152](https://github.com/forgesworn/sapflow/commit/a323152)
from [fmp4-kit v0.1.0](https://github.com/forgesworn/fmp4-kit/tree/c49a8edb57e71c4b51c01cda921adfba00fb9ac3).
The generated directory matched the checked-in copy byte for byte.
This comparison checks source integration. It gives no measurement
of the newer RTMP optimisations.

The control kept the normal connection. The limited profile set
80 ms latency and 2 Mbit/s per viewer for playlists and media.
With the original player, median download time for Save data went
from 6 ms to 209 ms. Full detail went from 38 ms to 353 ms. These are
medians of player medians over the first 128 completed parts or segments
at most. Chromium can timestamp the first byte before applying the delay,
so we measured through completion and tested a known 100 kB response.

The ten Full detail players on the limited link accounted for 189 of
226 missed microphone checks. Their video alone can reach 3 Mbit/s.
Some players ran out of media in their first second. Moving to the next
whole segment reduced the reserve before a late keyframe. Using small
parts throughout the stream caused 76 stalls. We discarded both changes.

The final player only adjusts warm Save data joins on whole segments.
If the next playable segment starts within 200 ms and leaves at least
two seconds of complete media, playback begins there. Otherwise the
player moves back within its opening segment to keep up to 650 ms of
speech. This affects where a new viewer begins. It never jumps over
speech during ongoing playback. Full detail keeps its original start.

The table gives the requested common sample duration and the worst
individual screen change at p95. The 500 ms and 650 ms trials kept
that much audio where possible. “Save data only” restricted the 650 ms
change to the smaller stream. “Bounded join” adds the 200 ms rule. A wait can be
shorter than the one-second stall check. A missing tone during the
join period still fails the run.

| Player | Link | 360p / 720p | Seconds | Waits | Missed tones / checks | Gallery p95 | Worst switch | Result |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| Original | Control | 50 / 10 | 90 | 0 | 0 / 966,464 | 322 ms | 4,133 ms | Pass |
| Original | Limited | 50 / 10 | 90 | 15 | 226 / 986,576 | 2,224 ms | 5,904 ms | Fail |
| Next segment | Limited | 50 / 10 | 100 | 22 | 1,166 / 1,068,512 | 1,421 ms | 5,242 ms | Fail |
| Parts | Limited | 50 / 10 | 60 | 81 | 23,743 / 686,368 | 1,231 ms | 5,639 ms | Fail |
| Original | Limited | 60 / 0 | 125 | 3 | 12 / 1,300,720 | 1,130 ms | 4,569 ms | Fail |
| 500 ms | Limited | 60 / 0 | 125 | 1 | 16 / 1,302,656 | 1,131 ms | 4,774 ms | Fail |
| 650 ms | Limited | 60 / 0 | 125 | 0 | 0 / 1,306,848 | 922 ms | 4,781 ms | Pass |
| 650 ms | Limited | 50 / 10 | 90 | 14 | 896 / 976,848 | 2,217 ms | 6,536 ms | Fail |
| 650 ms | Control | 50 / 10 | 90 | 0 | 0 / 958,736 | 328 ms | 4,276 ms | Pass |
| Save data only | Limited | 60 / 0 | 600 | 2 | 0 / 5,857,152 | 1,079 ms | 5,036 ms | Fail |
| Save data only | Limited | 60 / 0 | 600 | 2 | 0 / 5,867,424 | 1,031 ms | 4,667 ms | Pass |
| Save data only | Control | 50 / 10 | 90 | 0 | 0 / 965,920 | 321 ms | 4,204 ms | Pass |
| Save data only | Limited | 50 / 10 | 90 | 10 | 12,754 / 974,704 | 2,382 ms | 6,135 ms | Fail |
| Bounded join | Limited | 60 / 0 | 600 | 3 | 111,416 / 5,881,744 | 3,121 ms | 6,018 ms | Fail |
| Bounded join | Limited | 60 / 0 | 600 | 0 | 0 / 5,867,904 | 1,123 ms | 4,576 ms | Pass |
| Bounded join | Limited | 50 / 10 | 90 | 5 | 494 / 966,080 | 2,216 ms | 6,015 ms | Fail |
| Bounded join | Control | 50 / 10 | 90 | 0 | 0 / 959,312 | 321 ms | 4,220 ms | Pass |
| Bounded join | Limited | 60 / 0 | 600 | 0 | 0 / 5,863,088 | 916 ms | 4,583 ms | Pass |

In the first ten-minute Save data trial, all 60 players passed every
tone check. The first change missed the five-second target by 36 ms.
The bounded join trials include a failure with 2,142 ms of forwarder
timer delay and 233 producer input gaps longer than 150 ms. In one
sample no player met the combined picture and sound check. The player
change cannot repair gaps already present at the producer.

Two of the three ten-minute trials with the final Save data player
passed. All 60 players advanced with no waits, stalls or missing tones
in 11,730,992 checks across those two runs. The slowest of their 40
screen changes took 4,583 ms at p95.

The final mixed control passed. Under the limit all 494 misses came
from the ten Full detail players, including 349 while others were still
joining. The 50 Save data players had none. Investigate a lower bitrate
for Full detail or a choice to switch down before playback starts.
Keep the current quality choice explicit. Repeat with the producer,
forwarder and audience on independent machines before increasing load.

[Aggregate evidence and source hashes](evidence/programme-audience-link-20261217.json)
include discarded trials. The private reports are in
`km-audience-link-20261217`. These are generated sources, two Macs
and an emulated download limit. They do not establish performance on
mobile networks, real call quality or public room capacity.

## Full detail on a constrained connection

On 17 December 2026 we tested the generated stage with 16 participants,
two protected shares and a direct H.264 and Opus feed to Sapflow over
WHIP. Sapflow's HLS writer includes fmp4-kit at `c49a8ed`. A failing
FFmpeg stand-in on the programme host recorded no calls. The external
RTMPS publisher still needs FFmpeg.

### Does the picture keep fine lines?

The stage was encoding the shares at the same 320 by 180 resolution as
the cameras. A 720p programme enlarged those pixels. We sent a 1280 by
720 source with alternating two-row white and black bands, reversing
their order on the second share. Ten Full detail viewers on the control
connection measured the difference in the green channel after the stage
and programme encodes. With the same 3 Mbit/s programme ceiling we saw
15 to 16 levels at 180p stage resolution, 164 to 165 at 360p and 225 to
228 at 720p.

The generated audience stage now sends 720p shares at up to 1.6 Mbit/s
and 12 fps, keeping the original camera and audio budgets. Each Full
detail WHIP viewer must see at least 128 levels of separation on each
cut. The stage checks the decoded size of all 30 remote shares. The
mask and sound checks still apply. This pattern measures detail on a
specific chart. It cannot tell us whether real text is comfortable to read.

### Keeping audio through the first segment

With one-second requests a slightly early keyframe could leave a viewer
waiting for the next one. At 1 Mbit/s on the limited connection the
original Sapflow run missed 112 tone checks, all during joins.
[The Sapflow change](https://github.com/forgesworn/sapflow/pull/155)
allows a 900 ms minimum on new WHIP video with one-second requests.
Other request intervals keep the old minimum.

We tested an optional 1 Mbit/s 720p video ceiling and gave players a
longer opening tail when the next segment was too far away. Both audio
senders kept their settings. The normal 720p ceiling is still 3 Mbit/s.
The limit was 2 Mbit/s with 80 ms latency for each viewer's programme
requests. The stage and origin shared the M4 Max with the first cohort.
Ten players ran on the M1. After five seconds of warm-up one player
joined every 300 ms. The switch column shows the worst p95 across
individual cuts, in milliseconds.

| Link | Video Mbit/s | 360p / 720p | Seconds | Waits | Missed tones / checks | Gallery p95 ms | Switch ms | Result |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Control | 3 | 50 / 10 | 90 | 0 | 0 / 968,592 | 315 | 4103 | Pass |
| Limited | 3 | 50 / 10 | 90 | 7 | 320 / 976,720 | 1420 | 5432 | Fail |
| Limited | 1 | 50 / 10 | 125 | 0 | 0 / 1,305,040 | 1116 | 4721 | Pass |
| Limited | 1 | 50 / 10 | 600 | 0 | 0 / 5,868,160 | 1123 | 4610 | Pass |
| Limited | 1 | 50 / 10 | 600 | 0 | 0 / 5,862,976 | 1118 | 4626 | Pass |
| Limited | 1 | 0 / 50 | 125 | 0 | 13 / 1,069,712 | 1117 | 4758 | Fail |
| Limited | 1 | 0 / 50 | 125 | 0 | 0 / 1,074,992 | 1116 | 4859 | Pass |
| Limited | 1 | 0 / 50 | 125 | 0 | 0 / 1,069,264 | 1116 | 4861 | Pass |

Over both ten-minute runs all 60 players advanced with no stalls, waits
or missing tones in 11,731,136 checks. Each of the 40 screen changes
kept the 720p bands at 219 levels or more. With the original ceiling
all 320 misses came from Full detail players, including 304 during joins.

With all 50 viewers at 720p, the first trial missed 13 checks on two
microphones across seven players on both Macs. No player reported a
wait or stall. Both repeats passed. Trace these microphones before and
after the programme mix on a separate producer host before attributing
the misses to the connection. Keep the existing audio threshold.

[Aggregate results and hashes](evidence/programme-full-detail-20261217.json)
include the failed trials. Private reports are in
`km-full-link-20261217`. The limited connection is emulated. These tests
do not establish real speech quality, mobile performance or the capacity
of a public room.

## Publishing RTMPS with Sapflow

On 17 December 2026 the [Sapflow receiver option](call-studio.md#publish-with-sapflow)
sent a generated Chromium programme over verified TLS to a local Sapflow
origin. WebCodecs encoded H.264 and AAC. The operator ran the Sapflow
RTMP client built for Node from the same revision as the origin.
A failing FFmpeg stand-in on the M4 recorded no invocations during these
audience and moderated meeting runs.

We checked ten real playback pages on one Mac at a time. Five chose
Save data and five Full detail in the mixed runs. All chose Full detail
in the other runs. The check took fifteen samples a second apart and
required every player to advance by more than 350 ms at every sample.
With two-second keyframes the first mixed M1 run fell to 277 ms. Both
initial M4 runs passed. In a repeat, all ten 720p players advanced by
only 262 to 268 ms in their slowest interval.

We changed the browser keyframe interval for Sapflow tickets to one
second. Four comparison trials and four subsequent M4 trials passed.
In those last four the last viewer started within 2,474 ms of publication. Each
player displayed at least 377 frames and registered both audio markers
at least 15 times per channel. The separate moderated meeting switched
the protected picture over one publication. Withdrawal stopped the
receiver in 49 ms and cleared all ten viewers within 62 ms. After
switching to browser-compatible byte arrays, the repeated meeting took
91 ms and 107 ms respectively.

[Run measurements](evidence/programme-sapflow-rtmps-20261217.json)
include failed samples. The private logs are in `km-sapflow-rtmps-20261217`.
An independent local FFmpeg **receiver** also decoded picture and stereo
audio. Two early attempts disconnected during startup. After allowing
that decoder to probe both tracks for longer, four runs passed with the
original interval and three with the final interval. The exact cause of
those disconnects remains unconfirmed.

These are short loopback checks. Verify provider compatibility, actual
codec support, sustained sync, host load and real network conditions
before using this path for an event. They provide no public capacity
estimate.

## Listen only from the same authorised mix

On 17 December 2026 the [Sapflow receiver](call-studio.md#offer-listen-only-alongside-video)
published 720p, 360p and a separate AAC stream from one moderated
KithMoot programme. The receiver copied the encoded AAC bytes and
timestamps to all three RTMPS connections. No FFmpeg process ran.
The origin used Sapflow `bcc1085c`. All participants and Chromium players
ran on the same M4 with generated sources and silent output.

| Final rehearsal | 720p | 360p | Audio only | Receiver stopped | All players cleared |
| --- | ---: | ---: | ---: | ---: | ---: |
| Low-latency HLS | 5 | 5 | 1 | 49 ms | 72 ms |
| Whole segments | 5 | 5 | 1 | 58 ms | 73 ms |
| Low-latency HLS control | 10 | 0 | 0 | 67 ms | 80 ms |

The audio listener requested no video. It heard both presenter tones
and the selected screen's tone before and after a screen switch.
One video player and the listener paused with buffered media. The
selected presenter then withdrew permission. Times start with the
withdrawal action. Each observed fragment and its media playlist
returned HTTP 410 without a body. The chat remained available.

These short runs used the rehearsal's local withdrawal signal. They
establish neither a public provider's removal time nor a capacity limit.
See the [reproduction steps](../experiments/meeting-audience/README.md#rehearse-a-moderated-screen-switch-and-withdrawal).
Private logs are in `km-sapflow-audio-20261217`.

## Before opening a real watch link

Keep this prototype on loopback with disposable media. The operator
selects a full video event and optionally a smaller video event and
an audio event. Anyone with access to the local page can play the
selected feeds.
Room eligibility, caption consent, automatic quality selection, automatic
audio fallback, caching, withdrawal on unreliable networks, actual audience devices
and a production distribution path remain open. Repeat the full stage with
2,000 advancing players across independent hosts for two hour-long runs
before publishing a room capacity.
