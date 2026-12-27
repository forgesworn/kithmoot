# Battery and call-capacity qualification

This is the measurement plan for product goals G10 and G12. No supported
headcount or battery target has been established by this document. Keep local
browser measurements separate from named physical-device acceptance.

## Record each run

Record the client version and source commit, operating system, browser/runtime,
device model, power source, start/end times and elapsed measurement time. Count
people, devices, agents and simultaneous camera/audio/share publishers separately.
Record the route actually selected from connection statistics; a requested mesh,
assist, forwarder or TURN route is not evidence that media used it.

Record other work running on the measurement host. Run browser regressions and
capacity workloads separately. Host load averages give context, but cannot
identify another process's contribution or establish a supported capacity.

Use a private local report directory. Do not include room links, signing keys,
chat contents, public keys, IP addresses or ICE candidate strings. Reports need
anonymous device labels, counters, candidate types and codec names. Collecting a
report must not contact an analytics provider.

## Workload matrix

| Workload | Publishers | Variations |
| --- | --- | --- |
| Idle | None | Foreground, background and locked |
| Chat | None | Repeated messages, joins/leaves and reconnect bursts |
| Audio | Every device | Foreground, docked and background/locked |
| Video | Every device | Gallery, speaker view and manually pinned participant |
| Video and share | Every camera, then one and multiple shares | Gallery, share stage and popouts |

For capacity, run 2, 4, 8, 12, 16 and 24 devices, and an explicit above-cap
attempt where the configuration permits it. Run routes separately, then mixed
clients and constrained uplinks. Record the first bottleneck and whether excess
participants receive a usable explanation. A local process with 24 contexts is
24 synthetic browser clients on one host, not 24 physical devices.

For battery, measure at least 45 minutes on a laptop, iPhone and Android phone.
Keep brightness, audio volume, camera resolution, blur/masking, connectivity,
gallery page and popout count fixed across before/after comparisons. Record any
change instead of treating the runs as comparable. A plugged-in Mac mini can
provide CPU and media measurements, but no battery result.

## Constrained devices and per-pair verdicts

These options are for diagnosing a poor group call. They run each impaired
device in its own browser process on the measurement host, so they model a
constrained uplink or a busy device, not a real phone, radio or carrier NAT.

- `PERF_PAIRS=1` records audio for every ordered pair (sender, receiver):
  packet loss, concealed samples as a share of samples received and jitter
  buffer delay. A pair is bad when more than 5% of its samples are concealed,
  more than 3% of its packets are lost, or the listening probe reports a gap.
  The matrix shows when one listener hears a sender and another does not.
- `PERF_STARVE_DEVICES=2,5` starves those devices of CPU. `PERF_STARVE_MODE`
  is `taskpolicy` (macOS background priority for the device's own processes;
  the default), `cdp` (renderer main thread only, at `PERF_STARVE_RATE`,
  default 6) or `both`. Main-thread throttling alone does not touch audio.
- `PERF_TURN_URL` with `PERF_RELAY_DEVICES=all` or a device list joins those
  devices relay-only through the loopback relay in `test/perf-turn-relay.mjs`,
  as user `d<device>`. Start the relay first:

  ```sh
  node test/perf-turn-relay.mjs --port 34781 --stats /tmp/turn-stats.json --shape d2=750:50:1,d3=750:50:1
  PERF_DEVICES=7 PERF_WORKLOADS=video PERF_PAIRS=1 PERF_TURN_URL='turn:127.0.0.1:34781?transport=udp' PERF_RELAY_DEVICES=all E2E_PORT=4373 npx playwright test -c playwright.performance.config.ts
  ```

  `--shape user=kbps:queueMs:lossPercent` limits what that device sends, and
  `--down` what it receives. Chromium's `WebRTC-FakeNetworkSendConfig` field
  trial had no effect in the builds tried, so the relay is the only way the
  collector caps an uplink.
- `PERF_SHAPE_GATE` names a file the relay watches (`--gate`). The collector
  writes 1 to it when the measured window starts, so a cap begins after media
  is flowing.
- `PERF_SETTLE_DEVICES` and `PERF_SETTLE_SECONDS` name the devices the relay
  cuts and give the call that long to adapt. The run is that much longer, and
  markers those devices lose meanwhile are counted apart (`settlingMissing`).
  `missedAtMs` says when each lost marker was due, and `repeatedAtMs` when each
  marker heard twice was.
- `PERF_SPEECH_PRIORITY=off` stores the "Prioritise speech" setting as off on
  every device. It is on by default, so leave the variable unset for the app's
  own behaviour and use `off` for the comparison run. `=1` stores `on`.

Run each comparison back to back and record host load before and after: a
shared measurement host can move concealment by a few percent on its own.

## The deploy gate

`deploy/call-gate.mjs` runs a fixed set of these workloads before every web
deploy, and `deploy/deploy.sh` refuses a commit without a passing record. The
scenarios are in `deploy/call-gate-record.mjs`. Each runs audio, video and
share with seven devices in two browser processes for 30 seconds:

- **direct**: every device on a direct call;
- **constrained**: devices 2 and 3 relayed through the loopback relay at
  1000 kbit/s with a 50 ms queue and 1% loss, and device 5's main thread
  slowed six times (`PERF_STARVE_MODE=cdp`);
- **relayed**: the same impairments with every device relayed;
- **moderated**: two speakers and five listeners, both speakers sharing,
  with the last listener joining late (share only).

`PERF_GATE=1` turns `PERF_PAIRS` and `PERF_LISTENING` into a verdict
(`test/performance-gate.ts`). The gate fails when any pair that should hear
each other cannot:

- an expected pair, from each speaker to every other device, has no matched
  audio stream, no packets, or a connection that changed during measurement;
- a pair whose sender is not impaired conceals more than 5% of its samples
  or loses more than 3% of its packets. Across 45 reports on the M4, those
  pairs measured at most 0.44% concealed and 0% lost, including the pairs
  into an impaired device: nothing shapes what it receives;
- a pair whose sender is impaired conceals more than 10% or loses more than
  8%. Over five repeats those pairs measured at most 4.2% concealed and 4.9%
  lost against 1% injected while host load stayed between 8 and 18, and 5.8%
  and 6.6% in the one repeat where it rose to 28. That leaves about 1.4
  points of loss above the worst seen;
- a listener misses a marker, hears one it should not, or hears one twice.
  From an impaired sender, a repeat that starts within one marker length
  (300 ms) of the first is a marker split by loss, not a second copy, and passes;
  In the first 8 seconds after devices 2 and 3 are cut to 1000 kbit/s, each
  listener may miss one marker from each of them, and the record counts those;
- any client reaches beyond loopback: a request, a socket or an ICE server
  elsewhere. Service workers are blocked so every request meets the refusal,
  and each client first asks for an unreachable host to prove the refusal
  works. The run fails if that proof is missing.

The 8 seconds come from 80 capped runs with camera or screen video on the M4
between 20 and 26 December 2026 (#1445). Listeners lost 6% to 14% of a cut
sender's audio in the first two seconds, 1% to 3% between six and eight, and
close to the injected 1% after that; audio-only runs showed no such burst. That curve was the same before and after the staged
camera return (#1435). Without the allowance a run passed or failed on where
that burst fell against one marker. Only the cut devices have it: a marker lost
from any other sender fails the run at any time, and the packet and concealment
limits still cover 30 seconds from the cut.

A failed workload says why, in the output and as `fault` in the record. None of
these is a pass:

- `test-relay`: every sound it lost or split was due while the loopback relay was
  held up. The relay times its own packet thread, and only pauses it recorded
  itself count, only for links that use it. All relayed calls share that one
  process, so when it stops they go quiet together, and the cut uplinks then
  drop the burst that follows;
- `recorder`: the synthetic microphone or the tab recorder lost its clock, so
  nothing was measured;
- `unexplained`: anything else. Treat it as a call fault until shown otherwise.

The gate exits 3 when only the first two happened, and 1 otherwise. It also
prints when every uncut link on one route went quiet at once with no packets
lost, and the busiest programs at that moment. Those are clues, not excuses: an
app fault could silence every link too. Each run keeps its reports, relay stats,
record and `machine.log` in its own folder, so a rerun overwrites nothing.

This came from two failures of one commit on 26 December 2026 (#1445). When six
sounds were lost, every link through the relay had gone quiet for 220 to 330 ms,
those from uncut senders without losing a packet, while the direct links beside
them played on. The relay then read one file and wrote another on its packet
thread; it no longer does.

What it catches and what it does not, measured on the M4 on 15 December 2026:

- 15% loss on device 2's uplink fails it: that sender's pairs lost 14% to 16%
  of their packets and concealed 10% to 11%.
- Turning **Prioritise speech** off does not. At 1000 kbit/s the app holds the
  capped senders' video near 440 kbit/s and their speech stays clear either way.
- At 300 kbit/s speech breaks up with or without it. Before #1286, with it
  on, listeners lost 30% to 49% of a capped sender's packets over the 30 s
  window and missed up to 8 of 19 markers; with it off, 45% to 80%. The loss
  rule paused the camera one connection at a time: of twelve capped-sender
  traces, eight kept loss at 10% or less from 18 to 28 s on, and four were
  still losing 27% to 36% at 28 s. With #1286's uplink rule the camera is
  paused for everyone and all ten traces keep loss at 10% or less from 14 to
  20 s on, but the first 10 s still lose 45% to 80%, so the constrained
  scenario stays at 1000 kbit/s. Once the rest of #1286 holds the early
  seconds, tighten its shape so the gate holds the gain.

A gate run accepts a synthetic microphone clock up to 150 ms off the wall
clock, a tenth of the marker period, instead of 100 ms: the offset is constant,
and scoring takes a marker that much early, so it cannot move a marker into
another slot. A loaded host reached 130 ms while the clients joined. An offset
that moves by more than 100 ms during measurement still invalidates the run.
On the slowed device the analyser's timing anchors, which its main thread
posts, may arrive up to 1000 ms apart instead of 500 ms; their clock step and
age limits stay as they are. One gate run saw 539 ms there with no step at all.

The slowed device tests the app's own work on a slow main thread. It does not
starve audio: `taskpolicy` starvation also stops the synthetic microphone's
clock, which is the harness failing, not the call. A busy device that keeps
its speech alive is #1286. The verdict, failures and counts go into the
record; the per-sample reports stay in `release/call-gates/runs/`.

## Measurements and acceptance

The opt-in local collector starts a production PWA build and a deterministic
local relay and joins isolated Chromium clients through the real room controls.
Choose idle, chat-only, audio, video or video with one or two screen shares. Media
workloads wait for usable audio and decoded video from every expected publisher;
idle and chat-only clients keep capture off. It saves per-stream counters,
selected route types, video playback counters, transport counters and renderer
metrics every two seconds. Clients wait for the existing call before joining it. Reports distinguish
requested publishers from successful joins and include the actual measurement
start and elapsed time, including when setup fails. Run it separately from normal CI:

```sh
E2E_PORT=4273 PERF_DEVICES=2 PERF_SECONDS=45 npx playwright test -c playwright.performance.config.ts
```

Set `PERF_SPEAKERS` to create a moderated call with that many speakers,
including the host. Other clients join the audience. The test uses the
normal room creation, raised-hand and speaker controls. Each client must
receive the expected speakers' media. Audience clients must keep both
capture controls off and have no attached WebRTC sender tracks. The report
records the role of each join, the audience size and the number of publishers
separately. The following command joins two speakers and six listeners.
The last listener arrives after the host starts sharing.

```sh
PERF_DEVICES=8 PERF_SPEAKERS=2 PERF_WORKLOAD=share PERF_LATE_JOIN=1 PERF_SECONDS=15 npx playwright test -c playwright.performance.config.ts
```

Use `PERF_SHARES=2` with the offline share workload, at least two speakers
and at least three clients. Both speakers share before the late arrival.
For example, run this with two browser processes.

```sh
E2E_RELAYS=local PERF_LOCAL_BROWSER_PROCESSES=2 PERF_WORKLOAD=share PERF_SHARES=2 \
  PERF_DEVICES=8 PERF_SPEAKERS=2 PERF_LATE_JOIN=1 PERF_PAIRS=1 PERF_SECONDS=30 \
  npx playwright test -c playwright.performance.config.ts
```

The collector reads a source identifier and a moving counter from each
remote screen in its expected call tile about every two seconds. A missing,
swapped, repeated or backwards picture fails the run. The first sample
establishes the baseline. Shorter stalls between samples can escape detection.
`presentations[].receivers` lists the clients in join order, with a presenter
number and frame counter for each remote share. It stores no pixels.
Both synthetic screens are silent. Add `PERF_LISTENING=1` to check microphone
markers in the rendered tab mix separately. Use foreground tiles without
docking, a popout, studio, hidden tabs or an intentional presentation pause.

For a late-join check, use `PERF_LATE_JOIN=1` with video or share and at least
three clients. The collector waits for audio and decoded video in the existing
call before opening the last client's invite. In the share workload the
presentation is already active when that client opens the link. Join records
give the furthest stage reached and time spent opening the link, entering the
room, finding the call and starting media.

If a call client cannot join or a media check fails, the collector snapshots
the attempted clients' connections. It records the anonymous peer where it
can be matched, ICE and negotiation state, selected route, RTP packet counts
and decoded media counters. A missing peer match or unavailable snapshot
remains explicit. Candidate addresses and SDP contents are omitted.

Set `PERF_TRACE_INVITATIONS=1` when investigating a stalled invite. The
report records whether the browser sent each invitation lookup, how long
the relay took to deliver the first invitation and end its stored results,
and how many invitation and retirement events arrived. It identifies
loopback connections and counts the envelopes still stored on the test
relay after a failed invite. It omits event bodies, subscription IDs and
relay URLs. When using the default fixture, the browsers allow WebSockets
to the fixture only.

The default remains a video call. Run the complete synthetic workload matrix
with `PERF_WORKLOADS=idle,chat,audio,video,share`. Chat sends one message per
collection step, rotates the sender and waits for delivery to every client;
reports contain delivery counts and latency, never message contents.

To spread local clients across separate Chromium processes, set
`PERF_LOCAL_BROWSER_PROCESSES`. The collector distributes clients evenly and
records each client's process and the browser versions. Chromium's fake audio
output is shared by the clients in a process. In a 12-client trial with one
process, the last two clients connected and received RTP without producing
audio samples. With six clients per process, all 132 receive streams advanced
in every observed window. Both runs used the same Mac and app revision.

```sh
PERF_DEVICES=12 PERF_LOCAL_BROWSER_PROCESSES=2 PERF_WORKLOAD=audio PERF_SECONDS=18 npx playwright test -c playwright.performance.config.ts
```

To share a workload between hosts, start a second Chromium with Playwright's
`launchServer` and the same Chromium flags as the collector. Bind its control
socket to loopback and forward it to the coordinator over SSH. On the second
host, reverse-forward the app and relay ports to the coordinator, keeping the
same loopback URLs for both browsers. Set `PERF_SECOND_BROWSER_WS` to the
forwarded WebSocket endpoint and `PERF_SECOND_BROWSER_DEVICES` to the number
of clients it should run. The second browser gets the first clients, so the
late join still runs on the coordinator. Reports include browser placement
and versions. The automation connection and app signalling use the tunnels,
while WebRTC negotiates its own media route. Leave `PERF_LOCAL_BROWSER_PROCESSES`
at its default of one for this setup.

`PERF_SEED_MESSAGES=500` seeds up to the retained 500-message window through a
real `RoomAgent` before the browser clients rejoin. The seed writer uses distinct
timestamps three seconds apart so the protocol's per-device rate limit accepts
the history; this is not a real-time publication-rate measurement. The writer
leaves before measurement starts. Reports contain the requested and actual seed
counts, not the seeded text. Leave this option at its default zero for the original
smoke workloads.

The chat log's render planner (`app/src/chat-render-plan.ts`) appends validated
suffix messages without rebuilding existing rows, and evicts leading rows when
the retained 500-message window slides, falling back to a full rebuild for
edits, reactions, replies, system lines or any statement that can change
another row. The collector counts append vs full plans and the fallback reason
per client (`chatRenderPlans` in each sample), so a report shows directly how
often the incremental path ran. `PERF_DEBUG=1` additionally logs each media
readiness poll (inbound/outbound stream counters, per-client camera pipeline
diagnostics from `window.kithmootCameraDiagnostics`) and page errors, for
diagnosing a failed collection run.

For presentation freezes, compare the host's canvas draw count and longest
draw gap (`presentationSource`) with its outbound video source and encode
counters, then compare the counters for decoded frames and freezes on the
viewers. Source counters can be missing in the browser report and can be
shared across outbound streams. Do not add them together. Set
`PERF_PRESENTATION_PAUSE_MS=1800` with the share workload to deliberately
pause the synthetic source after the first sample and verify the diagnostic
signature. Pause timings use the host page's clock. This measures synthetic
capture only.

Run the same share workload with `PERF_PRESENTATION_CODEC=vp8` and
`PERF_PRESENTATION_CODEC=h264` to compare encoders. The collector selects a
negotiated codec on each synthetic presentation sender after the call starts
and waits for RTP stats to confirm every selection before measuring. Compare
encoded frames, encode time per frame and receiver freezes at the same share
resolution. The room publisher's camera codecs follow normal negotiation.

Use `PERF_WORKLOAD=audio PERF_DOCKED=1` to measure a call while one client is
on Home. Use `PERF_WORKLOAD=share PERF_DOCKED=1 PERF_POPOUT=1` to keep a live
share popout open alongside that docked call. The collector measures the
popout as a separate renderer target, verifies both its share and owner-camera
views are decoded, and checks that it has no duplicate audio elements. Primary
and popout samples carry an anonymous device index and presentation label.

Use `PERF_WORKLOAD=video PERF_HIDDEN=1` to measure the first client in a
synthetic hidden tab while the other stays visible. Headless Chromium does not
switch real page visibility, so the collector stubs `document.visibilityState`,
suppresses frame callbacks and relies on the app's hidden-tab watchdog. The
report records each sample's observed visibility state. This validates the
hidden-camera scheduler path; it is not an OS-level, locked-device or
whole-device battery measurement.

Change `PERF_DEVICES` for the capacity matrix and `PERF_SECONDS` up to 2700 for
a 45-minute synthetic soak. The private JSON is under the run's ignored
`test-results/.../performance/baseline.json` directory. Reports always declare
`qualified: false`, zero physical devices and unavailable battery/thermal data.
This collector covers foreground workloads, a docked call, one share popout and
one hidden camera tab across configurable local processes or two host placements.
It can also check two simultaneous foreground shares or force selected
clients through the test TURN relay. Locked operation, network impairment,
churn, gallery/speaker/pin comparisons and physical-device capture remain
additional work. It performs no third-party
analytics uploads.

HTTP request/response/failure counts and encoded response bytes, plus WebSocket
connection/frame counts and payload bytes, are cumulative from each monitored
target's setup. URLs and frame bodies are discarded. RTP and candidate-pair
counters remain separate from these signalling/file counters. Renderer task,
script and layout durations are also cumulative per CDP target. Chat DOM mutation
records and direct added/removed node counts come from a local observer; they
contain no message content and do not count descendants separately. Compare sample
deltas over elapsed time; these counters are not whole-device CPU, total network
use, or measurements of background service workers and forwarding hosts.

The [10 October workload smoke receipt](evidence/performance-workloads-2026-10-10.json)
records five foreground workloads, docked audio, and a docked share with a live
popout. Each used two synthetic clients for ten seconds on an M1 Mac mini.
These runs establish collector operation and report privacy only; G10 and G12
remain open.

Collect join successes/failures and time to first usable audio/video. Sample
per-stream RTP counters, decoded/encoded frames, packet loss, jitter, audio energy,
round-trip time and selected candidate types. Keep each stream's counters separate:
one healthy stream must not conceal another participant's frozen video or silence.
Treat a counter reset or track replacement as a new series, not negative traffic.

Collect renderer/process CPU and memory, client and forwarding bandwidth,
speaking-indicator delay, visible frame progression, long UI tasks and foreground
recovery. CPU time divided by elapsed time is a per-process ratio; do not label it
whole-device utilisation. Record unavailable platform counters as unavailable,
rather than zero. Read native thermal state and battery level at both ends where
the physical platform supports them.

Set thresholds in the run configuration before qualification. Store that
configuration with the report. A short smoke run establishes that the collector
works; it cannot satisfy the 45-minute gate. Report incomplete samples, collection
errors and failed joins alongside successful measurements. Do not issue a pass
when required metrics are absent.

Optimise the largest observed cost first, then repeat the same configuration.
Re-run with gallery paging, persistent call surfaces, popouts and recording once
those features land, because they change the workload. Keep G10/G12 open until
the required physical runs and supported-envelope report exist.
