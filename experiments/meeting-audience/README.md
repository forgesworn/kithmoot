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
follows no redirects and stores no media cache. There is a ceiling of
96 concurrent upstream requests. The player uses local hls.js 1.7.4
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

See [programme measurements](../../docs/programme-listening.md) for the
observed results and open qualification work.
