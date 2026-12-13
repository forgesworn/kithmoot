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

## Before opening a real watch link

Keep this prototype on loopback with disposable media. The operator
selects a single event. Anyone with access to the local page can watch it.
Room eligibility, caption consent, multiple quality levels, audio-only
fallback, caching, post-withdrawal buffer lifetime, actual audience devices
and a production distribution path remain open. Test the sixteen-person
stage and the player together before increasing the audience. The
2,000-reader poll rehearsal measures chat and voting separately.
