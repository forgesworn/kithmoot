# Calls that a room's node forwards

Experimental, and off by default. Not qualified on real networks, on separate
machines or in a packaged desktop app. The Android app can take part, but has
done so only as an emulator on the same computer.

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
| The owner's other devices | Agree which one of them keeps the call. One that slept, or could not reach the relay, does not take the call back. `app/src/forwarded-rtp-turns.ts` |
| The room | Follows what the room shows about this device and starts or stops the parts above. `app/src/forwarded-room-call.ts` |

An audience is a fixed list of devices with fresh keys and fresh connections.
Any change to the list makes a new one, so nobody who left holds a key to what
comes after, and nobody who arrives holds one to what came before. The node
ends the old audience before it starts the next. That leaves a short silence,
about 0.4 s with two or three people on one computer.

An approval lasts at most 270 seconds and never longer than the access of
anybody in it. The keeper renews it with 110 seconds left.

## When something goes wrong

- A device gives its own relay login a new life every few minutes, on the same
  connection. A connection that loses the right to send for 30 seconds is
  closed by the forwarder, and that device is told to ask for a place again.
- A connection can look healthy and bring nothing. Each device watches for the
  sound and pictures that others say they are sending. It asks the node again
  after four seconds and starts over after twelve.
- A device looks for its way to the relay on every network interface it has,
  and goes on as soon as one has answered and nothing new has come for a
  moment. An interface that cannot reach the relay holds nobody up.
- When the forwarder is held up, what waits too long is dropped instead of
  being sent late: sound after one second, pictures after 0.3 seconds. It then
  asks for a fresh picture.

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
- An Android device keeps a call only while it is on it, or while the app is on
  the screen. Android may stop the app at any other time.

## Checking it

`test/forwarded-room-call.spec.ts` drives the built app in Chromium against a
disposable paired node behind its own TLS front, with generated sound and
pictures. It covers joining, leaving, removal, two owner devices, paging, two
shares with sound and a third that waits. It needs checked `spry-node` and `wok-roomd` binaries
and the built library.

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
crosses a relay login renewal. `E2E_FORWARDED_CALLS_PEOPLE` runs the tests
that take a group: one holds a call that long and lets somebody leave and
return, the other stops the forwarder's process for most of the time
(`E2E_FORWARDED_CALLS_RUN_MS` is how long it may run in every two seconds) and
checks that nothing is sent late. One computer says nothing about capacity.

An Android phone takes part when `ANDROID_SERIAL` names an emulator. The
Android repository's `scripts/check-rtp-emulator.py` boots a fresh one without
Google apps, installs its probe build and runs the command it is given:

```sh
python3 scripts/check-rtp-emulator.py /path/to/this/repository \
  npx playwright test --config playwright.forwarded-calls.config.ts -g "Android phone"
```

In one test the phone is a guest. In another it is the only device with the
room's key, so it keeps the call, and is then stopped for 45 seconds while a
browser of the owner's takes over. Both use the app's own call code without its
screens. The third, `-g "the Android app itself"`, opens the invitation in the
app and uses its own buttons to ask, join, mute, leave, return and be removed.
All use generated sound.

The app refuses a node at a private address, so the test gives the node a public
one that exists only inside the emulator, trusts the test's certificate there,
and blocks everything else that the emulator might send.
