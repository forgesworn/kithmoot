# Local node call endurance

This opt-in test models six people using seven independent web profiles. The
creator uses two profiles on the same synthetic account; the other five are
independently admitted guests. It uses the real node supervisor, private
Shelter relay, Spry TURN service and production client code. Keys, room state,
capture and traffic are disposable fixtures. No real room or public relay is
used.

Prepare the pinned native backend executables and normal npm dependencies,
then run:

```sh
E2E_NODE_ENDURANCE=local-only \
E2E_NODE_SPRY_BINARY=/absolute/path/to/spry-node \
E2E_NODE_SHELTER_BINARY=/absolute/path/to/wok-roomd \
E2E_NODE_ENDURANCE_SECONDS=2700 \
npm run test:node-endurance
```

The sibling `spry-turn` executable must be alongside `spry-node`. Record their
source commits, locked build commands and binary hashes with the results.
The default pin in `scripts/build-spry-node-fixture.sh` includes the bounded
group budget from [Spry PR40](https://github.com/forgesworn/spry-turn/pull/40).
An older backend that fails the current readiness contract is a fixture
failure, not a passed or failed media call.

The direct authenticated TURN test first establishes the allocation budget:
seven devices need at least 42 allocations. The previous 32-port profile
admitted 32 and refused 10. The group fixture explicitly configures 512
allocation ports, 64 allocations per credential and 512 TCP connections,
leaving room for replacement connections during credential renewal. Its
aggregate bandwidth remains 2,000,000 bytes per second. Existing installations
retain their 32-port default unless the operator configures the larger range;
this test does not qualify the old profile for seven devices. Use a compatible
Spry build that accepts the explicit group budget.

`E2E_PORT` and `E2E_RELAY_PORT` move the local preview and companion relay.
The default duration is 120 seconds, bounded between 120 seconds and three
hours. A longer run exercises normal credential expiry and renewal. Tests
remain serial and opt-in; ordinary CI must not count a skipped endurance test
as a completed call qualification.

## Three-device picture continuity

For a closer look at short breaks, use this separate opt-in run. Supply the
same native binaries as above. The Shelter executable is Wok’s `wok-roomd`,
which accepts the room relay arguments directly.

```sh
E2E_NODE_PICTURES=local-only \
E2E_NODE_SPRY_BINARY=/absolute/path/to/spry-node \
E2E_NODE_SHELTER_BINARY=/absolute/path/to/wok-roomd \
npm run test:node-endurance -- --grep 'receive-only companion'
```

Device 0 publishes a camera and microphone. Device 1 joins under the same
account without sending media. Device 2 publishes a camera, microphone
and moving synthetic presentation. The share stops 35 seconds before the
end so both receivers must keep showing the cameras across that change.
This test uses the normal speech priority setting. It runs for at least
310 seconds to cross a scheduled login renewal on every device. Set
`E2E_NODE_ENDURANCE_SECONDS` to run longer.

The test samples roughly once per second. Each of four remote camera views
and two remote presentation views must independently advance within ten
seconds, including during reconnection. Progress requires decoded frames,
non-dropped video frames and changed pixels from the visible video element
on the same stream. A new connection or a counter reset cannot count as
movement. Microphone packets must keep arriving even on the companion,
where playback is muted to prevent feedback. A sampling gap over three seconds
invalidates the run.

In the `node-endurance.json` attachment, compare each path’s `audio`,
`received`, `decoded`, `moving` and `pictureGapMs` with login counts and
rotation outcomes. The summary gives the longest observed gaps, including
startup and the interval until movement is confirmed again. These are
sampling bounds. They cannot establish the exact duration of a freeze,
physical display output, audible sound or behaviour on an Internet call.

## Seven-device checkpoints

Every checkpoint maps the SDP origin of each connected peer to the opposite
device. Each of the 42 directed paths must advance video and expected audio
within four 2.5-second windows, comparing counters only within one native
connection generation. Independent device renewals need not leave the whole
call on unchanged generations at once. Every pair must still have a connected
transport at the final sample; relay counters accompany each checkpoint. Selected local
and remote ICE candidates must both be relays. Expected speaking devices
must show increasing received audio energy, while every active audio sender
must advance RTP packets. An inactive own-account monitor is not an echo
requirement. The creator keeps one active microphone. The test moves the listening role
to the creator's second device, then back.
Rendered remote pictures must keep moving. The test also checks a camera
stop/restart, a guest browser offline/reconnect, final seven-way chat delivery and
absence of ordinary kind 1460 room-event publications on account relays.
Browser network emulation does not independently establish a native UDP outage
or a route change; VPN and Wi-Fi/cellular handover need separate checks.

Playwright attaches per-connection samples, credential request counts and
errors to `node-endurance.json`, including a final sample on failure. It
closes its contexts, browser and native fixture resources afterwards. The
caller must stop any independently started emulator and remove task-owned
source/build staging after preserving the result.

The fixture maps only its synthetic node ICE hostnames to loopback after the
client validates the node configuration; credentials, ports, transports and
relay-only policy are preserved. This avoids platform ICE DNS differences but
does not qualify public DNS or TLS. Invitations open in a fresh tab of each
signed-in profile. Same-document invitation navigation remains a separate
acceptance case.

This is browser and loopback evidence. It does not establish a physical
GrapheneOS, packaged desktop, separate-network, VPN, Wi-Fi/cellular, acoustic
or perceived-camera result. Use `test/kithmoot-node-cross-client.spec.ts` for
the separately guarded native-device qualification; finish with the actual
owner and peer devices before calling the live call accepted.

For a separately guarded Linux backend check, set `E2E_NODE_GROUP_BUDGET=512`
when running `test/kithmoot-node-backends.mjs`. It holds 42 admitted allocations
across UDP, TCP and TLS before exercising removal, isolation and closure.
This native protocol check does not measure perceived audio/video quality.

## Recorded qualification, 10 November 2026

The 512/64/512 profile completed 2,703.299 seconds with 85 measured
checkpoints and all 42 directed video paths progressing, expected audio and
moving displays. All seven profiles requested replacement credentials; their
request counts were 12/12/12/12/12/12/15. Maximum observed allocation count was
212. The final allocation-quota, per-credential-quota and bind-failure counters
were all zero; there were no application errors. The initial 256/32/256 trial
completed the media duration but recorded refusals and was never activated.

The separate Linux check held 42 admitted UDP/TCP/TLS allocations and passed
25 protocol contracts. A candidate-image CLI probe held 441 UDP allocations
under a 256 MB cgroup with a 93,401,088-byte peak including fixture clients.
That probe replaces the production controller entrypoint and does not qualify
full production memory at that load. These results retain the loopback,
synthetic-media and physical-device limits above. Raw dropped-packet counters
are not RTP loss or perceived quality measurements.

The sanitised source pins, binary hashes and measurements are in
[`kithmoot-node-group-20261110.json`](evidence/kithmoot-node-group-20261110.json).

Room-count and concurrent-call capacity, measured separately, is in
[node-room-capacity.md](node-room-capacity.md).
