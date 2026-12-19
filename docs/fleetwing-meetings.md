# Private meetings with Fleetwing

This opt-in KithMoot browser preview is for local rehearsals with synthetic
media. It reuses KithMoot’s realtime Opus and VP8 pipeline and the signed
profile in [Fleetwing 0.1.0](https://github.com/forgesworn/fleetwing/releases/tag/v0.1.0).
It has its own entry point, separate from the usual room links, account,
node and app. It makes no changes to their encryption or routing.

## Run a rehearsal

Use Node 24 and current Chromium on one computer. From the repository root
run the following commands.

```sh
npm ci
npm run build:meeting
npm run meeting:local
```

For a two-person meeting use `npm run meeting:local -- --pair`. The commands
bind the moderated meeting to 127.0.0.1 port 8781 and the paired meeting to
port 8782. The build retrieves the pinned browser archive over HTTPS and
checks its SHA-256 before extraction. Set `FLEETWING_ARCHIVE` to a previously
downloaded copy for an offline build after installing dependencies.

1. Open the printed URL in Chromium, give a name and select the temporary
   Host file shown in the terminal. Choose the maximum duration in minutes
   and open the meeting. Start with your microphone and camera off.
2. Open the **same URL** in a second browser window on this computer.
   Select **Check again** if you opened it before the host. Give a name.
   In paired mode select the Guest file. In moderated mode leave the
   file empty. Choose **Request to join**.
3. Compare the device code separately before choosing **Let in**. A name
   can be copied. Paired participants can present. In moderated mode
   raise a hand and use **Make speaker** or **Move to audience**. A
   listener can still read and send chat. **Remove** withdraws access.
4. Try the microphone, camera and screen separately. Prefer sharing one
   window. Screen sound is off. Choose **Play sound** if autoplay is blocked.
5. **End for everyone** and check for **Meeting ended**. Reload the same
   bookmark to see the closed state. Reopen for a fresh occurrence.
   Ctrl+C stops the local server and removes the temporary files. A hard
   process kill can leave temporary files behind.

Use headphones with real microphones. Do not load a Nostr account key or
use sensitive content. Anyone with the Host file can run a meeting on
that service. The local command creates disposable files for one process.
Its bookmark lasts only for that process.

## Operator interface

A separate process serves one series. For a persistent test configuration,
generate a dedicated file on the host’s own computer outside the checkout
using `node scripts/meeting-key.mjs /private/path/host.json`. The command
prints the public key and refuses to overwrite a file. The paired guest
runs it separately. Exchange public keys using an authenticated channel.
Only the public keys belong in server settings.

```sh
ORIGIN=https://meet.example OWNER='replace-with-host-public-hex' PORT=8080 node server/meeting.mjs
```

Replace the placeholders before running. Set `PAIRED` to the second public
key to restrict admission. Terminate HTTPS on a dedicated trusted origin,
preserve the Host header and forward the WebSocket upgrade at `/call` to
loopback. Disable caching, recording and request logs. The static route
only serves the built page, JS, CSS, Wasm and notices. The browser needs
no CDN, public relay, STUN, TURN, WebRTC peer connection or other origin.
HTTPS proxies can still block WebSocket upgrades. A stalled TCP connection
can delay audio behind video. The preview does not try another route.

The stable URL ends with `/#HOST` or `/#HOST.PAIRED` using full lowercase
public keys. For an optional weekly hint append two dots and a ten-digit
Unix start time to HOST in moderated mode, or one dot and that time to
PAIRED in paired mode. The display repeats every seven days at the same UTC
time. A date cannot open a meeting. The host signs a fresh occurrence each
time. The server exposes the configured public keys and whether a meeting
is open. The bookmark contains no decryption key.

## Wire and lifetime

- A short availability check closes before joining. Each participant then
  uses one same-origin WebSocket for admission, chat and media. At most 12
  devices including 5 publishers share one occurrence. Waiting sockets
  expire in two minutes and receive no roster, chat or frame keys.
- Control events use local kind 20262 and a fixed
  `kithmoot/meeting/fleetwing-signed-v1` envelope. These events stay on
  this connection. The origin checks the owner signature, random socket
  challenge, fresh 32-byte occurrence and signed hard deadline up to four
  hours. In paired mode the second identity signs its ephemeral device key,
  challenge and occurrence. Every browser verifies the owner signature and
  its own fresh seat before accepting an increasing roster revision.
- The host refreshes authority every ten seconds. The server and clients
  stop after 45 seconds without a fresh signed update. A lost host socket
  suspends forwarding for up to 20 seconds. The same tab can sign a new
  challenge and revision. Re-enable capture explicitly after recovery.
  A departed member also suspends forwarding pending a new roster.
  An explicit end, hard expiry or process exit retires the occurrence.
  The end acknowledgement covers the running server’s in-memory session.
- The browser uses [NIP-44 v2](https://github.com/nostr-protocol/nips/blob/master/44.md)
  boxes for names, chat and track grants. Device signatures cover the
  recipient ciphertexts, occurrence, revision, sequence and operation.
  Clients verify before decrypting and discard earlier sequences. Each roster
  change replaces the media grants, including on promotion and demotion.
  There is no message archive, delivery receipt or catch-up after disconnect.
- A track has a fresh 16-byte ID, 32-byte base key and private Ed25519
  seed. Only the base key and verification key go into recipient boxes.
  The Fleetwing signed binding uses suite 4, the occurrence, roster
  revision, track ID and the first eight ID bytes as the big-endian KID.
  Track metadata is UTF-8 `kithmoot/meeting/v1/` followed by `mic`,
  `camera` or `screen`. A binary message contains the track ID then
  the signed frame. Its encrypted payload contains key flag (one byte),
  timestamp (float64 integer microseconds), duration (uint32 microseconds)
  and one codec chunk. Multibyte values are big-endian. The receiver uses
  the signed grant for that source. Invalid frames never reach the decoder.
  A failed media probe permits encrypted chat only.
- The relay sees addresses, public keys, membership, roles, publication
  types, timing, lengths and ciphertext. Trust the operator serving the
  browser code. A changed client could read credentials and plaintext.
  An admitted person can record content, and a browser cannot guarantee
  erasure. No independent audit, MLS properties, forward secrecy, network
  resilience, native client support or production readiness is claimed.

## Verify

```sh
npx vitest run server/meeting.test.mjs
npx playwright install chromium
npm run build:meeting
npm run test:meeting
PAIR=1 DEVICES=2 npm run test:meeting
DEVICES=12 SPEAKERS=5 MEASURE_SECONDS=310 npm run test:meeting
```

The browser test uses fake devices on loopback. It checks admission,
late-join history, media progress, sampled audio energy, mute, moderation,
removal, closure and a fresh meeting. Sampled tone activity cannot measure
speech quality or certify continuity. Repeat on the intended networks
and devices before relying on a meeting.
