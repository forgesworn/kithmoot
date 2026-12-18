# Visual audio activity

Calls show two short traces: **Your mic** and **Incoming audio**. The trace
shows signed peaks from the current audio sample block, with **Sound**, **Quiet**, **Muted**,
**Off** or **Waiting** beside it. It is an activity display, not speech
recognition or a calibrated loudness meter. Incoming audio includes shared
sound as well as microphones.

The web app and desktop client use the same display. Native Android has the
same two signals in its call view, conversation and dock. The display remains
available with cameras off and when call buttons fade. Incoming activity is
measured before playback volume, so turning the speakers down does not hide
the sound. Meeting restrictions still apply.

The white baseline stays flat while quiet; live sound draws a cyan trace.
Each trace contains at most 128 min/max pairs, preserving brief peaks instead
of smoothing several seconds of loudness into a filled shape. Microphone and
incoming traces update at most twenty times per second. Android landscape
calls put compact meters over the video and five labelled controls in a side
rail; portrait retains the bottom bar.

Reduced motion replaces the changing trace with a current-level bar.
Words and shape carry the information without relying on colour. The text
is available to assistive technology but is never a live announcement over
the call. No additional capture permission, recording, upload or dependency
is introduced; only the current bounded peak snapshot and levels are held in memory. Peaks
are replaced on each poll and cleared when samples stop, a track is muted or
removed, or the call ends. They are never saved or sent.

## Verification

- `app/src/speaking-monitor.test.ts`: silent analyser output, unavailable and
  muted tracks, replacement, teardown, and simultaneous microphone/share taps.
- `test/audio-activity.spec.ts`: real WebRTC tone on web and desktop, camera
  off, quiet playback, microphone mute, reduced motion, forced colours and
  narrow-screen conversation layout.
- `test/speaking.spec.ts` and `test/speaking-quiet-device.spec.ts`: speaking
  cues and visual levels continue to agree during mute and companion mode.
- Android `AudioActivityUiTest`: words, semantics, reduced motion and the
  camera-off call/conversation display.
- Android `BrowserCallInteropTest.audioActivitySurvivesMutedPlayback`: decoded
  browser tone reaches the native level meter with receiver volume at zero;
  removing its inputs clears the level.

Browser fixtures and Android emulation do not establish physical microphone,
speaker-route or GrapheneOS acceptance. Check those on the intended devices
with another caller before claiming physical-device acceptance.

## Checking what a listener receives on unmute

In the browser and desktop builds, mute immediately disables the published
track. The audio processor also feeds silence to its output while the local
input meter remains available. Unmute creates a new input node and voice
processor on the same device, retaining the selected effect and outgoing
track. The fresh processor discards the first 20 ms of input, rounded up
to a whole render block, before applying the gate or effect. A block
spanning unmute could otherwise include sound from just before the click.
Empty renders do not count towards this interval.

The direct call in `test/audio-activity.spec.ts` and the standby tests in
`test/spry-failover.spec.ts` listen to decoded remote tracks in Chromium.
A synthetic microphone changes from 440 Hz to 1250 Hz on mute, then to
2150 Hz for the first 300 ms of fresh speech and 3250 Hz thereafter. The
detector checks every 20 ms window, including through peer replacement.
It allows audio already in flight, rejects the muted tone at any time and
rejects the old tone once there have been 100 ms of silence. The detector
test injects single-window faults at both 44.1 and 48 kHz.

The delayed-offer case queues primary relay traffic for 300 ms before the
outage. Inspect `firstFreshMs` separately from the marker counts. Direct
calls require under 500 ms. The standby report flags 500 ms or more as slow.
We have seen over a second of playout delay after congestion even when the
first marker arrives intact. These tests measure decoded synthetic sound.
Physical speaker output, intelligibility and native Android require separate
checks.

The Spry test also changes the other caller's continuous tone at the
outage. `outageToSoundMs` runs from just before the fault request to the
first new 20 ms tone window on the receiver's audio clock. It includes
detection, relay selection and playout. A rising energy counter can include
queued audio, or even a browser receiver whose track is still muted.
In the stop cases a 1.5 second pause must first clear on the original
allocations without opening a standby connection.
