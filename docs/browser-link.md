# Browser Link carrier

The browser carrier is rebuilt from published Link source. Settings → Bothy
connection explicitly starts or resumes it and pairs a current `bothy:` code.
The account, random transport seed, relay addresses and returned route records
live in one sealed IndexedDB record under a non-extractable AES-GCM key. No
pairing capability is persisted. Sign-out and account changes stop the engine;
Forget this browser removes its local pairing and any private Link device
grant after the existing retirement checks pass. Device access applies to
every account using this profile. See [private relay for travel](existing-room-mls-chat.md#private-relay-for-travel)
for setup and revocation. The release pin below predates grant support.

Pairing prepares a carrier and does **not** change an existing room's transport
by itself. Explicit [Bothy room activation](browser-room-activation.md) now
provides scoped text routing, persisted grants and withdrawal, and cross-tab
closure of public room pools. Its current scope is ordinary main-chat text,
presence and control before the first rekey; it does not provide calls,
new invitations, quiet rooms or ungranted channels/epochs. The separate
[MLS room custody preview](browser-mls-room-custody-preview.md) remains
development-only. A connection is not a claim that a room is anonymous or
using MLS. The Link relay can observe network addresses,
connection timing and volume. This vault is not rollback protection.

## Lifecycle and transport boundary

`BrowserLink` holds an exclusive Web Lock for the entire endpoint lifetime.
Another tab refuses promptly. Repeated resume calls share the active engine;
stopping invalidates callbacks immediately and holds the lock until shutdown
and pending mutations finish. The release promise waits for the browser's
actual lock release, including Firefox. Browsers without Web Locks refuse.

`BrowserLinkRelay` uses only the exact event address derived from a verified
paired card. Its callback socket feeds the existing NIP-42 signer gate and
never creates a native WebSocket to that virtual address or a fallback relay.
Each instance has one room and bounded kinds. Requests require exact `#d` and
kind filters, including event-ID readback. Writes await the box's `OK`; a
disconnect refuses pending writes. The selected event address and route are
captured when the carrier is created; changing the caller's record cannot
retarget its authentication, publication, delivery attribution or reconnect.
Subscriptions retry that same route with backoff. A declined signer is latched
until an explicit new connection.

`BrowserLink.request` passes the typed request to the Rust route allowlist.
The engine owns route/method, body, authorization, content-type and response
bounds. Binary bodies, bare refusal status and `witnessRefused` survive intact.
Late responses are refused after the browser carrier stops.

## Pinned browser assets

The local MLS candidate uses Link commit
`9076195e7a6e3173a58efd8c76b05705bccfdeb7`, the same source as the Android bridge.
The SHA-256 of `app/public/link-web/manifest.json` is
`aae8651588340fd1f2d1c0ddea6bcf68340f412e0b9b1b397b85880905d0acc8`.
The manifest covers the JS module, imported snippet, WASM and both declaration
files. The app loads these runtime assets from its own origin on connection.
The JS and WASM URLs include the source revision. The service worker excludes
Link from precaching.

To reproduce this candidate, run
`scripts/rebuild-link-web-linux.sh "$LINK" "$NEW_OUTPUT"` from the Vennel
qualification checkout. Supply a Link checkout containing that commit and a
new output path. The script pins the Linux toolchain and compares two builds.
Compare the entire output tree with `app/public/link-web` using `diff -qr`.

For a subsequent release, review the complete package and its build evidence.
Update the assets together, `version` in `app/src/browser-link-runtime.ts` and
`manifestSha256` in `scripts/check-link-web.mjs`. Verify the source package with
`node scripts/check-link-web.mjs`. After each `npm run build`, run
`node scripts/check-link-web.mjs app/dist/link-web` on the emitted files.

## Validation

- `npm test`, `npm run typecheck`, `npm run build`.
- `npx playwright test -c playwright.link.config.ts`: real IndexedDB and Web
  Locks, two tabs, release/reacquire, page closure and local forgetting, in
  Chromium, Firefox and WebKit. CI runs these alongside the MLS vault checks.
- `LINK_BOTHY_CONTROL=http://127.0.0.1:… LINK_TEST_RELAY=wss://… node
  test/browser-link-live.mjs`: Vennel's claimed G5 Bothy fixture and real Link
  relay. It uses a disposable fixture keeper and a fresh guest signer, not user accounts.
  Pairing, authenticated event roundtrip, a scoped guest grant and revocation,
  bare witness-route refusal, and resume after a Bothy restart are asserted.
  The native-WebSocket frame monitor has a positive control before measuring
  zero Nostr `REQ`/`EVENT` frames during both participants' carrier traffic.
  Only booleans, counts and status numbers are printed; no capability, route
  secret, key or message content enters a receipt.
- `LINK_TEST_APP=https://localhost:…/j/` with the same fixture variables and
  `node test/browser-link-app-live.mjs` drives the built app's visible extension
  sign-in, Settings pairing, code clearing, close and reload/resume controls.
  Ordinary profile/account WebSockets are blocked in this local UI test. The
  local Vite certificate is accepted by its test context; the carrier test
  above separately retains normal TLS checks.

The live test serves a real loopback page: intercepted synthetic test origins
trigger Chromium's local-network access checks when their WebSockets reach a
loopback relay. TLS certificate checking remains enabled. This is desktop
Chromium lab evidence, not real-device, production, cross-client MLS or the
withdrawn September built-room acceptance.
