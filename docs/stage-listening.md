# Moderated stage measurements · 12 December 2026

Sixteen audio publishers passed the local direct-path listening test.
At twelve cameras and a screen share the machine running all clients
had only 3.6% median CPU idle. This is the first observed headroom failure
in this series. The [forwarded comparison](#forwarded-gallery) below also
found stalls with two machines. The full event remains unqualified.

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

## Camera size on joining a busy room · 14 December

In the last twelve-camera sample above, 60 of 132 outgoing camera
streams were still 640 × 480. From the fifth speaker onwards each new
camera sent the larger picture to everyone already in the room. The
500 kbit/s limit alone does not establish the picture size.

A five-speaker Chromium 151.0.7922.34 replay on one Apple Silicon Mac
reproduced the pattern on `74309205`. When the fifth speaker switched on
their camera, the browser initially returned no height on any of the four
senders. All accepted a scale of one. The later 480-line reading did not
trigger a new scale. Checking again after 100, 500 and 2,000 ms, stopping
as soon as the dimensions arrive, changed the last sample as follows.

| Outgoing video | Before | After |
| --- | ---: | ---: |
| Camera at 640 × 480 | 4 | 0 |
| Camera at 480 × 360 | 16 | 20 |
| Presentation at 1600 × 900 | 4 | 4 |

Reproduce with the offline relay and Chromium's synthetic devices.

```sh
E2E_RELAYS=local PERF_WORKLOAD=share PERF_DEVICES=5 PERF_SPEAKERS=5 PERF_SECONDS=12 \
  npx playwright test --config playwright.performance.config.ts
```

Compare outbound video dimensions in the final sample of `baseline.json`.
The browser can also scale down under load. This measures encoded picture
size only. Repeat the larger listening workload before attributing any
change in CPU usage or speech quality to this fix.

## Joining during two presentations

On 14 December 2026 two speakers each shared a moving 1600 × 900 screen.
Six audience clients joined, the last after both shares were visible.
The [offline two-share workload](performance-qualification.md) used two
Chromium processes on one M4 with `PERF_LISTENING=1`. In both 30-second
runs all 266 expected microphone markers arrived. The receivers sampled
14 remote screen tiles 15 times each.

| Revision | Last arrival’s decoded frames on the two shares | Repeated pictures |
| --- | --- | ---: |
| `580759f1` | 1 and 1 at 87 ms, still 1 and 1 at 2,140 ms | 2 |
| `8dd38a01` | 18 and 16 at 37 ms, then 43 and 41 at 2,088 ms | 0 |

Times start at measurement readiness, after joining. Waiting for a
connected transport alone still reproduced the pause with four clients.
On a new connection the sender now waits for two sent video frames before
requesting efficient H.264. If that evidence never arrives during the
short startup check, it leaves the browser's initial codec in place.
The last sample still had all 14 outgoing screens at 900p H.264.
A separate four-client check on an M1 passed with 36 screen readings and
42 expected microphone markers. Its eight-client listening runs failed
the reference signal check before measurement. Without tab recording
two M1 runs received only one of the two expected videos on the first
speaker before the eighth arrival. An overloaded comparison run was
stopped. On the M4 that variant passed all 84 readings over 15 seconds
using VP8. The M1 result remains open.

A separate twelve-camera run on `62afe00d` ended with 132 camera streams
at 480 × 360 and 11 screen streams at 1600 × 900. Other workloads shared
the machine and no listening reference was valid. Only the dimensions
are usable from that run.

The 45-second M4 repeat at `8dd38a01` kept those dimensions with all
twelve listening references valid. All 3,828 expected markers arrived
across 132 audio paths. The worst path had 205 ms p95 onset and the
largest concealment ratio was 0.04%. Median host CPU idle was 6.9% across
13 samples. This is below the 25% headroom target. Split the load before
attempting sixteen cameras. None of these runs measures battery life.

## Direct-path decision

Keep direct calls as the small-room reference. Compare the same scenes on
separate hosts with selective forwarding, including the realtime SDK.
Measure sender upload and visible and hidden video decoders separately.
Keep the speech checks during layer changes. A shared fixture already
below the 25% headroom target at twelve cameras cannot fairly qualify
sixteen cameras. Direct calls with 16 cameras, two simultaneous shares, physical
phones, protected routes, interruption recovery, sustained operation and
2,000 concurrent viewers are still open.

The private G19 playout receipts are `m4-stage-two`, `m4-stage-four-sampled`,
`m4-stage-eight`, `m4-stage-twelve`, `m4-twelve-audio` and `m4-sixteen-audio`.
Each contains the anonymised browser report and the host samples.

## Forwarded gallery

The [experimental SDK](realtime-call-adapter.md#forwarded-cameras-and-two-protected-presentations)
at `8808e93e` used Chromium 151.0.7922.34, Node 24.21.0, RelaySwarm
`de2cbd6f` and Sapflow `27cea3d2`. Every participant sent a generated
microphone and camera to one operator on the M4 Max. Two participants
also sent independently protected presentations with audio. The encoder
used VP8 at 320 × 180, 12 fps and a 200 kbit/s target, and Opus at
24 kbit/s. Each participant received every other microphone and share.
The smaller gallery selected four other cameras at connection time.

| Hosts | Cameras per listener | Camera paths | Share paths | Slowest video (fps) | Slowest audio (frames/s) | Total received (Mbit/s) | Stalled audio windows |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| M4 | 15 | 240 | 30 | 12.03 | 49.94 | 35.862 | 0 |
| M4 | 4 | 64 | 30 | 12.04 | 49.96 | 21.186 | 0 |
| M4 + M1 | 4 | 64 | 30 | 11.40 | 45.33 | 21.133 | 37 |

Each row covers 90 half-second sampling windows plus collection time
(48.9, 47.5 and 47.6 seconds). Rates use changes in application datagram
bytes over the measured duration, excluding transport overhead. The
slowest rates are the lowest per-path averages. Each stalled window
counts one audio path with zero progress during one interval. Audio
progress measures scheduled frames on the PCM graph. The direct-path
speech measurements above use a different workload and capture method.

On the M4, limiting the gallery saved 176 camera decodes and 40.9% of
incoming traffic. Median send rates were 0.138 and 0.139 Mbit/s. Neither
run delivered off-page video or stalled any of the 270 audio paths.
The sampled private centres stayed covered and the allowed edges stayed
visible. Hiding one presentation silenced it and left the other visible
and audible. Showing it again restored both picture and sound. Same-host synthetic camera frame age
p95 was 165 ms with all cameras and 161 ms with four.

The split placed 14 participants on the M4 and two on an M1 Mac mini,
with one presenter on each. All 37 audio stalls affected M1 listeners.
Of these, 30 came from M4 senders and seven from the other M1 participant
through the M4 operator. Even in the reverse direction, M4 listeners
discarded 4,228 late audio frames from the M1. Paths entirely on the M4
had zero late or playout queue drops. The operator counted zero rejected
or dropped datagrams. This leaves network delay and endpoint scheduling
open. Nineteen video paths stalled and 16 samples missed the visible
edge. No sample exposed the red centre. This run failed before the
independent hide check.

A smaller control kept two participants on the M1. Four participants
with two cameras per listener passed the progress and hide checks,
although 910 late audio frames were discarded across the 18 paths.
Eight participants with four cameras per listener already failed.
There were 13 stalled audio windows, again all on M1 listeners, three
frozen video paths and eight missing edge samples. Eight is the first
observed failure in this series. The camera count changed between tests,
so this does not establish a capacity limit.

With just one participant on the M1 and 15 on the M4, four cameras per
listener passed the same progress and hide checks. The 46 paths involving
the M1 still lost 5,248 frames to lateness and 1,828 to the playout queue
in 48.8 seconds. The slowest path averaged 46.22 frames/s. Keep the SDK
experimental. Measure receive gaps before decode alongside the local
playout clock and repeat with the same camera count and a different
route before changing queue or latency limits.

Private receipts in `kithmoot-stage-forward-20261212` are `final16-full`,
`final16-page`, `split16-audit`, `split4-control`, `split8-control` and
`split16-single`. These are short generated-media checks. Physical
speakerphone sound, live gallery controls, moderation, long calls and
audience capacity need separate qualification.

### Changing pages during a call

On 14 December 2026 the [experimental adapter](realtime-call-adapter.md#live-camera-pages)
at `7ff4a436` ran on the M4 alone and with listeners on an M1. All
sixteen participants sent generated video and speech to the same M4
operator. Every listener received four other cameras, each other
microphone and every remote protected share with its audio. This gave
64 camera paths, 30 share video paths and 270 audio paths.

After measuring those paths and checking independent share hiding, one
listener selected four different cameras, then no cameras, then the
original four. The listener used the same connection throughout.
The test checks actual camera packet counts before local filtering,
active decoders and playback on another listener. Each hidden camera
had to receive zero packets during a second after a 350 ms drain.
Every visible video had to advance by at least two frames, and the
listener kept both protected shares and 17 audio paths throughout.

| M4 + M1 participants | Requested baseline | Mic gaps >20 ms | Share gaps >20 ms | All gaps >150 ms | New page / return |
| --- | ---: | ---: | ---: | ---: | --- |
| 14 + 2 | 45 s | 44 | 6 | 33 | Stopped before paging |
| 16 + 0 | 45 s | 0 | 0 | 0 | 332 / 330 ms |
| 12 + 4 | 45 s | 265 | 21 | 0 | 406 / 327 ms |
| 12 + 4 | 120 s | 156 | 25 | 0 | 330 / 392 ms |

Gap totals count resumed PCM output per path during the baseline. Page
times include polling for fresh pictures after a request. The 14 + 2 run
had one long gap on each of the 33 paths into the M1. No paths into
the M4 had a long gap. The longest measured operator timer slip was
11.55 ms. This distribution points to the receiving host or its network
path. The counters cannot distinguish them. In earlier development
trials at 12 + 4, one connection closed before publishing and a second
run had two long microphone gaps. Neither reached the paging check.

The [build identities and aggregate measurements](evidence/stage-gallery-20261214.json)
cover the final code, including the failed run. Private receipts are
under `kithmoot-gallery-pages-20261214`. Repeat with the [forwarded
stage settings](realtime-call-adapter.md#forwarded-cameras-and-two-protected-presentations)
using `REALTIME_STAGE_CAMERAS=4` and PCM output. These are generated
320 × 180 cameras at 12 fps on shared hosts. A real gallery, physical
listening, high-resolution video, long calls and attached viewers still
need qualification.

## Audio priority under load

The [optional SDK setting](realtime-call-adapter.md#forwarded-cameras-and-two-protected-presentations)
was tested with two remote cameras per listener, all microphones and two
protected shares with audio. One non-presenter opted in. The split runs
placed two clients including that listener on the M1. The operator and
remaining clients ran on the M4. The same generated codecs and half-second
windows as above were used. These figures precede the artificial delay.

| Participants | Hosts | Seconds | Audio paths | Slowest audio (frames/s) | Stalled windows | Late frames | Playout queue drops | Frozen video paths |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 4 | M4 + M1 | 47.0 | 18 | 49.87 | 0 | 0 | 6 | 0 |
| 16 | M4 | 47.3 | 270 | 49.97 | 0 | 0 | 0 | 0 |
| 16 | M4 + M1 | 47.4 | 270 | 49.88 | 0 | 0 | 85 | 0 |

Both 16-person runs checked 32 camera and 30 presentation paths. The
208 off-page camera paths received no video. Each presentation could be
hidden and restored independently. The split run still discarded some
audio at playout on the M1. These short samples do not establish audible
quality, long-call stability or improvement caused by adaptation.

After those checks, the fixture held one listener's incoming audio and
released it every 440 ms. The operator stopped forwarding that listener's
second camera. After removing the delay, the camera received zero packets
for the measured 1.25 seconds. The leading camera, both shares and all
five or 17 audio decoders advanced. A second listener continued decoding
the same camera. Fresh video resumed on the original connection in all
three runs. The delay was applied after transport, so this exercises
detection and recovery independently of available network capacity.

An earlier four-person split run missed the recovery deadline when the
policy required five perfect seconds. A deterministic test now covers
occasional late frames during recovery. The private receipts under
`kithmoot-voice-priority-20261212` are `split4` for that failure and
`split4recovery`, `final16` and `split16` for the table.

## Capture gaps and Opus time

A 16-person run with 14 clients on the M4 and two on the M1 kept **all**
240 camera, 30 presentation and 270 audio paths moving for 48.8 seconds.
Moving six more clients to the M1 and extending the full gallery to 240
sample windows exposed a different failure. All 15,325 stalled audio
path samples originated at the M1, even for listeners on the M4. The
operator reported zero send drops.

A separate headless Chromium 151.0.7922.34 experiment fed a generated tone
through the actual worklet and Opus encoder. After 12 blocks the test
acknowledged and skipped 28 consecutive 20 ms blocks. With the original
encoder timestamps the largest gap in 24 published frames was 20,001 µs.
Preserving input capture times produced 579,767 µs, close to the expected
580 ms. The former timeline made current audio look increasingly old
after missing capture blocks.

The repeat used the same two hosts, eight clients each, one presenter
per host, VP8 at 320 × 180 and 12 fps, and PCM playout. The full gallery
used fixed subscriptions. With two cameras per listener one client also
enabled audio priority. The figures exclude deliberate delay injection.

| Remote cameras | Clock | Seconds | Stalled audio path samples | Late frames | Playout queue drops | Slowest audio (frames/s) | Frozen video paths |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 2 | Opus | 52.5 | 232 | 29,285 | 1,741 | 41.32 | 2 |
| 2 | Capture | 50.6 | 0 | 0 | 773 | 49.56 | 0 |
| 15 | Opus | 184.0 | 15,325 | 708,888 | 26,382 | 1.40 | 7 |
| 15 | Capture | 167.6 | 0 | 143 | 22,236 | 46.81 | 0 |

Each audio sample covers one directed path between polls. There were 90
windows for two cameras and 240 for the full gallery. Collection overhead
made the intervals longer than the requested half second. No sampled
private centre was visible. Two allowed edge samples were missing before
the fix in the full gallery. Both repeats passed independent share hiding.

Machine load and Wi-Fi varied. With two cameras the M1 had 7.4% median
idle CPU before and 29.3% afterwards. The full-gallery repeat had 7.3%.
The isolated test establishes the clock behaviour. The comparison cannot
attribute every difference to that change. Capture gaps still lose sound,
and playout discarded 22,236 frames alongside 2,192,378 scheduled frames
in the full-gallery repeat. Test slower playback clocks and hardware
output before treating this as a listening pass. In a separate two-person
650 ms delayed delivery test, 23 of 33 released frames were rejected as
late and playback recovered with the existing deadline.

Receipts in `kithmoot-voice-priority-20261212` are `allcams`, `balanced16`,
`balanced2`, `clockBalanced16`, `clockBalanced2`, `clockDelay` and
`clock-proof.jsonl`. The original clock used revision `17b1224b`.

## Slow playback clocks

The optional realtime PCM mixer can shorten repeated microphone sound
under sustained queue pressure. Shared sound keeps its full duration.
The normal WebRTC call path is unchanged.

In a 30-second unit test the decoder supplies one block every 20 ms and
the render clock advances only 19.4 ms. With fixed blocks, the mixer
refused 39 blocks. With pacing, it refused none, scheduled all 30 voiced
markers without gaps and kept the 160 Hz fundamental within 0.5 Hz.
A separate five-block burst followed by a catch-up gap needed no edits.

To separate clock behaviour from changing CPU load, we recorded only
arrival times in audio frames at mixer input for two full-gallery tests.
Each had eight listeners on each Mac and 15 remote microphones per
listener. We replayed each timing trace twice through the compiled
scheduler with 20 ms periodic input, releasing credits at the scheduled
end of each block. The input matched every 300 samples. This simulation
excludes worklet acknowledgement delays and real speech variation.
Figures sum the 120 microphone paths on each host, including startup.

| Trace | Host | Refused blocks, fixed → paced | Gaps, fixed → paced | Gap seconds, fixed → paced | Seconds shortened |
| --- | --- | ---: | ---: | ---: | ---: |
| Short | M4 | 4 → 3 | 634 → 636 | 26.35 → 26.34 | 0.08 |
| Short | M1 | 1,657 → 1,117 | 458 → 464 | 22.45 → 22.85 | 11.17 |
| Long | M4 | 11 → 11 | 2,538 → 2,544 | 113.09 → 113.24 | 0.15 |
| Long | M1 | 5,981 → 4,436 | 1,443 → 1,437 | 61.12 → 61.70 | 31.58 |

The first trial started shortening at 60 ms. A timing model of the short
M4 trace predicted five times as many restarts because the mixer spent
the buffer needed to ride out jitter. At 125 ms it rarely touches the
M4 input. The M1 replay trades some whole-block losses for shorter
repetitions. Total gap duration can still grow. A frame count alone
cannot establish that speech sounds better.

A separate run without instrumentation used the same two hosts, headless
Chromium 151, two protected shares and 240 remote cameras. In 150.5 s
all 270 audio directions advanced in every sample window. The slowest
scheduled 48.91 frames/s. We counted 2,014,468 scheduled blocks, 3,879
playout refusals and 87 late frames. No camera froze and no sampled
private centre was visible. Independent share hiding and recovery passed.
The M1 had 12.2% median idle CPU. Hardware output was disabled. Real
speech, acoustic echo and physical devices still need listening checks.

Private receipts in `kithmoot-playout-20261213` include `timings` and
`guarded16` (timing traces and `mics125.jsonl` replays), `replay.mjs`
and `final16` (uninstrumented result).

## Worklet output gaps

On 13 December 2026 we measured the last step inside the optional
[PCM mixer](realtime-call-adapter.md). Each worklet counted 48 kHz
samples copied into an output before gain. No microphone or speaker
hardware was active. A sample that arrives after its render deadline
can be missed even when the decoder and audio clock both advance.
A gap is the time between copied spans. A gap may include missed
samples. A stall is a whole polling window with no progress on one
path. We check stalls separately because a permanent stop never resumes.

Each run used Chromium 151, the pinned RelaySwarm operator and Sapflow
queue, sixteen generated cameras and microphones and two independently
protected presentations. All cameras were subscribed. This gave 240
directed microphone paths and 30 share audio paths. A first eight/eight
split across M4 Max and M1 Macs failed with 164 stalled output windows,
139 stalled decoder windows and two frozen video paths. Median idle CPU
on the M1 was 0.5%. That run predates the 150 ms counter.

The following runs placed twelve clients on the M4 and four on the M1.
All durations in the gap column sum across the 270 paths. The original
row includes the new counters with the previous scheduling policy.

| Policy | Measured seconds | Missed samples | Gap seconds | Gaps >20 ms | Gaps >150 ms | Queue refusals |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Original | 52.0 | 53,054 | 5.309 | 132 | 0 | 88 |
| Send urgent batches immediately | 53.8 | 7,397 | 12.865 | 346 | 0 | 290 |
| Also align short restarts | 52.8 | 448 | 9.947 | 122 | 0 | 153 |
| Longer run with both changes | 141.7 | 2,452 | 18.590 | 187 | 0 | 505 |

In the four twelve/four runs, all outputs advanced every window, video
remained live, the private centres stayed covered and independent
share hiding and recovery passed. The forwarder reported no send
drops. Machine load varied. The final short run missed fewer samples
but spent more time in gaps than the original. These runs cannot
establish a general improvement in listening quality.

### Replay with identical arrival times

We replayed the two earlier sixteen-person timing traces through the
compiled scheduler, including the shares. Each mixer received its own
sources in arrival order with the same 160 Hz test input. The model
fires the batch timer after exactly 8 ms and returns a queue credit at
the scheduled end. It assumes another 256 samples for worklet delivery.
It omits actual timer jitter, variable credit delays and speaker hardware.

| Trace | Missed seconds, old → new | Gap seconds, old → new | Gaps >20 ms, old → new | Transfers, old → new |
| --- | ---: | ---: | ---: | ---: |
| Short | 13.053 → 2.276 | 71.371 → 58.083 | 1,300 → 642 | 72,820 → 76,471 |
| Long | 36.828 → 7.050 | 246.917 → 211.614 | 4,713 → 2,651 | 192,981 → 202,649 |

The mixer spends more transfers to preserve the start of a block.
It neither extends the queue nor manufactures replacement sound.
The new stage check fails if any PCM output stops for a sample window
or resumes after a gap over 150 ms during continuous generated input.
Physical listening, battery impact, sustained CPU headroom and a stage
with the live audience attached remain open.

[Aggregate counters and build identities](evidence/stage-render-20261213.json)
cover the runs above. Private receipts in `kithmoot-render-gaps-20261213`
include the run directories, `check.mjs` and the replay logs.

## When packets arrive on time but sound breaks up · 13 December 2026

The original audio priority check missed pressure after decode. With
four Chromium participants and every fourth PCM block refused at one
listener, the second camera stayed subscribed. The revised listener
also checks queue refusals and gaps at the mixer. Its decisions stay
local to that connection. The [adapter guide](realtime-call-adapter.md)
describes the thresholds and how to reproduce the test.

| People | Audio paths at listener | Blocks refused | Late frames | Paused camera packets in 1.25 s | Fresh frames on return |
| --- | ---: | ---: | ---: | ---: | ---: |
| 4 | 5 | 130 | 0 | 0 | 2 |
| 16 | 17 | 409 | 0 | 0 | 2 |

Both tests first exercised late arrivals, recovered and then applied
the PCM fault. The leading camera, both protected shares, every audio
decoder and another listener's view of the paused camera advanced.
This verifies the response to pressure. The fault deliberately drops
sound, so these tests cannot establish uninterrupted speech.

A separate 30-second simulation ran the render clock 3% fast. Extending
well-matched speech cycles kept all 30 markers with no gaps or refusals.
The unchanged presentation path still had gaps. In the two arrival
replays above, gaps over 20 ms changed from 642 to 642 and from 2,651
to 2,646. Refusals stayed at 1,211 and 4,894. Clock correction alone
does little for those overloaded runs.

### Full gallery with a local audience

The same M4 ran 16 generated microphones and cameras, two protected
shares, ten Chromium players and 1,990 HTTP readers. Each run covered
30 whole segments and 121,390 verified HTTP responses. Camera reduction
was disabled for this exercise. The audience check still fails if any
microphone tone is below −48 dB in any 100 ms observation.

| Run | Audio code | Minimum CPU idle | Stage microphone gaps >20 ms | Missed tone observations | Result |
| --- | --- | ---: | ---: | ---: | --- |
| wholeBefore | Original | 30.51% | 0 | 0 | Pass |
| wholeAfter | Revised | 28.22% | 6 | 1 | Fail |
| wholeAgain | Revised | 29.18% | 0 | 0 | Pass |
| wholeFinal | Revised | 3.33% | 273 | 51 | Fail |
| pairBase | Original | 20.93% | 0 | 0 | Pass |
| pairCandidate | Revised | 18.40% | 1 | 0 | Pass |

In wholeFinal all ten players missed tones between 41.258 and 43.069
seconds of programme time. The harness now records up to eight misses
per player with frequency, level and timestamps. The last pair used
the same instrumented harness back to back. Both passed, but the
variation between runs leaves the cause of the losses unresolved.
HTTP readers exercise delivery only. Ten local players, short runs and
generated sound cannot establish capacity for 2,000 viewers or prove
listening quality on a real device.

[Aggregate measurements and build identities](evidence/stage-audio-headroom-20261213.json)
include the failed checks. Private run logs and replay scripts are in
`kithmoot-audio-headroom-20261213`.

## Recovering after a long gap

On 14 December 2026 a ten-viewer control with sixteen people on stage had no forwarding
drops, late decoder rejections or frozen video paths. The mixer still
refused 373 blocks. All eleven gaps over 150 ms were reported in one
sampling window near gallery startup. The counts alone cannot tell us
what caused the original interruption.

When a decoded block arrives at least four 20 ms periods after the last
scheduled sample, the mixer in this trial sent it immediately with 12 ms
of lead. This was the minimum for a short aligned restart. A 130 ms
interruption scheduled a 142 ms gap in the foreground instead of 158 ms.
The [later burst tests](#recovering-a-full-burst) refine this timing. The eight-block limit, 150 ms ceiling and startup reserve
are unchanged. This cannot replace sound that was never received.

We repeated the [same arrival traces](#replay-with-identical-arrival-times)
with the current speech pacer and a 256-sample worklet handoff. Totals
sum over 270 paths. The short run was unchanged on every measure below.

| Long replay | Before | After |
| --- | ---: | ---: |
| Gaps over 150 ms | 29 | 18 |
| Gaps over 20 ms | 2,646 | 2,647 |
| Total gap time | 211.455 s | 210.815 s |
| Refused blocks | 4,894 | 4,862 |
| Missed sample time | 7.041 s | 7.074 s |
| Transfers | 202,643 | 202,702 |

The shorter lead resumed the generated sound sooner after long delays. The model
also lost 33 ms more of accepted blocks. With a 512-sample handoff the
same 11 severe gaps disappeared and missed sample time rose from
42.959 s to 43.132 s. Applying this change after shorter interruptions
had larger costs. A 20 ms trigger added 267 gaps over 20 ms on the long
trace at 256 samples. Keep the change specific to long interruptions.
These simulated results need a physical listening check.

## Recovering the start of a late audio block

On 14 December 2026 a regression test sent a single impulse in the
first sample of a speech block. The sender handed it off with 128 samples
left before its scheduled start. Delivery took 256 samples. At
`ca111df0` the impulse vanished. At `3cc70fd7` the worklet played it once,
counted the actual 128-sample gap and released the block. Other tests
exercise expired audio, recovery across successive blocks, queue pressure
and reset.

Moving every near-deadline block later created extra interruptions in
Chromium. Moving only blocks that really arrived late preserved their
onsets, but held queue credits longer. Two short runs refused 76 more
whole blocks in total. We then tested three ways to stop recovery when
a burst fills the queue. Keeping the original deadline with seven or
eight blocks waiting reduced clipped sample time from 3.294 s to 0.493 s
and refusals from 2,641 to 2,630 across the two four-way comparisons.
All timings sum across paths. Each comparison ran the original player
alongside the candidates in the same browser.

### Longer browser comparison

These trials replay the [earlier arrival traces](#replay-with-identical-arrival-times)
in real time in Chromium 151 on one M1. Sixteen listeners each used a
before and after mixer on the same 48 kHz processing clock with speaker
output disabled. Each received all remote microphones and presentation
audio, 270 paths per version. A generated 160 Hz input replaced each
decoded block. The replay aligns each listener's first arrival, reads the
same clock value for both pushes and alternates which version goes first.
The second run reverses mixer creation order. A busy browser can dispatch
late and the real worklet can advance between paired submissions.

| Run | Player | Clipped ms | Gap seconds | Gaps >20 ms | Gaps >150 ms | Refused blocks |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 1 | Before | 2,550.5 | 208.339 | 2,683 | 18 | 5,040 |
| 1 | After | 333.1 | 205.818 | 2,682 | 18 | 5,029 |
| 2 | Before | 2,021.4 | 206.493 | 2,655 | 18 | 4,946 |
| 2 | After | 202.9 | 204.504 | 2,650 | 18 | 4,935 |

Each player received 2,090,322 blocks per run. Across both runs the new
player lost 88% less of the accepted audio and refused 22 fewer blocks.
The worst listener still had three gaps over 150 ms in each run.

Clipped time covers missing samples of accepted blocks. A refusal loses
a whole 20 ms input block. Gap time measures output between copied spans
and can overlap clipping. A block can play up to 5.33 ms later. Total
call latency remains unmeasured here. The original network, decoder and device load
are absent. These results cannot establish physical listening quality,
remove long network interruptions or qualify a live event.

[Aggregate counters and build identities](evidence/stage-pcm-onsets-20261214.json)
cover the short and long comparisons. Private generated timing receipts
and replay drivers are in `kithmoot-speech-recovery-20261214`.

## Tracing both presenters

On 14 December we ran two Chromium processes with 14 generated participants
in one and two in the other. The first browser and native forwarder stayed
on the M4 Max. We ran the second browser on the M4 and then the M1.
Each of the 16 participants sent a camera and microphone, watched four
remote cameras and received all remote audio. Participants 1 and 16 also
shared protected windows with sound. There were no viewers or physical
audio devices. Both machines were shared.

| Second browser | Measured seconds | Microphone gaps >150 ms | Share gaps >150 ms | Longest operator timer slip |
| --- | ---: | ---: | ---: | ---: |
| M4 | 127.3 | 0 | 0 | 4.71 ms |
| M1 | 127.9 | 30 | 15 | 7.72 ms |

These are counts across 240 microphone paths and 30 share paths. A pause
on one source can affect many listeners. The second run failed the existing
150 ms limit. By the later failure snapshot all 16 listeners had recorded
at least one long gap. All 61 cumulative gaps were on audio sent from
participants 15 and 16 on the M1. The snapshot includes time outside the
measurement window, including collection of the traces.

The [four presenter traces](realtime-call-adapter.md#finding-pauses-in-generated-stage-audio)
include setup. On one Mac the longest interval at decoder output was
33.7 ms. Across Macs each path had 248 or 249 pauses over 80 ms, with
median repeat intervals of 524.0–524.4 ms. All 991 matched pauses first
crossed the threshold on the receiving side of the inter-machine hop,
at forwarder input for M1 senders and browser receipt for M1 listeners.
This span includes browser, OS and network scheduling.

Each trace also had one unmatched decoder pause above 150 ms. We cannot
assign those four pauses to a particular step or pair them with individual
output gaps. An earlier exploratory two-Mac run had 247 pauses over 80 ms
per trace and no output gap over 20 ms. The regular pauses alone do not
explain the failure. Isolating the M1 uplink and recording missing or reordered frames at each
hop remain open. The mixer tests below address a separate, reproducible
loss after decoding.

[Aggregate counters and build identities](evidence/stage-continuity-20261214.json)
cover the final fixture, including both four-person checks. Private reports
and launch scripts are in `kithmoot-stage-continuity-20261214`.

## Recovering a full burst

After a long interruption, eight 20 ms blocks could arrive at the mixer
together with all eight slots free. The last one needed a start 152 ms
ahead, beyond the 150 ms ceiling. Once a source has gone 120 ms without
scheduled audio, we now send its first returning block immediately with
8 ms of lead. The eighth starts 148 ms ahead. The ninth still needs a
credit from the worklet.

The scheduler tests reproduce the refusal on the original mixer for
speech and presentation audio. With the new timing both fit. In a separate
worklet test, after 128 ms without scheduled audio, all 7,680 returning
samples played in order exactly once. The worklet reported the full 136 ms
gap including the restart lead.

Shorter slips matter too. A block arriving 9 ms late used to get a fresh
28 ms lead in a foreground tab. It can still make the next boundary with
11 ms to spare, reducing the scheduled gap from 37 ms to 20 ms. We keep
this boundary through 12 ms of lateness. For slips over 12 ms and below
80 ms the mixer now allows one 20 ms period from arrival. New calls and
explicit resets retain their startup timing.

### Comparing the same arrival times

We tested the long-gap change alone first. In two long Chromium replays
it reduced gaps over 150 ms from 35 to 28 in total but refused 12 more
blocks and added 0.34 s of combined gap time. We also tried earning
speech pacing credit earlier. That cost extra gaps when a delayed group
of packets caught up. The final comparison keeps speech pacing unchanged.

Both mixers received the [same recorded arrival schedules](#replay-with-identical-arrival-times)
with generated audio on the same 48 kHz Chromium processing clock. We
reversed mixer creation order for the second run of each trace and
alternated which mixer received each block first. Scheduler dispatch
could lag by up to 30.65 ms. Each pair covers 270 paths with hardware
output disabled. Counts and times sum across paths.

| Replay | Mixer | Refused blocks | Gap seconds | Gaps >20 ms | Gaps >150 ms | Clipped ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Short 1 | Before | 1,402 | 58.325 | 698 | 0 | 509.6 |
| Short 1 | After | 1,287 | 55.142 | 507 | 0 | 267.1 |
| Short 2 | Before | 1,238 | 55.944 | 639 | 0 | 88.8 |
| Short 2 | After | 1,147 | 53.585 | 494 | 0 | 114.9 |
| Long 1 | Before | 5,011 | 205.882 | 2,705 | 18 | 300.3 |
| Long 1 | After | 4,757 | 199.187 | 2,267 | 17 | 296.7 |
| Long 2 | Before | 4,955 | 204.532 | 2,652 | 17 | 219.6 |
| Long 2 | After | 4,701 | 198.141 | 2,286 | 17 | 254.0 |

All 16 listeners had less combined gap time in each comparison. Across
5,778,636 blocks per mixer, the new timing refused 714 fewer blocks and
reduced combined gap time by 18.63 seconds. There were more individual
interruptions (15,799 to 17,949). Some restarts now fall exactly on the
20 ms boundary. Gaps strictly over 20 ms fell from 6,694 to 5,554.
Clipping increased in two runs. A listener still experienced three gaps
over 150 ms in each long run. Shorter aggregate gaps cannot establish
audible improvement or resolve the earlier two-Mac failure.

### Live stage checks

We used the [same two-browser layout](#tracing-both-presenters) with
16 generated stage publishers, four remote cameras per listener and
two protected shares. No audience was present.

| Mixer | Second browser | Seconds | Refused blocks | Gaps >20 ms | Gaps >150 ms |
| --- | --- | ---: | ---: | ---: | ---: |
| Long restart change only | M1 | 129.2 | 566 | 489 | 0 |
| Combined | M4 | 128.4 | 0 | 4 | 0 |
| Combined | M1 | 127.8 | 55 | 440 | 0 |

All three passed the stage checks. All refusals occurred on the two M1
listeners. The four traced paths in the final split run had no decoder
interval over 150 ms. This time the upstream pauses were shorter than in
the failed run. The machines were shared and load varied. Use the paired
replays for the timing comparison. Real speakers and microphones, repeated
long outages and audience sound still need verification.

[Aggregate measurements and checksums](evidence/stage-burst-20261214.json)
cover all six paired replays and the three live stages. Private generated
reports and replay drivers are in `kithmoot-stage-burst-20261214`.

## Speech through recurring stalls

The two-Mac traces showed bursts about half a second apart. A separate
30-second test now holds four 20 ms blocks every 520 ms, then releases
them with the next block. When the render clock ran 1% fast, each refill
cleared the speech mixer's allowance to extend sound. At `549f6fb9` the
longest output gap was 20 ms. With the new timing there was no gap or
refusal. All 30 voiced markers survived. At normal speed the same pattern
needed no edits. This isolates a playback failure without establishing
the cause of the original network pauses.

The experimental PCM mixer now remembers a low queue for up to 600 ms
of intervening audio. At the other extreme, it starts observing a full
queue 5 ms earlier. It can still adjust only a close waveform match in
a 20 ms microphone block, by at most 5% of the input over time. Shared
sound keeps its duration. The normal WebRTC call path is unchanged.

### Paired Chromium replays

Each mixer received the [same arrival schedules](#replay-with-identical-arrival-times)
for 16 listeners and 270 paths, including 240 microphone paths. The
two mixers shared a 48 kHz audio clock. We alternated dispatch order
and reversed creation order on the second run of each trace. We ran
both traces twice with tones on the M1 and twice with two synthesised
voices on the M4. The replay loop could lag by up to 86.69 ms. Compare
each input against its own control. Hardware output was disabled.

The table sums microphone results across four runs for each input.
A refusal discards a whole 20 ms block. Clipped time measures samples
missed within accepted blocks. Output gaps can overlap clipping.

| Microphone measure | Tone before | Tone after | Speech before | Speech after |
| --- | ---: | ---: | ---: | ---: |
| Refused blocks | 15,662 | 14,278 | 11,565 | 9,353 |
| Gaps over 20 ms | 5,910 | 4,765 | 4,448 | 4,230 |
| Gaps over 150 ms | 20 | 16 | 16 | 16 |
| Combined gap seconds | 513.55 | 380.64 | 420.92 | 356.00 |
| Clipped seconds | 5.254 | 5.469 | 0.872 | 1.255 |

We also counted blocks with a source RMS of at least −40 dBFS before
applying gain. Of those, 9,549 were refused before and 7,664 after.
On channels attenuated by 20 dB the corresponding counts were 4,859
and 3,863. Speech gap time fell in 61 of 64 listener comparisons. The
worst listener still had three gaps over 150 ms in each long speech run.
The extra clipping and remaining interruptions need listening tests with
real speakers, including overlap. This replay cannot establish intelligibility,
mouth-to-ear delay or echo cancellation.

### Two-Mac stage check

A four-person smoke test passed, followed by a 129.01 s generated call
with 14 publishers and the forwarder on the M4 and two publishers on the M1.
Each participant sent audio and video, received four remote cameras and
processed all other microphone sources. Two participants
shared protected windows with sound. No audience or hardware playback was
involved.

All 240 microphone paths and 30 shared-audio paths advanced in every
measurement window. No video path froze. There were 38 microphone and
15 shared-audio gaps over 20 ms, none over 150 ms. All 140 refused PCM
blocks were on the M1. No compressed audio was discarded as late or due
to decoder queue pressure. The minimum video rate was 12.04 frames/s.
This single live rehearsal checks operation under load. Use the paired
replays above to compare timing changes.

[Aggregate results and build checksums](evidence/stage-speech-drift-20261214.json)
cover all eight comparisons and both stage checks. Private generated reports
and replay scripts are in `km-speech-drift-20261214`.

## Keeping both sides of a speech boundary

On 14 December 2026 the higher recovery rate in the [preceding trials](#two-mac-stage-check)
prompted a closer look at clipped samples. With seven blocks waiting, the
worklet could play the end of a delayed block over the scheduled start
of the next one. The following block then lost its opening samples.
Keeping every block longer risks refusing entire incoming blocks.

The mixer now reserves 256 floats per input. At the original release
boundary it can copy a shifted block's unplayed tail into that buffer,
return the credit and play the tail before the next queued block. The
shift stays within 256 samples of each original start, including after
repeated transfers. A gap absorbs it. The final block keeps its credit
until it finishes. Clearing an input also clears the buffer.

In a regression test the first render starts 280 samples late. Ten
consecutive 960-sample blocks fill and replenish all eight queue slots.
Only the first 24 samples expire. The other 9,576 play in order, exactly
once. Separate tests skip part of a carried tail and reassign a slot
before its tail plays.

### Paired speech results

We rebuilt the two synthetic voices. One waveform differed from the
earlier run, so we used a fresh control at `cbce5380`. Each comparison
used identical audio and arrival times for both mixers in one headless
Chromium instance on the M4. We used two traces, each in both mixer
creation orders, with 16 listeners, 240 microphone paths and 30 shared
sound paths per mixer. Audio output was disabled. These totals sum
across all paths and four runs.

| Measure | Before | After |
| --- | ---: | ---: |
| Microphone samples missed inside accepted blocks | 53,228 | 1,352 |
| Microphone blocks refused | 9,257 | 9,223 |
| Refused blocks with source RMS at least −40 dBFS | 7,540 | 7,522 |
| Microphone gap time in seconds | 354.01 | 352.98 |
| Microphone gaps over 20 ms | 4,257 | 4,252 |
| Microphone gaps over 150 ms | 16 | 16 |
| Shared sound samples missed inside accepted blocks | 4,730 | 1,088 |
| Shared sound blocks refused | 1,569 | 1,568 |

Clipping fell in all four comparisons. Whole-block refusals varied
between runs, including five extra in an earlier short prototype trial.
The longer gaps remain. Missed samples and gap time can overlap and
must be kept separate. Real voices, intelligibility, echo and end-to-end
latency still need a listening check.

### Two Macs with two protected shares

A four-person smoke test passed. The next rehearsal ran for 129.15 s
with 14 generated participants on the M4 and two on the M1, four remote
cameras per listener and two presenters sharing sound. All 270 audio
paths advanced in every measurement window. No video froze. No accepted
audio samples expired and no gap exceeded 150 ms.

We observed 137 microphone and 89 shared sound gaps over 20 ms, up
from 38 and 15 in the previous independent rehearsal. Of these 226 gaps,
222 were on paths from the M1 to the M4. All 381 refused playback blocks
were on the M1. The two rehearsals used different arrival times, so use
the paired runs above for the effect of the mixer change. Investigate
source timing on the M1 separately. Neither rehearsal included viewers
or hardware playback.

[Aggregate results and checksums](evidence/stage-playout-clips-20261214.json)
cover all four paired comparisons and both stage checks. Private reports
and replay scripts are in `km-stage-clips-20261214`.
