# Calls when you are both behind a VPN

For two or a few people who want a KithMoot chat, voice or video call
while each of them is on a VPN, a mobile network or another restrictive
network. The same guide is on the website at
[kithmoot.app/calls-behind-vpn/](https://kithmoot.app/calls-behind-vpn/),
an unlisted page that search engines are asked not to index
(`site/calls-behind-vpn/index.html`). Keep the two in step.

## Why a call needs a relay here

KithMoot calls normally try a direct connection between devices. A VPN,
firewall or shared connection can block that path. In that case you need a
reachable TURN relay. If the network also blocks TURN over TLS on port 443,
chat may still work while calls cannot connect.

KithMoot's makers no longer run a public call relay. Ours closed on
8 November 2026 (see the privacy notice, section 4.5). The relay has to
come from you, the room or one of its members.

WebRTC encrypts the call between devices. A TURN relay forwards the
packets without the keys to hear or see the call. It
does see the IP address each device connects from (with a VPN, the VPN's
exit), the call's timing and how much data it carries.

## Choose a relay

If everyone is behind a VPN, use a server outside those networks that
each device can reach.

1. **The room starter's Spry node.** Pair a standard Spry node under
   **Settings → Calls → Your Spry node** on the device that started the
   room. Open any new or existing room you own there. Guests can use the
   original invitation and get temporary relay logins automatically. Your
   pairing and saved password stay out of their settings. In another
   person's room, choose **Share my call relay here** under **Privacy and
   connection**.
2. **The room starter's desktop app.** If one of you uses the desktop app
   on home broadband and can turn their VPN off for the call, they can run
   the relay built into the app under **Settings → Calls → Call relay on
   this computer**. It is off until they turn it on. New and existing
   rooms they own share it, so guests set nothing up. It asks the router to open its ports
   (UPnP or similar), so the host turns their VPN off for the call. It
   can't run behind a second router, or where the internet provider shares
   one address between many customers. The page says which. Once
   another person is in the room, **Check from another device…** confirms
   they can reach it. People who use it see the host's internet address,
   and the host's relay sees theirs. For two Windows PCs,
   [A one-to-one call between two Windows PCs](windows-calls.md) walks
   through it step by step.
3. **A relay server with a login for each person.** Either a small relay
   one of you runs ([Your own relay for a one-to-one
   call](private-call-relay.md)) or a managed TURN service. Each person
   gets their own login, usually as a connection file, and keeps it
   private. Either can cost money.
4. **Public call relays.** Before you join, or after leaving a stalled
   call, you can turn on discovery under **Settings → Calls → Public call
   relays**. Choose an independent operator you trust with your IP address
   and call timing. This is optional. Each person who needs it chooses on
   their own device.

For private hosting of chat and calls together, use **Your KithMoot node**.
The owner can also move an existing room to a node. Pairing Spry alone
leaves the room's chat settings unchanged.

## Each person, before the call

These are the web and desktop labels.

1. Use a current Chrome, Firefox or Safari at
   [kithmoot.forgesworn.dev/j/](https://kithmoot.forgesworn.dev/j/), or the
   desktop app from [kithmoot.app/downloads/](https://kithmoot.app/downloads/).
   On iPhone or iPad, use Safari. No account is needed to join.
2. If you were given a relay login (option 3 above), open **Settings →
   Calls → Relay server**. Choose **Import a connection file…** and pick
   your file, or type the addresses, username and password you were given.
   Nothing is saved until you choose **Save**.
3. Once it's saved, choose **Test**. It contacts only the relay and uses
   no camera or microphone. Don't go on until it passes.
4. **Hide my IP address on calls** requires a working relay. If someone in
   the room offers theirs, check the name before you agree. The operator
   sees your network address. With this setting off, people on the call may
   also see your address.

On Android, the relay is under **Settings → Calls**. If there is no
import option, enter the details from the file by hand.

## The person starting the room

1. Open your existing room, or choose **Start a room**. For a new
   private gathering, tick **Ask me before anyone joins** because invite
   links can be forwarded. Then choose **Start a room** again.
2. Choose **Copy invite link** and send it privately. Never put a relay
   password in a link or in the room's chat. KithMoot never adds one.
3. If your room requires approval, stay in the room to let people in.

## Joining and calling

1. Open the invite link, or choose **Open an invite link** and paste it.
   Type the name others will see.
2. If the room asks before anyone joins, you can preview your camera and
   test your microphone, then choose **Request to join** and wait to be
   let in.
3. Either person chooses **Start call**. The others get a ring and choose
   **Answer**, or **Join**. Answering turns the microphone on and leaves the
   camera off. Turn the camera on with **Camera**.
4. Choose **Screen share** and confirm what you want to show in the system
   picker. Stop sharing when you finish.

## When it doesn't work

- **The relay changed while a room was open.** Pairing Spry can take effect
  in an open room. If you changed a manually saved relay, reopen the same
  room to use the new settings.
- **Test fails, or the call starts but never connects.** The VPN may be
  blocking UDP. Try another server or protocol in the VPN app. A relay that
  offers only UDP can't help on a network that blocks it. One with a
  `turns:` address on port 443 can; [Your own relay for a one-to-one
  call](private-call-relay.md) explains what that needs.
- **Safari refuses the relay.** Safari needs a UDP or TLS (`turns:`)
  address. A relay offering only plain TCP is refused.
- **The room won't load or messages don't arrive.** Public Nostr relays
  sometimes rate-limit a VPN exit address that many people share. Switch to
  another VPN server and reload.

## Passing this to someone else's AI assistant

The labels in bold are the app's exact wording. A connection file holds a
password. Keep its contents out of chats, logs, issue reports and an
assistant's memory.
