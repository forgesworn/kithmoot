# KithMoot goals · 16 on stage, 2,000 watching, privacy to 11

11 December 2026 · Proposed delivery order for [G19–G30](product-goals.md).
All twelve goals are open. Start with **G19a**.

[Delivery order](#delivery-order) · [Quality targets](#conference-quality-contract) ·
[Everyday UX](#everyday-experience-and-the-privacy-controls) ·
[Levels 9–11](#earning-levels-9-to-11) · [Conference privacy](#conference-privacy-at-every-size) ·
[Subagent assignments](#running-a-goal)

**What should it feel like?** Open a link, hear the first word clearly on a
phone speaker and read the text someone shares. In a packed event the host
can bring a viewer up to speak without echo, a blank screen or confusion over
who is live. A family can use the same familiar controls for a private call
and see exactly who carries their traffic.

The first capacity target is **16 simultaneous stage publishers including the
host, plus 2,000 additional concurrent viewers**. All 16 can send microphone
and camera. Two windows can be shared at once. The producer can put either
window on air. Count production devices, guests waiting to speak and agents
separately. The proposed first large event has a desktop producer and a
single directed programme. Stage participants control their own view.

## Delivery order

| Priority | Start | Demonstration that earns the next step |
| --- | --- | --- |
| 1. Clear sound | G19a → G19b → G19c | Two phones without headsets, a laptop and a shared window. Listen through network changes, interruptions and overlapping speech. |
| 2. Beautiful, readable calls | G20a alongside G19a, then G20b–c | A guest joins uncoached. A presenter shares two windows, swaps them and stops one. Both sides see the right picture. |
| 3. Full stage | G21a–c after the baseline | Sixteen microphones and cameras, two shares, working moderation, stable sound and bounded upload. |
| 4. Live audience | G22a can prototype with four speakers after G20a and G21a. G22b–c follow. | A viewer watches on a phone, asks a question, accepts a stage invitation and returns to the live feed. |
| 5. Scale | G23a after first playable output, then G23b–c after G19–G21 and G22a–c | Repeat the full 16 + 2,000 event with a declared hardware, network and cost envelope. |
| Game streaming | [G22d](#g22d--stream-a-game-at-60-fps) uses G22a–c, then [G23d](#g23d--prove-game-streaming-with-2000-viewers) uses the G23a measurements. | One desktop host plays at 60 fps while 2,000 viewers watch and chat. Qualify this separately from the full stage. |
| Throughout | G24a, G25a and G26a inform the first call screens and transport decision | Every join identifies the actual audience, capture state, service exposure and available protections. |
| Private setup | G24b–c, G25b–c, G26b–c, G27a–c | Move one room to chosen services, lose a device and resume safely. The existing public setup remains easy to use. |
| Strongest protection | Start G28a evidence reconciliation during stage work. G28b–c → G29a–c → G30a–c | One private invitation reaches the full benchmark, with independent evidence. Check conference coverage separately. |

Give the call work first use of engineering and device time. A blocked
protocol decision can proceed independently of an audio repair. Keep the
existing [P1–P4 checks](pwa-execution-plan.md), [G10/G12 matrix](performance-qualification.md)
and platform release gates. Reassess the next slice after every demonstration.

## What we can build on

Reviewed KithMoot `64fbb829`, Android `adf6d220` and Vennel `75f2c694`.
Recheck current pins and open work before assigning a change.

| Existing work | Reuse and decision |
| --- | --- |
| [Call studio](call-studio.md), [persistent call surface](call-surface.md), [gallery](call-gallery-paging.md) and Android `MeetingPanels.kt` | Extend mic calibration, mixer, hands, roles, consent, layouts and popouts. Decline feedback, Away, background sound and multi-window work already have implementations to exercise. |
| [Performance collector](../test/performance-baseline.spec.ts), [call audio health](../app/src/call-audio-health.ts) and [programme capture](../test/programme-capture.spec.ts) | Extend current fixtures with actual playout, quality, two independent shares and cross-host clocks. The collector accepts 2–32 clients and uses fake devices. Physical speakerphone feedback needs its own check. |
| [Reference forwarder](../server/forwarder.mjs) and [experimental realtime SDK](realtime-call-adapter.md) | The reference forwards every stream with defaults of 24 peers and four tracks per peer. Compare ordinary WebRTC with encrypted single publication through RelaySwarm, Sapflow's bounded frame queues and Spry TURN. Test track limits, mobile support, sender authentication and selective delivery before adoption. |
| [Programme capture and ingress](call-studio.md#programme) and [audience prototype](../experiments/meeting-audience/README.md) | Reuse destination consent, scenes, audio mix and bounded output. The prototype rehearses 2,000 **chat readers and ballots**. The missing measurement is simultaneous audio/video playback. |
| [Sapflow](https://github.com/forgesworn/sapflow/tree/c930bea45ec994c833efc4fde05dd27745fe801c) and [RelaySwarm](https://github.com/forgesworn/relayswarm/tree/5f9f66a822edd3a23f8025e3d077aef9be5ac378) | Test Sapflow ingest and low-latency HLS with operator-run distribution. Compare with and without opt-in peer assistance. Prove rendition switching, authorisation, platform support and peer exposure before enabling each combination. |
| [KithMoot Vision](https://github.com/forgesworn/kithmoot-vision), [Fold Kit](https://github.com/forgesworn/fold-kit), Bothy, Link, Wildbloom and Vennel | Measure local effects on slow hardware. Keep circle changes upstream in Fold Kit. Reuse existing delivery, storage and MLS work for private rooms, including independent review gates. |

## Conference quality contract

These are **proposed acceptance targets**, pending the first measurements.
Freeze a versioned test profile before each comparison. Report failures against
that profile. Change a target only in a reviewed revision with a recorded
user-visible trade-off.

| Experience | Initial pass condition on the reference network |
| --- | --- |
| Enter | From Join after permission to usable two-way speech p95 ≤2 s, first remote picture ≤3 s. Capture invitation and permission time separately. |
| Speak | Mouth-to-ear p95 ≤200 ms on each active path. No unexplained speech gap over 150 ms, duplicated voice, persistent echo, feedback howl or clipped opening words. At least 95% correct key words in a blinded listening task, including quiet speech and interruptions. |
| See | Focused camera targets 720p30, ≥24 displayed frames/s during motion, capture-to-glass p95 ≤350 ms, absolute A/V skew p95 ≤80 ms. No unexplained freeze over 500 ms. Report visible gallery tiles separately. |
| Present | A 1080p source at native detail must pass the same code, spreadsheet and slide reading test at the recipient and on the programme. ≥95% of test strings read correctly at 1:1, pointer response p95 ≤350 ms on stage. Motion mode targets 30 fps. |
| Control | Mute, hide share and leave give local feedback within 100 ms p95. Measure the last emitted media independently. No new unauthorised content after the local cut. Preview, popout and programme monitoring produce no extra audio. |
| Recover | After a usable network returns, speech resumes within 3 s p95 and picture within 5 s p95, or an explicit protected-route wait appears. No user rejoin, duplicate sound or weakening of route policy. |
| Watch | ≥99.5% successful starts per wave, p95 first playable A/V ≤3 s and stage-to-viewer delay ≤5 s. p95 viewer rebuffering ≤0.5% of watch time. Every counted viewer must play live media. |
| Stream a game | 1080p60 source, 58–60 distinct frames/s displayed during sustained motion on capable devices, <5% loss of host game frame rate. Capture-to-display p95 <5 s and text send-to-display p95 <500 ms in each direction. Keep game sound and commentary continuous. |
| Sustain | At full load, reserve ≥25% CPU and egress capacity on each critical operator host. No growing media queues. No process death, thermal shutdown or loss of controls in the 45-minute physical or 60-minute event run. |

Start with a measured reference path of ≤50 ms round trip, ≤10 ms added
jitter, ≤0.1% loss and 10/25 Mbit/s up/down per stage endpoint. Repeat with
120 ms round trip, 30 ms jitter, 2% loss, burst loss, 1 Mbit/s uplink,
a slow viewer and Wi-Fi/mobile transitions. Under stress, sacrifice background
tiles before speech, preserve mute and protected sharing, target speech p95
≤350 ms and no unexplained gap over 500 ms outside injected outages. Record
adaptation and recovery separately. Test sudden silence, crosstalk, motion
and static slides with real content changes. Clock uncertainty or missing
samples leave a metric open. Report per-client tails and worst paths alongside
aggregates. Use synthetic or consented inputs and private aggregate results.
Follow the [call data rules](research/call-independence-requirements.md).

### G19 · Sound that works without headsets

- **G19a — Establish the listening baseline.** Run two ordinary clients, then
  two speakers and six listeners with a late join during sharing. Add timed
  speech markers and a known interruption so the collector can detect missing
  or doubled playback. Trace capture → processing → network → decode → output.
  Compare the regular call, dock, popout and studio monitor. Deliver a ranked
  list of audible defects with their first observable cause or remaining unknown.
  [12 December 2026 listening results](listening-baseline.md#12-december-2026--two-speakers-and-a-late-listener)
  cover two and eight local clients on `e3338214`. A [five-minute follow-up](listening-baseline.md#12-december-2026--studio-popout-and-quiet-entry)
  covers Studio, the share popout and quiet entry. Physical speakerphone checks
  and the cause of short concealment events remain open.
- **G19b — Fix the worst audible defect first.** Check a single playback path
  per source, microphone routing, echo cancellation, gain, gate attack, noise
  suppression, clipping and the return mix. Start with the existing soundcheck
  and programme mixer. A speaker must never hear their own delayed programme.
  Offer “Join without audio” for a second device nearby, with microphone and
  speaker off until deliberately enabled. Verify with two phones in
  separate spaces, then a controlled low-volume same-room check. Stop on
  feedback. Prove soft speech and double-talk survive any processing change.
  Compare an automatic speech mix and an explicit studio preset for music
  or shared audio. Test sibilants, sudden loud sounds, room noise and stereo
  separation. Keep speech processing off the shared music track. Listen for
  pumping and distortion as speakers interrupt one another.
- **G19c — Stay connected.** Exercise Android app switching and lock, audio
  focus interruptions, speaker/earpiece/Bluetooth changes, Wi-Fi to mobile,
  relay renewal, declined second calls and reconnect. Show Away separately
  from Quiet policy and mute. Explain any platform suspension. Prove one
  audible stream on return, correct caller feedback and prompt track release.
  Run five-minute regressions and a 45-minute physical comparison.

### G20 · Video, layout and screen sharing

- **G20a — Design three views of the same meeting.** Pre-join shows the room,
  audience, destination, camera crop, microphone and speaker test, then one
  Join action. On stage put names at the top and audio activity inside the
  bottom of each picture. Keep mute, camera, share and leave stable. Use a
  compact presenter strip beside a large share. Put production controls in
  a separate drawer. Show actual mobile and desktop screens at 2, 8 and 16,
  camera off, screen keyboard open, weak network and two active shares.
  Include a 4 × 4 desktop gallery, paged phone grid and a presenter view
  with the audience preview clearly labelled and muted.
- **G20b — Preserve faces and speech.** Adapt camera layers to visible tile
  size and bandwidth, prioritise pins and the active speaker, hold switches
  during interruptions and pause hidden video work. Compare hardware/software
  codecs, blur and local Vision effects with identical lighting, movement
  and CPU budgets. Compare 1080p focus on a capable desktop with the 720p
  baseline using identical motion and text. Raise resolution only where
  it improves the viewed image within the speech and latency budgets.
  If a privacy mask fails, cover the source. Restore only
  the stalled track. Test portrait rotation, low light, lip sync, skin tone,
  captions, off-page speakers and a thermal slowdown.
- **G20c — Make the shared picture trustworthy.** Support independent window,
  screen and area choices where available. Preview the exact outgoing crop
  and masks. Give each share an owner, a visible live/hidden state and
  individual stop, audio, zoom and popout controls. Test one presenter with
  two windows and two different presenters, with one selected for broadcast.
  Check one pointer in the local preview and at remote viewers on mixed DPI,
  GNOME/Wayland, macOS and Windows. Verify resize, minimise, source closure,
  rotation and withdrawal by inspecting decoded pixels and sound. Cover or
  stop on uncertain geometry. Include programme and recording output.
  [12 December 2026 recording selection](video-recording.md) covers two
  synthetic presenters in Chromium, including withdrawal before confirmation.
  [Broadcast selection](call-studio.md#choose-the-broadcast-picture) now
  covers two presenters in a local receiver. The [late arrival test](stage-listening.md#joining-during-two-presentations)
  checks that both screens keep moving in the expected remote tiles.
  Physical pickers, switching
  individual windows within one composite and rapid capture replacement
  with delayed signalling remain open.
  [Capture requirements](research/call-independence-requirements.md#screen-window-and-area-sharing-with-redaction) · [Display capture](https://www.w3.org/TR/screen-capture/)

### G21 · A moderated stage for sixteen

- **G21a — Choose the media path by measurement.** Compare direct, TURN,
  existing forwarding and the realtime SDK for 2, 4, 8, 12 and 16 publishers,
  preserving equivalent media, room permissions and device privacy. Measure
  uplink per source, selective subscriptions, codec/transform support,
  decoder count, active audio, loss recovery, battery and cost. Prefer one
  bounded upload per quality profile with encrypted selective forwarding.
  The [12 December direct-path measurements](stage-listening.md) cover
  16 audio publishers and up to 12 cameras with one share on a single host.
  The [forwarded gallery](stage-listening.md#forwarded-gallery) kept 16
  cameras and two shares moving on one host. Four visible cameras saved
  41% of incoming traffic. The two-host test still stalled with four.
  With two cameras, [audio priority](stage-listening.md#audio-priority-under-load)
  paused and restored a camera for one listener while both shares kept
  moving. Preserving [capture times](stage-listening.md#capture-gaps-and-opus-time)
  kept all 270 audio paths advancing with the full gallery on two hosts.
  [Microphone pacing](stage-listening.md#slow-playback-clocks) reduced
  whole-block losses in a timing replay. [Worklet counters](stage-listening.md#worklet-output-gaps)
  recorded 187 gaps over 20 ms and none over 150 ms in 141.7 seconds
  across 270 audio paths with twelve clients on one host and four on the
  other. An eight/eight baseline stalled. The [live paging exercise](stage-listening.md#changing-pages-during-a-call)
  switched four remote cameras, released the hidden decoders and kept both
  protected presentations on one link. Distributed sound remains variable.
  Physical listening remains open.
  Document what Android and each browser can actually join. A missing
  capability gets a clear alternative before entry. Retain ordinary small
  calls. Deliver a decision and first failing size for each candidate.
- **G21b — Enforce the stage boundary.** Use the signed room roles. Show
  “Watching”, “Hand raised”, “Invited”, “Backstage” and “On air”. A moderator
  offers a seat. The viewer accepts, checks devices privately and explicitly
  goes live. Stop delayed playback before opening the live microphone.
  Reserve the 16th seat atomically across simultaneous moderators, expire
  abandoned offers and queue the 17th request. Bind publishing to the current
  device, role and room. Exercise owner departure, authorised handover, stale
  actions, demotion, rejoin and refusal. Consent resets on membership changes
  as required. Audience devices have zero capture tracks before opting in.
  The [invited web stage](invited-stage.md) covers device-bound offers,
  local checks and moderation in an existing call. The original owner can
  rejoin that call and explicitly resume hosting without opening the floor.
  Handover to another person and switching from a delayed programme remain open.
- **G21c — Qualify the stage.** Prove 16 active cameras and mics plus both
  share cases, source-specific audio and protected programme input. Test all
  240 directed speech paths, overlapping talk and a late speaker. Keep private
  backstage audio out of the live mix. Remove a speaker mid-share and replace
  the forwarder during a panel. Recheck the applicable quality contract, role
  enforcement, individual media restrictions, resource cleanup and first
  overload point. Keep the older 24-device exploration as a separate G12 test.
  The [combined rehearsal](programme-listening.md#sixteen-forwarded-cameras-and-two-protected-shares)
  covered all 240 remote camera and microphone paths plus 30 share paths
  on one M4 Max. Audio stalled on a heavily loaded second Mac. Repeat with
  independent devices and measure overload before qualifying this stage.

### G22 · A watch link that scales

- **G22a — Produce once.** Start with the existing consented programme
  compositor on a trusted producer device. Preview and live output are
  distinct. Switch between gallery, speaker and a named share without an
  audio gap. Include accessible captions with clear processing and retention
  choices. Keep destination, viewer access, recording and transcription
  permissions explicit. A confidently live indicator needs downstream
  playback confirmation. On withdrawal, stop affected inputs immediately,
  bound buffered exposure and explain that already delivered media can persist.
  [12 December 2026 programme checks](../test/meeting.spec.ts) use
  synthetic presenters and a loopback receiver. They decode the selected
  screen and sound, loss of a share, gallery and speaker on one delivery
  connection, and check both mic tones in consecutive 100 ms windows.
  The [13 December rehearsal](programme-listening.md#a-moderator-switches-screens-then-a-presenter-withdraws)
  connects one moderator and two synthetic presenters to ten Sapflow
  players. Withdrawal stops the entire local feed and clears the players,
  including a paused viewer. Chat continues. Shorter gaps, external
  playback, captions and scale remain unqualified.
- **G22b — Deliver through infrastructure the organiser chooses.** Prototype
  programme ingress → Sapflow → operator origins/caches → adaptive player.
  Test compatible H.264/AAC packaging, keyframe alignment, low-bandwidth and
  audio-only options, slide detail and fallback. Verify the actual encoder and
  rendition support. Compare stock FFmpeg and the in-house path on identical
  programme inputs where transcoding is needed. Trial RelaySwarm separately
  after an origin-only pass, including zero peers, metered devices, upload
  limits and explicit peer/IP disclosure. Keep private meetings off public
  distribution. Maintain stage continuity on output failure and offer a
  consent-preserving producer recovery path.

  The [direct Sapflow sender](call-studio.md#encoder-and-rtmps-publisher)
  is the default for the generated stage. Before enabling this route in a
  real room, bind the organiser's destination and one-use publishing grant
  to the live consent checks, test withdrawal during negotiation and
  reconnect, and verify playback on real audience devices. The opt-in
  [Sapflow RTMPS receiver](call-studio.md#publish-with-sapflow) now
  publishes H.264 and AAC with an optional [Listen only stream](programme-listening.md#listen-only-from-the-same-authorised-mix).
  All three outputs passed a local moderated switch and withdrawal in both
  HLS modes. Qualify real provider ingest and shutdown before changing defaults.

  The [local Sapflow rehearsal](programme-listening.md) connects programme
  ingress to ten Chromium players alongside 1,990 HTTP readers while a
  producer switches between sixteen forwarded stage participants and their
  two protected screens. The generated stage simulates leases. A separate
  run checks 2,000 HTTP readers with chat and voting. In the
  [two-machine test](programme-listening.md#two-machines-and-50-independent-browser-players)
  two of four 50-player runs with individual joins passed. A
  [follow-up with a producer audio reserve](programme-listening.md#where-the-audience-lost-microphone-tones)
  traced a shared loss to the incoming stage audio and found further stalls
  during joins. [Cold and live starts](programme-listening.md#cold-and-live-starts)
  with ten players met the three-second target in the low-latency trials
  with shared startup, but the loaded sixteen-seat stage still lost audio.
  [Two 60-second repeats](programme-listening.md#checking-brief-pauses-during-a-full-stage)
  passed with ten local viewers. A 25-viewer run on the shared host lost
  audio and video during severe operator delays.
  [Packet timings](programme-listening.md#following-one-microphone-into-the-producer)
  showed that speech could already be late when the operator received it.
  [Native timing and a separate stage browser](programme-listening.md#separating-the-transport-callback-from-the-stage)
  located delays between native receipt and the router. A
  [separate operator host](programme-listening.md#forwarder-on-a-separate-mac)
  still ran out of headroom. Ten-viewer repeats also missed speech under
  changing load. [Paging the stage while keeping the producer's full gallery](programme-listening.md#keeping-the-broadcast-complete-while-the-stage-pages)
  reduced stage download by 39%. After the player startup changes,
  two runs with 25 gradually joining viewers across two Macs passed
  the picture and sound checks. [Fifty viewers](programme-listening.md#fifty-viewers-with-browser-decoder-measurements)
  also passed repeated gradual starts with the full Chromium browser
  and paced setup. [Timing both screen changes](programme-listening.md#how-long-a-screen-change-takes-with-fifty-viewers)
  showed that a continuous feed could still be six seconds behind the
  producer. A closer playback target brought both changes under five
  seconds on two live 40 / 10 runs, but both missed microphone checks.
  One simultaneous cold start met timing and continuity targets.
  [Optional start pacing](programme-listening.md#pacing-new-viewers-while-chat-and-voting-continue)
  handled 2,000 HTTP readers alongside chat and voting. Only one of
  twelve 50-player bursts met both targets. Pacing stays off by default.
  [Mac hardware encoding](programme-listening.md#hardware-encoding-on-a-mac)
  reduced FFmpeg CPU time on a generated clip. Live trials still missed
  playback targets. The runner now enforces timing as well as continuity.
  [Reducing input decoder delay](programme-listening.md#removing-delay-from-the-incoming-video-decoder)
  gave six passes with 50 viewers across cold and live starts, including
  two 120-second runs. One viewer host had under 4% median spare CPU in
  both longer runs. The [first hour with 50 viewers](programme-listening.md#sustained-playback-with-50-viewers)
  failed 22 shared playback checks. All late screen confirmations came
  from the smaller viewer group. Stage audio gaps clustered around
  minute 53. [Gentle catch-up](programme-listening.md#keeping-a-viewer-close-to-live)
  recovered a delayed single player in three runs with 16 tones.
  The full stage timed out under load.
  [Waiting for a late publisher](programme-listening.md#joining-before-publication)
  recovered ten early viewers after a 16-second delay on separate Macs.
  Startup still exceeded three seconds.
  [An hour with ten viewers on one Mac](programme-listening.md#an-hour-with-ten-viewers)
  failed after a passing five-minute run. Of 97 severe audio-gap
  windows, 94 coincided with delayed operator timers.
  [Recovery after buffering](programme-listening.md#recovering-the-live-target-after-buffering)
  kept all ten screen changes within five seconds at p95 in a five-minute
  run with 50 viewers. All viewers still buffered. A separate forwarder
  with little spare CPU also lost audio with ten viewers.
  [A longer outage](programme-listening.md#a-longer-outage) revealed
  that automatic live seeks could disable catch-up. The revised player
  recovered in isolation. [A separate send thread](programme-listening.md#moving-native-sends-off-the-operator-thread)
  reduced short delays but the 50-viewer hour failed as CPU idle fell
  below 1%. Keep the current transport and repeat on hosts with spare
  capacity before scaling.
  [Producer timing](programme-listening.md#speech-delivery-at-the-producer)
  now covers the entire run. All 17 audio inputs paused together during
  the first severe interruption in a ten-minute direct Sapflow trial with
  50 players. A longer audio batching window saved sends but failed the
  listening check. The [adaptive forwarder](programme-listening.md#adaptive-audio-batching)
  starts at 4 ms and temporarily uses 8 ms after repeated slow sends.
  Repeat the listening checks under real network loss and mixed load.
  [A longer playback reserve](programme-listening.md#holding-a-little-more-speech-for-late-joiners)
  and an optional 15 fps Save data stream passed ten minutes with
  50 players on two Macs. A repeat failed with severe stage interruptions.
  Check the operator under competing load before increasing the audience.
  Audience authorisation,
  production infrastructure and the full sixteen-person stage with 2,000
  independent decoders remain open.
- **G22c — Make watching effortless.** One link opens a player with sound
  activation, captions, quality, fullscreen and “Back to live”. A viewer
  needs no camera permission. The [local listening trial](programme-listening.md#listening-without-downloading-video)
  checks manual switching when a separate audio feed is available.
  [Save data](programme-listening.md#choosing-a-smaller-picture) lets
  viewers choose a second video feed before joining and change it during
  playback. The receiver can now publish
  [both sizes from one stage](programme-listening.md#two-pictures-from-a-single-stage).
  Test slide detail and switching gaps on real phones.
  Keep hands, moderated questions, reactions and
  polls on a bounded channel, with a separate grant to write. Integrate the
  prototype with real eligibility, reconnect, mute, removal, deduplication
  and slow-reader limits. Align prompts with what viewers have seen. Exercise
  viewer → stage → live edge, including lost invitations, on phone and desktop.
  Reachable controls and legible slides survive a chat drawer and large text.

#### G22d — Stream a game at 60 fps

Start with a real game on an M4 Mac and ten browser viewers. In **Go live**
the host selects a game window, previews the outgoing picture, balances
stereo game sound and microphone, and optionally adds a camera. Show exactly
which app supplies sound. Check that other apps, notifications and backstage
voices stay out. Stop sharing if the chosen source disappears. Preserve
redaction, consent and immediate withdrawal throughout.

1. **Capture and publish once.** Measure native capture and hardware encoding
   at 1920 × 1080, 60 fps. Trace distinct frames through capture, composition,
   encoding and playback. Keep the existing 30 fps presentation target.
   Exercise the [programme sender](../src/programme-output.ts) and
   [receiver](../src/programme-ingress.ts) across a real network. Allow
   several media chunks in flight within fixed time and byte limits. Test
   delayed acknowledgements and a stalled receiver. Reduce video bitrate
   or drop late pictures before interrupting sound. Preserve older tickets.
2. **Adapt the picture.** Send one feed to an operator the host chooses.
   Use a shared encoder for lower qualities and Sapflow for low-latency HLS.
   Align keyframes and segment boundaries. Try 720p60 before 720p30,
   480p30, 360p30 and audio only. Test automatic recovery,
   manual selection and return to live. Protect both audio sources under load.
3. **Keep the room interactive.** Use the room link and G22c player without
   opening a call connection per viewer. Enforce membership, separate chat
   permissions, slow mode, mute and removal. Let a viewer ask a question,
   join the voice stage by invitation and return without hearing double audio.
   Test [private and public audiences](#conference-privacy-at-every-size)
   separately. A private room must never fall back to a public feed.

### G23 · Prove the combined event

- **G23a — Size and instrument the deployment.** Hold the stage constant.
  First vary viewers at 10, 50, 250, 500, 1,000 and 2,000. Use distributed
  viewers on independent, authorised test hosts, with actual media requests,
  decryption where applicable, decoding and advancing audio and video markers.
  Track per-viewer delay, stalls and quality. Sample real KithMoot players
  on every supported browser/device class at every step. Report synthetic
  decoders, browser players and physical devices separately. A request-only
  load test sizes the origin. Count simultaneous advancing players for the
  watch claim. [Measurements across two Macs](programme-listening.md#tracking-a-drop-across-two-macs)
  now retain the minimum advancing count and restart the measured
  interval for each affected browser and the entire audience after
  a drop, even if the next screen change times out. The
  [50-viewer Save data trial](programme-listening.md#attempting-an-hour-with-50-save-data-viewers)
  stopped at switch 33. In the next [five microphone trials](programme-listening.md#following-each-microphone-through-the-producer)
  the local microphone stayed audible. Both 50-player runs lost remote
  sound without buffering. Isolate the arrival and decoder delays with
  ten players before repeating the hour on dedicated hosts.
  In [direct Sapflow tests on two Macs](programme-listening.md#direct-sapflow-on-two-macs),
  26 cold starts passed three minutes. At 50, a cold burst failed and
  a gradual join to an established stream passed three minutes.
  The ten-minute repeat lost remote sound after six minutes without
  player buffering. Trace the producer's microphone inputs on
  a dedicated stage host before increasing load.
  In [60-player Sapflow trials](programme-listening.md#slower-audience-connections-across-two-macs),
  warm Save data joins now preserve more opening audio or move to a
  nearby segment boundary. Full detail lost sound on a simulated
  2 Mbit/s link. An [optional 1 Mbit/s video ceiling](programme-listening.md#full-detail-on-a-constrained-connection)
  with Sapflow's earlier segment boundary passed two ten-minute mixed
  trials with fine detail on both shares. A run with all 50 players at
  720p missed two microphone tones across seven viewers.
  Keep checking every switch and every microphone during
  joins as well as steady playback. Separate the stage and forwarder
  from all viewers to isolate producer gaps.
  [Direct RTMPS publishing](programme-listening.md#publishing-rtmps-with-sapflow)
  now works with Sapflow tickets on a compatible producer. Ten loopback
  players passed screen switching and withdrawal. Repeat with independent
  hosts, provider ingest and sustained speech.
- **G23b — Run the event twice.** Sustain 16 + 2,000 for 60 minutes on each
  of two independent runs. Maintain spare clients to replace departures.
  Record actual concurrency over time and any drop below target. Restart
  the steady-state clock after a drop. In a separate fault window run a join
  burst, two simultaneous shares, scene cuts, 20 active writers, a 2,000-vote
  poll, 200 reconnects, hand promotion, an origin loss and a slow region.
  Measure time to recovery for each cohort. Affected viewers recover to
  the live edge. The stage stays within G19/G20 budgets. Speaker uplink at
  fixed quality grows ≤10% from the ten-viewer run and creates no per-viewer
  stage connection. Demonstrate bounded overflow beyond capacity and a clear
  wait or retry screen. A failed threshold keeps that deployment size open.
- **G23c — Publish an operator recipe and evidence.** Give CPU/GPU, memory,
  uplink, ports, regional layout, redundancy, supported versions, cost per
  event, setup check, backup producer, rollback and cleanup. Publish failure
  cases and measured limits per role. Rehearse once with an unfamiliar
  operator using only the recipe. Keep real event identities and call logs
  out of the results. [Streaming considerations](https://www.rfc-editor.org/rfc/rfc9317.html)

**Capacity arithmetic.** At an illustrative 3 Mbit/s video plus 192 kbit/s
audio, 2,000 full-quality viewers require 6.384 Gbit/s or 2.873 TB per hour at
the distribution edge before overhead. At 75% utilisation that needs at least
8.512 Gbit/s of provisioned capacity before overhead. Measure the actual mix
of renditions, protocol traffic, retries, origin fill and relay traffic. Quote
costs using the operator's rates. Size the baseline with zero peer savings.

#### G23d — Prove game streaming with 2,000 viewers

Keep one host playing. Spread 10, 50, 250, 500, 1,000 then 2,000 viewers
across independent machines. Apply G23a counting and the
[Stream a game, Watch and Sustain targets](#conference-quality-contract).
Run twice for 60 continuous minutes at 2,000 with live chat. Restart the
clock if the count falls below target. Keep the sixteen-publisher G23b
runs separate.

- **Host.** Replay the same fast-moving scene with identical settings and
  streaming off and on. Compare mean game fps, p99 frame time and input
  latency. Check that upload at fixed quality grows ≤10% from ten viewers.
- **Viewers.** Check normal-speed playback and count distinct source frames
  presented per viewer over ten-second motion intervals. Record freezes,
  repeated frames, audio gaps and sync. Require the full 2,000 at 1080p60
  to claim that capacity. Report lower qualities and audio-only listeners
  separately. Repeat with constrained links. Check web, desktop and Android
  on real devices, including GrapheneOS without Google Play.
- **Conversation.** Have at least 20 viewers write during play. Time each
  message from Send to visible text at the other end, including host replies.
  Count losses and duplicates. Check speech and stereo game sound through
  chat bursts and quality switches. In a separate fault window, test 200
  reconnects and origin failure. Measure time to fresh picture and sound.
- **Distribution.** Prove operator delivery with no peers first. At an
  illustrative 8 Mbit/s video plus 192 kbit/s audio per viewer, budget
  16.384 Gbit/s for 2,000 before overhead and spare capacity. Measure the
  required host uplink separately from the conference reference link.
  Repeat with opt-in RelaySwarm, upload limits and metered devices. Report
  observed savings, costs and the first bottleneck using G23c.

## Everyday experience and the privacy controls

### G24 · Reduce the work between opening a link and talking

- **G24a — Design around the active task.** Start with Join, On stage,
  Present, Watch and Moderate. Desktop keeps the active call anchored above
  the conversation. Mobile gives the active picture the space and brings
  chat, people or controls up one sheet at a time. Collapse secondary actions
  before truncating the room identity. Keep the device dial in the rail and
  room dial by Call, Share and Search. Opening either must preserve call,
  draft, keyboard focus and return position. Keep the brass amp treatment
  distinctive to privacy. Use consistent type, spacing, icons and focus in
  both themes across web, desktop and Compose.
- **G24b — Finish the everyday loop.** Test unfamiliar guest and host from a
  cold link through waiting, refusal, admission, late arrival and return.
  Follow a conversation, find a decision, resume an offline draft, see what
  was delivered, move between rooms, grant an agent a specific task and
  return to the right thread. Distinguish empty, loading, partial history
  and offline. Give every interruption one useful recovery action.
- **G24c — Measure usability.** Use at least five unfamiliar participants
  per role in each formative round, with phone, keyboard and assistive-tech
  coverage. Target ≥4/5 unaided first attempts for each task, median join
  under 30 seconds with working permissions, and zero wrong-room sends,
  unintended broadcasts or mistaken privacy claims. Record time, wrong turns,
  help and comprehension, then fix and repeat with fresh participants.
  Check 320, 390, 768 and 1440 px, zoom/large text, captions, contrast, focus,
  reduced motion, touch, TalkBack and VoiceOver. Target WCAG 2.2 AA on web.
  [Prior UX journeys](ui-ux-pass.md) · [WCAG 2.2](https://www.w3.org/TR/WCAG22/)

### G25 · Make the amp easy to understand and hard to misread

- **G25a — One definition per state.** The released dial lights configured
  milestones. Web points to earned progress while Android initially selects
  the next level. The older breakdown gives a fresh setup 55 and the draft
  benchmark gives it 57 overall. Replace competing totals with one versioned
  benchmark and a separate 1–11 journey. Port the same local data, explanations,
  source status, unknowns and comparison fixtures to both clients. Preserve
  existing choices. Version changes explain score movement.
- **G25b — One next step.** Default the needle to earned progress. Turning it
  previews a target without changing settings. Show scope, benefit, cost,
  one action, test and undo. Fill the circle by level from warm red to green,
  with a number and accessible label. Show a hollow mark for saved setup, a
  green tick for working protection, a clock for stale evidence and a clear
  reason for unavailable steps. Preserve future ticks independently. Advance
  through consecutive verified levels. Announce a change once, with the
  previous result and a way to repair it. Keep technical details expandable.
- **G25c — Test the meaning across clients.** Use shared cases for unknown TURN,
  a saved but unreachable relay, disabled files, a text-only room, changed
  accounts, inherited policy, a revoked grant and an older release. Compare
  [web journey](../app/src/privacy-journey.ts) with Android
  `PrivacyJourney.kt`, `PrivacyScore.kt` and `PrivacyDial.kt`. Verify room
  changes invalidate stale previews and prompts. A saved relay alone cannot
  prove a live call. Recompute from the effective route and weakest permitted
  fallback. Report “Calls unavailable” on message-only paths.

| Level | This device | This room | What earns a working mark |
| --- | --- | --- | --- |
| 1 | Encrypted, phone-free start | Encrypted room | Supported setup and applicable encryption active |
| 2 | Keep profile lookup local | Control admission | Effective lookup policy or named/approved admission |
| 3 | Limit delivery receipts | Limit activity | Applied receipt or Quiet policy for this scope |
| 4 | Hide IP from callers | Choose message route | Relay-only call probe or active selected room route |
| 5 | Choose file destination | Agree shared storage | Encrypted transfer verified, or explicit “Uploads off” shown separately |
| 6 | Choose discovery and delivery | Hide IP on calls | Confirm effective networking or protected call route |
| 7 | Choose call relay | Check room call operator | Test the selected relay and disclose standby operators |
| 8 | Control services | Verify room services | Participant control and fallback policy verified for each enabled service |
| 9 | Support fresh keys | Activate protected membership | G28 evidence for the installed build and applicable conversation |
| 10 | Protect network and discovery | Minimise relationship metadata | G29 route evidence including retries |
| 11 | Verify a complete private setup | Verify this specific setup | G30 at 100/100, current review and matching route |

Allow deliberate feature-off choices to complete an applicable setup task,
with a visible availability label. They earn no missing benchmark points.
A messaging-only path can progress on applicable steps and show its messaging
score. Keep Level 11 pending until calls and files qualify together. The
device dial covers the verified default setup. Each room evaluates its actual
policy, overrides and participants' supported capabilities. Label a device-only
observation explicitly. An unknown participant setting cannot certify the room.

### G26 · Let a household run or choose its services

- **G26a — Explain the actual path.** Show “Who can see what?” for messages,
  calls, discovery, files and live output. Include public defaults, chosen
  operators, participant-run services, unavailable and unknown. List Nostr
  relays, profile/image hosts, STUN including TURN-derived discovery, call
  credential issuer, TURN/Spry, forwarders, Bothy/Link, Blossom/Wildbloom,
  delivery notifications, updates and viewing services. Show who can see
  content, IP, timing, size or relationships, and the fallback order. Group
  services with common control. Show “Ready to try” or “Relay unavailable”
  before Join using fresh evidence. Never promise a connection from network
  type alone or publish a persistent device network fingerprint.
- **G26b — Change one service safely.** Keep working public defaults for
  ordinary calls. Offer chosen services and pairing with a household node.
  Test a proposed route before activation, show what changes, then confirm,
  recheck and offer explicit rollback. Require short-lived, scoped, renewable
  TURN access from the selected operator. Check expiry, revocation, standby
  and credential renewal mid-call. In strict mode queue or stop on loss.
  Show the missing service and retry without silent public fallback.
- **G26c — Help without exposing the room.** Give owners and guests different
  actions. A guest can copy a request for the owner. Offer a previewable
  task-specific AI prompt with placeholders, expected result, failure
  behaviour and a manual equivalent. Test that no real host, identifiers,
  invitations, addresses, transcripts, keys or tokens appear in the clipboard.
  Example prompt, “Help me check a participant-run call relay for one room.
  Use example names. Explain who can see connection times. Show me how to
  test it on Wi-Fi and mobile data and confirm calls wait if it goes offline.”

### G27 · Trust the device and recover safely

- **G27a — Verify people and devices.** Offer QR or human-readable comparison,
  show new and changed devices, signer permissions, last verified state and
  explicit revocation. Test duplicate names, lost devices and stale clients.
- **G27b — Control local copies.** Check lock-screen previews, local history,
  search indexes, media cache, clipboard, backups, recordings, diagnostics,
  crash reports, captions and agent context. Give a clear retention summary
  and locally protected defaults. Exercise lock, account switch and deletion.
- **G27c — Recover with boundaries.** Rehearse a fresh device, interrupted
  restore, unavailable signer, lost last device and migration from an old
  build. Explain precisely what history returns. Reject restored obsolete
  authority. Keep recovery of saved plaintext history distinct from decrypting
  old captured traffic. Show when a fresh invitation is needed.

## Earning Levels 9 to 11

Use the [edition 2 rubric](privacy-benchmark-v2.md) and its
[versioned checks](../data/privacy-benchmark-v2.json). The current standard
link profile is 57 overall. The selected Bothy private-invitation profile
starts at 56/85 messaging (66/100 normalised), with calls unavailable.
The following is a proposed route to full credit. The arithmetic assumes
each prior check remains true on the same setup.

| Demonstrated protection | Raw messaging | Normalised messaging | Gate |
| --- | ---: | ---: | --- |
| Selected Bothy with encrypted files | 56/85 | 66 | Current draft reference |
| Group exclusion | 61/85 | 72 | G28b |
| Participant-run delivery and encrypted Wildbloom | 66/85 | 78 | G26b combined with G28b |
| Direct forward secrecy | 71/85 | 84 | G28c |
| Conceal the originating address | 76/85 | 89 | G29a |
| Protect discovery and hide stable sender in envelopes | 82/85 | 96 | G29b–c |
| Device-held files and full relationship protection | 85/85 | 100 | G30a |
| Same route with all 15 calling points | 85/85 | 100 | G30b–c, **100 overall** |

### G28 · Level 9 — fresh keys and safe membership

- **G28a — Reconcile existing evidence first.** Check the
  [Vennel plan](https://github.com/forgesworn/vennel/blob/75f2c694f6d8520ee642da47edbee252921d1753/docs/DELIVERY-PLAN.md),
  [status](https://github.com/forgesworn/vennel/blob/75f2c694f6d8520ee642da47edbee252921d1753/STATUS.md)
  and [release gate](https://github.com/forgesworn/vennel/blob/75f2c694f6d8520ee642da47edbee252921d1753/RELEASE-GATE.md).
  Reconcile the M1b/B4 invitation preview with DG01–03 and DG07–08. Name
  the current admission authority, independent continuity decision, supported
  custody, missing invitation/revocation observations and exact candidates.
  Return the smallest unresolved dependency and its owner. Preserve preview
  limits until the applicable release gates pass.
- **G28b — Complete the room lifecycle.** Exercise Android ↔ Android and
  Android ↔ browser/desktop on an ordinary invitation. Add, remove, lose and
  replace devices. Race two updates, restart mid-change and rejoin afresh.
  Prove a removed device cannot read later content or return via an old
  invitation. Verify legitimate survivors continue. Show who needs an
  update before migration, preserve old history under its original policy
  and never silently send protected messages into a legacy room.
- **G28c — Prove direct forward secrecy and recovery.** Evaluate two-person
  sessions separately, including offline queues, key deletion, restoration
  and fresh updates following compromise. Document the protection window,
  history exceptions and any blocked clients. Require independent protocol
  review of the actual composition. [MLS specification](https://www.rfc-editor.org/rfc/rfc9420.html)

### G29 · Level 10 — reduce what operators can link

- **G29a — Verify the whole route.** Map Vennel DG04–06 and DG08 through
  bootstrap, private discovery, messages, profile pictures, background
  delivery, files, revocation, updates and repair. Identify which operator
  learns each address or stable identifier. Include network handover and
  loss of every allowed carrier. Hold protected traffic when paths fail.
- **G29b — Protect discovery and relationships.** Test private profile,
  contact and membership exchange, unlinkable envelopes and independent
  ingress/delivery. Inspect each operator's combined view, including common
  ownership, timing, service authentication and logs. Compare matched
  synthetic journeys with a deliberately linkable control. Assess batching
  or padding against latency, data use and battery. [Privacy partitioning](https://www.rfc-editor.org/rfc/rfc9614.html)
- **G29c — Repeat outside the lab.** Check phone-owned background delivery,
  screen-off recovery, physical no-Play GrapheneOS, supported carrier
  configurations and required long observations. Publish the operator
  visibility remaining on the scored route and the limits of the evidence,
  including collusion and network-wide observation.

### G30 · Level 11 — one complete, independently verified setup

- **G30a — Close the last three messaging points.** Hold pending encrypted
  attachments on participant devices and deliver through the protected
  route without persistent intermediary blobs (+1). Test both directions,
  offline recipients, cancel, expiry, interruption, retry and storage
  exhaustion. Show “Waiting for your other device” when applicable. Prove
  that no single ordinary delivery intermediary can recover the stable
  sender–recipient pair (+2), including files, invitations and retries.
- **G30b — Earn all calling points with the same setup.** Add a protected
  call path to private invitations. Verify authenticated end-to-end media
  (5), no public address discovery (2), controlled forwarding (3), peer IP
  protection (3) and encrypted connection details (2). Test participant-run
  relay-only Spry, standby, expiry, restart, mobile handover and outage.
  Show the relay operator's remaining visibility. Repeat G19 and G20 on
  this route. [TURN privacy considerations](https://www.rfc-editor.org/rfc/rfc8656.html#section-1)
- **G30c — Bind the claim to what people install.** Publish privacy-critical
  source, independently matched builds for each claimed channel, review of
  client, services and updates, supported configurations and residual risks.
  Bind local evidence to build, scope, policy version, operator set and
  freshness. Invalidate on changed permissions, membership, routes, build or
  expired evidence. Repeat one fresh invite through chat, file, call, device
  removal, outage and restore. Show the precise failed check and next action.
  The benchmark measures defined protections. Recipients can retain copies.

### Conference privacy at every size

The current 15 calling points assess one-to-one calls. Run the following
additional checks before extending a Level 11 claim to a moderated session.
Show the current activity and audience beside the room dial from G20 onward.

| Audience | Required treatment |
| --- | --- |
| Private stage | Bind each publisher and track to current authorised membership, rotate media access on removal, verify protected screen/audio and late joins. Keep forwarders outside readable media. Prove selective restrictions and the same quality on the strict route. |
| Invited 2,000 | Design a separately reviewed encrypted programme from an authorised endpoint, with viewer admission, bounded key renewal, audience removal and independent infrastructure. Test join storms and key changes at scale. Publish which producer can see the mix and which operators see viewer addresses, attendance or timing. Check viewer chat and polls separately. |
| Public broadcast or external service | Explicit audience, destination, consent and persistent live indicator. Show “Public broadcast” instead of a private viewing claim. An operator-readable ingest cannot qualify for end-to-end private viewing. Never turn a private call public to rescue a stream. |

Run the capacity rehearsal first on a consented synthetic programme, then
under each claimed private policy. Keep separate result rows for ordinary,
strict, invited and public operation. A room's private chat can retain its
own evidence during an explicitly public event. Scope the dial to the active
route and make weaker live exposure visible before any media leaves.

## How we decide whether KithMoot leads

Compare the exact released versions on equivalent hardware, same network
profiles, content, room size and task. Start with Zoom, Meet and Teams for
conference quality, Signal and WhatsApp for phone calls, and the benchmark's
full messaging field including Briar, Bitchat, White Noise and Anagram for
private communication. Use available features in their actual modes. Mark
unavailable and unverified cells explicitly. Keep default, configured and
self-hosted results separate. Record client source, independent build matching
and review coverage alongside performance.

Run at least three paired trials per supported condition. Randomise order
and blind listeners to the client for audio, camera and text-readability
comparisons. Compare completed joins, intelligibility, preference, interruptions,
lip sync, share legibility, recovery, battery, bandwidth, observer visibility
and total operating cost. Publish methodology, failures, sample sizes and
uncertainty. A lead needs repeatable better results on a named measure with
the other must-pass gates intact. Report ties and losses. Put the biggest
user-visible deficit first in the next delivery cycle.

## Running a goal

Use one lead to integrate and at most three bounded subagents. The table
proposes models available at planning time. Recheck availability at dispatch.
Choose one **lettered slice** per worker. Announce the selected model and effort
when starting it. Keep expensive reasoning for unresolved design decisions.

| Work | Model and effort | Owned result |
| --- | --- | --- |
| G19a–c, G20b–c, G21c, G22b, G22d, G23a–b, G23d | `gpt-6.2-sol` high | Media engineer owns one measured defect or harness change, with before/after traces. Escalate cross-library design to Astra. |
| G20a, G22c player, G24a–c, G25b | `gpt-6.1-terra` high for interaction design, medium for bounded visual checks | Designer owns responsive states, accessibility and real interaction captures. Give stateful media changes to Sol. |
| G21a–b, G22a consent, G25a, G26a, G27 policy, G28–G30 design | `gpt-6.3-astra` high, xhigh for unresolved authority, cryptography or metadata composition | Architect owns the decision, trade-offs, rejected cases and review criteria. One decision per dispatch. |
| Settled web or Android implementation for G21–G30, including G25c and G26b–c | `gpt-6.2-sol` high for lifecycle or policy, medium for isolated fixtures and wiring | One platform or upstream library per owner. Share fixed input/output examples before parallel edits. |
| G23c, independent reproduction, regression grids and evidence indexing | `gpt-6.2-sol` medium, `gpt-6-luna` medium for mechanical indexing | Reproduce from the candidate and reject missing observations. Use deterministic scripts for repeated calculations. |
| Final candidate review | Fresh `gpt-6.3-astra` high, xhigh for a disputed security boundary | Check the integrated change against failure cases and privacy claims. Independent build, security and physical reviews retain their own evidence requirements. |

**First dispatch, G19a.** Sol high owns the collector and a two-client
reproduction. Terra medium observes Join, Mic setup, Share and the dock
without editing runtime code. Astra high traces ordinary playback, shared
audio, popouts and programme monitoring for duplicate paths and proposes
one discriminating check. The lead runs heavy workloads serially, reconciles
findings and selects G19b from measured results. Start with the existing
collector in a prepared KithMoot checkout.

```sh
PERF_DEVICES=2 PERF_WORKLOAD=audio PERF_SECONDS=45 npx playwright test -c playwright.performance.config.ts
PERF_DEVICES=8 PERF_SPEAKERS=2 PERF_WORKLOAD=share PERF_LATE_JOIN=1 PERF_SECONDS=45 npx playwright test -c playwright.performance.config.ts
```

**Reusable assignment**

> Deliver [goal and slice] at [revisions] for [platform, role and route].
> Own [paths or read-only review]. Reuse [existing component]. First demonstrate
> [current symptom or missing measurement]. Make one bounded change and run
> [normal entry point, adverse case and applicable budget]. Return the diff,
> measured result, limitations, rollback and next blocker. Stop at the first
> unresolved contract decision. Keep unrelated changes and secrets out of scope.

**Completion record.** For each slice append a dated link beside its parent
goal with source revisions, dependency pins, tested builds, devices, routes,
quality table, redacted evidence, known limits, owner and next action.
Track implementation, CI, distributed build, deployed behaviour, physical
acceptance and user review separately. Use browser and emulator fixtures
first. Reserve real speakerphone acoustics, OS capture pickers, locked-device
audio, thermal tests, field networks and human comprehension for the actual
devices and people. A simulator pass closes only its own check.
