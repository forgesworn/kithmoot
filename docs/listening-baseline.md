# G19a listening baseline

Run the listening collector against the offline Chromium performance fixture. It measures the digital sound rendered by each synthetic test tab, alongside the existing WebRTC RTP, jitter-buffer and decoded audio counters. It uses generated syllables with two spectral markers per microphone. Each of up to 16 publishers has a different pair of tones. The detector scores each voice separately when syllables overlap.

```sh
PERF_LISTENING=1 PERF_DEVICES=2 PERF_WORKLOAD=audio PERF_SECONDS=45 \
  npx playwright test -c playwright.performance.config.ts

PERF_LISTENING=1 PERF_DEVICES=8 PERF_SPEAKERS=2 PERF_WORKLOAD=share PERF_LATE_JOIN=1 PERF_SECONDS=45 \
  npx playwright test -c playwright.performance.config.ts

PERF_LISTENING=1 PERF_DEVICES=8 PERF_SPEAKERS=2 PERF_WORKLOAD=share PERF_LATE_JOIN=1 \
  PERF_STUDIO=1 PERF_POPOUT=1 PERF_QUIET_JOIN=1 PERF_SECONDS=300 \
  npx playwright test -c playwright.performance.config.ts
```

Use `PERF_DOCKED=1` to observe the second device with its call docked. Use `PERF_POPOUT=1` with the share workload to observe the regular viewer and its video popout separately. The popout and each publishing device have zero expected markers from sources they should never hear. The existing share fixture provides silent video. The late-join test records join stages and scores the new listener once the media readiness checks have passed.

### Moderated stage

Set the device and speaker counts equal. Keep the number of browser processes,
media profile, hardware and collection time fixed when comparing stage sizes.
Start small and check CPU and memory between runs. The
[stage measurements](stage-listening.md) include the first observed host limit.

```sh
PERF_LISTENING=1 PERF_DEVICES=4 PERF_SPEAKERS=4 PERF_WORKLOAD=share \
  PERF_LOCAL_BROWSER_PROCESSES=2 PERF_SECONDS=45 \
  npx playwright test -c playwright.performance.config.ts
```

The first two microphones keep their original markers. Each publisher
sends a 300 ms syllable every 1.5 seconds. Starts are 100 ms apart up
to 15 publishers and 93.75 ms apart at 16. The receipt records the
frequencies and spacing. Sixteen publishers generate 240 directed paths.
Each receiver must detect every other voice and none of its own. This
staggered workload exercises overlapping speech with up to four syllables
at once. All microphones remain on.

### Studio and quiet entry

`PERF_STUDIO=1` opens **Room mixer → Screen share → Preview programme** on
the producer. It selects the live share. Each sample requires a new frame
from a visible, muted, video-only preview. The producer should still hear
the other speaker exactly once in the call. The second device can open the
share popout at the same time.

`PERF_QUIET_JOIN=1` requires at least three clients, with the last client
in the audience. Its analyser starts before Join. The last client chooses
**Join without audio** and stays quiet for four additional marker periods
after media readiness. Look under `listening.quiet` for advancing packet
and jitter-buffer counters, simultaneous audible references on other tabs
and zero detected speaker markers on the quiet tab. Chromium can report
zero received audio energy during deliberate mute. After **Turn sound on**,
the normal energy and single-playback checks must pass on that same tab.
The listener must never request a microphone.

## Evidence gates

- The run requires headless Chromium on one host, loopback app and relay fixtures, and at most 16 speakers. Browser camera and microphone permissions are denied. The fixture supplies microphone, camera and screen sources in the page. KithMoot's device STUN setting points to a loopback-only responder so ICE can find a direct same-host path with capture permissions denied. The receipt records STUN response counts and selected candidate types.
- Chromium hardware audio output is disabled at launch and the collector checks the actual browser flags before opening a room. The collector requests only the current test tab, excludes system audio and monitor capture, and verifies the tab's private capture handle and local playback suppression before connecting the analyser. A separate synthetic reference marker must arrive through an ordinary HTML audio element on every observed tab, including a popout where the workload expects silence. The primary tabs verify this path before joining the call. Their receipts record the check as a separate join stage.
- The analyser keeps only marker presence, timing and bounded signal aggregates. It connects to Chromium's silent `none` sink. The receipt contains device numbers rather than participant identifiers and has no audio, video or per-marker recordings.
- The analyser aligns its render clock to the host monotonic clock through Chromium output timestamp pairs. Pairs more than 500 ms apart, timestamp ages above 100 ms, local clock steps above 100 ms, insufficient interval coverage or an ended capture invalidate the reading. Accumulated drift across a valid window is reported alongside local alignment quality. The source clocks must be running and stay within 100 ms of their scheduled origin. Incomplete slots are excluded.
- The ordinary two-client audio run uses four control slots after the baseline. They must contain one marker, none during a 500 ms synthetic microphone interruption, two during a second output route delayed by 620 ms, and one after recovery. The extra instance must arrive within 240 ms of the injected delay difference. Each control slot needs a valid clock window. The other workloads report baseline counts and timing separately from these controls.

## Reading the receipt

The run fails if an expected source has no complete slots, if a marker is missing or repeated, or if a silent surface plays a marker. The receipt keeps these counts even on failure.

Look under `listening` in the fixture's `performance/baseline.json`. Each receiver has a surface, clock coverage, reference marker duration, and per-source counts for scored slots, missing markers, repeated markers or unexpected playback. The capture signal aggregate also covers the reference marker. A missing marker with growing inbound energy and jitter-buffer samples leaves the post-decode route and marker detection for investigation. It takes a valid capture and positive control to make this distinction. The controls establish the detector's response on the ordinary loopback path.

These measurements cover synthetic microphone audio at Chromium's digital output. Onset time includes tab-capture delay. A 300 ms marked syllable every 1.5 seconds measures marker delivery and repeats. Loss between syllables and brief gaps within a detected syllable remain open. Acoustic output, echo cancellation with live microphones, screen-share audio, live programme distribution, device interruptions and real networks need their respective acceptance runs.

## 11 December 2026 observations

**Two clients, ordinary audio.** A 10-second Chromium listening run on local revision `07b67126` with the collector edits scored five full remote-marker slots per receiver. Both heard every scored marker, with no repeats or unexpected local playback. Onset p95 was 167 ms on device 1 and 163 ms on device 2, including tab-capture delay. Both captures passed their clock and reference checks. The controls heard one marker before the gap, none during the 500 ms interruption, two when the delayed route was added and one after recovery. The repeat arrived 620 ms after the original. The aggregate receipt is under `two-collector-arm-verified` in the private run artifacts.

**Eight clients, earlier share and late-join attempt.** The earlier RTP-only run on `aa76831c` started two Chromium processes on the Mac with eight logical CPUs. The one-minute load average rose from 73 to 463. At the pre-late-join readiness check, client seven reported zero inbound audio and video after about 51 seconds. The late join and timed collection were never reached. The overloaded run leaves the first cause of that client's media failure open. The aggregate receipt is under `eight-share` in the private run artifacts.

**Four- and eight-client listening follow-up.** Both share runs were deferred at host preflight. Over the final monitoring window, the one-minute load average ranged from 16 to 22, several samples showed 1–5% CPU idle, and swap usage reached 10.3 GiB. Preflight stopped before either workload started. The larger listening results remain open.

**Two clients, 45 seconds.** A clean checkout of `158b4a99` passed with
29 complete remote slots per tab, zero missed or repeated slots and no
unexpected local markers. Onset p95 was 186 ms and 174 ms including digital
capture. The controls measured 1, 0, 2 and 1 markers respectively and the
duplicate arrived 620 ms after the first. The private aggregate is in
`two-listen45`. This is a local digital playback check. It cannot establish
acoustic echo cancellation or a delay budget for mobile networks.

**Second client docked, 45 seconds.** On `64c36bd2`, both clients heard
all 29 expected markers once and no local markers. Onset p95 was 193 ms in
the regular call and 199 ms in the dock, including tab capture. The private
aggregate is in `two-dock45-v2`. The earlier attempt stopped on an obsolete
Home button selector before measurement.

### 12 December 2026 · Two speakers and a late listener

Both 45-second runs used clean revision `e3338214`, Chromium 151.0.7922.34
and synthetic media on one Mac. All observed paths were direct host-to-host
UDP. Every tab passed the capture checks. Onset includes digital tab capture.

| Workload | Scored remote markers | Missed | Repeated | Unexpected local | Onset p95 per path |
| --- | ---: | ---: | ---: | ---: | ---: |
| Two speakers, audio only | 58 | 0 | 0 | 0 | 145 and 161 ms |
| Two speakers, six listeners, two cameras and one silent share | 406 | 0 | 0 | 0 | 147–164 ms |

The audio control detected one marker before the 500 ms gap, zero during it,
two with the delayed duplicate and one after recovery. The repeat was 620 ms
late. In the moderated run, the last listener joined while both cameras
and the share were already live. That client received both speakers and
all three pictures. Each of the 14 remote audio paths scored 29 full slots.

Scoring started after media readiness. It leaves the join transition, short
gaps within speech, speakerphone echo and real network changes open.
Private aggregate receipts are `g19-m4-control.json` and `g19-m4-late-eight.json`.


### 12 December 2026 · Studio, popout and quiet entry

Chromium 151.0.7922.34 on clean revision `bdd133b1`. The three-client
and eight-client runs each had two publishers with cameras, one silent
screen share, a Studio preview on the producer, a separate share popout
on the second speaker and a late audience member joining without audio.
Each run used a single host and local UDP. The eight-client run used
a 16-core Mac. Timings include the tab analyser.

| Run | Complete remote slots | Missed or repeated | Unexpected local or popout | Onset p95 across paths | Concealment events |
| --- | ---: | ---: | ---: | ---: | ---: |
| Two callers, audio only, 45 s | 58 | 0 | 0 | 160–163 ms | 0 |
| Three clients, 45 s after opt-in | 116 | 0 | 0 | 192–205 ms | 8 |
| Eight clients, 300 s after opt-in | 2,786 | 0 | 0 | 141–169 ms | 0 |

Both quiet listeners received packets and emitted jitter-buffer samples
from both sources. Each reference heard three complete markers per speaker.
The quiet tabs heard none during 6.97 and 6.72 seconds respectively and
made no microphone requests. After opt-in the eight-client run scored 199
slots on each of 14 paths. All nine capture checks passed. All 146 Studio
observations received a new frame. The two-client control detected the
injected gap and the repeated syllable 620 ms after the first.

Private aggregate receipts are `control`, `quiet-final` and `m4-quiet-eight`
in the 12 December G19 playout evidence. Counter deltas cover the first
through last samples on the same inbound streams.

### Listening issues in priority order

1. **Loud feedback on nearby devices.** The physical report remains open.
   The test isolates digital playback. It found no separate delayed copy
   in the dock, Studio preview or share popout. It cannot rule out an
   acoustic loop or two copies overlapping within one detected marker.
   Compare the two phones in separate spaces first. Use low volume for a
   controlled nearby check and stop at the first sign of feedback.
2. **Brief gaps during overlapping speech.** The three-client run had
   4,089 concealed samples across the four inbound paths with zero reported
   packet loss. Six of eight events occurred in the same sampling interval
   ending 4.24 seconds into the run. The cause and audibility are unknown.
   Compare continuous speech and renderer timing on the same host before
   changing microphone processing.
3. **Recovery after an interruption.** The injected gap demonstrated
   detector sensitivity. Test an actual network switch and Android audio
   focus change separately, including time to the first intelligible word.
