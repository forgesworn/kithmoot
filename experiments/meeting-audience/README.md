# KithMoot audience meeting prototype

A local audience page with optional live video, moderated chat and a signed poll.
Yes/No, True/False and longer lists use the same option IDs and tally format.
The prototype runs on loopback with its own SQLite state. The audience page
connects only to that server.

## Open the demo

Use Node 24 or later from this directory.

```sh
npm ci
npm start
```

Open the Audience, Voter, Writer and Moderator links printed in the terminal.
All of the demo passes are synthetic. The example asks a seven-option question
and closes two minutes after launch. Use the Voter link to prepare a ballot
and choose one answer. The results show all seven totals and verify the host
signature. The Writer link can post to the same audience stream. The Moderator
link can hide a message for all readers or mute its writer. Stop the demo
with Ctrl-C to clear that run's state.

## Watch a local Sapflow programme

For a disposable public test programme already publishing to a local Sapflow
server, supply the HTTP port and one event ID when starting the demo.

```sh
SAPFLOW_PORT=8888 SAPFLOW_EVENT=event-rehearsal npm start
```

Choose **Watch with sound** to load the player and request live video. Use
the video controls for volume and fullscreen. **Back to live** resumes near
the live edge after a pause. **Stop watching** releases the media and leaves
chat and the poll open. Joining the audience requires no capture permission.

The watch panel and media route are absent by default. This loopback
prototype gives anyone who can reach the page access to the selected
programme. It has no viewer authorisation. Keep private meetings off it.
Use an event ID starting with `event-` followed by 1–122 lowercase letters,
digits or hyphens. The server reads only that event's playlists and MP4
fragments from 127.0.0.1. It sends no browser credentials to Sapflow,
follows no redirects and stores no media cache. Overlapping requests for
the same object share one read, including the exact playlist query string.
The route removes the entry before sending the complete object. Each new
request after that starts a fresh read. The last departing viewer cancels
an unfinished read.

Each event allows 96 distinct reads and 8,192 open media responses. It
counts up to 64 MiB of shared payloads, including objects still being
sent. The per-object limits are 512 KiB for playlists and 8 MiB for MP4.
These limits exclude HTTP, socket and runtime overhead. The source gets
20 seconds to complete. Each viewer socket has a 25-second idle timeout.
A full or failed read returns 503. Missing objects return 404. The player uses local hls.js 1.7.4
([Apache 2.0](https://github.com/video-dev/hls.js/blob/v1.7.4/LICENSE))
with a native HLS fallback. No peer assistance is enabled.

## Data and trust boundaries

- Watching the chat establishes one receive-only event stream. Writing is an
  explicit separate request using a meeting-scoped chat pass. Slow readers
  reconnect using a cursor, with a bounded snapshot as fallback. The active
  chat buffer lives in memory. A complete service restart clears that buffer.
- The issuer checks a synthetic eligibility pass and signs one blinded
  credential scoped to this poll. A browser that has claimed a credential
  submits only the credential and its selected answer. The issuer and ballot
  stores are separate SQLite files. The ballot store records only a random
  serial, option and receipt.
- The issued response and the accepted vote can be recovered after a lost
  reply. Reusing a spent token for the original choice returns the same
  receipt. The vote store rejects a changed choice. After the deadline the
  host signs the committed totals and stores that exact signed result.
- The browser checks the host key supplied by the viewer's explicit link.
  The host signature authenticates the operator's tally. A single operator
  controls eligibility and tallying in this prototype. An operator can still
  observe connection IPs and timing. A deployment that needs protection
  against operator correlation must arrange separated issuance and redemption
  and qualify its admission policy.
- The browser uses the pinned RFC 9474 blind RSA library locally. The issuer
  uses Node's native RSA operation and checks its result with the public key.
  Tests compare that result with the reference library.

## Verify

```sh
npm test
npm run test:browser
ulimit -n 8192
npm run rehearse
```

The browser test needs Playwright Chromium and WebKit. For the rehearsal,
provide `TMPDIR` for temporary SQLite files under your workspace. An opt-in
smaller run can use `KITHMOOT_AUDIENCE_VIEWERS=40`.

The default rehearsal connects 2,000 readers, issues 2,000 credentials with
readers attached, then casts 2,000 ballots across seven answers within five
seconds while 20 different writers post. It reconnects 200 readers during the
burst and requires all 40,000 deliveries. After restarting the service with
the same poll keys and SQLite files it retries all 2,000 ballots and checks
that the signed tally and receipts remain identical.

This serves a standalone audience page for local qualification. Integration
with the KithMoot room experience, actual eligibility, TLS, a public origin
and physical mobile devices each need their own qualification.

## Rehearse programme delivery with chat and voting

Start a continuously publishing, disposable Sapflow event with two-second
segments on the same machine. Use the event name and port from that
publisher. Allow enough descriptors for both ends of the chat and media
connections. From this directory run

```sh
ulimit -n 16384
SAPFLOW_PORT=8888 SAPFLOW_EVENT=event-rehearsal KITHMOOT_AUDIENCE_SEGMENTS=30 npm run rehearse
```

Omit both Sapflow variables for the original chat and voting rehearsal.
The optional media test requests 2 to 30 consecutive whole segments
(default 2). Each HTTP reader warms one connection, checks each playlist
for the chosen segment and hashes every initialisation and media response
against an independent read. A control reader selects the next segment in
sequence. Its origin requests finish outside the measured bursts.

The report counts upstream requests for each burst and measures completion
from the start of the burst, including client-side hashing. Readers run in
one Node process alongside the server. This tests synchronised demand.
It cannot establish decoded playback, real network costs, de-synchronised
arrival patterns or the supported size of a meeting.

## Rehearse the full video path

Use Node 24, OpenSSL, FFmpeg 8.0.1, Playwright Chromium and a local
[Sapflow checkout](https://github.com/forgesworn/sapflow/tree/8546dd3abdd682e282ee73a53794096adcf52f08).
From the KithMoot repository root, with that checkout alongside it, run

```sh
(cd ../sapflow && cargo build --locked --release -p sapflow)
npm ci
npm run build:lib
npm --prefix experiments/meeting-audience ci
npm --prefix experiments/meeting-audience run build
KITHMOOT_SAPFLOW_BIN="$PWD/../sapflow/target/release/sapflow" \
  npx playwright test -c playwright.programme-capture.config.ts \
  --project=chromium --project=chromium-mp4 -g 'through Sapflow'
```

The test starts a disposable Sapflow server and a local TLS terminator.
A synthetic KithMoot programme travels through a single-use ingress ticket
and one RTMPS publisher. Ten separate browser contexts on one machine
join before publication. Each checks advancing frames, alternating picture
levels and changing frequencies in each stereo channel over a common
15-second window with hardware output disabled. The test also checks
chat delivery, pause and return to live, release of media requests and
rejoining. The narrowest viewport is 320 CSS pixels. The synthetic source
does not exercise room consent or a live panel.

To put HTTP demand on the same programme while measuring the ten players,
run the Playwright command above with `KITHMOOT_AUDIENCE_HTTP_READERS=1990`
and `ulimit -n 8192`. The extra readers fetch seven consecutive whole
segments. Only the ten browser contexts decode media. The synthetic HTTP
readers use the same loopback origin and programme. They have no chat
subscriptions in this test. Use the separate voting rehearsal above for
the combined HTTP, chat and vote checks.

See [programme measurements](../../docs/programme-listening.md) for the
observed results and open qualification work.

## Rehearse a moderated screen switch and withdrawal

Use the prerequisites and builds above. From the root, run the Chromium
meeting test with the local relay. The desktop preview is unused and
the environment variable skips its second build.

```sh
ulimit -n 16384
KITHMOOT_SAPFLOW_BIN="$PWD/../sapflow/target/release/sapflow" \
  E2E_DESKTOP_BASE_URL=https://localhost:4174/j/ \
  npx playwright test test/meeting.spec.ts --project=chromium \
  --workers=1 -g 'moderated stage reaches'
```

The moderator promotes two synthetic presenters. Both share their screens
and approve the broadcast on their own devices. The test uses the existing
Go live controls with a dummy channel ID and a disposable local receiver.
No stream goes to YouTube. Ten players check the first picture and sound,
then the second. Set `KITHMOOT_AUDIENCE_HTTP_READERS=1990` to request seven
successive segments during the switch. The extra readers stop before
withdrawal.

One player pauses with buffered video. The selected presenter withdraws
permission. The local receiver calls `meeting.endProgramme()` on abort or
publisher exit. This permanently closes the audience route for this
meeting process. A viewer needs a connected event stream to start playback.
Losing the stream clears the player. Reconnection requires a fresh click
if the programme is still available. The test checks the players, a
previously delivered fragment, reload and a new chat message.

The standalone demo has no link to a producer's consent signal. Operators
must supply that link before using this outside a rehearsal. The signal
cannot recall copies already delivered or stop access to a separate origin.
