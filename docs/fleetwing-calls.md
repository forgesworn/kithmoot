# Fleetwing in KithMoot web calls

Open **Settings → Calls → Require Fleetwing for calls (experimental)**
on every device, then leave and reopen the room. The choice starts off
and belongs to this browser on this site. An open call keeps its mode.
Use an up-to-date Chromium browser with WebRTC encoded transforms, Opus,
VP8 and WebAssembly. The ordinary call buttons still work. There is no
separate meeting service, invitation format or browser extension.

- **Waiting for signed media** means this device requires Fleetwing.
- **Received signed media** means this device has verified at least one
  incoming frame in this call. It does not certify every person or track.
- **Some devices cannot exchange media** means the settings or clients
  differ. Compatible pairs can still communicate. A group can split into
  subsets. The switch is a local requirement, not a room-wide policy.
- If preparation fails, the call does not start. An unprotected connection
  cannot replace a protected one automatically. Chat remains available.
  To switch back, untick the option on every device and reopen the room.

## Scope

This uses the [Fleetwing signed frame draft](https://github.com/forgesworn/fleetwing/blob/v0.1.0/docs/signed-v1.md)
over [RFC 9605](https://www.rfc-editor.org/rfc/rfc9605.html) inside WebRTC.
The signed extension is experimental and has no independent security
review. Current tests cover Chromium. Do not assume native clients, older
browsers or other SFrame implementations support this profile.

The app keeps the room's existing admission, chat encryption and network
settings. Use a private node and check the call relay and IP settings
separately if you need specific routes. This switch does not disable public
services, hide network metadata or change who can record. A participant can
copy received media. An untrusted client, stolen device key or compromised
app origin is outside this protection. Recorded signalling and a later
compromise of the recipient device key can expose past grants. There is no
forward secrecy claim or production MLS dependency.

Media uses the fixed-slot mesh, directly or through configured TURN.
Peer assistance, the media forwarder and legacy media negotiation are
unavailable in this mode. Each device may need a connection to each
other device. Signing and encrypting separately for each receiver costs
CPU and bandwidth, including a 64-byte signature per encoded frame.

## KithMoot wire profile, version 1

The roster advertises `callProfile: 2`, `fleetwing: 1` and a fresh
`callJoin` for this device in the current call. Each side computes the same
`fleetwing` signal field from the current roster. Join tokens follow
lexicographic order of the two device public keys.

```text
fleetwing-signed-v1/<call ID>/<decimal room epoch>/<first join>/<second join>
```

The call ID and join tokens are each 32 lowercase hex characters. A new
join or epoch replaces the pair. Every negotiation signal has the binding,
generation and connection ID. Only offers and answers carry `fleetwingGrant`,
inside the existing device-signed, recipient-encrypted signal. Never log
a grant or put one in SDP or presence.

The grant is 704 lowercase hex characters encoding 352 bytes. It starts
with a fresh 32-byte Fleetwing call value for this connection direction.
Four consecutive 80-byte records correspond to microphone, camera, screen
and screen audio. Each holds a fresh 16-byte track ID, 32-byte base key
and 32-byte Ed25519 public key. The first eight track ID bytes form the
unsigned big-endian KID. Each signing seed stays with the sender. A new
connection creates new grants. ICE restart, retries and track replacement
on that connection retain the same grants, counters and replay state.

Each slot uses signed profile v1, suite 4 (AES-128-GCM). The packetiser
needs a clear prefix, one byte for Opus, ten for VP8 keyframes and three
for VP8 delta frames. The remaining bytes go into Fleetwing. The transmitted
frame is this prefix followed by the Fleetwing signed frame. Its metadata
is UTF-8 of the following string, including the trailing slash, followed
by the exact prefix bytes.

```text
kithmoot/rtc/v1/<fleetwing>/<sender device>/<recipient device>/<role>/
```

Roles are `mic`, `camera`, `screen` and `screen-audio`. The receiver drops
duplicate frames and frames that fail authentication before decode.

## Build and verification

The app bundles the [Fleetwing 0.1.0 web release](https://github.com/forgesworn/fleetwing/releases/tag/v0.1.0)
and serves its notices at `/j/fleetwing-licences.txt`. Builds check the
vendored files offline. To reproduce them, pass the official
`fleetwing-web-0.1.0.tar.gz` to `node scripts/check-fleetwing.mjs`.
The script checks the pinned archive digest before extraction. The app
checks the Wasm digest and starts a probe worker before joining.

```sh
npm run build:lib
node scripts/check-fleetwing.mjs
npx vitest run src/fleetwing.test.ts app/src/fleetwing.test.ts
npx playwright test --project=chromium test/fleetwing.spec.ts
PERF_FLEETWING=1 PERF_GATE=1 PERF_PAIRS=1 PERF_LISTENING=1 \
  PERF_DEVICES=7 PERF_SPEAKERS=3 PERF_LOCAL_BROWSER_PROCESSES=2 \
  PERF_SECONDS=30 PERF_WORKLOADS=video \
  npx playwright test -c playwright.performance.config.ts
```

Repeat with `PERF_FLEETWING=0` on the same host for the comparison. Use
`E2E_NODE_FLEETWING=1` with the existing native node browser fixture to
exercise guest admission, chat, media and room closure with the switch on.
