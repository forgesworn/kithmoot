# Moderated stage measurements · 12 December 2026

Sixteen audio publishers passed the local direct-path listening test.
At twelve cameras and a screen share the machine running all clients
had only 3.6% median CPU idle. This is the first observed headroom failure
in this series. We need a distributed comparison before choosing a media
path for the full event.

## What ran

The [listening fixture](listening-baseline.md#moderated-stage) used revision
`2f0ed1a4`, Chromium 151.0.7922.34 in two processes on an AC-powered 16-core
M4 Max with 64 GiB and macOS 26.6.2. Each client used the ordinary meeting
controls. The owner granted the other devices speaker status after they
raised their hands. All clients published synthetic microphones, with no
audience or agents. The camera runs added one camera per speaker and one
silent presentation on device 1. The room, relay, STUN responder and all
media stayed on the same machine. Selected paths were direct UDP with host
or peer-reflexive candidates. The samples contain Opus speech, VP8 cameras
up to 640 × 480 and an H.264 share at 1600 × 900.

Each run sampled 45 seconds after media readiness. Every listening tab
passed its clock and reference checks. Each path scored 29 complete
syllables. There were zero missing, repeated or unexpected local markers.
The p95 range shows the fastest and slowest paths and includes tab capture.

| Publishers | Cameras | Shares | Speech paths | Markers | Onset p95 (ms) | Device 1 send (Mbit/s) | Median host CPU idle |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 2 | 2 | 1 | 2 | 58 | 136–154 | 0.68 | 84.1% |
| 4 | 4 | 1 | 12 | 348 | 147–169 | 1.75 | 76.0% |
| 8 | 8 | 1 | 56 | 1,624 | 138–170 | 3.17 | 49.7% |
| 12 | 12 | 1 | 132 | 3,828 | 148–204 | 5.00 | 3.6% |
| 12 | 0 | 0 | 132 | 3,828 | 144–185 | 0.41 | 61.9% |
| 16 | 0 | 0 | 240 | 6,960 | 149–195 | 0.56 | 43.6% |

Send rates use the change in summed selected candidate-pair bytes on
device 1 between the first and last sample, divided by that tab's elapsed
time. These counters exclude some network overhead. CPU idle uses the median
of three-second macOS `top` samples wholly inside each measurement window.
The host ran the browsers, analysers, test servers and ordinary background
services. These figures include work outside KithMoot. No battery readings
were taken.

At twelve cameras, each device received eleven other cameras and all
but the presenter received the share. There were 143 inbound video streams.
The slowest stream averaged 11.6 decoded frames/s against a synthetic
12 fps source. Chromium reported 22 audio concealment events across
9,132 samples with no increase in reported packet loss. Twelve microphones
alone had zero concealment events. This comparison cannot isolate camera
encoding, decoding, screen sharing, composition or scheduler delays.

## Decision for the next test

Keep direct calls as the small-room reference. Compare the same scenes on
separate hosts with selective forwarding, including the realtime SDK.
Measure sender upload and visible and hidden video decoders separately.
Keep the speech checks during layer changes. A shared fixture already
below the 25% headroom target at twelve cameras cannot fairly qualify
sixteen cameras. The full 16-camera run, two simultaneous shares, physical
phones, protected routes, interruption recovery, sustained operation and
2,000 concurrent viewers are still open.

The private G19 playout receipts are `m4-stage-two`, `m4-stage-four-sampled`,
`m4-stage-eight`, `m4-stage-twelve`, `m4-twelve-audio` and `m4-sixteen-audio`.
Each contains the anonymised browser report and the host samples.
