# Private RTP forwarding trial

This is an isolated interoperability and performance trial. Ordinary calls
still use the existing mesh. KRF2 remains a separate experimental
data-channel transport. Do not raise a room limit from a trial result.

## What runs

Each endpoint creates a disposable identity, joins a RoomSession over the
local WebSocket relay and advertises its call join. The test controller
creates a disposable keeper, signs a synthetic node record and supplies
device grants and the signed call plan. Each device authenticates with
its own key. The node URL and signed credential request use local test
adapters. The request returns a short-lived Spry login for loopback. One
bundled WebRTC connection per endpoint carries one upload per track. The
test checks both ends for relay-only candidates and a selected relay pair.
The Werift operator copies encrypted RTP payloads, strips the incoming
header extensions and coalesces picture loss requests. No direct candidate,
public relay, live call credential or real account is needed.

A native Opus or VP8 encoded transform is installed before attaching any
source. Each worker uses the pinned Fleetwing implementation for signing,
encryption, verification and duplicate rejection. The publisher sends one
signed and recipient-encrypted control bundle to each other approved
device. The operator receives no content keys. It can observe the routing
map, packet sizes and timing, codec headers and subscriptions. The initial test
controller and forwarder shared a process. From phase O onward the Werift
forwarder runs as a child with a separate event loop and an empty
application environment. The controller sends only the source bindings,
offers, forwarder TURN logins and test commands through a private pipe.
Both processes still run under the same user on the same machine. This
separation cannot establish independent operator isolation.

### Profile and lifetime

Use the existing forwarded grant encoding. For this trial the binding
is SHA-256 over the UTF-8 components below, separated by a single slash.
Use lower-case hexadecimal strings and a decimal epoch.

1. The domain `kithmoot/forwarded/fleetwing/rtp/v1`.
2. Room ID, call ID, epoch and fresh generation.
3. Each device ID and its join token, sorted by device ID.
4. Publisher device ID, publication ID and track role.

The signing seed stays with the publisher. The Opus table of contents
byte, three VP8 delta bytes or ten VP8 keyframe bytes remain visible.
The additional authenticated data is the UTF-8 string
`kithmoot/forwarded/rtp/v1/<role>/` followed by that prefix. The protected
body follows the prefix. This profile does not authenticate mutable RTP
transport headers or establish traffic confidentiality. The shared
`forwarded-rtp.txt` fixture uses synthetic keys only.

`openApprovedRtp` checks the distinct operator pin, relay policy, current
epoch, exact devices, participant identities, session IDs, call joins,
profile and roles. Existing Fleetwing support alone is insufficient.
Subscriptions may narrow authorised cameras. A selected page never grants
a new source. A roster mismatch, explicit withdrawal or lost route closes
the old group. An application must signal withdrawal on policy change,
stop captured and queued media, and require fresh approval and keys to
resume. The optional return trial rebuilds the whole media group. Each
continuing caller keeps their existing room session and call join.

### Signed admission and renewal

A keeper signs the full plan digest and a validity interval of at most
300 seconds. The plan covers the pinned node event, room, call, epoch,
operator, relay-only policy, serial, fresh nonce and sorted device rows.
Each row has the participant, session, join, required profile and ordered
publication IDs for microphone, camera, screen and screen audio. Up to
two devices can present. Presentation audio requires a screen. A plan
grants no capture consent. The first 16 bytes of the digest identify the
media generation. Only renewal of the same digest extends that generation.
Expiry has both a wall clock and an elapsed time bound.

The operator signs the digest, a per-generation routing label and the
hashes of the exact offer and answer. The label covers the plan digest,
device and join. The operator receives the label and track IDs, never
the underlying roster. The test checks its outgoing control data for
stable device IDs, participant IDs and join tokens. A device accepts a
complete relay-only answer for its own offer. No media transforms can
pass frames before that check. A fresh valid plan for the same call and
epoch retires the preceding group before its replacement is tried.
The shared fixture is `test/fixtures/forwarded-rtp-admission.json`.

The authenticated test uses the existing node transport and call factory.
The room rejects running the trial alongside the mesh. A fixture keeper
collects the test joins, signs the plan and encrypts one decision for each
approved device. The keeper's device authenticates one writer for
each generation to send invitations, decisions and its own addressed
grants. It reads its own invitation and decision locally. Other publishers
send their grants over their monitored room connection. Each receiver
checks its decision against the pinned keeper, node, call and live roster.
The relay can see the publishing connection, recipients and timing.
The trial maps the signed fixture relay and TURN addresses to loopback.
A local relay checks an allowlist in the standalone tests. Paired tests
with node events use the actual private grant desk and room relay.
No live node or external room is involved.

Keeper renewal and TURN renewal are different operations. The trial
retains media during a longer permit for the same plan. A scheduled TURN
renewal may keep a healthy client connection with a signed ICE restart.
This option needs the approved generation digest, routing label and
operator pin. The node first installs the new login. The client gathers
a new relay-only offer and checks a fresh signed answer for that exact
offer. The media slots, directions and certificate fingerprints must
match. Browser serialisation may reorder attributes within a slot. It
cannot change the slot order. The signature covers the original bytes.

The node checks that the selected relay candidate belongs to the new
gathering round and rechecks it before the old login expires. Refusals,
missing proof, changed tracks, late answers after withdrawal, an old
selection or a connection without restart support retire the trial.
The operator in these runs has its own longer-lived TURN login. Its
renewal and unscheduled network failure recovery remain unqualified.

## Reproduce locally

Use the project's prepared Node 24 dependencies, pinned Fleetwing files,
Playwright Chromium and a locally built Spry executable. No network
service needs to be deployed.

```sh
npm run build:lib
node_modules/.bin/vitest run test/forwarded-rtp.test.ts test/forwarded-rtp-room.test.ts test/forwarded-rtp-call.test.ts test/forwarded-rtp-node.test.ts test/forwarded-rtp-handoff.test.ts src/realtime/rtp-decision.test.ts src/realtime/rtp-gallery.test.ts
export E2E_SPRY_RELAY_BINARY=/absolute/path/to/spry-turn
RTP_CLIENTS=3 RTP_SECONDS=10 RTP_IMPAIR_VIEWER=1 RTP_PROBE_SOUND=1 RTP_REJOIN=1 node test/rtp-stage.mjs
```

To exercise scheduled client renewal, add `RTP_ROTATE=1` and set
`RTP_SECONDS=74`. This shortens the first client login to 67 seconds,
with the normal 60-second renewal margin. Use `RTP_ROTATE=3` with
`RTP_SECONDS=115` for three accelerated client renewals. Intermediate
logins last 106 seconds and the last one lasts 300. The operator uses
a 300-second login. This mode is limited to three local clients.

For the extended local test use three clients, `RTP_ROTATE=3` and
`RTP_SECONDS=840`. Each client starts with a five-minute test login and
replaces it after about four minutes. The fixture keeper sends seven
renewals between the ICE changes. Each time, the previous permit is
also offered again and must be refused while it still has time left.
The operator uses a separate 1,200-second TURN login.

With `RTP_REJOIN=1`, add `RTP_HANDOFF=1` to try a short empty transport
hold for the two continuing clients. Add `RTP_POST_ROTATE=1` with a
ten-second interval and no `RTP_ROTATE` to force both retained clients
to renew after two audience changes and observe another 65 seconds.

The shorter tests accept 3, 4 or 6 clients and 3–120 steady seconds. Run
successive sizes only after the lower step passes. Each run has separate
startup, steady, paging, simulated pressure, unmute and departure checks.
Use only a disposable packaged test app for the desktop variant. For
example, from the repository root with the desktop tools prepared on an
Apple silicon Mac, use a new temporary output directory.

```sh
out=$(mktemp -d)
desktop/node_modules/.bin/electron-packager test/rtp-stage.desktop KithMootRtpFixture \\
  --platform=darwin --arch=arm64 --electron-version=44.9.3 --no-prune --asar --out="$out"
export RTP_ELECTRON_BINARY="$out/KithMootRtpFixture-darwin-arm64/KithMootRtpFixture.app/Contents/MacOS/KithMootRtpFixture"
RTP_CLIENTS=3 RTP_SECONDS=10 RTP_IMPAIR_VIEWER=1 RTP_PROBE_SOUND=1 RTP_REJOIN=1 node test/rtp-stage.mjs
```

Remove the disposable package after testing. This runs a hidden sandboxed
Electron window as the first presenter. It loads the same loopback fixture
as Chromium. It does not run the KithMoot desktop main process, access
personal settings or exercise native screen selection.

## Measurements

- Every camera uses a moving 320 × 180 canvas. Two presenters each send
  a moving 1280 × 720 chart at up to 12 fps with separate shared sound.
  The trial requests a 1 Mbit/s initial VP8 estimate for outgoing shares
  on the local test path. There is no forced minimum bitrate.
- The audio graph checks each generated tone separately with hardware
  output disabled. Every path must render at least 95% of the requested
  duration. Steady and paging silence must stay within 150 ms. Removing
  a tone leaves the sender clock running. The replacement must be
  distinguishable and detected by every listener within 500 ms. This is
  a control-to-observation measurement. It excludes physical playback.
- During steady playback every visible picture must advance with gaps
  at most 500 ms. A 17-pixel chart row is compared at native resolution
  against its source. The intersection of dark pixels divided by their
  union must be at least 90%. This tests glyph fidelity on a known row.
  Human readability still needs a separate check at the actual tile size.
- A six-client run starts with all five remote cameras per viewer, then
  changes the last viewer's page from four to one and back. Synthetic
  audio concealment reduces this viewer to one camera, then none. Recovery
  adds one at a time. Verify zero forwarded copies of hidden cameras and
  continuing media elsewhere. Allow two seconds for three fresh pictures.
- A room departure must retire all trial groups, chart capture, audio
  contexts and video elements. The departing connection must close. By
  default all others close too. Only the explicit empty transport trial
  described below may retain a connection for an approved successor.

See the [run ledger](evidence/realtime-native-rtp-20261223.json) for all
saved attempts, including failed checks and setup errors.

### Two-host variant

Use two private test machines with matching versions of Chromium and
Playwright. The forwarding host runs the stage, TURN, signalling,
one packaged Electron fixture and the remaining local Chromium contexts.
The second host runs just the last Chromium client in its own temporary
profile. Keep the Playwright control socket and all three fixture listeners
on loopback. Do not expose browser control on a network interface.

On the second host, use Playwright's Chromium `launchServer` with
`host` set to `127.0.0.1`, port zero, headless mode and the arguments
`--disable-audio-output` and `--autoplay-policy=no-user-gesture-required`.
Pass the temporary endpoint privately to the forwarding host through a
loopback-only SSH reverse port forward. Pick three distinct unused ports
above 1023. Forward those three ports in the other direction, using the
same number at each end for TURN/TCP, the WebSocket relay and the HTTP
assets respectively. Set `RTP_SPLIT_CLIENT` for the stage to a JSON object
with those numbers in `turn`, `signal` and `web` and the loopback WebSocket
endpoint in `browser`. Stop the browser server and close the private
forwards on exit, including failed runs.

The harness checks that only the last client used TCP to reach TURN. Its
relay candidate is still a UDP allocation. The single SSH transport can
add head-of-line blocking across control and media. This is a separate
transport experiment from an ordinary Internet route or TURN/TLS on 443.

With `RTP_IMPAIR_VIEWER=1`, the forwarder omits two out of every ten
generated microphone packets on the first publisher's path to the last
viewer during a dedicated fault period. All other listeners continue
normally. The affected viewer samples cumulative audio reception and
concealment counters about once a second. It should reduce its camera
page to one and then zero, leaving the two presentations, their sound
and all microphones subscribed. After the omission ends it should
gradually recover its page. The normal steady interval precedes this
fault. The 150 ms audio gap check also runs across the entire page and
fault period. This tests the feedback path. It cannot establish how much
a reduction helps when competing for a genuinely limited link.

## Observations on 23 December 2026

Both machines ran Node 24.21.0 and Chromium 151.0.7922.34. The packaged
fixture used Electron 44.9.3. Each series below used one disposable
Electron presenter, with Chromium for the other endpoints. The operator
ran on the 64 GiB M4 Max. The second machine, when present, was a 16 GiB M1.
The selector used synthetic concealment input in phases H and I.

| Phase | Client count | Hosts | Steady trials | Largest steady picture gap | Slowest page recovery | Slowest sound restart |
| --- | ---: | ---: | --- | ---: | ---: | ---: |
| H | 3 | 1 | 3 × 10 s passed | 269 ms | 369 ms | 178 ms |
| H | 4 | 1 | 3 × 10 s passed | 268 ms | 641 ms | 162 ms |
| H | 6 | 1 | 3 × 10 s and 1 × 60 s passed | 268 ms | 586 ms | 193 ms |
| I | 3 | 2 | 3 × 10 s passed | 285 ms | 723 ms | 194 ms |
| I | 4 | 2 | 3 × 10 s passed | 333 ms | 449 ms | 191 ms |
| I | 6 | 2 | 3 × 10 s and 1 × 60 s passed | 333 ms | 559 ms | 192 ms |

With six clients, six microphones, six cameras, two presentations and
two shared sound tracks made 16 uploads and 80 remote paths before
paging. All six clients shut down on a room departure in each of these
eight six-client runs. The slowest observation of shutdown took 58 ms.
The worst text overlap on the two-host six-client path was 97.8%.
The audio worklets reported zero sustained quiet in those eight runs.
This measurement cannot detect every concealed packet or prove that
speech was intelligible.

### Failures retained

Early Chromium checks measured total picture progress. Adding a maximum
gap check exposed pauses of up to 1642 ms on the presentation paths.
Using the normal share budget alone still produced a 1134 ms gap. The
trial subsequently requested an initial VP8 share rate on its local path.
It has not been validated on a constrained uplink. A screen chart
comparison that redrew the expected font on the receiving platform scored
27.3%. The later check compares the source glyph mask directly.

An M1-only three-client run recorded 427 ms of steady quiet. The operator
event loop stalled for 543 ms. A mixed four-client run on the M4 recorded
195 ms of steady quiet, with a 301 ms operator event loop stall. Neither
reported lost audio packets. A separate Electron run took 598 ms to
restart the shared sound. Later tests watch the new tone at the receiver
directly, keeping the full control and observation time under test.
These failures remain unexplained. No causal link to a previous ordinary
call follows from this lab work.

### Controlled loss

Phase J used the two-host setup with real receiver feedback. At three
and four clients, one trial each passed with 28 and 54 intentional
omissions respectively. The first six-client trial observed a 795 ms
audio gap across paging and recovery. That run did not identify the
listener or exact transition. The repeats added per-path and operator
timings on failure plus a minimum rendered-duration check across paging.

Both six-client repeats passed, with 55 and 56 intentional omissions.
The receiver reported 54 lost packets in each sample. The affected page
went from four to one to zero, then back through one, two, three and four.
No continuous silence was detected in those two paging periods. Other
viewers retained all their camera subscriptions.

**The six-client loss check remains intermittent.** Keep this failure in
the ledger. Repeat it with the extra timing trace and the separate
forwarding process once the smaller groups pass consistently.
Qualification also requires independent device networks, authenticated
room and operator admission, uninterrupted recovery for continuing speakers, sustained calls
over credential renewal, live Android media on GrapheneOS without Play,
the packaged product, private capture and human listening and reading.

### Replacing presentations

Phase K adds two independent stop and replacement exercises after the
unmute checks. A stop detaches the sender, ends the generated video track,
disconnects that sound source and clears the remote tiles. The controller
checks that no further screen packets arrive after draining and that the
other presentation and its sound continue. A replacement has a different
first row. The test hides each tile until the new chart matches. This
uses a test-only control command and known synthetic content. Real stop
signalling, OS permission revocation, capture isolation and hiding
protected regions before encoding still need separate tests.

The first three-client run missed the 500 ms sound target at 509 ms.
One repeat passed. The next missed it at 543 ms, with a 34 ms control
round trip, 428 and 476 ms receiver observations and a 12 ms maximum
forwarder loop delay. Other ongoing tones had no measured silence during
those changes. The first presenter's second restart marker was 4275 Hz
on a shared audio track capped at 24 kbit/s.

Phase L raised the sound ceiling to 64 kbit/s and set the shared track
content hint to music. The same 4275 Hz test still missed at 524 ms.
The shared sound configuration remains confined to the harness.

Phase M included a quieter 1725 Hz reference on that same 4275 Hz
restart. Three runs passed. Five of six receivers first detected the
two tones in the same observation. One detected the higher tone without
having detected the lower one at that point. This changes the input to
the encoder. It does not isolate the cause or clear the single-tone
failure. Set `RTP_DUAL_TONE=1` to reproduce that comparison. By default
the original single high tone and the 500 ms criterion remain.

The optional paired-tone switch was then exercised once in phase N.
The first replacement took 422 ms for the picture and 189 ms for sound.
The second took 410 ms and 161 ms respectively. Both charts exceeded
97% overlap. This was a separate three-client comparison. The earlier
six-client results predate this additional replacement check.

### Separating forwarding and control

See the [separate process ledger](evidence/realtime-native-rtp-isolation-20261223.json)
for phases O to R. These use the same 150 ms steady and paging threshold,
500 ms restart limit and original single-tone input. Controlled loss starts
only after the steady interval. Continue to use `RTP_IMPAIR_VIEWER=1`.

The child checks all operator connections and owns the routing and
per-listener subscription state. A page change and its packet counters are
captured together. The steady interval now reports the operator's elapsed
time, CPU time, resident memory at the end and the separate event loop
delays. Byte counts cover encrypted RTP payloads received and submitted
to the outgoing senders. They exclude packet headers, retransmissions
added by a sender, TURN framing and network overhead. Before paging,
the harness checks that each incoming packet has exactly one outgoing
copy per other device and that the byte totals agree. These figures
cannot be used as the operator's total bandwidth bill.

At three clients in phase O, the first shared sound restart took exactly
500 ms. At four it took 544 ms, with a 15 ms maximum operator loop delay
and 12 ms maximum controller loop delay. Each receiver first detected a
signal and the requested tone in the same sample. The operator process
separation alone did not resolve the delay.

### Local sound check

Set `RTP_PROBE_SOUND=1` for phases Q and R. The optional probe operates
only on generated presentation sound in the publisher's worker. Before
the stop, it begins to decode a copy of each 20 ms Opus packet through
WebCodecs. Its time origin is the local source restart. The worker checks
that every packet yields one output and records peak amplitude and
the amplitude at the expected frequency. The first packet whose tone
amplitude exceeds 0.002 supplies `firstToneMs`, measured when the packet
entered the transform. This is an estimate at frame resolution. No
samples, encoded frames or keys are sent to the controller by the probe.
The normal transmitted stream still requires the signed transform.

`lastPacketMs` is relative to restart and can be more than a second
negative if there were no packets during the stop. `silentBefore` checks
the last five actual packets. When they precede the stop, this field can
be false even when the listener went quiet. The remote silence and fresh
marker gates remain independent. Receiver detection times start at the
listener command. Total restart time also covers the controller round
trips and must still meet the original deadline.

In phase P, two three-client trials passed. A third failed in steady
playback before the new sound check or any packet omission. All six
audio paths to or from the remote browser had quiet periods of
1261–1448 ms. The four audio paths entirely on the forwarding host
reported zero continuous quiet. None of the ten paths reported packet
loss. The remote microphone's largest source gap was 44 ms. Its largest
gap at the operator was 1813 ms. In the other direction the four
local audio tracks had 45–74 ms maximum gaps at the operator and
1573–1676 ms at the remote listener. The operator event loop peaked at
59 ms and the controller at 19 ms. These measurements localise the
problem to paths involving the remote endpoint. They cannot distinguish
the browser, host scheduling, SSH tunnel, relay transport or network.

All three single-host phase Q trials with three clients passed. The
first replacement tones appeared in the presenter's encoded stream
within 7–26 ms of the control change. The end-to-end test controller
saw the expected markers at all receivers within 72–132 ms. Across
these runs the operator received 1.41–1.43 MB of encrypted payload
in each ten-second steady interval and submitted twice that amount for
forwarding. Its CPU time was 1.17–1.40 seconds per interval. Resident
memory was 117 MiB at the end of each steady measurement. These short
observations cannot forecast capacity for larger groups.

Phase R used the same revision and placed one browser on the other Mac.
In the first trial the affected viewer did not restore its single camera
within the observation window after the deliberate microphone omissions
stopped. The test ended before screen replacement. This does not tell us
whether the audio remained impaired or the camera recovery logic failed.

The second trial stopped at the independent unmute check. Controller
measurements of 627 and 647 ms exceeded 500 ms. The first unmute command
took 325 ms to return and both listeners detected its tone on the first
observation. The next took 199 ms to return and the listeners needed
zero and 60 ms after starting the local check. These are missed
deadlines for the full control and observation path. They cannot quantify
a listener's actual period of silence. Neither phase R trial reached the
new replacement probe.

Keep the control deadline. Also arm the receiver before unmute, bound
the clock offset between endpoints, measure the local playout gap and
report the remaining timing uncertainty. Record the viewer's concealment
and sample counts during page recovery. Separate media and browser
control transport in the next remote experiment. Do not increase the
client count from these observations.

## Keeper and node admission trial on 23 December 2026

The [admission ledger](evidence/realtime-native-rtp-admission-20261223.json)
starts with 11 trials on one Apple M1. Ten completed their assertions. S6
stopped during setup when closing a temporary grant socket withdrew the
room route. S7 onwards monitored the persistent room subscription. The
earliest trials have different workload and approval checks. Compare
like-for-like runs before drawing conclusions.

S10 and S11 ran revision `6a062b8a` on loopback TURN/UDP with a separate
operator process. S10 replaced one Chromium presenter with the packaged
Electron fixture. Each trial started with three microphone and camera
publishers, two screens and two presentation sound tracks. The ten
uploads produced 20 remote directions. The steady and paging checks
found no continuous quiet on any of the ten decoded audio directions.
The worst steady picture gaps were 297 and 260 ms. After removing one
client and restoring it, both screens advanced with at least 94.9% glyph
overlap across receivers. A generated chart cannot establish human
readability.

| Trial | Steady interval | Unmute observed | Listener quiet on leave | Listener quiet on return | All fresh media on leave / return |
| --- | ---: | ---: | ---: | ---: | ---: |
| S10, Electron and Chromium | 10 s | 70, 78 ms | 448, 451 ms | 480, 475 ms | 574 / 570 ms |
| S11, Chromium | 30 s | 78, 68 ms | 531, 541 ms | 456, 469 ms | 658 / 580 ms |

Both trials used 11 authenticated signalling connections. Three belonged
to the devices for the duration of the room. Each of the three, two and
three publishers used one more for its own addressed grants. A publisher
still sends one wrapped grant per other device. This trial does not
establish the cost of 992 addressed envelopes at 32 devices.

The two continuing callers each kept an independent muted Web Audio
observer alive across teardown. Its old input disconnected with the
ordinary sinks. It counted quiet render blocks until the new input played.
New microphone markers used different frequencies. The test checked
rendered sample time against local elapsed time and measured controller
time to fresh markers separately. The observer measures generated sound
before physical output.

The pause on audience change is real. In S10 and S11 the grant
step finished 65–74 ms after the command, offers by 206–232 ms and signed
answers by 235–267 ms. All new connections were observed by 424–499 ms.
Rebuilding every connection when somebody leaves interrupts continuing
speakers. Track this independently of the steady and unmute checks.
Any improvement must still retire the previous audience immediately and
reject late frames, revoked tracks and previous grants.

These short synthetic checks leave prior multi-host failures open.
They do not exercise a live node, a production keeper workflow,
human presentation capture, a native Android media connection or a
deployed client. Ordinary room capacity is unchanged.

### Private delivery over the room socket

S12 added individual delivery to the same workload. S13 and S14 used
revision `9a9ab766`. In each run all three clients received their own
decisions over authenticated room signalling, extended their approval
without stopping the call and refused the superseded permit. The first
14 rows include 13 completed checks and the S6 setup error.

| Trial | Steady interval | Unmute observed | Listener quiet on leave | Listener quiet on return | All fresh media on leave / return |
| --- | ---: | ---: | ---: | ---: | ---: |
| S13, Electron and Chromium | 10 s | 77, 108 ms | 472, 469 ms | 520, 533 ms | 546 / 659 ms |
| S14, Chromium | 30 s | 84, 86 ms | 496, 501 ms | 523, 512 ms | 615 / 647 ms |

No quiet blocks were observed during steady playback or paging. At the
two audience changes, delivery finished 63–81 ms after the command.
Changing the way the decision reaches callers still leaves a substantial
pause while media connections are rebuilt.

A separate signalling test delivered 32 decisions to 32 synthetic keys.
It then removed one device and checked that device could read none of the
31 replacements. This tests decision delivery only. Both the web and JVM
protocol tests read the same synthetic `forwarded-rtp-decision.json`
fixture. The Android media path still needs a mixed-device trial.

### Scheduled client TURN changes

S15–S20 all stopped during the call. The first showed an unavailable
transform worker when the controller sent the keeper renewal. S16–S17
narrowed the stop to gathering. Chromium could still report the previous
round as complete while the new offer had no relay candidate. S18–S20
reached signature verification. The browser and operator ordered the MID
and direction differently. Comparing the fields within their own media
section resolved that mismatch while retaining the exact signature check.
S21 completed one change in Chromium during 18 seconds of steady playback.

S22 ran for 74 steady seconds on `c3c86b92` with a packaged Electron
presenter. It failed. All ten decoded audio directions had 2,133–2,155 ms
of continuous quiet. The largest interval between signed frames was 31 ms
at the source, 82 ms at operator input and 2,452 ms at the listener.
The reported loss delta was zero on every direction. This run did not
timestamp the outage relative to login changes. It cannot establish that
renewal caused the outage.

From S23, the ledger includes relative times from each client's steady
reset, the ends of the longest quiet and listener frame gaps, and a
separate operator transmit readiness sample every 25 ms. This flag is
the operator ICE implementation's ability to send. Packet delivery is
measured independently at the receivers. The client and operator reset
times can differ slightly.

The next three checks used `a9cf2fbe`. Each had three microphone and
camera publishers and two generated presentations with sound. The
renewal count is per client. Lost packets are the browser's deltas for
each of the ten audio directions over the steady interval. The listener
frame gap and continuous quiet are different measurements.

| Trial | Steady time | Renewals | Longest listener frame gap | Longest quiet | Packets lost per path | Worst picture gap |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| S23, Chromium | 74 s | 1 | 159 ms | 0 ms | 6–7 | 304 ms |
| S24, Electron and Chromium | 74 s | 1 | 200 ms | 0 ms | 9 | 306 ms |
| S25, Chromium | 115 s | 3 | 197 ms | 8 ms | 18–20 | 295 ms |

In S23 and S24 the operator sampled its outgoing paths as unavailable for
about 102 and 180 ms respectively during renegotiation. The longest
listener frame gaps ended within a few milliseconds of the return to
readiness. In S25 the corresponding sampled intervals were 126, 52 and
152 ms. All nine changes in that run passed the initial selection check.
The last change was too late in steady playback to prove a further
35-second recheck before leaving. All three runs finished the paging,
pressure, unmute, presentation replacement and leave/return checks.
Loss concealment during a generated tone does not establish speech
intelligibility. S24 did not reproduce the S22 outage.

The 25 entries include 17 passes, seven media failures and one setup
error. These runs differ in their assertions and duration. They do not
give a reliability rate. At S25 the normal 14-minute credential trial,
operator renewal, independent hosts and physical Android media were open.

### Changing the audience on an empty transport

The default trial makes new connections for everyone. The optional hold
keeps the two continuing connections for at most 2.5 seconds after an
expected membership change. It stops capture and playout and retires the
previous Fleetwing group first. The operator withdraws every subscription,
disconnects its forwarding callbacks and stops the media endpoints. It
flushes the old sender retransmission queues. Every retired media section
stays inactive. A new publisher or a previously disconnected participant
always starts with a new peer.

The next approval must cover the same node, operator, call, epoch, local
device and join. Require a higher serial, new digest and routing label,
fresh grants, new transforms, new media identifiers and the operator's
signature on the exact exchange. Require the same bundled certificate
and ICE credentials on each side during the hold. An independent scheduled
login renewal instead requires fresh ICE identities. Its proof must use
the current digest and label. Missing authority or failure to complete
the exchange in time closes the trial. The guard caps the number of old
slots at 136 and allows at most 68 fresh ones. A longer-lived controller
must plan a fresh connection before that bound.

The operator can associate successive labels on a retained transport.
Fresh labels alone do not prevent that correlation. The trial requires an
explicit test switch and gives ordinary rooms no new policy or capacity.

S26 stopped when Chromium rejected newly added media. Werift used port
zero for the inactive first section of the shared bundle. The operator
keeps a mutually inactive, previously accepted section bundled before
signing the answer. S27 failed the socket shutdown check. Its earlier
outcome is unknown. The harness now preserves the earlier diagnostic and
reserves inactive media identifiers against reuse. S28 completed both
changes but the continuing clients waited for the returning one. From
S29 they can start on fresh grants as soon as their own two connections
are verified. The operator then adds the third endpoint on that same
approved roster.

S30 and S31 failed when both retained clients refused renewal. S31
located the refusal at the ICE identity check. When there are inactive
slots, Werift can treat a new username as renomination. The operator now
requests a fresh ICE generation explicitly in this case. S32 completed
the two changes and both client renewals with a packaged Electron test
presenter. Across the extra 65 seconds the longest continuous quiet
measured over ten sound paths was 8 ms. All four presentation comparisons
scored at least 0.983. The operator's own login stayed unchanged.

The matched Chromium checks on `bc68d45a` used three clients on one M1,
two generated shares with separate sound and ten steady seconds. The
two independent continuing listener probes span withdrawal and startup.

| Trial | Quiet on departure | Quiet on return | All fresh media on departure / return | Steady / paging quiet |
| --- | ---: | ---: | ---: | ---: |
| S33, full reconnect | 504, 507 ms | 568, 568 ms | 657 / 711 ms | 0 / 0 ms |
| S34, empty transport hold | 181, 184 ms | 211, 200 ms | 264 / 931 ms | 0 / 0 ms |

The continuing listeners recovered sooner in S34. All three clients got
every fresh picture and sound 220 ms later on return. A single matched
pair cannot predict timing for another machine, room or network. Neither
mode eliminates the audible gap during a membership change.

### Normal client credential intervals

The [handoff ledger](evidence/realtime-native-rtp-handoff-20261223.json)
retains the unsuccessful trials alongside the completed ones. S35 ran
the 840-second interval with the packaged test presenter and two
Chromium clients on a single M1. All seven keeper renewals and nine
client ICE restarts completed. The media check failed.

During the third change the operator could receive media but its first
outgoing path reported no send permission for 7,255 ms. All ten sound
paths had 6,984–7,109 ms of continuous quiet. The longest signed audio
interval was 46 ms at the source and 7,384 ms at the listener. The
780-second observation already included a 7,672 ms picture gap. The
failure stopped the later paging and audience checks.

With DTLS still connected, the operator's WebRTC implementation can
skip starting the ICE checks for a replacement generation. The new
trial starts those checks explicitly after gathering. It leaves
selection and consent to ICE. S36 tested a single accelerated change
per client over 18 seconds in Chromium. The operator observed a selected
pair without send permission for about 178 ms. The longest interval
between signed frames at a listener was 240 ms. No continuous quiet was
detected. This short trial alone cannot rule out another long outage.

S37 repeated the full S35 configuration on `3c3056f5`. The seven
approvals and all nine scheduled client renewals completed. The sampled
operator intervals without send permission were 51–151 ms. Each remote
audio path still lost 13–17 packets over the interval. The largest
listener frame gap was 182 ms. The pre-output probes recorded no
continuous quiet in steady playback or during paging. The worst picture
gap was 305 ms. All four end-of-interval screen comparisons scored at
least 0.979. Both generated presentations could stop and return, and
the listener probes measured 213–216 ms of quiet on departure and
221 ms on return.

One repeat with generated sound cannot establish intelligibility or
rule out the previous interruption. The operator credential stayed
valid throughout. These results do not qualify an independent network,
the ordinary desktop product or sustained physical mobile use.

### Native Android companion

The Android checkout drives `test/rtp-android.mjs` on a fresh disposable
emulator. Use its `scripts/check-rtp-emulator.py` with this checkout's
absolute path and the same local Spry binary. See the Android
`docs/fleetwing-calls.md` for preparation and per-attempt evidence.

The coordinator issues encrypted decisions as the test keeper. It
reconstructs the routing view from verified device labels and track IDs
and excludes private join details from operator IPC. There are three
camera and microphone pairs, two video shares and two reserved audio
positions. The operator must see zero packets on both unused positions.
Removing one camera from a single page must leave it active at the
other listener. After dropping the first microphone and allowing
in-flight packets to drain, all four remaining microphone paths and
all ten video paths must still advance. Restoring the microphone must
restore both missing paths. A pass covers generated media on one
emulator and has no bearing on independent hardware capacity.

### Returning viewer and keyframes

S38 adds a keyframe request to the two continuing participants when
the returning relay connects. It also observes their microphones during
that connection. In this ten-second Chromium run, continuing microphones
were observed 324 ms after the return request. All relay pairs connected
by 509 ms and all fresh sound and pictures were present by 662 ms. The
two listeners still experienced 264 and 269 ms of continuous quiet on
return. S34 had a longer time to all media and shorter audio interruptions.
These two single observations cannot establish a consistent gain.

### Shared routing and mixed presenters

The keeper projects the verified private decision into ordered routes.
The operator accepts publication IDs and opaque sender labels for this
generation. Its layout checks at most 32 endpoints and two screen
sources. Each receiver can select up to nine remote cameras. The
operator keeps screen video, screen audio and microphones independent of
camera selection. A routing label alone grants no access. The trial
uses a private control pipe between the test coordinator and operator.
Ordinary rooms still need an approved service and authenticated control.

The 32-seat routing test covers 992 microphone directions, 62 screen
pictures, 62 screen sounds and four pages per viewer. It exercises no
codecs or network. S39 in the [handoff ledger](evidence/realtime-native-rtp-handoff-20261223.json)
used the same routing code with three Chromium sessions. Continuous
quiet was zero during the measured steady interval and paging. The
longest picture gap was 236 ms. Worst continuing listener quiet reached
179 ms on departure and 189 ms on return.

To run a mixed test, use the packaged test presenter above. Keep
`RTP_ELECTRON_BINARY` and `E2E_SPRY_RELAY_BINARY` set, export
`RTP_ANDROID_MIXED=1` and follow the emulator instructions in Android
`docs/fleetwing-calls.md`. The Android repository retains the mixed
ledger. The two presenters supply the expected text masks through the
fixture's private control connection. Only generated charts are used.
The operator receives no chart images, masks, sample reports, stable
room identifiers or grant material.

### Operator credential replacement

S40 adds `RTP_OPERATOR_ROTATE=1` alongside `RTP_ROTATE=1` and
`RTP_SECONDS=74`. Each operator connection and client starts with
a 67-second local login and refreshes to 300 seconds. The test
operator checks the old client was still authorised, closes its TURN
socket, gathers a new allocation on the same loopback service and
requires a different relay port and the newly nominated candidate.
It continues to require ICE consent before sending. This is specific
to the test's Werift 0.24.4 implementation and its internal protocol
list. Closing a local socket does not prove immediate server-side
allocation release. Replacement is coordinated with client renewal.
An independently scheduled operator renewal needs its own test.

The three Chromium sessions passed beyond the original login expiry.
Each operator route was observed without send permission for 131 ms.
Each of ten incoming audio paths lost seven packets. The longest
signed audio interval was 162 ms. No continuous quiet was measured
by the receiver worklets during the steady interval. The longest
picture interval was 335 ms. The continuing microphones still had
up to 195 ms of quiet during the later audience change. See S40 in
the handoff ledger for the per-path concealment counts.

S41 used three 300-second client logins and three 300-second operator
logins over 840 seconds with one packaged test presenter. All seven
approval checkpoints and all three coordinated replacements per
connection completed. The media check failed. The ten longest listener
frame gaps ended between 441,420 and 441,454 ms. Continuous quiet
reached 3,027 ms and the picture gap reached 3,933 ms. The longest
source gap was 444 ms, operator input 3,317 ms and listener 3,318 ms.
The operator and coordinator event loop delays peaked at 3,272 ms
and 2,640 ms. Those peaks were untimed. The gap was between scheduled
replacements near 239 and 479 seconds. A shared host stall is plausible.
The test cannot assign a cause. No later stages ran. See the S41 row
in the handoff ledger.

### Browser endpoint controls and timing

The client and operator use the device order from the private decision.
The permit digest still uses sorted rows. Before accepting an operator
answer the client checks the signed offer and answer for one ordered
bundle, the approved audio and video directions and matching unique
MIDs. A detached transport can retain only the expected number of
inactive sections. The handoff checks their individual identities.

The browser reserves disabled encoders. After checking both selected
relay candidates, the current generation and the live capture permission,
it attaches a source to its assigned sender. A share requires additional
permission for sound. A system stop also stops the associated sound.
A replacement share needs a new sound source and consent check.
The application supplying these controls must recheck ownership and
consent when they change and revoke the generation before detaching.
The test sources are generated and the application controls are pending.

S42 passed a 10-second Chromium call followed by leaving and returning
with the layout checks. S43 added the source controls. Both pauses in
S43 had zero picture and sound packets at the operator during the
550 ms observation after drain. The two replacement pictures took 297
and 350 ms, the sounds 356 and 118 ms. The longest steady quiet was
32 ms and the longest picture gap was 392 ms. These are synthetic
markers. The system stop itself is simulated in a unit test.

S44 repeated the 840-second packaged test of S41 on the M1. All
scheduled credential replacements and approvals completed, but sound and video
failed again. The worst continuous quiet lasted 1,179 ms. The picture
gap reached 2,039 ms. The operator's 25 ms sampling timer recorded a
1,445 ms interval ending at 459,951 ms. Process CPU advanced by 57 ms
in that interval. Six listening paths recorded their worst silence ending
between 459,920 and 459,971 ms. A second cluster was around 362 seconds.
Controller and operator timestamps are relative to their own measurement
starts, a few milliseconds apart. These observations are consistent with
host scheduling delays. They cannot identify a particular competing
process or explain a separate real call. The observer keeps at most
twelve pauses of at least 100 ms per process. S45 and S46 stopped at
fixture packaging on a second machine before media started.

### Generation expiry and playback

The trial uses the private controller pipe for approval, offers and page
updates. After verifying the keeper decision the controller projects
a lease for the operator containing its own key, the generation digest
and the expiry. A lease or label alone grants no authority. An operator
can bind a slot to an approved connection once. Its router checks the
owner of each incoming slot and the subscriptions on every outgoing
copy. It checks expiry against both the wall clock and a monotonic
deadline. A new audience needs new bindings. An expired lease or a lost
control channel retires the generation, including idle connections.

The viewer admits only explicitly monitored audio. It excludes audio
from sibling devices on the same account. The browser maps WebRTC
statistics to the MIDs of the approved audible publications. Missing or
ambiguous counters cannot justify increasing the camera budget. The
selection preserves a pin ordered first, keeps presentations independent
of the camera page and sends only a sequence and temporary camera IDs.
The receiver tests cover four pages, 32 publishing devices and two
presentations. Operator tests count all 992 microphone directions. These
checks use simulated inputs. The service still needs an authenticated
control connection outside the fixture and ordinary application wiring.

S48 used these controls in three Chromium sessions on the M1. In the
ten-second steady interval and during paging the receiver worklets saw
no continuous quiet. The longest picture interval was 244 ms. The worst
continuing listener quiet reached 189 ms at departure and 192 ms on
return. This was a separate short run with the revised operator.
### Matched host comparison

S47 used the S44 revision, the same Spry executable, the same 840-second
schedule and the same three clients on an M4. The fixture ran on Node
24.21.0 with Chromium 151.0.7922.34 and packaged Electron 44.9.3. All
three clients and the operator ran on that one machine. Each connection
completed three changes of the five-minute TURN login at each end.
Seven renewal checkpoints passed. The longest quiet interval during
steady playback was 3 ms and during paging it was zero. The longest
picture gap was 335 ms. Minimum chart overlap was 98.2%. Individual
audio paths still reported 28 to 30 lost packets over the steady run.
Continuing listeners experienced up to 136 ms of quiet at departure and
147 ms at return. Media checks took 412 and 600 ms respectively.
This pass does not resolve the scheduling failures in S41 and S44.

### Receiver pressure and test process lifetime

After S48, the browser and Android receivers also use the deltas of
packets received and lost per monitored audio stream. Two successive
impaired observations can reduce the camera page even when concealment
is low. An interval with three or more losses amounting to at least 5%
of packets qualifies. Packet loss and concealment observed in the same
interval count once. The presentation and sound stay selected.

Following an interrupted emulator run, the packaged test presenter now
exits when its parent disappears. The mixed test also gives the presenter
five seconds to close before forcing it to exit. This applies only to
the test application.

### Extended and accelerated changes

S49 requested 45 minutes on the M4. Six checkpoints completed through
660 seconds, with no measured quiet and a worst picture gap of 334 ms.
At the seventh check, around 780 seconds, the operator could no longer
prove that its new relay was selected and usable. The assertion combined
two conditions and did not preserve either individually. Neither the
final media counts nor the departure and return checks are available.

S50 used an initial 67-second login followed by 70-second logins to
request 11 changes in 120 seconds. Each client reported two refreshes
and one proven move before retiring. The second refresh was due ten
seconds after the first, while the previous generation still required
its final selection check. The fixture now leaves 48 seconds between
changes with 108-second intermediate logins. It keeps the ordinary
clocks, the proof window, the final check and consent enforcement.
Use RTP_RAPID=1 with RTP_SECONDS=600, RTP_ROTATE=11, RTP_OPERATOR_ROTATE=1
and three clients to request this schedule.

S51 used that schedule. The first checkpoint confirmed two changes
at both ends of all three connections. It failed the client media and
relay assertion. The worst quiet was 22,891 ms and the worst picture
gap was 25,626 ms. The host was heavily loaded when checked afterwards.
There is insufficient evidence to attribute the gaps to that load.
Later trials retain the client conditions, operator state changes, host
load average and longest sampling timer interval on failure.

### Monitoring private approvals

The browser worker uses the node session's own authenticated signalling
subscription. The trial requires a human join, a current epoch, no mesh
and a monitored room socket. Quiet rooms stay on the existing route.
A subscription must complete within ten seconds. Losing it closes the
active generation. Only one listener can own the same session. The
highest consumed serial survives re-subscription on the same join.
A newer audience retires its predecessor immediately. A caller must
finish retiring old media before it can arm the next audience.

RTP_DELAY_APPROVAL=1 withholds the last listener's decision until every
other publisher has sent its encrypted grant. The listener checks each
sender against the room, retains at most one sealed envelope per remote
device and installs nothing until it has both a complete subscription
and its own signed decision. Installation repeats the authentication and
checks the binding for the approved audience. This is a signalling test
using synthetic rooms. No ordinary user call switches to the trial.

S52 failed during remote test setup. S53 was deferred due to host load,
before any clients started. S54 used the delayed decision on the M4,
with one packaged Electron presenter and two Chromium sessions. During
the ten-second steady interval and during paging, none of the ten
audio paths recorded continuous quiet. The largest picture gap was
268 ms and minimum chart overlap was 97.8%. The continuing listeners
recorded at most 157 ms of quiet during departure and again at return.
It took 402 and 617 ms respectively to verify the replacement media.
The 45-minute acceptance check remains open.

### Suppressed camera displays

A selection change now detaches and clears every off-page camera before
mounting replacements. The receiver stays bound to the approved session.
A retained pin stays mounted. The trial checks that a suppressed camera
has neither an attached display nor packets after the drain interval.
Presentation video and audio use separate slots. The browser type checks,
library build and 36 focused suites passed with 699 tests and three skips.

S55 was deferred before launch because the test host was busy. S56 ran
the delayed decision on the M4 with the updated viewer. Continuous quiet
was zero in the ten-second steady interval and during paging. The longest
picture gap was 267 ms. Minimum chart overlap was 98.4%. During departure
and return, the continuing listeners each measured 157 ms of quiet.
Replacement media checks completed at 451 and 785 ms respectively.

### Relay proof at both ends of a slot

S57 used simultaneous initial 67-second logins with intermediate
108-second logins on the M4. All six sides of the three connections
completed 11 renewals. Continuous quiet was 32 ms at the fifth
checkpoint. The 600-second run failed at the steady picture check.
A camera and a presentation both reached 533 ms at the packaged
listener. The other Chromium listener reached 532 ms on that camera.
None of the ten incoming picture paths reported packet loss. The
500 ms limit still applies. No paging or withdrawal result was collected.
The event times of the longest display stalls were unavailable.

The operator now validates the requested directions and order of a
single relay-only bundle before WebRTC sees an offer. It checks its own
answer before admitting the port. Delayed answers cannot bind after
withdrawal. A retained connection must preserve exactly its inactive
media sections and a credential renewal cannot change the slot map.
In S58 on the M1 all six sides renewed once. Over 74 seconds continuous
quiet was zero in steady playback and paging and the longest picture
gap was 321 ms. Chart overlap reached at least 98.3%. Departure and
return each still interrupted listening, up to 264 and 245 ms.

The subsequent worker also binds the approved digest, publication and
direction when installing each encoded transform. Duplicate or stale
bindings, a failed send transform or unexpected stream closure withdraw
the audience on that client. Receiver errors discard the affected frame.
The generated sound diagnostic stays in the fixture. The build, type
checks and 37 focused suites passed with 707 tests and three skips.

### Normal and staggered relay expiry

S59 on the M4 staggered the initial 67, 69 and 71 second logins. Each
endpoint and corresponding operator allocation shared an expiry. The
subsequent accelerated logins lasted 108 seconds. The first three
checkpoints reached seven renewals per side with 8 ms peak quiet and
a 335 ms picture gap. At 421 seconds, after the ninth change, the
first operator connection still had its latest selected pair. Its ICE
state had failed and it could no longer send application data. Two
clients lacked proof of selected relay pairs. Quiet reached 741 ms and
the longest picture gap was 1,334 ms. Operator loop delay reached
796 ms. These observations do not identify the cause. This was a
failure before paging. The two-second offsets did not ensure recovery.

The browser trial now uses the application module for creating the
relay-only offer, waiting for every encoded transform, checking slot
bindings and applying the exact answer the worker authenticated. The
profile's initial bitrate hint is opt-in for generated chart trials.
Capture still requires a selected relay pair. The type checks, build
and 38 focused suites passed with 710 tests and three skips.

S60 on the M1 exercised this code with one renewal of every client and
operator login over 74 seconds. The worst picture gap was 286 ms and
minimum chart overlap 98.2%. Continuous quiet was zero during steady
play and paging. Departure and return interrupted the continuing
listeners by up to 323 and 368 ms respectively. Replacement media
checks took 652 and 926 ms. This short run cannot qualify longer calls.

### Signed invitations and declarations

Before a decision, the keeper invites each admitted device to propose
its own publications for one fresh serial and nonce. The signed,
recipient-encrypted invitation names the node, call, epoch, participant,
session, join, pinned operator and allowed roles. The receiving device
matches these to its own current join and local choices. An invitation
alone cannot enable a source. A matching declaration from every current
device is needed. Declaring a different role, omitting a device, reusing
a publication, or exceeding two presenters stops the round.

The keeper's admitted device monitors the room socket for the authority's
encrypted replies. The external room invitation inbox uses a separate
partition. The listener is bounded by the roster and a 20-second window.
A roster or socket change drops pending envelopes. The controller checks
each sender, publication and permission independently. A decision must
match the local request, including every publication ID. Renewal of the
unchanged generation requires no new request. A newer decision can
withdraw authority even when it cannot start a new generation.

S62 on the M1 used signed declarations, a fixture-provided challenge and
ciphertext collected at the test relay. S63 moved the invitation and
response to the monitored room connection. The relay no longer supplies
the keeper's responses to the test runner. The controller still provides
the synthetic room, keeper, chosen operator and permission policy.
Neither run enabled the feature in ordinary rooms.

| 74-second trial | Peak steady and paging quiet | Worst picture gap | Minimum chart overlap | Peak departure and return quiet |
| --- | --- | --- | --- | --- |
| S62 | 0 ms | 280 ms | 97.9% | 253 ms and 312 ms |
| S63 | 0 ms | 284 ms | 98.2% | 264 ms and 309 ms |

Each test renewed every client and operator login once, held one approval
back, and used two generated screen shares with separate sound. S63
checked replacement media at 577 ms after departure and 876 ms after
return. The web type checks, library build and 39 focused suites passed
with 724 tests and three skips.

### Signalling capacity without media

After building the library, run `RTP_CLIENTS=3 node test/rtp-control.mjs`
with local Playwright Chromium. Add `RTP_REJOIN=1` for a delayed approval,
departure and return. The supported sizes are 3, 4, 6, 8, 12, 16, 24 and
32. Each device uses a separate worker, identity, room session and
authenticated socket. The room and the browser run on one computer.
There is no operator connection, media capture, TURN or frame processing.
These results cannot qualify simultaneous speakers, gallery or screens.

All eight sizes passed three times on the M1. The first series used
simultaneous decisions. Both later series delayed one approval and
required a new digest, publication IDs and all grants on every change.
The returning device needed a new join. In the last two series the
delayed device held 31 bundles at size 32 with none installed early.
There were 992 bundles for 32 devices, 930 for 31, then 992 on return.
Each contains all of one sender's grants for one recipient.

| Round at maximum size | Simultaneous | Delayed | Delayed after changing reader order |
| --- | --- | --- | --- |
| Initial 32 including browser startup | 15.223 s | 16.838 s | 14.706 s |
| 31 after departure | — | 7.841 s | 6.605 s |
| 32 after return | — | 7.394 s | 6.907 s |

The active group now tries its fully verified grant reader first. A
valid grant no longer needs two unsuccessful control message reads.
A buffered grant is still authenticated again when installed. Device
timings and host load vary. Repeating a full grant exchange is still
expensive for large groups. These times stop before any new transport
can deliver audio. See the [complete observations](evidence/rtp-control-20261223.json).

### Media with authenticated invitations and two presentations

Revision 71911866 used one M1, a packaged Electron 44.9.3 fixture, the
remaining clients in Chromium 151, a separate local operator process and
local Spry TURN over UDP. Each controller delayed the last decision and
required independent client requests, signed answers and a selected relay
pair for every device. The steady observation precedes paging, deliberate
loss, both presentation replacements and departure.

| Clients | Steady interval | Remote microphone paths | Longest picture gap | Minimum chart overlap | Operator payload in / out |
| --- | --- | --- | --- | --- | --- |
| 3 | 15 s | 6 | 268 ms | 98.2% | 1.029 / 2.057 Mbit/s |
| 4 | 15 s | 12 | 301 ms | 98.4% | 1.210 / 3.630 Mbit/s |
| 6 | 15 s | 30 | 267 ms | 98.4% | 1.488 / 7.440 Mbit/s |
| 6 | 120 s | 30 | 332 ms | 98.0% | 1.304 / 6.520 Mbit/s |

All four passed with zero measured continuous silence during steady sound
and paging. The last test recorded a 284 ms operator loop pause and up
to 275 ms between listener audio frames. A playout check alone would miss
that interruption in delivery. The controller omitted 54 microphone
packets for one viewer, who reported 52 lost, reduced the camera budget
to zero and then restored four. The screens stayed selected. Both
presentation replacements stopped sending on the old tracks. The slowest
fresh shared sound arrived after 417 ms. Earlier intermittent failures
remain in the record.

These are [generated-media observations](evidence/rtp-staged-20261223.json).
They exclude transport overhead and TURN charges. They give no evidence
of independent networks, a sustained six-device renewal cycle, human
intelligibility or 32-person media capacity.

### Normal 45-minute renewal interval

S61 ran on the M4 at 521c1515 before the signed request changes. This
three-client run passed with two generated charts and separate sound.
The 22 checkpoints each verified current relay consent and refreshed
approvals. Each endpoint and the corresponding operator connection
replaced its 300-second relay allocation 11 times. The last checkpoint
saw ten changes per side. The final checks confirmed the eleventh.

Maximum continuous quiet was 8 ms in steady play and zero in paging.
The largest picture gap was 399 ms and chart overlap at least 98.3%.
The longest gap between listener audio frames was 225 ms. The later
departure and return interrupted sound by 152 ms and 157 ms respectively.
Replacement media was observed after 444 ms and 745 ms. This single
successful run does not resolve the earlier failure at the seventh
checkpoint, the later accelerated failures or ordinary call behaviour.

### Splitting the clients between the M1 and M4

The split test also accepts a `browsers` array in place of the single
`browser` endpoint in `RTP_SPLIT_CLIENT`. Supply distinct temporary
loopback Playwright servers for up to half the clients. Use
`RTP_SEPARATE_BROWSERS=1` for separate local processes too. The M1
ran the controller, Spry, the operator, a packaged Electron presenter
and the remaining local Chromium clients. The M4 ran one, two and three
Chromium processes as the total grew from three to four to six. The
M4 clients used TURN over TCP on the private test link. The local
clients used UDP. The three M4 clients still share one network path.

In series 3, three clients passed. At four, replacement of the first
presentation sound took 521 ms to confirm. The sender generated the new
tone at 19 ms. The receiver checks observed it at up to 431 ms from
their separate check command. The overall controller time exceeded
the 500 ms limit. Microphone playback continued. This stopped the series
before six.

In series 4, the restart command starts receiver observation immediately.
The 500 ms rule still includes the slowest acknowledgement. Three,
four and six clients passed the 15-second steady phase and the subsequent
paging, loss, sound and presentation replacements. All 30 remote
microphones at six progressed. The operator omitted 58 packets on one
path. The impaired viewer restored all four selected cameras.

The slowest replacement sound took 496 ms, 453 ms and 493 ms across
the three runs respectively. For the six-client first replacement,
the sender produced the new tone at 18 ms, and the operator received
its first packet at 19 ms after its measurement reset. Each listener
accepted a signed frame by 23 ms of its local command. Each first
detected the new tone at 451–470 ms. These clocks have independent
origins. The late tone is also present on the local receivers.
See the [two-host observations](evidence/rtp-two-host-20261223.json).

### Distinguishing stopped capture from a disconnected generator

Series 5–7 all exceeded the 500 ms replacement sound rule at three
clients. The first new tone was confirmed at 503, 535 and 520 ms
respectively. In series 6 the first presenter's audio clock had already
fallen 832 ms behind elapsed time before the presentation was stopped.
In series 7 it was within 2 ms during steady playback but 736 ms
behind before replacement. The listeners' measured mean jitter buffer
targets just before replacement were 760 and 820 ms. Using an explicit
silent audio output alone did not solve the problem.

The earlier mute check disconnected a generated oscillator, leaving the
capture track and sender attached. From series 8, both independent mute
checks stop the source through the call controller, require the track
to have ended, check that the sender has detached and require zero new
packets at the operator throughout a 250 ms observation after the
receivers fall quiet. Both the microphone and presentation sound
restart with a fresh generated input on their original transceivers.
Stopping the presentation itself must end its sound as well.

| Series 8 clients | Steady / paging quiet | Longest picture gap | Minimum chart overlap | Presentation sound confirmations |
| --- | --- | --- | --- | --- |
| 3 | 0 / 0 ms | 267 ms | 98.4% | 187 and 192 ms |
| 4 | 0 / 0 ms | 268 ms | 98.0% | 202 and 267 ms |
| 6 | 0 / 0 ms | 286 ms | 97.8% | 242 and 203 ms |

All three passed with 15 seconds of steady media. The changed
procedure tests actual source withdrawal. It leaves live-track input
starvation as a separate failure mode.

**The two-minute six-client repeat failed.** In series 9, ten of the
40 remote sound paths exceeded 150 ms of continuous quiet. The worst
was 192 ms. All ten were microphones from the M4. Each of these
publishers measured a maximum interval of 29 ms between signed frames.
At about 79.5 seconds the operator recorded gaps of 472, 449 and 459 ms
for those microphones. Its longest event loop pause was 200 ms. The
three publishers shared a TCP tunnel. The measurements cannot attribute
the stall to one component. The run stopped before paging and source
replacement. See the [measurements and earlier failures](evidence/rtp-two-host-20261223.json).

### Current room roles and deliberate playback withdrawal

The web and desktop trial applies the room microphone and monitor claims
to the approved publications. The listener checks the participant,
device, session and join. It can hear one microphone per remote account.
It also needs a single current advert for the screen and its sound to
play presentation audio. Sibling sound, an unclaimed microphone, duplicate
adverts and muted audio stay disabled. The room advert carries an
independent track reference. Local volume settings stay on the listener.

An audio role change updates the native receiver tracks and the set of
counters used to manage camera traffic. Disabling the monitor removes
all playout, even while the tracks continue receiving signed frames.
A microphone losing its claim must also pass the capture owner's
consent check again. Gaining a claim cannot restart stopped capture.

[S64 on the M1](evidence/realtime-native-rtp-handoff-20261223.json) used
3b86cd96 with one packaged presenter, two Chromium clients, a delayed
approval and one relay login change per client and operator link. Over
74 seconds of steady media it observed no continuous quiet, including
during subsequent paging. Maximum picture gap was 280 ms and minimum
chart overlap was 98.1%. The test released one listener's monitor via
room presence. All four incoming sounds became quiet within 115 ms.
Signed frames kept arriving and the listener's own microphone was
audible at both other clients. All four sounds resumed within 61 ms
of reclaiming the monitor. The two independent capture stops produced
zero packets in the muted window. Their replacements were confirmed in
102 and 250 ms. Replacing each presentation restored sound in 100 and
102 ms. Departure and return still interrupted playback for 264 and
299 ms. This is generated audio in a three-client trial on one machine.

### Separate TCP connections for remote clients

Series 10 and 11 on aec69217 gave each remote Chromium process its own
SSH connection for TCP TURN. The M1 ran the operator, room relay, Spry,
packaged Electron presenter and local Chromium browsers with UDP TURN.
The M4 ran one remote browser at three clients, two at four and three
at six. These are separate browser processes on two hosts sharing a
network. All four trials passed with two synthetic presentations.

| Series | Clients | Steady seconds | Longest quiet, steady / paging | Longest picture gap | Minimum chart overlap | Replacement sound |
| --- | ---: | ---: | --- | --- | --- | --- |
| 10 | 3 | 15 | 0 / 0 ms | 269 ms | 98.2% | 366 and 322 ms |
| 10 | 4 | 15 | 0 / 0 ms | 268 ms | 98.3% | 235 and 195 ms |
| 10 | 6 | 15 | 8 / 0 ms | 286 ms | 98.2% | 488 and 222 ms |
| 11 | 6 | 120 | 0 / 0 ms | 292 ms | 98.2% | 269 and 285 ms |

Series 11 measured 30 microphone and ten presentation sound paths.
The seven sounds at the listener releasing its monitor went quiet
within 200 ms and resumed within 458 ms. The operator handled 19,448,667
payload bytes in and 97,243,335 out in 120,317 ms. These exclude relay
and transport overhead. Peak operator loop delay was 72 ms. The
[measurements](evidence/rtp-two-host-20261223.json) retain the earlier
failed runs. The one longer pass leaves the cause of the interruption
in series 9 unresolved. Independent hosts, mobile playback and listening
by people remain outstanding.

### Reflecting active capture in the room

The trial starts with a muted microphone advert. Active camera, screen
and sound adverts appear only after the native sender has accepted a
source. The track references are independent of the signed publication
IDs. Mute keeps the microphone reference. Stopping presentation video
withdraws both presentation adverts. An outstanding presence update
cannot delay ending a local capture. A failed write retires the sources.
Room presence is still best effort and does not authorise reception.

[S65](evidence/realtime-native-rtp-handoff-20261223.json) on the M1
with web 370404e0 checked all three clients' room views at each stop
and restart. All matched. Steady media over 74 seconds and paging each
had zero measured continuous quiet. The worst picture gap was 333 ms
and minimum chart overlap 98.4%. Sound returned within 131 and 130 ms
after the two independent audio stops and within 112 and 104 ms after
each presentation replacement. Disabling and restoring the monitor took
105 and 107 ms respectively. The longest interruptions on departure
and return were 264 and 288 ms. The web and app type checks, library
build and 732 focused tests passed, with three tests skipped.

### Six and eight with room capture changes

[Series 12 and 13](evidence/rtp-two-host-20261223.json) used 1dba252e
with the same two Macs and separate TCP tunnels as series 11. Every
listener also checked room presence on mute, complete presentation stop
and resumption. One client was deliberately impaired. It reduced its
four selected cameras to one and then zero before restoring them one at
a time. Both presentations remained visible throughout paging.

| Clients | Steady seconds | Mic / share sound paths | Steady / paging quiet | Worst picture gap | Minimum chart overlap | Slowest page recovery |
| --- | ---: | --- | --- | --- | --- | --- |
| 6 | 15 | 30 / 10 | 0 / 0 ms | 268 ms | 98.1% | 665 ms |
| 8 | 15 | 56 / 14 | 8 / 0 ms | 268 ms | 97.9% | 677 ms |
| 8 | 120 | 56 / 14 | 0 / 0 ms | 335 ms | 97.9% | 675 ms |

In the two-minute run all seven remote cameras started in view on each
client. One viewer then paged through four and three cameras. Confirming
fresh voice and presentation sound after the independent stops took up
to 378 ms. The nine sounds on that viewer went quiet within 162 ms of
monitor withdrawal and returned within 186 ms. Over 120,620 ms the
operator counted 25,669,922 bytes of incoming payload and 179,689,454
outgoing. It used 52,613 ms of CPU time, with 262 MiB resident at the
sample and 63 ms peak event loop delay. The maximum observed time to
tear down after a departure was 466 ms across the three trials. These
are lab counts with synthetic media on two machines.

### Twelve with both presenters on the M1

Both twelve-client runs failed the steady speech check. Each had six
clients per Mac, two presenters and all twelve microphones and cameras
publishing. The camera limit applies per viewer. The operator accepts
one upload per track and checks the expected copies for each viewer's
first page. The later page test would visit each other camera on every
client, check suppression at the operator and return to page one.
Neither run reached that test.

| Series | Revision | Cameras per page | Sound paths over 150 ms | Worst quiet | Peak signed source gap | Peak operator loop delay |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 14 | f91b23fa | 9 | 44 / 154 | 2,011 ms | 61 ms | 529 ms |
| 15 | c900fb40 | 4 | 38 / 154 | 560 ms | 45 ms | 382 ms |

Every failing path started at one of the two presenting clients. Both
microphones and both presentation sound tracks were affected. The
other ten microphones met the quiet threshold. The shorter page reduced
the worst observed gap in one comparison. It did not resolve the speech
failure. Series 15 logged operator CPU time of 12,649 ms in 16,919 ms
of wall time, with 308 MiB resident at the sample. The
[per-path measurements](evidence/rtp-two-host-20261223.json) include
loop pauses and audio concealment. Both trials used generated inputs.

### Twelve with both presenters on the M4

Series 16 moved the operator, relay and both presenters to the M4. Six
clients still ran on each host with a four-camera limit. Operator loop
delay fell to 27 ms, but 107 of 154 sound paths failed. All 78 incoming
sound paths on the M1 exceeded the quiet threshold. The worst quiet was
3,915 ms. All M4-to-M4 paths met the threshold. A shared machine and
its network path are still confounded in this comparison.

[Series 17 to 19](evidence/rtp-two-host-20261223.json) kept the same page
limit and used nine clients on the M4 and three on the M1.

* Series 17 stopped when one browser could not confirm the selected relay
  pair at capture start. There was no steady media measurement.
* Series 18 completed 15 seconds of steady media with zero measured
  continuous quiet on 154 paths. The 70 selected pictures had a longest
  gap of 327 ms and 98.3% minimum chart overlap. All twelve clients paged
  together through the remaining four and three remote cameras then
  returned to page one in 886, 544 and 1,229 ms respectively. All 132
  remote camera views were reached. A generated sound marker was then
  absent during an individual page change. The trial failed there.
* Series 19 failed earlier. Six paths to the last M1 listener exceeded
  150 ms of continuous quiet. The worst was 789 ms. The test stopped
  before measuring paging.

Keep the twelve-client stage open. The eight-client results do not
qualify independent machines or establish an ordinary room limit.

### Presentation withdrawal from live room state

[S66 and S67](evidence/realtime-native-rtp-handoff-20261223.json) use the
same revision. Only the presenting client receives a stop command. Each
listener must use its own room updates to detach the old tile and silence
the share. A new room track reference distinguishes a replacement even
if the receiver misses an intermediate stop. Neither a gallery change
nor a transfer of audio monitoring withdraws the other presentation.

* S66 on the M1 stopped before this check. All ten sound paths exceeded
  150 ms of continuous quiet over the 74-second window, with a worst gap
  of 243 ms. Host timing recorded a 1,038 ms timer stall in that run.
* S67 on the M4 passed. The two stops took 110 and 56 ms from the
  command to observing both listeners clear the picture and sound.
  No presentation packets arrived at the operator in either stopped
  window. The other share continued. New charts reached at least 90%
  overlap at both receivers in 310 and 402 ms. Their new sound markers
  took 89 and 81 ms after separate sound restarts. Longest steady quiet
  was 3 ms, with zero during paging. The longest interruption across
  departure and readmission was 195 ms.

These are single-host measurements with generated sources. They do not
establish native screen capture or a cause for the intermittent gaps.

### Automatic gallery feedback at each listener

Set `RTP_AUTOMATIC=1 RTP_IMPAIR_VIEWER=1` in the native stage to run
the browser controller on every client. It keeps audio reports local.
Manual choices and automatic reductions use the same ordered camera
channel. There is one outstanding write and at most one pending choice.
The old tiles go away immediately. A rejected or unacknowledged write
retires the trial after at most two seconds. Missing measurements cannot
justify increasing the page. Withdrawal discards outstanding stats.

[S68](evidence/realtime-native-rtp-handoff-20261223.json) passed the
74-second window, with 88 samples per listener across steady playback
and paging. Omitting 46 packets to one viewer removed its last visible
camera. It came back six seconds later. No other listener reduced its
page. Longest steady and paging quiet were both zero. Departure and
readmission still interrupted the ongoing microphones for up to 259 ms.

[The six-client run](evidence/rtp-automatic-gallery-20261223.json)
had 40 incoming sound paths, 3 ms worst steady quiet and zero observed
paging quiet. All 30 remote camera views appeared across the pages. Each
client collected 50 reports. Only the impaired listener reduced its
four cameras to one then zero and restored them individually. The
minimum steady chart overlap was 97.9%. Over 20.109 seconds the operator
received 3,694,739 and sent 17,275,496 payload bytes, excluding transport
and TURN overhead. The fan-out cost remains at the operator.

[Eight clients](evidence/rtp-automatic-gallery-20261223.json) had 70
incoming sound paths and 56 remote camera views across pages. The worst
steady quiet was 8 ms with zero during paging. The longest picture gap
was 268 ms and minimum steady chart overlap was 98.6%. Only the impaired
viewer reduced its page and restored all four cameras. The operator
received 4,665,917 and sent 25,800,795 payload bytes over 20.134 seconds.

These runs used generated sources on one M4. This exercises one viewer
under controlled loss. It does not reproduce six independent devices or
show that adapting the gallery fixes stalls caused by host contention.

### Two hosts with automatic gallery feedback

[Series 20 to 25](evidence/rtp-two-host-20261223.json) used the M4 as
host and three browsers on the M1. Each listener started with four
remote cameras and kept the two presentations separate. A reduction
during the steady interval fails the full-page check even if speech
stays within the quiet limit. Deliberate loss to a single viewer comes
later and must trigger automatic reduction and recovery.

| Series | Clients | Steady seconds requested | Longest quiet | Result |
| --- | ---: | ---: | ---: | --- |
| 20 | 12 | 15 | 267 ms | All three M1 viewers reduced to one camera |
| 21 | 12 | 15 | 0 ms | Passed, maximum picture gap 281 ms |
| 22 | 12 | 120 | 61 ms | Passed, maximum picture gap 466 ms |
| 23 | 12 | 15 | 8 ms | One camera stalled for 501 ms at an M1 viewer |
| 24 | 12 | 15 | 128 ms | All twelve viewers reduced to one camera |
| 25 | 6 | 15 | 0 ms | Passed, maximum picture gap 300 ms |

Series 21 and 22 used 9e728a74. Both covered all 154 sound paths,
70 selected video paths and 132 remote camera views across pages.
Neither recorded quiet while paging. In 22, the two 720p charts reached
98.1% minimum overlap. All three gallery transitions completed within
1,274 ms. Omitting 44 packets to one listener reduced its cameras to
one, then zero, then back to four in single steps. The operator received
36,949,443 and sent 254,053,036 payload bytes in 120,342 ms.

In series 24, the longest input gap at the operator was 575 ms and its
event loop stalled for up to 321 ms. The longest publisher gap was 42 ms.
These maxima can come from different times. We cannot assign the whole
interruption to one process or transport. The twelve-client stage is
still inconsistent. No larger media run or ordinary room limit follows.

### What a second approved forwarding site could save

Series 25 returned to three clients on each Mac. All 40 sound paths and
both presentations were measured. Over 15,221 ms of the first page, the
operator sent 13,171,423 payload bytes. The three M1 listeners accounted
for 7,106,035 of those bytes. Counting each track requested at that site
only once gives 2,664,616 bytes. A hypothetical second forwarder could
reduce that part of the route by 62.5% and primary output to 8,730,004
bytes. Both forwarders together would send 15,836,039 bytes, up 20.2%.

This calculation keeps every publisher's existing upload and every
listener's subscription. It excludes headers, TURN overhead and repair
traffic. A new hop could delay speech. No second forwarder operated and
no peer gained access. The [separate RelaySwarm trial](realtime-call-adapter.md#local-spry-and-the-signed-relayswarm-transport)
did not verify a private route.

## Room-scoped access and encrypted media on 23 December 2026

[Eleven attempts](evidence/rtp-room-guests-20261223.json) include setup
failures and a deferred run. The local paired node uses signed, timed
grants, with a separate TURN-only registration for the operator. It
never receives a participant's credentials, room secret or media keys.
The service still observes connections and traffic patterns.

To reproduce after building the library, set E2E_NODE_SPRY_BINARY to
the local paired spry-node executable (tested with 8ada8c2) and
E2E_NODE_SHELTER_BINARY to the local wok-roomd executable. Use absolute
paths. The fixture owns loopback ports 34893 and 53597 and relay ports
49920 through 49983. Run it serially. For a packaged presenter, also
set RTP_ELECTRON_BINARY as above.

```sh
export RTP_PAIRED_NODE=1 RTP_NODE_EVENTS=1 RTP_IMPAIR_VIEWER=1 RTP_PROBE_SOUND=1
export RTP_AUTOMATIC=1 RTP_DELAY_APPROVAL=1
RTP_CLIENTS=3 RTP_SECONDS=10 RTP_REJOIN=1 RTP_HANDOFF=1 node test/rtp-stage.mjs
RTP_CLIENTS=6 RTP_SECONDS=20 RTP_GALLERY_LIMIT=4 RTP_SEPARATE_BROWSERS=1 node test/rtp-stage.mjs
```

The first four attempts used a fixture for events. From attempt 5 the
node's TLS front and room relay authenticated and delivered events
through a loopback WebSocket adapter. Control messages to the keeper
and operator are local. Generated media used relay-only native WebRTC.
The separate [overlapping rooms check](kithmoot-node-operations.md#room-guests-on-one-private-call-relay)
tests invitation boundaries, expiry, removal and close with data markers.

In attempt 7 three clients on M4 including packaged Electron had no
detected quiet during steady audio or paging. The longest quiet during
a membership change was 200 ms, versus 603 ms on M1 in attempt 6.
Readmission required a fresh grant and reconnection to the room relay.

In attempt 8 the operator stalled for 2,802 ms and all six viewers
dropped cameras during the one-listener impairment. The next run was
deferred before startup due to host load. In attempt 10 six Chromium
processes on M1 exercised 40 sound paths and all 30 remote camera
views. The longest measured quiet was 51 ms and the largest picture
gap was 456 ms. Both 720p charts reached at least 98.9% overlap. Only
the impaired listener reduced cameras and recovered one at a time.

Attempt 11 repeated the 20-second six-client trial on M4 with packaged
Electron as one of the presenters. It recorded zero detected quiet in
steady audio or paging, 268 ms maximum picture gap and at least 98.4%
chart overlap. All 46 deliberately omitted packets were reported lost.
Only the targeted viewer reduced cameras. These short single-host
results leave six independent devices unverified.

## Forced removal during an encrypted call

Use the paired node and absolute executable paths above. Run one fixture at
a time on each host. The two commands exercise three and six publishers.

```sh
export RTP_PAIRED_NODE=1 RTP_NODE_EVENTS=1 RTP_REMOVE_MEMBER=1 RTP_DELAY_APPROVAL=1
export RTP_AUTOMATIC=1 RTP_IMPAIR_VIEWER=1 RTP_PROBE_SOUND=1
RTP_CLIENTS=3 RTP_SECONDS=10 node test/rtp-stage.mjs
RTP_CLIENTS=6 RTP_SECONDS=20 RTP_GALLERY_LIMIT=4 RTP_SEPARATE_BROWSERS=1 node test/rtp-stage.mjs
```

The last guest signs a new login while admitted. The fixture holds the
request in the guest page. The node revokes the device grant before the
request is delivered. The keeper removes the participant from the room,
which changes the encryption epoch. The guest never leaves voluntarily.
A successful run requires a refusal from the real node, retirement of
every old media direction and a new encrypted call group for the original
continuing joins. The call identifier stays the same.

The trial's room listener explicitly arms recovery after playout drains.
It checks that the old grant is still valid and that the only membership
change is the removal. Each device chooses its own sources again. The
keeper rechecks permissions, collects fresh signed track requests and
issues encrypted decisions over the room socket. A device may drop a role.
It cannot add one, change its join, reuse a publication or extend the old
approval through this procedure. A superseding signed decision interrupts
collection. The operator receives new opaque routing labels and a lease.
The trial controller still starts the call, handles the test operator
channel and initiates removal using disposable credentials. The ordinary
room interface does not select this path.

[Removal attempts](evidence/rtp-room-removal-20261223.json) distinguish
quiet during the transition from steady playback. Attempts 12 to 14 used
controller approval during recovery. Attempt 13 lost the guest's counters.
From attempt 14 the guest must first receive every remote track. A closed
transport loses its counters, so it cannot give a last packet time. In
attempt 15 the guest still showed a connection, but all eight receiver
counts stayed unchanged for the observation. From attempt 16 the trial
requires the queued login to return HTTP 403.

| Three clients with in-room approval | M4, including packaged Electron (16) | M1, Chromium (17) |
| --- | ---: | ---: |
| Retired previous media | 55 ms | 88 ms |
| Longest quiet at removal | 445 ms | 525 ms |
| Both continuing microphones audible | 519 ms | 644 ms |
| Fresh media including both presentations | 785 ms | 874 ms |
| Minimum chart overlap after recovery | 95.2% | 96.2% |

In both ten-second samples the guest connection closed and the node
refused the queued login. No quiet was detected in the steady sample,
during paging or in the short sample after the change. These are generated
sources. Human speech, physical device performance and text readability
remain separate checks.

Attempts 18 to 22 did not establish recovery at six. Attempt 18 exposed a
fixture size check that omitted five. Attempts 19 and 22 affected other
viewers during isolated loss. Attempt 20 lost the guest's counters when
the connection closed during observation. From attempt 21 the fixture
checks the guest every 100 ms and starts another full 1.1-second check
after a mid-sample closure. Attempt 21 stalled during steady playback,
with a 30 ms maximum source gap, 1,420 ms at the operator, 1,417 ms at
listeners and 1,403 ms of quiet. All six viewers reduced cameras. This
failure prevents a six-person reliability claim.

Attempt 23 deferred before setup due to host load. Attempt 24 used six
separate Chromium processes on M1 with an eight-second steady phase, a
four-camera page and a synthetic pressure trace. To repeat this narrower
check, unset RTP_IMPAIR_VIEWER and RTP_AUTOMATIC and use RTP_SECONDS=8
in the six-client command. All 40 remote sound paths advanced. All 30
camera views appeared across pages. No steady or paging quiet was detected.

The operator cleared 96 old directions. Five listeners reported 755 to
827 ms of quiet at removal. All continuing microphones were audible by
1,072 ms. Both shares and all other media were back by 1,445 ms, with
minimum chart overlap of 94.8%. The node refused the delayed login with
HTTP 403. The guest still showed a connection, but all 14 incoming
counters stayed unchanged across 12 samples over 1,155 ms. This
establishes one six-to-five recovery without injected packet loss.

Attempt 25 repeated the full 20-second steady phase on M1, this time
with automatic gallery control and real packet omission afterwards.
The operator deliberately omitted 42 audio packets to one listener,
which reported 40 lost. Only that listener reduced cameras, from four
to one and then zero. It added one at a time back to four. All 30
remote camera views appeared across pages. There was no detected quiet
on the 40 incoming sound paths in the steady check or during paging.
The longest picture gap was 295 ms.

The node again refused the queued renewal and the guest's transport
closed. The remaining group discarded all 96 old directions and used
five fresh relay connections. The five listeners reported 784 to 808 ms
of quiet. All continuing microphones were audible by 978 ms and all
media by 1,435 ms. The subsequent 1,125 ms audio sample showed no
detected quiet and minimum chart overlap was 94.8%. These are short,
single-machine results. The timing failures above remain unresolved.

Attempt 26 used the full six-client workload with one packaged Electron
presenter on M4. All 30 camera views appeared across pages, the longest
picture gap was 269 ms and the steady and paging samples had no detected
quiet. Only the targeted listener reduced cameras. It reported 44 lost
packets out of 46 deliberately omitted by the fixture. It returned to
four cameras before removal.

The queued guest renewal received HTTP 403. The guest connection still
reported connected, but none of its 14 inbound counters advanced over
12 samples in 1,138 ms. After clearing 96 old directions the five
remaining devices reported 549 to 563 ms of quiet. All continuing
microphones were audible within 647 ms and all media returned by
1,118 ms. Minimum chart overlap after recovery was 94.7%. This confirms
recovery in a packaged test shell on one machine. It leaves the ordinary
room path, independent hardware, live capture and physical Android
recovery unverified.

### Waiting for fresh room adverts

[Attempt 27](evidence/rtp-room-removal-20261223.json) used web 9bb221a4 and
six Chromium processes on the M1. During removal, a continuing device can
still see room track references from the old group. The web media owner
now excludes the previous device references when it receives a replacement
epoch. It still requires a current decision, authenticated route and live
room roles.

The 20-second steady sample and paging recorded no quiet across 40
generated sound paths. All 30 remote camera views appeared. One listener
reported 40 losses for 40 omissions, reduced its cameras to one and then
zero and recovered in steps to four. The guest renewal returned HTTP 403.
Its connection closed during observation and stayed closed for the
remaining 1,182 ms. All 96 old directions were cleared. Five listeners
measured 827 to 883 ms of quiet during the change. All continuing
microphones were audible by 1,140 ms and media returned by 1,393 ms.
The lowest recovered chart overlap was 95.8%. This is another local
fixture result. It leaves the same independent-device checks open.

### Waiting for individual relay confirmations

The trial now reserves a port when the offer and answer match the signed
layout. This allows camera selection during setup. The controller must
also confirm the client's answer verification and the operator's selected
relay pair before the port can send or receive any media. A connection
status query cannot activate it. A revoked or expired audience cannot
activate an outstanding port. This assumes a private controller channel.

[Attempts 28 and 29](evidence/rtp-room-removal-20261223.json) on M1 failed
before deliberate impairment. Three viewers, then five, reduced their
camera pages. The operator recorded gaps of 272 and 382 ms and its event
loop paused for up to 180 and 254 ms. No sound packets were reported lost
over the measurement. The worst individual streams accumulated 203 and
342 ms of concealed audio. Maximum measured quiet was 0 and 37 ms.
These measurements do not identify the cause of the pauses.

Attempt 30 on M4 used the same revision with one packaged Electron client
and five Chromium clients. All 40 sound paths advanced with no measured
quiet in steady play or paging. All 30 remote camera views appeared. Only
the impaired listener reduced cameras. The guest's queued renewal returned
HTTP 403. Its 14 incoming packet counters stayed flat for 1,133 ms. The
operator cleared 96 directions. The longest quiet during removal was 541 ms.
All five remaining microphones were audible by 626 ms, all media by 1,103 ms.

[Attempt 31](evidence/rtp-room-guests-20261223.json) used three clients
on M4 with a voluntary departure and a fresh admission. The operator
cleared 30 and then 36 directions, retaining two empty transports. The
two presenters resumed by 195 ms on readmission. The third selected
route was confirmed at 481 ms. The longest measured quiet during the
changes was 195 and 205 ms. This trial did not force a keeper removal.

Attempt 32 repeated the six-client removal on M1 at 90584439 after
waiting for one-minute load below five. The 20-second steady and paging
checks recorded no quiet and all 30 remote camera views appeared. The
operator still recorded a 245 ms sound gap. The queued renewal received
HTTP 403. The guest's 14 incoming counters stayed flat for 1,134 ms.
Five continuing listeners measured up to 797 ms of quiet. Their
microphones returned by 1,028 ms and media by 1,320 ms. This repeat
cannot establish why attempts 28 and 29 reduced cameras.

### Late Android presentation feedback in the local fixture

With the mixed Android trial and RTP_NATIVE_REMAIN=1, the two continuing
presenters may begin before the remaining Android listener has attached
its screen viewers. Set RTP_NATIVE_HOLD_MS=1100 to hold the final
confirmation after Android verifies its relay. The test requires speech
packets between presenters and no forwarded packets to or from the
pending listener. The disconnected guest has a separate exclusion check.

The two share requests use positions in the approved layout. Only the
first replacement page accepts requests, with a maximum of three rounds.
The controller verifies the relay pairs again before asking for fresh
pictures. RTP_DROP_INITIAL_PICTURE=1 drops the second share's packets for
Android until that listener explicitly asks for the missing picture.
During the drop, forwarding to Android must advance on the first picture
and all four sound publications. The test still requires both 720p charts,
moving pointers and native relay proof at both ends of the page interval.
All control messages here use the isolated fixture channel.

### First camera request and guest changes

Every confirmed viewer starts with sound and both authorised presentations.
Its own camera page determines which remote cameras the operator forwards.
Paging uses the signed order, excludes the local device and keeps an optional
pin first. A one-tile pinned page shows just that camera. Reduced pages drop
cameras from the end, retaining the pin until the camera budget reaches zero.
The pin, page number and layout stay local. The controller binds each
selection to the original approval digest and temporary viewer label. Even
a delayed request to suspend all cameras must fail after replacement.
This fixture uses an isolated control channel. A deployed operator must
authenticate that channel and bind each request to its sending viewer.

Add `RTP_PAGE_HOLD_MS=1000 RTP_PIN_PAGE=1 RTP_REMOVE_MEMBER=1` to the
six-client paired command above. The hold checks traffic on every sound
and presentation path before any camera packet is sent to a viewer.
Attempt 33 compared packet counters from startup against the steady
selection. Attempt 34 aligns packet and payload measurement windows.
Six clients on one M4, including a packaged presenter, showed 40 sound
paths, ten presentation paths and zero forwarded camera packets during
the hold. All 30 remote views became visible over the page changes.
The maximum picture gap was 268 ms. The longest quiet during removal
was 648 ms. The guest's renewal was refused and its transport closed.

Add just `RTP_PAGE_HOLD_MS=1000` to the three-client readmission
command. Attempt 35 on M1 rejected a stale suspension across removal
and readmission. The longest quiet measured during those two changes
was 296 ms and 312 ms. Attempt 36 on the same host with six processes
failed the 150 ms steady sound limit before any deliberate impairment.
The worst stream had 373 ms of quiet and zero reported lost packets.
A 583 ms pause in the operator loop overlapped that gap. These are
single-host observations. Neither run establishes independent capacity.

The three-client repeat in attempt 37 also queued a first-page request
on a retired index. Both that request and the delayed suspension at a
reused index were refused. The longest quiet was 328 ms during removal
and 400 ms during readmission. All media resumed after 750 and 1,037 ms
respectively. The control channel in this test runs locally.

### Native viewer confirmation during recovery

The paired mixed fixture checks accepted room sign-ins at five stages.
Its four positions are a packaged presenter, a browser presenter,
Android and a browser guest. The expected counts are 2, 2, 1, 2 for
the first approval. They must remain unchanged on withdrawal. Only
the two presenters open a new grant connection during recovery. The
expected final counts are 3, 3, 1, 2. Android publishes on its room
connection. These totals measure the fixture's expected connection
sequence. A mismatch alone does not identify a membership change.

The mixed listener can request fresh pictures for missing selected
cameras as well as presentations during the initial warm-up. The
controller checks the positions against the approved selection and
bounds the feedback to three rounds. For the four-client
`RTP_NATIVE_REMAIN=1` test, add `RTP_DROP_INITIAL_CAMERA=1` to
hold back camera two on Android after removing the guest. This
can run alongside `RTP_DROP_INITIAL_PICTURE=1`. The sound paths,
first presentation and first camera must continue. Only an explicit
request for a missing picture releases that stream. No media is
saved or replayed. Attempt 56 withheld 11 camera packets and 66
presentation packets. Android requested exactly these two pictures
at 418 ms and displayed 38 frames on each of the four picture
streams during measurement. Both charts exceeded 95 percent overlap.

### Overlapping the next invitation with native retirement

Both presenters wait for the approved room change, old sink withdrawal
and all 48 directions to retire. Their keeper then sends fresh addressed
challenges on the already subscribed room channel. Android can queue
its invitation while disposing of its old peer and obtaining fresh
access. The replacement still requires a new signed response from each
continuing participant, the same surviving joins, fresh publication ids
and confirmed relay pairs. Nothing is retained across the epoch change.

Mixed attempt 58 recorded 62 ms from withdrawal to presenter readiness.
Native readiness arrived at 1,215 ms and the keeper completed approval
at 1,246 ms. Inside the emulator, checking access took 1,012 ms from
roster confirmation and TURN login took 6 ms more. Presenter quiet
reached 1,757 ms. These clocks have different origins. Compare intervals,
never subtract phone timestamps from controller timestamps.

### Receiver state during paging

A viewer disables all incoming camera tracks on initialisation. It
disables each hidden track before removing its sink, without waiting for
the operator to acknowledge the new page. Tracks remaining in view keep
their existing sinks. Withdrawal or partial rendering failure disables
all incoming cameras. The forwarding rule is still required. Disabling
playout locally does not stop network traffic.

For every sampled remote camera with an active viewer, the trial compares
the actual receiver track with the current gallery selection. Attempt 38
ran the three-client test on one M1 with an initial hold, impairment,
withdrawal and readmission. During the hold ten sound paths and four
screen paths were active with zero camera egress. The maximum quiet was
304 ms on removal and 381 ms on readmission. All media returned in 632
and 935 ms respectively.

### Admission on an observed relay route

From f884f61c the offer side waits for the selected pair after applying
the signed answer. It must observe a single successful route with a relay
at each end before reporting readiness. A timeout, conflicting selection
or retired connection fails the attempt. The sender checks again before
attaching media. The mixed controller also takes an independent sample.

On 24 December one packaged Electron fixture and separate Chromium
processes used a paired Spry node on one M4. In both trials the first
second carried sound and both shares with no outgoing gallery camera
packets. During the steady samples there was no measured quiet, picture
gaps reached 268 ms and chart overlap reached at least 98.3%.

| Trial | Clients | Sample | Sound paths | Remote camera views across pages | Maximum quiet on change | All replacement media |
| --- | --- | --- | --- | --- | --- | --- |
| [39](evidence/rtp-room-guests-20261223.json) | 3 → 2 → 3 | 10 s | 10 | 6 | 195 / 195 ms | 501 / 788 ms |
| [40](evidence/rtp-room-removal-20261223.json) | 6 → 5 | 20 s | 40 | 30 | 531 ms | 1,100 ms |

Trial 39 retained empty verified transports for continuing members in
one epoch. The returning guest needed a new join and fresh permissions.
Trial 40 changed epoch and retired all 96 directions. The node refused
the queued renewal with HTTP 403. The guest still showed a connection
while all 14 incoming packet counters stayed flat for 1,134 ms.
These generated streams test one host. The results leave independent
device capacity and human speech continuity open.

### Protecting a microphone on the way to the operator

The trial publisher samples the microphone's WebRTC sender and receiver
reports every two seconds. One local SpeechPriority instance follows
that microphone and camera for the current audience. Presentation sound
cannot substitute for microphone feedback. The encoder settings below
are trial ceilings. The camera stays under local capture control while
paused, leaves room presence and sends no new pictures. Consent loss
stops capture even if an encoder update is in flight.

| Stage | Camera kbit/s | Camera fps | Presentation kbit/s | Presentation fps |
| --- | --- | --- | --- | --- |
| Normal | 200 | 12 | 2,500 | 12 |
| Low | 120 | 6 | 800 | 4 |
| Camera paused | 0 | 0 | 400 | 2 |
| Intermediate recovery | 160 | 9 | 1,600 | 8 |

The first loss interval reduces the video ceilings. A second consecutive
bad interval pauses the camera. Recovery after loss needs fresh feedback
for each step through low, intermediate and normal. The two audio encoders
and the shared screen resolution stay unchanged.

On 24 December, three clients on one M4 used a paired room and real
browser feedback. Set RTP_IMPAIR_PUBLISHER=1 with the three-client paired
node event fixture. It omits every fifth generated microphone packet
before the operator's WebRTC receiver counts packets. The sender receives
ordinary RTCP reports. No client statistics are injected.

| Trial and sender | Omitted / seen | First reduction | Camera paused | Screen chart overlap during pause | Full recovery after loss stopped |
| --- | --- | --- | --- | --- | --- |
| [41, packaged Electron](evidence/rtp-room-guests-20261223.json) | 63 / 316 | 2,055 ms | 3,895 ms | 98.2% | 35,711 ms |
| [42, Chromium](evidence/rtp-room-removal-20261223.json) | 53 / 265 | 830 ms | 2,879 ms | 98.5% | 35,698 ms |

In each 1.8 second pause sample the operator received 72 microphone
packets, no camera packets, 90 presentation audio packets and continuing
screen video from the affected client. Both viewers saw the 1,280 pixel
wide presentation advance. The other publishers kept their camera
ceilings. The ten remote audio probes detected no quiet through the loss
and pause sample. The test uses generated tones. It cannot establish
speech intelligibility or compare against a constrained physical uplink.

In trial 41 the later departure and readmission led to at most 253 ms
and 216 ms of quiet. Trial 42 tested a struggling viewer before testing
the sender. After recovery the keeper withdrew one guest, who received
HTTP 403 on renewal and no further packets across eight tracks for
1,139 ms. The remaining clients measured up to 440 ms of quiet. Both
trials still use test control channels. The Android sender and a physical
multi-device call need separate checks.

### Six clients with separate viewer and publisher loss

[Trial 43](evidence/rtp-room-removal-20261223.json) on b774e26b used the
same publisher test with one packaged Electron fixture, five separate
Chromium processes and one private node on the M4. The initial page held
back camera packets for one second. The six viewers visited all 30
remote cameras. During listener loss one viewer reduced its page from
four cameras to one and then zero before restoring them one at a time.

In the subsequent upload test the operator omitted 65 of 326 generated
microphone packets. The affected publisher reduced its camera ceiling
after 2,050 ms and paused it after 4,097 ms. During a 1.8 second sample
the operator received 72 microphone packets, no camera packets, 91
presentation sound packets and four screen packets from this publisher.
All 40 remote sound paths and ten screen deliveries carried fresh signed
frames. All ten screen views advanced at 1,280 pixels wide. The lowest
chart overlap was 98.2%. The probes detected no quiet through the pause
sample. Full recovery was observed 33,609 ms after loss stopped.

Removal then retired 96 directions. The former guest was refused renewal
with HTTP 403 and received no more packets on any of 14 tracks during
1,134 ms. Continuing listeners measured up to 637 ms of quiet. All
replacement media was observed by 1,145 ms. One host cannot establish
independent six-device capacity or physical phone performance.

### Eight clients on a paired private node

[Trial 44](evidence/rtp-room-guests-20261223.json) and
[trial 45](evidence/rtp-room-removal-20261223.json) used one packaged
Electron fixture and seven separate Chromium processes on the M4 on
24 December. Both kept the 64-port relay range and the aggregate limit of
12,000,000 bytes per second. Each held back gallery video for the first
second and visited every one of the 56 remote cameras across pages of
four. The initial 20-second window and paging measured no quiet. The
largest picture gaps were 269 and 268 ms respectively.

In both runs a struggling viewer reduced its page to one camera and then
zero before restoring four in steps. During a separate publisher test
the operator omitted 63 out of 316 microphone packets. In each pause
sample all 70 sound paths and 14 presentations carried fresh signed
frames. Both screen shares stayed 1,280 pixels wide with minimum chart
overlap 98.3%. The camera sent no packets during the 1.8 second check.
The probes detected no quiet during the loss and pause interval.

| Trial | Camera paused at | Full recovery after loss stopped | Membership change |
| --- | --- | --- | --- |
| 44 | 3,886 ms | 35,863 ms | Voluntary departure and retirement |
| 45 | 3,875 ms | 33,612 ms | Keeper removal with a replacement epoch |

Trial 45 retired 160 directions. The node returned HTTP 403 on the
queued guest renewal. All 18 guest receiver counters stayed flat for
1,132 ms while the transport still showed connected. The seven continuing
listeners measured up to 696 ms of quiet. The replacement audience was
receiving all selected media by 1,288 ms. All 54 sound paths, 12 screen
deliveries and 28 selected cameras advanced after recovery. Minimum chart
overlap reached 94.7%. The other 14 camera views had no signed frames,
no mounted video and no packets forwarded to those viewers.

These are single-host checks with generated sound and pictures. They
cannot establish eight independent devices or qualify the ordinary
client path. The interruption during the membership change remains open.

### Twelve clients with a paired private node

[Trial 46](evidence/rtp-room-guests-20261223.json) on 742eb74b used
one packaged Electron fixture and eleven Chromium processes on the M4.
The same 64-port range and aggregate limit applied. All twelve clients
verified their relay pairs. The initial 20-second window had no measured
quiet, picture gaps up to 268 ms and at least 98.6% chart overlap. The
operator received 6,463,268 payload bytes and sent 45,617,878 in 20,194 ms.
These counts exclude transport overhead. All 132 remote cameras were
visited in pages of four with group changes taking 427, 401 and 815 ms.

The affected listener reduced its page to one camera and then zero
before restoring four. The subsequent publisher test omitted 63 of 319
microphone packets and the camera paused after 3,905 ms. All 154 sound
paths and 22 screen deliveries advanced in the 1.8 second pause sample.
The camera sent no packets and the tone probes detected no quiet through
the impairment sample. Full recovery followed 35,638 ms after loss ended.
The last member then left voluntarily. This one-host run does not resolve
the intermittent twelve-client results across two hosts.

[Trial 47](evidence/rtp-room-removal-20261223.json) on 582a1993
repeated that setup with forced guest removal. All 132 remote camera
views were visited. After the operator omitted 63 of 319 microphone
packets, the camera paused at 3,908 ms and recovered 37,743 ms after
loss ended. The 154 sound paths and 22 presentation views advanced
during the pause with zero camera packets from the affected sender.

The node refused the queued guest renewal with HTTP 403. The guest
transport stayed connected with no new packets across 26 counters over
1,134 ms. All 336 old directions retired. The eleven remaining clients
verified new relay pairs and received 130 sound paths, 20 screen views
and 44 selected cameras. All 66 hidden camera views remained silent.
The longest measured quiet was 784 ms. All selected media returned
within 1,269 ms with at least 95.0% chart overlap. Both twelve-client
checks used generated media on one machine. Speech during the change
of membership remains an open issue.

### Preparing a replacement relay on 24 December

The optional trial switch `RTP_PREPARE_RELAY=1` starts a new empty
peer with a one-candidate pool once the replacement room decision is
verified. All previous media and transports have retired. This can
consume a relay allocation earlier. It cannot start capture or negotiate
the next offer. That requires the approved publishers' encrypted grants
for the same decision. A withdrawn or stale decision, expired login,
late claim or ten-second timeout closes the peer.

Use the paired node and packaged presenter paths above. Repeat with
`RTP_PREPARE_RELAY=0` for the control. For three clients use ten seconds
and set `RTP_PIN_PAGE=0`. Six, eight and twelve use twenty seconds.

```sh
export RTP_PAIRED_NODE=1 RTP_NODE_EVENTS=1 RTP_REMOVE_MEMBER=1 RTP_DELAY_APPROVAL=1
export RTP_SEPARATE_BROWSERS=1 RTP_GALLERY_LIMIT=4 RTP_PAGE_HOLD_MS=1000
export RTP_AUTOMATIC=0 RTP_IMPAIR_VIEWER=0 RTP_IMPAIR_PUBLISHER=0
export RTP_DUAL_TONE=1 RTP_PROBE_SOUND=1 RTP_PIN_PAGE=1
RTP_CLIENTS=6 RTP_SECONDS=20 RTP_PREPARE_RELAY=1 node test/rtp-stage.mjs
```

These [paired trials](evidence/rtp-room-removal-20261223.json) used a single
M4. Three clients ran for ten steady seconds and larger groups for
twenty. The middle columns measure the time from grants to all offers,
the longest quiet on a continuing listener and the time from guest
removal until every selected stream returned. Times are milliseconds.

| Attempt | Clients | Early preparation | Grants to offers | Longest quiet | Media returned | Guest after removal |
| --- | --- | --- | ---: | ---: | ---: | --- |
| 48 | 3 | Yes | 108 | 419 | 763 | Connected, counters flat |
| 49 | 3 | No | 149 | 451 | 775 | Connected, counters flat |
| 50 | 6 | No | 159 | 712 | 1,319 | Connected, counters flat |
| 51 | 6 | Yes | 92 | 627 | 1,175 | Connected, counters flat |
| 52 | 8 | Yes | 285 | 853 | 1,344 | Closed |
| 53 | 8 | No | 182 | 832 | 1,381 | Closed |
| 54 | 12 | No | — | — | — | Restart failed |
| 55 | 12 | Never reached | — | — | — | Stopped before media |
| 56 | 12 | No | — | — | — | Subscription ended |
| 57 | 12 | Yes | — | — | — | Subscription ended |
| 58 | 12 | No | — | — | — | Subscription ended |
| 59 | 12 | No | 188 | 792 | 1,292 | Counters flat, extra login |
| 60 | 12 | Yes | 66 | 792 | 1,285 | Counters flat, extra login |
| 61 | 12 | No | 180 | 797 | 1,346 | Connected, counters flat |
| 62 | 12 | Yes | 76 | 795 | 1,289 | Connected, counters flat |

Attempt 54 stopped during a capture advert when the replacement group
was no longer active. The cause remains unknown. All 132 remote camera
views had been visited. Subsequent trials report the category of
retirement and transform failures without including room identifiers.

Attempt 55 stopped during initial admission because a selected pair
had yet to show success. The precise state was not recorded. From
692e91d1 only a complete, unambiguous selection of two relay candidates
in the in-progress state can wait for another reading. Up to four more
samples follow after waits of 20, 40, 80 and 100 ms within the original
setup deadline. Each checks the owner and bindings again. A changed
selection, missing proof or failure closes the connection. Success is
still required before completion and checked again before capture.

### Signalling load during removal

In attempts 56, 57 and 58, all twelve publishers started and the
gallery visited all 132 remote camera views. The room subscription
ended during a replacement capture announcement. In 58 the adapter
saw the keeper's connection close after 100 events, 13 requests,
seven other messages and one automatic pong. That is 121 frames in
under a minute. The local room server allows 120 per connection per
minute. The busiest other participant sent 41. The measurement
counts frames forwarded by the adapter and cannot establish which
individual message the server processed last.

In 59 and 60 the fixture restored the ordinary room's reply jitter
so one presence announcement can answer several arrivals. Both
returned eleven clients to the call. The guest received HTTP 403
and its 26 counters stayed flat for 1,128 and 1,137 ms respectively.
Neither needed another route sample. The fixture recorded 36 logins
instead of the expected 35 by shutdown and 125 frames sent on the
first keeper connection including teardown. The old assertions had
already passed. Both results remain inconclusive for signalling.

From db00cbbe the keeper feeds a sealed invitation or decision for
its own device through its local authenticated reader. It checks
the current subscription, authority, room and join. Other devices
still require individual delivery, including a second device on the
same account. All signed requests and media grants still traverse
the node. This saves six messages in the compressed trial, which
includes a deliberate stale renewal and a new round on removal.
The harness now samples the keeper before departure, checks the
number of logins again after shutdown and rejects a keeper peak
above 120. No server limit changed.

Attempts 61 and 62 each used 111 frames on the first keeper connection
before departure and 119 including shutdown. Both recorded the expected
35 authenticated connections and no additional login. The original and
replacement pairs all succeeded on the first sample. The keeper removed
a guest while presenting. Each guest's 26 counters stayed flat for
1,134 and 1,131 ms respectively. All 336 old directions retired. The
eleven remaining clients verified 130 sound paths, 20 presentation
views and 44 selected cameras with at least 95% chart overlap. All
66 hidden camera paths were silent. The steady and paging intervals
recorded no quiet. One remaining frame in the keeper budget gives very
little margin for concurrent room activity.

The measurements use short single-host calls and generated media.
Early relay preparation did not consistently reduce the longest quiet.
The option remains off. A closed guest is observed for another
1.1 seconds after closure. Missing receiver counters never count
as zero. In completed trials all queued guest renewals were refused
with HTTP 403.

Even omitting the keeper's own envelopes, a 32-person setup needs
31 invitations and 31 decisions. Immediately replacing that audience
after a removal needs 30 of each. Those 122 messages alone would
exceed the same one-minute window, before room changes, ordinary
discussion or subscriptions. This ruled out using the same keeper
room socket for every invitation and decision.

### Private signalling with one immediate removal, 24 December

Run `RTP_CLIENTS=32 RTP_PAIRED_NODE=1 RTP_REMOVE_MEMBER=1 node test/rtp-control.mjs`
after the library build with the local paired executables in
`E2E_NODE_SPRY_BINARY` and `E2E_NODE_SHELTER_BINARY`. This starts an
isolated grant desk, TLS front, room relay and Spry. The signalling
checks make no TURN allocations and carry no media.

At 24 devices the original keeper connection closed while attempting
the replacement. The adapter recorded 130 frames towards a maximum
of 120 per minute. Moving the keeper's envelopes to its generation
writer exposed the second limit. One address could open only 60
connections per minute. With a new writer for every device the test
needed 71. A first run sharing the other members' existing room
connections lost three continuing sockets during grant delivery.
That run did not record the server reason.

From 1e32cb74, only the keeper needs a generation writer. The other
devices check the exact pending envelope and its current authority
at the socket write, including after authentication or retries.
Registration ends on completion, failure or cancellation. The keeper
writer allows two control envelopes and one media grant per other
live join. It closes on a changed roster, grant withdrawal or timeout.
A delayed final decision may follow early media grants. Only an
approved recipient can install them. A sender at size N can have
at most min(N−1, floor(96/N)) outstanding grant writes. At 32 that
leaves 32 of the node's 128 live queue positions outside the initial
burst. Acknowledgements can precede delivery. This bound cannot prevent
every slow receiver from falling behind.

All eight sizes passed on one M1 with a separate Chromium worker and
device identity for each participant. Repeats at 3, 24 and 32 also
passed. At 32 the last recipient held 31 encrypted grants and installed
none before approval. The keeper then revoked that device's node grant
and signed its removal. All continuing devices retired the first group
and installed fresh grants with a new epoch, digest and publication IDs.
There were 992 addressed grants followed by 930, 34 logins in total,
and no recorded refusals or interrupted-stream notices. The busiest
connection reached 106 and 110 frames through shutdown. Series 8
repeated the 32-device run after the login accounting changes. It
passed in 31.4 seconds with 108 frames at peak and no refusals. Existing
room limits and the server binaries were unchanged.

The first two 32-device runs took 30.2 and 31.1 seconds. Preparing test
identities and enrolling them serially consumed 17.7 seconds in each.
After the old group retired, replacement grants took 2.50 and 2.43
seconds. These are signalling measurements. Repeated churn, ordinary
room traffic, independent networks and 32 simultaneous media senders
remain unqualified. A separate local relay test covered voluntary
departure and return at 3 and 32 with three different approvals.
See the [paired signalling measurements](evidence/rtp-control-node-20261224.json).

### Sixteen-client media on the paired node, 24 December

The media checks ran on one M4 with separate Chromium processes
and a packaged Electron test presenter. To exercise the sixteen-client
stage with the paired binaries and packaged test shell above, run

```sh
RTP_CLIENTS=16 RTP_SECONDS=20 RTP_SEPARATE_BROWSERS=1 \
RTP_PAIRED_NODE=1 RTP_NODE_EVENTS=1 RTP_REMOVE_MEMBER=1 \
RTP_GALLERY_LIMIT=4 RTP_PIN_PAGE=1 RTP_PAGE_HOLD_MS=1000 \
RTP_PROBE_SOUND=1 RTP_DELAY_APPROVAL=1 RTP_DUAL_TONE=1 \
node test/rtp-stage.mjs
```

All clients published generated camera and microphone tracks, with
two presenters adding 720p screen video and presentation sound. The
forwarder remained outside room membership with only its TURN grant.
A queued guest renewal received HTTP 403. The listener timings below
are the longest silence per run during removal. The room logins
include the two keeper writers. The peak includes shutdown.

| Trial | Clients | Steady seconds | Room logins | Peak frames | Guest observation | Longest silence | All selected media back |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 63 | 6 → 5 | 10 | 8 | 64 | 1,136 ms | 536 ms | 1,096 ms |
| 64 | 12 → 11 | 20 | 14 | 78 | 1,135 ms | 869 ms | 1,420 ms |
| 66 | 16 → 15 | 20 | 18 | 87 | 1,135 ms | 1,128 ms | 1,754 ms |
| 67 | 16 → 15 | 20 | 18 | 87 | 1,137 ms | 1,365 ms | 1,848 ms |

Trial 65 is a failure. It reached the 270 sound paths and four pages
but recorded a refused room message. Its sender and cause are unknown.
From 66 the fixture counts refusals by sender role, message category
and a fixed list of relay responses. No room message was refused in
66 or 67.

Both completed sixteen-client trials visited all 240 remote cameras.
Generated audio showed no quiet during steady playback or gallery
changes. During removal all 576 old directions retired. All 34
guest counters stayed flat throughout each observation window while
the guest transport still reported connected. The 15 continuing
clients recovered 238 sound paths, 28 presentation views and 60
visible camera paths. None of the 150 hidden camera paths received
packets. Minimum chart overlap after recovery was 95.5% and 95.6%.
Human readability and speech quality need separate assessment.
One immediate removal already interrupts speech for over a second.

In a separate four-to-three trial on the M1 the Android emulator
retained its own room login through replacement. Trial 71 failed
because the test expected the keeper's replacement login only after
the new challenge. Trial 72 checks before the challenge and after the
signed response. It passed with six total logins. The emulator verified
the successor relay at 3,268 ms. The two presenters saw up to 1,400 ms
of quiet. Under generated microphone loss Android paused its camera
at 3,611 ms and reached normal mode at 38,935 ms. This was a disposable
API 35 emulator with generated inputs. Physical GrapheneOS capacity
remains unmeasured for this workload.

### Transport workers and the relay budget, 24 December

At 24 clients a single Werift event loop failed twice before steady
playback. In trials 68 and 69 all 142 selected pictures appeared,
including the 46 remote presentations, but the last samples detected
only 53 and 143 of 598 remote sound markers. In 69 the paired Spry
counters advanced by 151,624,846 UDP bytes in 18,120 ms. No additional
relay drops appeared in that interval. That works out to 8.37 MB/s
against a 12 MB/s cap. The stall by itself cannot establish whether
a real phone, VPN or deployed relay has the same problem.

The optional `RTP_TRANSPORT_WORKERS=4` trial splits WebRTC connections
evenly across four Node worker threads in the same local operator.
The keeper still approves the generation. One coordinator verifies
the offer layout and the answer, signs the answer and applies each
subscription. Workers check both selected candidates and ICE consent
before the coordinator activates any port. A worker sends the
coordinator a copy of the encrypted payload and a small set of RTP
fields. The coordinator groups approved recipients by worker. Each
worker builds a fresh header per recipient. The threads share a
process and trust boundary. There is no cross-host offload in this test.

Trial 70 passed at six clients. Trial 71 reached all 270 sound paths
and four group gallery pages at sixteen clients, then a visible video
stalled during an individual page change. One worker skipped one
packet. It is unknown whether that caused the stall. A page change
could invalidate a packet for a camera that stayed visible. From 72
the worker checks a separate version for each viewer and camera and
invalidates only the cameras left off the page. A revoked generation
stops all its workers and clears each sender's retransmission cache.
A new group gets new workers. The test fails on backlogs exceeding
150 ms or 512 packets in either worker queue. The steady interval
also compares the sum of the approved copies with the worker writes.
A write is a call into WebRTC. Separate receiver checks measure
playback, video progress, chart overlap and quiet.

Trial 72 passed at sixteen clients with four workers. In the steady
interval they wrote 306,410 packets and skipped none. The longest
observed worker transit was 33 ms. All 240 camera views advanced.
The maximum quiet during removal was 1,077 ms and all selected media
returned by 1,740 ms. The counters cover one relay at both ends of
each WebRTC link and are unsuitable for estimating external traffic
without accounting for that topology.

At 24 clients the local fixture reserves 96 relay ports, enough for
two ends and two generations. Trials 73 and 74 used four workers
and a 12 MB/s aggregate allowance. Both stopped during the initial
burst. Raising just the local allowance to 24 MB/s in 75 still hit
the worker transit guard at 156 ms. In these three cases the operator
exited and the cleanup check failed. The fixture now records that
secondary error separately so it cannot obscure the first failure.

In 76 the harness delayed starting the next publisher by 43 ms.
One client could not prove a successful relay pair when opening its
sources. That report did not distinguish an ongoing check from other
states. Capture stayed off. From 8e714530 source opening shares the
same strict relay test used during setup. It retries only a complete
in-progress selection. The two relay candidates, pair identifier,
peer, transceivers, sender transforms, directions and authority must
stay valid. Four bounded waits still require actual success. The
capture check has a one-second deadline including a stalled stats
request. Both generations include the publisher spacing in their
startup times.

Trial 77 reached 598 incoming sound markers, 96 cameras and 46
presentations with no measured steady quiet. It stopped on the
fourth change of gallery page. One of the four workers measured a
151 ms transit and a 471 ms event loop delay. Operator exit again
caused a cleanup error. A subsequent process check found no test
operator, packaged shell or other process using the trial directory.

### Twenty-four publishers sharing one private node

Use the sixteen-client command above with `RTP_CLIENTS=24` and add
`RTP_TRANSPORT_WORKERS=6 RTP_RELAY_BYTES_PER_SECOND=24000000 RTP_PUBLISH_SPACING_MS=43`.
Each endpoint still has one upload per publication. The delayed
publisher start, four-camera pages, generated input and loopback
transport are part of the workload. The bandwidth allowance changes
only the test relay. Do not infer a deployment size from these results.

| Trial | Steady quiet | Paging quiet | Slowest group page | Microphone restart | Quiet on removal | Media recovered |
| --- | --- | --- | --- | --- | --- | --- |
| 78 | 67 ms | 69 ms | 1,242 ms | 399 ms | 2,755 ms | 3,644 ms |
| 81 | 8 ms | 0 ms | 1,096 ms | 418 ms | 2,515 ms | 3,854 ms |

Both completed 20 steady seconds with 52 publications. The 598 remote
audio paths include 552 microphones and 46 screen sound paths. Both
720p shares stayed visible to all 23 other viewers. The gallery visited
552 remote camera views. The operator recorded 6.58 and 6.57 MB/s of
outgoing payload and Spry recorded 16.03 and 16.09 MB/s across both
ends of the links. The relay drop count stayed flat during both steady
windows. Values here are decimal bytes per second.

A removed guest could not renew its login (HTTP 403). All 50 observed
counters stayed flat for 1,149 and 1,160 ms while the old transport
still reported connected. All 1,248 old directions retired. The
23 remaining devices recovered 550 sound paths, 44 presentations
and 92 visible camera paths, with 414 hidden camera paths idle.
The worst chart overlap after recovery was 96.4% and 97.4%. The
interruption on removal is long enough to lose several words.

Trials 79 and 80 failed between the two completed runs. Trial 79
reached every page but took 504 ms to restart the microphone against
a 500 ms target. In 80 media recovered and one login was refused with
an access removed response. The observer associated a device only
after a successful login. Its identity cannot be established for 80.
From 87ca6f9b a separate counter requires a verified signed login from
a previously admitted device already revoked at request time and the
matching refusal. All other refusals fail the check. A successful
login for that withdrawn device also fails. Trial 81 saw no refusals.
The slowest microphone listener in 81 accepted a signed frame 34 ms
after its local command and detected the new marker at 410 ms. Its mean
jitter buffer delay during recovery was 303 ms. This does not explain
the earlier 504 ms observation conclusively.

A separate three-client regression on the M1 used the original
single-loop operator with the shared relay proof. It passed with no
steady or paging quiet. Neither these tests nor the signalling runs
establish independent host capacity, human intelligibility, physical
Android performance or support in ordinary rooms.

### The 32-device grant boundary

Trial 82 requested a paired login for 32 browser devices and a
TURN-only infrastructure identity in one signed room. One client
reported the node unreachable while fetching a login. The browser
fixture hid the HTTP status. Spry recorded no media. The paired node
room connection had already delivered 93 invitation, decision and grant messages
from the keeper writer without reporting a refusal.

Run `node test/rtp-grant-capacity.mjs` with the same two local
executables to isolate the limit. This test needs no WebRTC or
physical devices. On the tested Spry binary, a separate registered
operator key and 31 member keys obtained credentials. The next
admitted member received HTTP 429. The keeper withdrew a previous
registration and its key then received HTTP 403. The waiting member
could then obtain a login. Spry's per-grant limit counts recently
active devices, including the operator. A second device for the same
person can also occupy a place.

The second check explicitly enrolled two expiring records on that
same private node. The second room had just the infrastructure key,
with TURN scope only. Both records had the same keeper, service key,
approved relay URLs and end time. The keys could not obtain each
other's logins. The operator and all 32 members obtained their own.
Revoking the operator blocked its renewal while the 32nd member
could still renew. The test changes no service limit and never
creates an extra room in response to a refusal.

This separate room is an experiment. It consumes an extra room
registration and has a distinct lifetime if the first room closes
early. It is unsuitable as an automatic fallback. A deployable
operator grant needs explicit owner authorisation, binding to the
meeting, withdrawal on close and recovery after a failed withdrawal.
An operator still needs approval of the current media generation.
TURN authorisation alone grants no ability to join it.

### Attempts with 32 publishers and a separate operator grant

Use the sixteen-client media command with `RTP_CLIENTS=32` and add
`RTP_OPERATOR_ROOM=1 RTP_TRANSPORT_WORKERS=8 RTP_RELAY_BYTES_PER_SECOND=36000000 RTP_PUBLISH_SPACING_MS=83`.
The fixture allocates 128 relay ports. It requires the separate
operator room to be explicitly requested. Use the packaged fixture
binary for the first presenter via `RTP_ELECTRON_BINARY`.

| Trial | Publisher spacing | Last observation |
| --- | --- | --- |
| 83 | 43 ms | 64 allocations present. A publisher could not confirm its route at capture. |
| 84 | 23 ms | Worker transit reached 168 ms before the first gallery selection. |
| 85 | 83 ms | 25 publishers started. The next selected pair remained in progress after five checks. |
| 86 | 83 ms | All publishers started. Worker transit reached 163 ms before a complete media sample. |

From 60bcc833, the capture check can spend up to 840 ms waiting
between observations of the same selected relay pair, within the
existing one-second deadline. Capture still requires a successful
observation. A changed pair fails. The operator stopped on each
breach of the 150 ms queue limit. No run qualified 32 publishers.

### Microphone packet duration and guest observation

For the six-client comparison set `RTP_CLIENTS=6 RTP_SECONDS=10` in
the sixteen-client media command and add `RTP_TRANSPORT_WORKERS=4`.
Use one room and no publisher spacing. The node allowance is 12 MB/s.
The optional `RTP_MIC_PACKET_MS=40` requests 40 ms packets for the
sending microphone in the signed answer. Presentation audio keeps
its usual settings. Actual packet rates come from the sending browsers.

All six microphone senders measured 25 packets per second in trials
87 and 88. All 24 visible cameras and ten screen views missed the
500 ms presentation deadline in both runs. The largest gaps between
video callbacks were 5,532 and 5,541 ms for cameras and 702 and 701 ms
for screens. Frame counters advanced over each ten-second interval.
The cause is unresolved. Do not promote the 40 ms setting.

Trial 89 returned to the default 20 ms. The longest picture gap was
268 ms. One withdrawn device tried to reconnect and its signed login
was refused. A final check expected zero new packets and found no
packet count. This failed run lacks a full exclusion receipt.

From 1164e779 every forced paired signalling run with media checks
the renewal refusal and requires an explicit exclusion result. Either
each guest receiver counter stays flat or the connection stays closed
for at least 1,100 ms. If closure occurs during sampling the clock
starts again. A closed connection loses its counters. The test never
substitutes a zero in this case. Missing counters on an open connection,
reopening or one new packet fail the test. Run
`node --test test/rtp-stage.exclusion.test.mjs` for those cases.

Trial 90 measured 50 microphone packets per second per sender. The
longest picture gap was 268 ms. All 30 remote camera views were
visited with no measured quiet during steady playback or paging.
The withdrawn guest received HTTP 403 and all 14 counters stayed
flat across 1,135 ms. The longest interruption on removal was 611 ms.
The five remaining clients recovered all selected media in 1,116 ms.
A separate three-client single-loop check on the M1 measured 8 ms
of steady quiet, no paging quiet, a refused guest renewal, unchanged
guest counters and recovery in 932 ms. Both used generated media.
See the [paired trial records](evidence/rtp-control-node-20261224.json)
for failures as well as completed runs.

### One timed room with 32 guest and member places

The [forwarder reservation](kithmoot-node-operations.md#reserving-turn-for-a-forwarding-trial)
lets the signed owner enrol one timed room with two separate TURN grants.
In the three-way admission test the shared grant ran out after 31
participants. Both the separate-room control and the new reservation
admitted 32 participant devices plus the forwarder. Only the latter
binds both registrations to the same room close. A request for the
other grant failed in each direction. After withdrawal the forwarder
could no longer renew and the last member could. The additional grant
still consumes relay capacity. These trials use a single device per
participant.

The Chromium test in `test/node-guest-calls.spec.ts` used two rooms
on one node with the same guest and independent forwarder keys.
Removal stopped only the first guest connection. That room could
admit a guest again. Closing the first room stopped both its guest
and forwarder paths while the second room continued until expiry.
A second check keeps the ongoing room active during removal, early
closure and expiry of separate meetings. The [guest checks](kithmoot-node-operations.md#room-guests-on-one-private-call-relay)
use data markers and synthetic two-way audio and video over private
TURN. They run independently of the encrypted forwarding trial.

For media, take the sixteen-client command and add
`RTP_FORWARDER_GRANT=1 RTP_TRANSPORT_WORKERS=4 RTP_PREPARE_RELAY=0`
with the packaged test shell via `RTP_ELECTRON_BINARY`. Leave
`RTP_OPERATOR_ROOM` unset. Use ten steady seconds at six clients
and twenty at larger sizes. Up to sixteen clients use a 12 MB/s
relay allowance and simultaneous publisher starts. At 24 use six
workers, 24 MB/s and 43 ms spacing as above.

From 018f1b96 the operator groups up to sixteen pending packets
for a worker in the same event loop turn. It checks the same queue,
age, subscription and lease limits. The maximum transit includes
both directions between the transport threads and the router.
In the six-client comparison, CPU time in the operator process
was 4,192 ms before and 4,236 ms after. These short trials establish
no CPU saving.

| Trial | Devices | Sound paths | Remote cameras visited | Slowest group page | Longest removal silence | All selected media back |
| --- | --- | --- | --- | --- | --- | --- |
| 91 | 6 | 40 | 30 | 619 ms | 643 ms | 1,157 ms |
| 92 | 6 | 40 | 30 | 395 ms | 653 ms | 1,253 ms |
| 93 | 8 | 70 | 56 | 621 ms | 715 ms | 1,201 ms |
| 94 | 12 | 154 | 132 | 825 ms | 909 ms | 1,390 ms |
| 95 | 16 | 270 | 240 | 776 ms | 1,184 ms | 1,729 ms |
| 99 | 24 | 598 | 552 | 966 ms | 2,723 ms | 3,502 ms |

Trials 91–95 had no measured steady or paging silence. In 99, using
eight workers in place of six, steady silence reached 8 ms and paging
silence was zero. Minimum chart overlap in these initial intervals
was 98.2%. A withdrawn guest's renewal returned HTTP 403 in each
completed trial and the guest's incoming counters stayed flat.
The replacement group used fresh grants. Removal still interrupted
speech for much longer than any of the steady gaps.

At 24 clients the six-worker trials 96–98 failed after the initial
20 seconds and group page changes. Trial 96 failed a combined route
and frame check after monitor resumption. Trial 97 identified seven
browsers without proof of a successful relay pair at monitor
withdrawal. There were no frame rejections. Trial 98 missed 22
frequency checks on four microphones during an individual page change.
Those streams recorded concealed samples despite zero measured quiet
and no increase in packet loss. This does not establish what a human
listener would have heard.

In 99 a separate diagnostic recorded 40 pending observations. Each
had connected ICE, the same selected pair as the preceding sample,
two relay candidates and an in-progress check. These observations
cannot establish the cause in trials 96 and 97. Only successful
relay pairs count at the required checkpoints.

At 32 clients the settings change to `RTP_TRANSPORT_WORKERS=8`,
`RTP_RELAY_BYTES_PER_SECOND=36000000` and `RTP_PUBLISH_SPACING_MS=83`.
Trial 100 reached all 64 allocations. Worker 1 stopped before the
steady interval. Its oldest packet spent 158 ms between router and
worker, with 60 packets pending. Its largest observed event loop
delay was 392 ms. The relay drop counter rose by 65 between setup
and shutdown. These figures do not identify a single cause.

From 94d306ba transport worker trials poll frame counts, rendered
pictures and sound markers during startup before obtaining all
WebRTC reports. Starting the steady interval still requires a full
simultaneous sample passing the same checks. Trial 101 at six
clients completed with zero measured steady and paging silence.
Trial 102 connected 32 clients and stopped when a browser reported
its transform worker unavailable. The six periodic observations
found 346 to 699 of the 1,054 possible tones. The cause of the
browser failure is unknown. No worker exceeded the 150 ms transit
limit in the final report.

From 2e1ae053 the controller also measures actual browser output
twice during the initial hold. At 24 devices in trial 103 the
535 ms and 1,044 ms samples both detected all 598 tones and all
46 remote presentations before any camera packets were forwarded.
All 552 remote camera views subsequently rendered. The slowest
group page took 946 ms. Steady silence was zero and paging silence
reached 64 ms. The queued renewal returned HTTP 403. Guest counters
stayed flat for 1,147 ms. Removal interrupted audio for up to
2,733 ms and selected media returned in 3,624 ms.

In trial 104 all 32 clients connected. At 560 and 1,059 ms, before
the first camera selection, all 62 presentation views had displayed
pictures. Only 719 and 688 of 1,054 expected remote tones matched.
No listener detected the full set in either sample. The forwarder
had made copies on all sound paths. A missed frequency check need
not mean silence. These counts alone cannot distinguish packet loss,
delayed playback, concealment and distortion. After camera selection
worker 6 exceeded the 150 ms deadline with 225 packets pending. The
maximum time to the worker rounded up to 151 ms. The relay drop
counter rose by 211 between connection and shutdown. No steady
32-client interval passed.

[Measurements for trials 91–104](evidence/rtp-forwarder-grant-20261224.json)
include failures. All browsers, the packaged test presenter, the node
and the forwarder shared one Mac. This does not measure isolated
relay capacity, independent human speech, ordinary product rooms
or physical Android devices. A separate load source and separate
measurements of audio at each stage are needed to explain the
difference between 24 and 32.

### Two hosts on one private relay, 24 December

[Trials 105–112](evidence/rtp-paired-two-hosts-20261224.json)
used separate browser processes on two Macs. The M4 hosted the paired
Spry service, room signalling, an encrypted forwarder with a separate
TURN-only grant, a packaged Electron fixture and Chromium clients.
The M1 supplied additional Chromium clients. All sources were generated.
Every run checked that standalone STUN was declined. There was no
public discovery, public relay, direct peer path or second forwarding
site. The site byte comparison is a model, not observed savings.

The M1 clients used an explicit TURN/TCP route. The web call lease
can narrow the signed room list with `requiredTurnUrl`. It checks the
whole login before narrowing again on renewal. A missing required route
ends the lease. The run checks the actual selected relay pairs, client
transport protocols and aggregate signed relay counters. The M4 clients
used TURN/UDP. A client transport of TCP describes the leg to TURN.
The media sent between relay allocations still uses UDP.

Repeat the paired forwarder grant setup with `RTP_SPLIT_CLIENT` set
privately for the launcher. Supply a JSON object with integer fields
`turn` (34893), `signal`, `web`, a `browsers` array of Playwright
Chromium loopback WebSocket endpoints and one distinct `turnPorts`
entry per endpoint. Keep all listeners and forwarding sockets on IPv4
loopback. Forward the web and signalling ports from the remote clients
to the controller host, each client TURN port to the controller host's
TURN listener and each browser control port in the opposite direction.
Use a separate authenticated tunnel for each TURN port. Through 109,
control sockets shared the signalling tunnel. From 110 each control
socket used its own tunnel. Destroy all test profiles and tunnels at
the end. Never log or publish the control endpoints.

Use `RTP_CLIENTS` as below, `RTP_PAIRED_NODE=1`, `RTP_NODE_EVENTS=1`,
`RTP_FORWARDER_GRANT=1`, `RTP_REMOVE_MEMBER=1`, `RTP_SEPARATE_BROWSERS=1`,
`RTP_PAGE_HOLD_MS=1000`, `RTP_GALLERY_LIMIT=4`, `RTP_PREPARE_RELAY=0`,
`RTP_DELAY_APPROVAL=1`, `RTP_PROBE_SOUND=1`, `RTP_DUAL_TONE=1`
and the packaged Electron fixture. Pin a camera except at three.
Use 0, 4 and 8 transport workers for 3, 6–16 and 24 clients respectively.
Set the aggregate byte budget to 12000000 per second through 16,
then 24000000 with publication starts spaced by 43 ms at 24.
Steady intervals were 10 seconds at three and six and 20 seconds above.
Each client published one camera and microphone. The two presenters
also sent independent 720p charts with moving pointers and sound.

| Trial | Clients | On M1 | Audio paths | Remote camera views | Longest quiet on removal | Media returned |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 105 | 3 | 1 | 10 | 6 | 483 ms | 827 ms |
| 106 | 6 | 2 | 40 | 30 | 1,064 ms | 1,633 ms |
| 108 | 12 | 3 | 154 | 132 | 1,821 ms | 2,277 ms |
| 110 | 16 | 4 | 270 | 240 | 2,859 ms | 3,483 ms |

These four completed runs recorded zero quiet in steady playback and
during paging. Stopped shares sent no packets during the withdrawal checks. The removed
M1 client's queued renewal returned HTTP 403 and its connection closed.
The remaining clients used a new signed generation. The interruptions
during removal still need work.

Trial 107 stopped at a share withdrawal with an in-progress consent
check on each M1 browser. From 7b115eb5 the trial can observe the same
selected pair again for up to 300 ms while connected and authorised.
It still requires success on two relay candidates and an increased
response count after a pending check. Trial 108 passed without using
that retry. Trial 109 missed the first share's 500 ms audio restart
limit. The slowest listener detected both tones 346 ms after receiving
the command and its reply reached the controller at 508 ms. In 110
the two presentation audio restarts took 432 and 476 ms. One repeat
cannot establish that changing the control tunnels resolved the delay.

At 24, trial 111 had six M1 browsers. All 598 sound paths passed
the steady check and all gallery pages displayed. During an individual
page change two microphones missed the tone check at one M1 listener.
It reported concealed samples and 192–193 ms gaps without a rise
in loss or rejected frames on those streams. The longest measured
quiet across all streams was 352 ms. Trial 112 used three M1 browsers.
All 598 tones matched before camera selection and the steady check
passed with 120 ms longest quiet. After three group page changes the
combined sound or presentation check failed. That result cannot
identify which track failed. Neither run reached removal.

These are short local transport trials. They do not qualify ordinary
app rooms, independent users, wide area links, physical phones or
32-client media.

### Gallery checks and control connection failures, 24 December

[Follow-up measurements](evidence/rtp-gallery-observations-20261224.json)
use the settings above. From 8c133b2f the group page check records
the missing sound paths, lost packets, concealed samples and the
location of the largest gaps separately from rejected frames and
stalled presentations. From d1612fc2 the controller waits for three
displayed pictures using counts from the affected viewers. It asks
only for the cameras still waiting for pictures to refresh. It still
requires everyone to pass the subsequent media checks. The 2 second
page, 150 ms quiet and 500 ms audio restart limits are unchanged.

Trials 113–115 stopped before any call while connecting a second host.
The controller timed out connecting to Playwright. From a4b3c3d2
the error excludes the temporary control endpoint. Two isolated sets
of three control connections succeeded. Round trips to evaluate a
short operation ranged from 32 to 417 ms. These are controller
measurements, not WebRTC round trips. From 97820b8d connections
start together before local browser launch. Trial 116 reached the
remote browser, which reported a worker timeout at device setup.
Spry recorded zero allocations. None of 113–116 measures media.

The same M4 then ran the complete test without remote controllers or
TURN/TCP clients. Zero measured quiet during steady playback and
paging is specific to these short intervals. The gallery optimisation
does not remove the gap when a new signed group replaces the old one.

| Trial | Clients | Slowest group page | Quiet during removal | All continuing microphones | Selected media restored |
| --- | ---: | ---: | ---: | ---: | ---: |
| 117 | 6 | 561 ms | 648 ms | 736 ms | 1,145 ms |
| 118 | 16 | 618 ms | 1,328 ms | 1,479 ms | 1,868 ms |
| 119 | 24 | 812 ms | 2,701 ms | 2,984 ms | 3,616 ms |

Trial 119 displayed 552 remote camera views across the pages. The
first page had 598 sound and 142 picture paths including 46 remote
screen views. The new grants were available at 1,094 ms after removal.
Replacement transports were connected at 1,863 ms. All continuing
microphone markers were present 1,121 ms later. The removed guest
had no new packets for 1,155 ms and renewal returned HTTP 403.

Trial 120 used the 32-client settings from trial 104. All 64 TURN
allocations were active. At 566 and 1,069 ms the 62 screen views
were displaying pictures and respectively 685 and 751 of 1,054
sound paths matched. No single listener matched its full set on
either observation. Worker 7 later exceeded the 150 ms deadline.
The maximum observed transit was 151 ms with 311 outgoing packets
pending. The relay drop counter rose from 64 to 96. The first steady
interval did not start. A missing tone can reflect delay, concealment
or distortion. These counters do not isolate a cause. All 32 clients
and the test services shared the same host.

For the following two-host attempts each Mac served the same local
fixture assets on its own loopback web port. The M1 ran
`trialServer()` from the matching checkout. Only the browser controls,
private node signalling and TURN/TCP clients used the tunnels.
Media deadlines and the 12 second transform worker timeout still apply.

In trial 121 all six TURN allocations connected, but the three-client
call timed out waiting for simultaneous signed audio and pictures.
The last observation matched all ten remote sound markers and four
remote screens. Only two of six camera views displayed. Neither
direction involving the M1 showed a camera picture. Both relay
candidates were present there with a pending consent check. The
relay drop counter stayed at four and the browsers reported no
rejected frames. The controller connection also reported loss of
the host. These observations do not establish which event caused
the timeout or whether all tones played continuously. The local
control successes and this interrupted run cannot qualify a real
wide area call.

### Audio before camera subscriptions, 24 December

[Trials 122–139](evidence/rtp-audio-window-20261224.json) used one Mac,
separate Chromium processes, a packaged Electron fixture, two generated
720p screen shares with sound and the paired private node. The node
refused standalone STUN. The forwarder received its own signed TURN-only
grant for the same room. All media still required both relay candidates
and the signed frame transforms.

Use the trial 117–120 settings with `RTP_AUDIO_WINDOW_MS=3000`.
Keep `RTP_PAGE_HOLD_MS=1000`. Choose `RTP_MIC_PACKET_MS=20`, `40`
or `60`. Only the sending microphone changes. The last two values are
experiments. The default remains 20 ms. Trial 125 used the earlier
debug relay. Trials 126 and 128 onwards used a local optimised build.
Trial 127 used a fresh debug build. See the binary digests, revisions
and test archive digests in the measurements.

During the additional interval, cameras are publishing, but no viewer
has selected one yet. The check compares sender transforms, WebRTC
packets, forwarder decisions, receiver transforms, jitter buffer output
and a Web Audio probe on every remote sound path. The frequency check
is a snapshot at the end. The quiet interval comes from a continuous
probe. From feacf9db the report also records worker writes and Spry
counters. A write submits a packet to WebRTC. Spry counts both relay
legs and control traffic. Their sampling intervals overlap but differ.
Subtracting the two counts would give a misleading loss figure.

At 32 clients there are 992 microphone and 62 presentation audio paths.
Trial 128 had 175,243 forwarding decisions and as many worker writes
across all media. Median sound rates were 51.9 packets per second at
the forwarder and 29.6 at the listener. No rejected frames or increase
in Spry's drop count was observed. Median concealed audio was 48.5%.
1,048 paths had over 150 ms of quiet. Neither the debug nor the
optimised relay completed a 32-client run at 20 ms. Trial 127 lacked
an unambiguous browser reading and has no complete interval.

Trial 129 delivered every tone at 40 ms but failed to show the camera
gallery. The signed answer requested 40 ms through a media attribute.
The sender looked only at codec parameters and could interpret a healthy
25 packets per second as half speed. A regression test reproduced the
camera pause. From b66155ce the sender also checks the applied answer
for the approved microphone. The screen sound and other device sections
cannot set its rate. A transport restart cannot change the duration.
Slow or lossy audio still reduces video.

| Mic interval | Complete runs at 6, 16, 24 clients | Longest quiet at 24 during removal | Results at 32 |
| --- | --- | ---: | --- |
| 20 ms | 122, 123, 124 | 2,712 ms | 125–128 stopped before camera selection |
| 40 ms | 130, 131, 132 | 2,923 ms | 133 measured 187 ms quiet. 134 passed the first page and two changes, then a worker queued a packet for 162 ms. |
| 60 ms | 135, 136, 137 | 2,661 ms | 138 measured 157 ms quiet. 139 stopped at a worker queue age of 167 ms. |

The four corrected 32-client attempts passed all 1,054 paths before
camera selection. Trial 134 reached 190 remote pictures, including
62 presentation views. The 20-second check recorded 104 ms longest
quiet, a 467 ms picture gap and at least 98.6% chart overlap. The
subsequent queue failure invalidates the full run. In trials 133 and
138, six and five sound paths respectively exceeded 150 ms of quiet.
Their longest interruptions ended in a narrow range about seven to
eight seconds into steady playback, before the ten-second renewal.
The aggregate data cannot isolate the bottleneck on a shared host.

None of the nine 32-client attempts completed. All nine smaller runs
finished the gallery, two presentation replacements, removal and
recovery. The 24-client runs each visited 552 remote camera views.
The long interruption during removal remains a separate problem.
Longer packets also increase the time needed to collect samples.
Independent machines, real speech, physical GrapheneOS and ordinary
room integration remain outstanding. These results do not change the
shipping call path or recommend a new default packet duration.

### First room updates and speech after removal, 24 December

[Measured intervals and configuration](evidence/rtp-presence-timing-20261224.json)
cover local clients on the same M4, one packaged Electron fixture and
separate Chromium processes. All 32-client runs used eight forwarding
workers, a private Spry node with a 36 MB/s allowance, a 1,000 ms hold
and a 3,000 ms sound observation before requesting cameras. Both 720p
presentations included sound. Each listener selected four remote cameras
per page. Microphone packets spanned 60 ms unless indicated otherwise.

Trial 140 kept the default room heartbeat. The first 32 signed presence
updates arrived in 379 ms. During the first page, sound stayed within
the limit with 104 ms longest quiet. The trial stopped later when the
monitor took 663 ms to resume against a 500 ms limit. Several earlier
stalls were near the first update but those runs had no update trace.
These observations cannot establish that room updates caused a stall.

With `RTP_PRESENCE_SPREAD_MS=8000`, the first update after join or
resume moves earlier by up to eight seconds. Subsequent updates retain
the 20-second interval. The initial announcement, authentication,
expiry, revocation and lapse rules are unchanged. The default advance
is zero. In 141 and 142 the controller assigned evenly spaced advances.
The busiest half second in the first ten seconds of steady playback had
three updates in each run. Later changes to media and membership can
still cause simultaneous updates.

Both completed all 992 remote camera views across the gallery, 992
microphone and 62 presentation sound paths, 62 remote presentation
views, both replacements and removal. The worst steady or paging quiet
was 8 ms. The maximum group page times were 807 and 772 ms. Both
removed guests received HTTP 403 on the queued renewal. Both guest
connections closed. Their final packet counts are unknown after close.
All 31 remaining clients connected through newly approved relay pairs.
The new audience received 990 sound paths, 60 presentations and 124
selected cameras. All 806 hidden camera paths stayed empty.

Trial 147 did not reach the planned microphone change. Monitor resumption
took 684 ms despite zero measured quiet during the steady check. In both
140 and 147 the timed poll collected browser statistics across all
transceivers on all clients. This includes work unrelated to tone
detection. From dc9b51ce the controller polls playback counters and the
same tones on every device, including the monitor owner's outgoing
microphone at every other listener. The 500 ms limit includes control
delivery and replies. The controller then checks the tones a second
time alongside the full WebRTC statistics, selected relay pairs and
rejected frame counts. `confirmedMs` includes that second observation.
Earlier failures remain failures.

With `RTP_MIC_FIRST=1`, the controller waits for every replacement
transport to be authorised, connected and selected. All surviving
microphones start together. Every listener must hear every other
microphone while all cameras and presentations have zero frames.
Only then are picture publishers restarted, retaining the original
per-publisher spacing of 83 ms at 32 and 43 ms at 24. Gallery selection,
both presentation sound sources, guest exclusion and hidden camera
checks still apply. During the transition one continuing microphone
is measured per listener in a ring. The all-microphone and full-media
times below start at withdrawal and include reauthorisation. The
earlier trial did not poll every microphone during the publisher ramp.

With `RTP_LOCAL_PRESENCE=1` each worker samples an independent first
advance from zero through the configured spread. No shared clock,
membership index or contact identifier is needed. The two timing
options and longer Opus intervals remain trial settings.

| Trial | Devices | First update | Speech first | Quiet during removal | All microphones heard | Selected media back |
| --- | ---: | --- | --- | ---: | ---: | ---: |
| 141 | 32 | Even | No | 5,389 ms | 6,489 ms | 6,738 ms |
| 142 | 32 | Even | No | 5,152 ms | 6,082 ms | 6,729 ms |
| 143 | 6 | Even | No | 693 ms | 777 ms | 1,144 ms |
| 144 | 16 | Even | No | 1,165 ms | 1,306 ms | 1,731 ms |
| 145 | 24 | Even | No | 2,864 ms | 3,104 ms | 3,453 ms |
| 146 | 6 | Even | Yes | 677 ms | 757 ms | 1,308 ms |
| 148 | 32 | Even | Yes | 3,125 ms | 3,550 ms | 7,399 ms |
| 149 | 32 | Local | Yes | 3,221 ms | 3,916 ms | 7,183 ms |
| 150 | 32 | Local | Yes | 2,880 ms | 3,323 ms | 6,579 ms |
| 151 | 24 | Local | Yes | 1,923 ms | 2,219 ms | 3,526 ms |
| 152 | 16 | Local | Yes | 1,181 ms | 1,305 ms | 1,910 ms |
| 153 | 6 | Local | Yes | 704 ms | 792 ms | 1,344 ms |

In 149 and 150 the busiest half second had five roster messages in
the first ten seconds. All 1,054 audio paths passed. Both runs
completed the 992 camera views and both presentation replacements.
Worst steady quiet was 8 and 0 ms respectively, with zero during
paging. The monitor was audible at 196 and 206 ms and the full second
checks finished at 483 and 502 ms. Both removed guest connections
closed. The initial group sent about 60 Mbit/s of encrypted payload
out of the forwarder during steady playback. The figure excludes
transport overhead and the two legs of TURN. All forwarding was
local, with no second site or RelaySwarm link.

Five of the seven 32-client runs in this series completed. Even with
the earlier microphone start, losing three seconds of speech after a
removal can interrupt a conversation. The tests still rebuild every
connection. This is short, generated playback on one host, with a
controller and a local private node. It does not establish performance
for separate machines, VPNs, phones, long calls or normal app rooms.

### Stopping a withdrawn audience before the clients reply

[Trials 154–161](evidence/rtp-recovery-timing-20261224.json) used
the independent presence timing and microphone-first recovery above
on one M4. Keep the same worker counts, 60 ms microphone packets,
publisher spacing and relay allowances. Set `RTP_PREPARE_RELAY=1`
and `RTP_CONCURRENT_LOGINS=1`. For the second run at each size
also set `RTP_EARLY_WITHDRAWAL=1`.

At a change of membership, the replacement forwarder can request
its own TURN logins while the members exchange new grants. Both
operations follow the verified keeper decision. Each browser checks
the approved sender set locally before adding media directions.
Completing both operations is required before connecting. No old
grant, media key or transport carries over.

With early withdrawal the controller first checks that the node
has revoked the guest's grant. It then orders the old forwarder to
stop alongside delivery of the signed room change. The command uses
the private controller connection. The digest identifies which
approval to stop. It grants no authority on its own. The operator
closes the routing gates and cancels queued transport work before
waiting for worker shutdown. The controller still requires all
survivors to retire the old call before starting the replacement.
Replaying the old command after the replacement connected had no
effect. Each removed guest's pending renewal returned 403.

| Clients | Trial | Node confirmed (ms) | Forwarder cleared (ms) | Old group retired (ms) | Longest microphone gap (ms) | All microphones confirmed (ms) | All media confirmed (ms) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 6 | 154 | — | — | 65 | 656 | 738 | 1291 |
| 6 | 158 | 29 | 35 | 62 | 656 | 740 | 1217 |
| 16 | 157 | — | — | 163 | 1045 | 1153 | 1680 |
| 16 | 161 | 29 | 42 | 139 | 1179 | 1330 | 1917 |
| 24 | 156 | — | — | 286 | 1691 | 1916 | 3253 |
| 24 | 160 | 76 | 97 | 294 | 1693 | 1931 | 3252 |
| 32 | 155 | — | — | 511 | 2784 | 3295 | 6688 |
| 32 | 159 | 64 | 112 | 431 | 2821 | 3193 | 6552 |

Times run from the removal request except for the microphone gap.
That gap measures one continuously monitored microphone per remaining
listener. All microphones must be detected by all other survivors
before pictures start. Dashes mean no separate measurement. In the
first four runs the retirement timer covered clients only. The
operator cleared its directions afterwards. In the last four the
timer includes both. Operator clearance means completed teardown,
including queued work. It cannot time the last packet already in
flight to a listener.

All eight short trials passed the existing checks. At 32 this
included 1,054 audio paths before gallery selection, 992 remote
camera views across the pages and two concurrent 720p presentations.
In trial 159 all 2,176 old media directions were cleared by 112 ms.
The paired runs show earlier independent clearance, with no consistent
reduction in speech interruption. Budget for fresh approval, grants,
transport setup and playout remains substantial. These observations
cover generated media, local private control and short test sessions.
They do not qualify ordinary client builds, a physical phone, a
second forwarding site or an independent six-person call.

### Per-device publication after a signed replacement

[Trials 162–165](evidence/rtp-grant-delivery-20261224.json)
repeat trials 158–161 with `RTP_PUBLISH_ON_APPROVAL=1`. The monitored
room inbox can now start the participant's single batch as soon as
that participant validates the signed replacement. The keeper must
still confirm the roster and policy. Every device rechecks its live
consent. The operator receives no grant or private decision. The
initial approval flow is unchanged.

The worker waits for the local batch to be acknowledged and checks
the distinct senders in its own group before releasing a digest to
the offer builder. Repeated waits share the same batch. A refusal,
withdrawal or cancellation retires the old work. The tests hold a
receipt while all incoming grants are present and check that even
then no digest is released. A relay receipt alone cannot establish
delivery to a member.

| Clients | Trial | Controller received approval (ms) | All grants checked (ms) | Relay pairs checked (ms) | Every microphone confirmed (ms) | Longest microphone gap (ms) | Full media (ms) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 6 | 162 | 144 | 205 | 625 | 760 | 667 | 1312 |
| 16 | 163 | 395 | 596 | 1267 | 1428 | 1291 | 1950 |
| 24 | 164 | 841 | 1114 | 1785 | 2005 | 1744 | 3331 |
| 32 | 165 | 1339 | 1718 | 2637 | 3270 | 2784 | 6581 |

Each short M4 run passed. The longest steady quiet interval was
8 ms at 24 and zero in the other three runs. Timing is cumulative
from the removal request except for the monitored microphone gap.
In trial 165 the controller observed all layouts by 1671 ms and all
grants by 1718 ms. Work had already begun before the controller
observed the approval. Trial 159 observed layouts at 1117 ms and
grants at 1649 ms. The shorter time between these two observations
did not translate into consistently faster overall recovery. Leave
the timing optional. These local results do not qualify physical
devices or change an ordinary room limit.
