# Calls that a room's node forwards

Experimental, and off by default. Not qualified on real networks, on separate
machines, in a packaged desktop app or on Android.

In an ordinary call every device connects to every other. Here each device
keeps one connection, to its room's own node, and sends one encrypted copy of
its microphone, camera and screen. The node passes the copies on. It cannot
open them, and both ends of each connection must be on the room's own TURN
relay before anything is sent. If this fails the call waits or stops. It never
goes another way.

[forwarded-rtp.md](forwarded-rtp.md) describes the media format, admission and
the trials that came before this.

## When it is used

All of these, decided when the room is made:

- the node's configuration sets `callForwarding`
- the app was built with `VITE_FORWARDED_CALLS=true`
- the room has an end, and is neither a Veil room nor one moved to the node

The room then reserves a forwarder for its whole life. The node tells each
admitted device so in its access answer. The app saves that and opens no direct
connection in the room from then on, whatever it was built with. All other
rooms work as before.

## Who does what

| | |
| --- | --- |
| A device on the call | Finds a way to the relay, asks for a place, opens each audience it is approved for and recovers. `app/src/forwarded-rtp-engine.ts` |
| The keeper | A device that holds the room's key. It invites whoever is on the call, approves an audience, renews the approval and replaces the audience when somebody comes, goes or is removed. `app/src/forwarded-rtp-rounds.ts` |
| The owner's other devices | Agree which one of them keeps the call. `app/src/forwarded-rtp-turns.ts` |
| The room | Follows what the room shows about this device and starts or stops the parts above. `app/src/forwarded-room-call.ts` |

An audience is a fixed list of devices with fresh keys and fresh connections.
Any change to the list makes a new one, so nobody who left holds a key to what
comes after, and nobody who arrives holds one to what came before. The node
ends the old audience before it starts the next. That leaves a short silence,
about 0.4 s with two or three people on one computer.

An approval lasts at most 270 seconds and never longer than the access of
anybody in it. The keeper renews it with 110 seconds left.

## What the room's relay allows

A connection to the room's relay may hold 16 subscriptions and send 120 frames
a minute, and the room's own connection carries chat, files, boards and
presence. The keeper's messages therefore use a connection of their own.

Call messages are not stored. A device that misses one asks for it again.

## Known gaps

- With none of the owner's devices in the room, nobody can approve a new
  audience. The next change to the call ends it, and it ends anyway when the
  approval runs out. The app says so.
- Rooms without an end cannot use this.
- Drawing on a shared screen is not offered.
- Every arrival interrupts everybody briefly.

## Checking it

`test/forwarded-room-call.spec.ts` drives the built app in Chromium against a
disposable paired node behind its own TLS front, with generated sound and
pictures. It covers joining, leaving, removal, two owner devices, paging, two
shares with sound and a third that waits. It needs checked `spry-node` and `wok-roomd` binaries and the built
library.

```sh
npm run build:lib
E2E_FORWARDED_CALLS=local-only VITE_FORWARDED_CALLS=true \
E2E_NODE_SPRY_BINARY=/absolute/path/to/spry-node \
E2E_NODE_SHELTER_BINARY=/absolute/path/to/wok-roomd \
npx playwright test --config playwright.forwarded-calls.config.ts
```

With a desktop build (`npm --prefix desktop run build`, same setting) and
`E2E_FORWARDED_DESKTOP` naming an Electron executable, one person uses the
desktop app, unpackaged.

`E2E_FORWARDED_CALLS_SECONDS` sets how long the call is held. Above 300 it
crosses a relay login renewal. One computer says nothing about capacity.
