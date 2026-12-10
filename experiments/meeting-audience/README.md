# KithMoot audience meeting prototype

A local audience page with moderated chat and a signed single-choice poll.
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
