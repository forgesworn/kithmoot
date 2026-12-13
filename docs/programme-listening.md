# From programme capture to an audience

On 13 December 2026 a single generated KithMoot programme reached ten
browser players through Sapflow on one Mac. The players were independent
Chromium contexts with separate network requests and decoders. No cameras,
hardware microphones, external relays, public services or peer distribution
were used. This is a local integration result. A moderated event with
sixteen people on stage and 2,000 viewers still needs a combined test.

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

## Before opening a real watch link

Keep this prototype on loopback with disposable media. The operator
selects a single event. Anyone with access to the local page can watch it.
Room eligibility, caption consent, multiple quality levels, audio-only
fallback, caching, withdrawal on unreliable networks, actual audience devices
and a production distribution path remain open. Test the sixteen-person
stage and the player together before publishing a room capacity.
