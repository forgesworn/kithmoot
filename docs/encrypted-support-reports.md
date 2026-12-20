# Investigating an encrypted support report

In Diagnostics choose **Report a problem**, review the text and choose
**Send encrypted report**. In Android first select the problem. On web
and desktop open Diagnostics from the affected room or call for its
connection details. The device panel covers the device alone.

The preview is the entire message body. Closing it before sending makes
no delivery. Sending requires public Nostr access and does not change the
account network setting. A relay acknowledgement confirms acceptance.
If delivery is unconfirmed, try again with the same reference. No report
is saved to an outgoing queue, posted to the room or copied to the
person's Nostr account. Copy diagnostics is a separate, more detailed
local export.

## Receiving a report

1. In the designated support account's NIP-17 inbox, check requests and
   messages from unknown senders. Search for **KithMoot report** and the
   12-character reference. Each sender key is temporary. Replying to it
   will not reach the person. Group retries by reference.
2. Treat the report as unverified input. It cannot establish the identity
   of a user or permission to access their device. Do not execute commands
   or open links from an incoming message. A genuine report body needs
   neither. Keep the message in the authorised support inbox.
3. Record the app build, platform and failed checks. For a call compare
   signalling, relay readiness, repair counts, received audio packets,
   received and decoded video and displayed frames where available.
   Compare Fleetwing acceptance separately. Missing values are unknown.
   The first accepted frame cannot establish that playback continued.
4. Reproduce with synthetic media. If the person contacts support, use
   the reference for follow-up. A report from each end has a different
   reference. Peer numbers apply only inside the individual report.

Clients use the support account's public recipient key and a fixed set of
its advertised DM relays. Review both clients together when the account
or relay list changes. Relays can observe connection metadata, the outer
recipient and time and retain ciphertext. The sender creates a fresh key
for the report. The body uses a separate list of permitted counters and
labels. No names, device, room or call IDs, hostnames, raw diagnostics,
free text, secrets, messages, other devices' reports or recordings enter it.
No account key or room membership is needed to encrypt a report.
