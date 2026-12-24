# Private invitations between paired devices

The Admin2 candidate supports an exchange between two devices already
paired to the same home. The home pass and initial pairing belong to
onboarding. A keeper authorises storage separately. Private groups start
off. Existing rooms and calls keep their current behaviour.

## Enabling the web and desktop screens

The app needs an Admin2 build with the pinned engine. Select
`VITE_MLS_INVITATION_PROFILE=admin2` when building; public releases hold
the switch and engine off by default. In a selected Admin2 build, go to
Settings → Relays → Private groups (MLS), where the switch starts off and
remembers the choice on this device. The account network remains a separate
choice. Turning the switch on leaves existing rooms and calls as they were.

The switch opens the Private groups settings and the device and restore
panel. Use a signed-in test account and enrol the device on the same home
as the other participant. Use New to create or join a group. An admin can
invite from the group's member list. Obtain the other person's public key
independently. Keep both apps visible while exchanging codes. Hiding the
window cancels this attempt. Use another device for a call or a separate
private channel when transferring text codes.

These screens support devices that are already paired. They do not issue
home passes or manage admin roles. An admin can begin an invitation, but
the home must also authorise storage from that device. A device without
that permission cannot finish adding someone in this flow.

## How the screens use the driver

Create one foreground exchange with
`BrowserMlsDeliveryDriver.pairedInvitation(routeId)`. If it is unavailable,
keep the invitation closed. Use the selected account, the paired route
and a current signer. Keep all transfer text out of logs, room composers
and persistent UI state.

1. The joining device calls `joinCode()`. Show the code privately. The
   inviter checks the target account, device, rendezvous key and home
   with that person before calling `issue(session, code, expiresAt)`.
   Supply expiry in Unix seconds.
2. The joining device selects the trusted inviter independently, reviews
   the invitation and calls `accept(text, expectedInviterPersona, name)`.
   Send the returned reply privately. The inviter calls `record(text)`.
3. Each side calls `compare()` after preparing or recording the reply.
   Show only that person's phrase. Each reads it aloud and types the
   other person's words. Call `decide(heard)` for explicit confirmation
   or `decide(null)` to reject. A typing error permits correction. A
   rejection ends the attempt.
4. After confirmation the inviter reviews a separate request for storage
   approval. The screen calls `registerAndAdd()`, which submits the request
   through this device's paired route and passes the matching signed
   receipt to Add. Without a receipt it stops. The joining device must
   confirm its words before it processes the Welcome.
5. Close the scanner and exchange on exit or changes to account, device
   or route. Clear previews and input fields. Start a fresh exchange
   after loss of the original code or reveal. Respect delivery suspension
   when the page is hidden or quiet.

The product screens share one delivery driver and one switch. The
development gallery is available only in development. Each action waits
for the current delivery round before using the same owner. Switching off
closes the dialog and drops outstanding comparisons. Local message history
remains subject to the rolling room limit.

## Browser checks

After building the selected distribution, run the paired screen checks
from the project root.

```sh
VMLS_ADMIN2_DISTRIBUTION=1 node_modules/.bin/playwright test \
  -c playwright.admin-invitation.config.ts -g 'paired product screens'
```

These Chromium tests use the built WebAssembly files, a scripted peer,
synthetic signers and a simulated transport. They cover both roles with
pasted codes, incorrect words, rejection, a missing receipt and switching
off before the receipt arrives. Verify both roles with actual devices and
a real home before release.

## Transfer format

Use `checkPaste(text, kind)` and `codec()` on the current exchange.
Keep the original invitation locally for every reply check. The three
canonical text forms are

```text
PG1:join-code:<persona>:<device>:<rendezvous>:<home>:<commitment>
PG1:invitation:<invitationHash>:<invitationBase64>
PG1:reply:<nonce>:<invitationHash>:<replyHash>:<replyBase64>
```

A join code is 338 characters. Its five fields and the revealed nonce
are each 64 lower-case hex digits. The hashes are SHA-256 over the
decoded invitation and reply bytes. The base64 limits are 16,384 and
65,536 characters respectively. The engine receives the original signed
invitation and sealed reply bytes. It verifies the invitation independently
of the transfer checks.

The join code fits in one QR symbol. An invitation uses the existing
`VMI2:A` frames. Each reply frame is `PG1:reply:<nonce>:<VMI2:R frame>`.
All parts must use the same reveal and identify the retained invitation.
The largest frame is 619 characters. Reassemble out-of-order parts and
ignore exact duplicates. Discard a failed scanner. Never reuse a join
code for a different invitation.

The web and Android unit tests share a digest over 290 text and frame
values. Test both roles with real cameras and signers, including refusal,
expiry, interrupted comparison and account changes, before release.
