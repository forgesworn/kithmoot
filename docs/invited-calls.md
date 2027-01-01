# Private calls by invitation

## Set up once as the host

For an ordinary room, pair a **standard Spry node** that your guests can
reach over the internet. In Spry, choose **Pair with KithMoot**. Open the
pairing link yourself, or paste it in **Settings → Calls → Your Spry node**.
Keep that link private. Give guests the **room invitation**.

Open a room you made, new or saved, on the device that holds its original
inviter key. The app offers the relay to the room automatically. This also
works if you pair after creating the room. The ordinary room keeps its ID,
invitation, message history and chat relays. If someone else made the room,
you can offer your own paired Spry there under **Room info → Privacy and
connection → Share my call relay here**.

For a new private gathering, tick **Ask me before anyone joins** when
you create the room. Stay in the room to check each request. If you
already have a room, continue with its existing admission rules. Make
sure you trust everyone who still has access before sharing a relay.

A server saved under **Relay server** is personal. Its password stays on
your device. For guest access, pair Spry even if you also use a personal
server. If a saved server fails to connect two people, the app can try the
room relay for that pair. A working connection to another member carries on.
With **Hide my IP address on calls** the web and desktop apps try your
saved standby first if the primary cannot connect. If both fail, you can
approve the named host's relay. Guests can still use the paired relay.
A private Spry mesh that serves only paired devices cannot give unpaired
guests this access.

## Join and share

1. Open the room invitation. Share it only with people you trust. Someone
   who receives a forwarded link may be able to join.
2. Join the call and turn on the microphone or camera you want to use.
   Your device asks for permission when it needs it. With **Hide my IP
   address on calls** enabled, approve the named host only if you are happy
   for that person to see your network address. Declining keeps chat open.
3. Choose **Screen share** and confirm what to share in the system picker.
   Stop sharing when you finish. People in the call can capture what they
   see and hear.

With ordinary direct connections, people in the call can learn one
another's network addresses. **Hide my IP address on calls** is a choice
on each device. A person who runs your relay can still see your address.

For signed audio, video and screen sharing throughout the group, have
everyone turn on **Settings → Calls → Require Fleetwing for calls
(experimental)** on compatible devices and reopen the room. When only
one person requires it, that person's connections use signed media. Two
other participants on the default setting can still exchange ordinary
WebRTC media with each other. See the [compatibility
notes and security review status](fleetwing-calls.md) before relying on it.

Each admitted device can request a short-lived call login. The app keeps
the room's access grant separately so the device can come back and request
another login. Closing a call does not remove someone from a room. A guest
who makes another room gets their own settings there. The host's pairing,
password and room grant do not follow them.

## How long guest access lasts

On standard Spry the call login lasts **up to five minutes**. A registered
device can request fresh logins for that room. Its registration lasts up
to 30 days and can renew as the device uses the grant. A current member
can also vouch for a newcomer while the owner is away. This gives the
newcomer up to 24 hours before the owner's app must register the device.
A copied TURN login is a bearer credential. Treat it as private for its
whole lifetime. See [Spry's access rules](https://github.com/forgesworn/spry-turn/blob/main/docs/api.md#room-grant-paths).

For a standalone HTTPS node running Spry 0.5.9 or later, use
`SPRY_ROOM_SEAL=required` so the node always checks device registration.
Use `SPRY_LIVE_REVOCATION=true` to stop current allocations when you
remove access. Use a dedicated listener and secret with public mode off.
These are settings for the operator. Check [Spry's live revocation
instructions](https://github.com/forgesworn/spry-turn/blob/main/docs/standalone.md#stop-forwarding-when-access-is-removed)
before changing an existing service. Restarting interrupts calls and
transfers. An older app without a device key cannot use a sealed grant.

Removing a participant drops the device keys the sharing app has seen
for them in that visit. A device it has never seen may remain registered.
Withdrawal needs to reach the node. Confirm it there. Without live
revocation an issued login may keep working until expiry. For a firm
cut-off, revoke the grant on the node, replace any link the person can
reuse and check who still has access to the room. A participant who has
kept copies of chat or media keeps those copies. See the
[protocol](protocol.md) for device keys and relay offers.

## If chat must use your server too

Pair **Your KithMoot node** in **Settings → Calls**. Use a node room for
private hosting of both chat and calls. For an existing ordinary room the
original owner can choose **Move room to your node** in Room info. Finish
the call first and read the move confirmation. Other devices need admission
at the destination. Pairing a call relay alone leaves chat where it is.

## Plan relay capacity for a group

A six-person mesh has 15 pairs. If both ends of every connection need a
relay, each person needs paths to five others. Browsers may also allocate
several candidates per connection, especially while joining or renewing
logins. Test with the group size and networks you expect.

In a six-person TLS-only test with Spry 0.5.9 we reached the default
allocation limit and then ran out of relay ports. Even a pool of 128
allocations and 24 per user hit a quota on renewal. The longer loopback
test uses 256 relay ports, 256 total allocations, 48 allocations per user
and 320 TCP connections. Choose limits to suit your bandwidth and abuse controls.
Check the firewall covers the relay port range as well as the listener.

## When direct calls fail

For networks that block UDP, run TURN over TCP and TLS. Give the standard
Spry node a reachable HTTPS address. For TLS on port 443, route
`turn.<node-host>:443` to the TURN TLS listener with a certificate for that
name, then enable `SPRY_TLS_443=true`. Advertising the address does not
create a listener or open a firewall. See [Spry's standalone setup](https://github.com/forgesworn/spry-turn/blob/main/docs/standalone.md)
and the [WebRTC transport requirements](https://www.rfc-editor.org/rfc/rfc8835.html#section-3.4).
Test the call from outside the host network. A network that permits only
inspected web traffic may still block TURN on port 443.

In an ordinary room without a configured relay, open **Settings → Calls →
Public call relays** before joining. Turn on discovery, select an operator
you trust and press **Check and use**. If you already have a list of
operators on this device and a call stalls without a relay, select
**Choose a public relay for this call** and **Check and use for calls**.
A successful check lets the call retry with your microphone, camera and
screen share still open. A fresh search requires leaving the call first.
With **Hide my IP address** on, a device that cannot start a call can
choose a relay before trying again.

Public discovery is optional. This device remembers a successful choice
for other calls where it has no relay. Each guest can choose their own
operator. A room relay awaiting your approval takes priority. Private
node rooms and devices with a paired or manually saved relay do not switch
to public discovery when their relay fails. Availability depends on the
operators advertising to your Nostr relays. If no reachable relay is
available and direct connections are blocked, chat can continue but the
call cannot connect.

A TURN operator can see network addresses, timing and traffic volumes.
WebRTC encrypts the audio, video and screen sharing between the endpoints
on these mesh calls. TURN forwards those encrypted packets. It cannot hide
metadata from its own operator. See [call privacy](2026-10-26-call-privacy-and-one-click.md)
and [Fleetwing](fleetwing-calls.md) for the additional signed media option.
