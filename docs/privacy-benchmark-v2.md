# Privacy benchmark, edition 2 draft

Reviewed 11 December 2026. This is a product rubric for ordinary private
communication. It asks what a contact, app provider, infrastructure operator,
or nearby observer can learn, and who controls the services involved. The
weights are KithMoot product choices. They express neither measured probabilities
nor a security audit of the apps.

The comparison uses a specified route and setup. The default row means a
fresh setup using services shipped or selected by default for the named path.
Separate rows cover features that require an explicit choice or use a different
transport. Public chats, bots, business integrations and carrier calls are
outside the private-message and in-app calling comparison. The evidence is
published protocol documentation, source and policies. It includes the named
Bitchat 2.2.1 tag and pinned Anagram source. It does not represent packet
captures of every app, OS or region.

The [versioned data](../data/privacy-benchmark-v2.json) holds every awarded
point, unverified check and source. The app's draft comparison reads those
data locally. The Privacy details disclosure keeps the earlier configuration
score. A fresh install scores 55 on that scale and 57 in this benchmark.

The device and room dials show a sequence of 11 levels. Each mark lights up
when the app's current configuration matches that milestone. Levels can be set
up in any order. The current level advances when every earlier milestone is
ready. A green mark confirms configuration. Testing a call or an upload is a
separate step. Level 11 targets 100 overall on this benchmark and remains in
development until the full evidence is available.

## How the points work

There are **85 messaging points** and **15 calling points**. Show the
messaging score as the nearest whole number out of 100 using
`100 × messaging points ÷ 85`. For a route with ordinary two-way in-app
calling, show the call score out of 15 and the overall score by adding
the **raw** points. For a messaging-only route, show the messaging score
and mark calling unavailable. Push-to-talk and voice notes count as separate
features. An unknown individual check is recorded as unverified and earns
zero provisionally. An unavailable protection earns zero where relevant to
the workload, such as private groups on SMS. Scores never draw on optional
settings from another row. Unverified points are the sum of the ceilings of
open checks on that route. This is an arithmetic upper bound on additional
credit if every open check passed at its maximum tier. A supported estimate
of the chance of passing would require measurements.

**0** means no credited protections on the evaluated path. Carrier SMS is the
anchor. **100** means the setup earns every point for the evaluated workload.
A 100-point messaging path would protect content and key changes, allow
phone-free local identity, keep delivery and media under participants'
control, and minimise documented contact, sender and network linkage. A
100-point messaging-and-calling path must additionally meet every call check.
Recipients can still retain copies, and powerful observers can correlate
traffic. Assess endpoint access, backups, people and infrastructure separately
when the stakes require it.

| Messaging check | Points | Where the points come from |
| --- | ---: | --- |
| Direct text | 15 | End-to-end encryption from the sender to the intended recipient devices. |
| Private group text | 10 | End-to-end encryption for the ordinary private group. |
| Private attachments | 5 | One-to-one private images or files are encrypted on-device before leaving it. Any readable upload in the evaluated private flow earns zero. Group-media limits are recorded separately. |
| Direct forward secrecy | 5 | Later compromise of long-lived secrets does not unlock previously captured traffic beyond documented ratchet, ephemeral-session or rekey windows. Credit follows the actual route. Document slow rotation, static-key courier fallback and retained local history. |
| Group exclusion | 5 | After an accepted removal in a continuing group, a former member with the old keys cannot derive the next content keys or use the same admission capability to walk straight back in. In-flight state before the removal and previously delivered history are separate. |
| Phone-free signup | 5 | The named ordinary signup path works without a phone number. A username that hides a mandatory signup number earns zero. |
| Identity custody | 10 | A locally held or user-directed signer supplies the identity without a mandatory account issuer. Local encryption keys inside a central service account do not satisfy this check. |
| Replaceable message delivery | 5 | The client works with a replaceable, interoperable delivery operator, or works without an application delivery service. Hosting an incompatible fork earns zero. |
| Active message route | 5 | Five for a route run by the participants or direct endpoints without a required application operator. Two for a deliberately selected, independently operated private service with unconfirmed user control. Zero for vendor/public defaults or routes that can fall back to them. BLE neighbours and Tor nodes can still observe traffic, which is assessed below. |
| Active encrypted file route | 5 | Five for a direct transfer or device-only delivery. Four for participant-run encrypted remote storage, because uploads still create server-side copies and logs. Two for deliberately selected encrypted private storage with unconfirmed control. Zero for default public/required storage, a readable upload, or merely disabling a file feature. |
| Contact and group discovery | 5 | Five for private lookup/exchange of contacts and profiles and protected group membership. Two when only some of those protections apply. Zero when directories, public discovery or ordinary room/account lookups expose contact or group associations. |
| Conversation relationships | 5 | Five when the route keeps the stable sender–recipient pair from any one ordinary delivery intermediary, including at the network layer. Three when sealed or ephemeral envelopes hide the stable sender at the protocol layer while connection, recipient or group metadata remains. Zero when stable per-room or device identifiers directly reveal the relationship. |
| Network linkage | 5 | Five when the documented active route conceals the originating address from the application relay and remote recipient, or equivalently avoids stable local identity linkability. Two for documented partial protection, such as masking the access address while another active leg exposes it. Zero when peers or operators can see the IP or local radios can follow persistent identifiers. |

| Calling check | Points | Where the points come from |
| --- | ---: | --- |
| Media confidentiality | 5 | Authenticated end-to-end encrypted audio/video on the evaluated one-to-one path, including when relayed. |
| STUN and equivalent discovery | 2 | No public address-discovery exchange on the permitted paths, or discovery stays on participant-run infrastructure. A provider's TURN-derived STUN endpoint is still a discovery exposure when it receives a request. |
| TURN and equivalent forwarding | 3 | Media stays on direct endpoints or a participant-run forwarding service. Use the weakest permitted fallback when scoring a configured policy. A provider-operated relay receives zero here even when the media is encrypted. |
| Other caller sees your IP | 3 | Three when enforced relay-only or equivalent routing keeps the origin address out of peer handshakes; one for verified selective protection that applies only to some callers; zero when ordinary contacts can connect directly. A relay can still see your source address. |
| Call connection parameters | 2 | The private connection details, such as SDP and ICE candidates or their equivalents, travel end-to-end encrypted. Encrypting only the media or its keys leaves this check open. |

The social graph, network linkability and operator-control checks measure
different properties. For example, five delivery-portability points mean
an available exit, while five active-route points require using a controlled
or operator-free path. Neither prevents a relay from linking activity.
Several DNS names for one operator still count as one operator. Several
independent public relays reduce dependence on any one provider while
exposing replicated events and traffic metadata to more than one operator.
A private URL, access token, TLS connection or the word “private” is
insufficient proof of operator control.

## What outsiders can verify

The client handles readable messages and keys. Public source gives reviewers
a way to inspect that code, including what it does with attachments, backups,
telemetry and notifications. A published protocol describes the intended
design. Independent research and runtime tests can examine parts of a
closed-source system and provide evidence for individual checks.

The app comparison shows the client’s source status on every row and links
the available build and review evidence. An independently reproduced build
links the reviewed source to a distributed app for a specific version,
platform and channel. A signature identifies the publisher. A fingerprint
can identify the delivered bytes. Both checks are useful when assessing
update integrity. Hosted services require evidence of their own operational
behaviour, including data visible to the operator and allowed fallbacks.

| App | Client source | Build and review evidence |
| --- | --- | --- |
| SMS/MMS | Varies by handset | Each handset and carrier implementation has its own evidence. [Message types](https://support.apple.com/en-gb/104972) |
| WhatsApp | Closed | Meta’s design docs, scoped independent protocol research and web bundle fingerprint checks. Full client source is unavailable. [Independent research](https://www.usenix.org/system/files/woot25-gegenhuber.pdf), [Code Verify](https://engineering.fb.com/2022/03/10/security/code-verify/) |
| Messenger | Closed | Meta’s encryption design and Code Verify for the web client. Full client source is unavailable. [Encryption design](https://engineering.fb.com/2023/12/06/security/building-end-to-end-security-for-messenger/), [Code Verify](https://engineering.fb.com/2022/03/10/security/code-verify/) |
| Signal | Open | Android and desktop rebuild instructions and public server source. Deployed server equivalence is unverified in this assessment. [Android verification](https://github.com/signalapp/Signal-Android/tree/main/reproducible-builds), [Desktop verification](https://github.com/signalapp/Signal-Desktop/tree/main/reproducible-builds), [Server source](https://github.com/signalapp/Signal-Server) |
| Telegram | Open | Android and iOS build verification instructions. Telegram’s hosted server code is closed. [Build verification](https://core.telegram.org/reproducible-builds), [Telegram FAQ](https://www.telegram.org/faq) |
| KithMoot | Open | Public client code and signed release manifests. Independent source-to-distributed-build matching for all assessed channels is unverified. [Web and desktop source](https://github.com/forgesworn/kithmoot), [Android source](https://github.com/forgesworn/kithmoot-android), [Release verification](android-production-publication.md) |
| Anagram | Open | Source, build instructions and project security review. Independent matching of the assessed distributed build is unverified. [Source and build instructions](https://github.com/lnbits/anagram), [Security review](https://github.com/lnbits/anagram/blob/6cf9cb144572eff88ad047c81970777751a5bd4e/docs/security-review.md) |
| White Noise | Open | Independent Marmot kit audit and an Android arm64 unsigned reproducibility check. Distributed package matching still needs evidence for each channel. [Android build scope](https://github.com/marmot-protocol/whitenoise-android/blob/master/docs/reproducible-apk-builds.md), [Independent audit](https://leastauthority.com/wp-content/uploads/2026/03/Least-Authority-White-Noise-MDK-Final-Audit-Report.pdf) |
| Bitchat | Open | The evaluated iOS/macOS tag has a source hash manifest and build instructions. The App Store binary match is unverified here. [2.2.1 verification guide](https://github.com/permissionlesstech/bitchat/blob/v2.2.1/docs/VERIFYING-A-BUILD.md) |
| Briar | Open | Android APK rebuild tooling, independent F-Droid reports by version and a historical Cure53 review. [APK reproducer](https://code.briarproject.org/briar/briar-reproducer/tree/master), [Independent build reports](https://verification.f-droid.org/packages/org.briarproject.briar.android/), [Historical audit](https://briarproject.org/raw/BRP-01-report.pdf) |

Points express which documented protections apply to the assessed route.
They carry the limits of the linked evidence. An open-source client can still
expose data through its defaults, and a protocol analysis can support a
specific check on a closed-source client. Use release-specific evidence
before describing a scored protection as independently verified.

## Feature and score table

Each category cell shows raw points. A dash means the evaluated messaging
route has no ordinary two-way call score. Exact component credit and unknowns
are in the [assessment data](../data/privacy-benchmark-v2.json).

| App and evaluated setup | Content /30 | Keys /10 | Identity /15 | Control /15 | Metadata /15 | Messages /100 | Calls /15 | Overall /100 | Unverified raw points |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| SMS/MMS over a carrier | 0 | 0 | 0 | 0 | 0 | **0** | — | — | 0 |
| Telegram cloud chats and ordinary calls | 0 | 0 | 0 | 0 | 0 | **0** | 7 | **7** | 5 |
| Telegram optional Secret Chat | 20 | 5 | 0 | 0 | 0 | **29** | 7 | **32** | 5 |
| WhatsApp personal | 30 | 10 | 0 | 0 | 0 | **47** | 5 | **45** | 4 |
| Messenger personal | 30 | 10 | 0 | 0 | 0 | **47** | 5 | **45** | 12 |
| Signal | 30 | 10 | 0 | 0 | 8 | **56** | 8 | **56** | 2 |
| KithMoot standard link room, public defaults | 30 | 0 | 15 | 5 | 0 | **59** | 7 | **57** | 0 |
| KithMoot Private invitations, selected Bothy, encrypted files allowed | 30 | 0 | 15 | 9 | 2 | **66** | — | — | 0 |
| LNbits Anagram, private chat and Iroh calls | 25 | 5 | 15 | 5 | 3 | **62** | 12 | **65** | 0 |
| White Noise, Marmot and default services | 30 | 10 | 15 | 5 | 5 | **76** | — | — | 0 |
| Bitchat 2.2.1, live private mesh | 30 | 10 | 15 | 15 | 0 | **82** | — | — | 0 |
| Bitchat 2.2.1, private internet route with Tor | 30 | 5 | 15 | 5 | 8 | **74** | — | — | 0 |
| Briar Android, private conversations over Tor | 30 | 5 | 15 | 15 | 15 | **94** | — | — | 0 |

| App and mode | Message and file delivery | What remains visible or differs by mode |
| --- | --- | --- |
| SMS/MMS | Phone carrier has access to message content and routing. | This excludes RCS and iMessage. [Apple on the message protocols](https://support.apple.com/en-gb/104972) |
| Telegram cloud and Secret Chats | Central delivery on both. Cloud content can be read by the service. Optional one-to-one Secret Chats encrypt content, including files, and periodically rekey. | Server routing remains. Turning off peer-to-peer calls hides your IP from the other caller through Telegram. [Technical FAQ](https://core.telegram.org/techfaq), [Secret Chats](https://core.telegram.org/api/end-to-end), [Call protocol](https://core.telegram.org/api/end-to-end/video-calls), [Peer-to-peer settings](https://translations.telegram.org/sdrv3/android/settings/PrivacyCallsP2PHelp) |
| WhatsApp | Central Meta service. Personal text, files and calls use end-to-end encryption. Direct sessions ratchet and group membership changes can retire sender keys. | Account, device and usage data remain available to the service. The optional call IP switch relays media through Meta and earns three additional call points. Current evidence covers encrypted exchange of call keys, with full connection-parameter protection unverified. [Multi-device encryption](https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/), [Call IP protection](https://engineering.fb.com/2023/11/08/security/whatsapp-calls-enhancing-security/), [Privacy policy](https://www.whatsapp.com/legal/privacy-policy-eea) |
| Messenger personal | Central Meta service. Encrypted personal chat supports text and attachments. Group devices replace sender keys on removal. | Email-only signup adds five raw points when available without phone verification. A central account remains necessary. Media key protection is documented. Default call address and full setup confidentiality need verification. [Personal chat rollout](https://about.fb.com/news/2023/12/default-end-to-end-encryption-on-messenger/), [Encryption specification](https://engineering.fb.com/wp-content/uploads/2023/12/MessengerEnd-to-EndEncryptionOverview_12-6-2023.pdf), [Signup paths](https://www.esafety.gov.au/key-topics/esafety-guide/facebook-messenger) |
| Signal | Signal-operated delivery. Private contact discovery, encrypted profiles and groups, Double Ratchet and encrypted call setup. | Phone registration even with a username. Sealed Sender reduces direct sender linkage. The service can observe the connection. Calls outside the contact list receive selective relay protection. [Registration](https://support.signal.org/hc/en-us/articles/6829998083994-Phone-Number-Privacy-and-Usernames-Deeper-Dive), [Sealed Sender](https://signal.org/blog/sealed-sender/), [Call relay policy](https://signal.org/blog/signal-is-expensive/), [Call setup](https://signal.org/blog/signal-video-calls-beta/), [Current group cryptography analysis](https://opencryptology.org/2025/554/versions/20260428T172000Z.pdf) |
| KithMoot standard | Replaceable Nostr relays with three independent public defaults. Client-encrypted file uploads to a public Blossom server when the offered default is used. Direct WebRTC with encrypted signalling and TURN fallback. | Nostr relay sees connection, channel and device event metadata. File server sees IP, ciphertext size, request time, and upload authorisation identifier where required. The deployed standard build uses Cloudflare STUN or can derive STUN from its default ForgeSworn TURN service. Neither public route is under the user's control. [Security model](security-model.md), [Call privacy](2026-10-26-call-privacy-and-one-click.md), [ICE defaults](../src/ice-defaults.ts), [Public relay registry](../src/public-relays.ts) |
| KithMoot selected Bothy | Private invitations pauses public account networking and ordinary public relay rooms. Selected Bothy carries the covered private room traffic. File uploads require separate permission. | Connection timing and volume remain observable to the chosen carriers. This specific route holds if unavailable and does not carry calls. [Room activation and file scope](browser-room-activation.md), [Application routing](../app/src/main.ts) |
| LNbits Anagram | NIP-17 gift wraps and private-group epochs. Its Blossom host receives the readable file. Iroh relays forward encrypted media. | Recipient or group addressing and network timing remain observable. Iroh peers exchange fresh endpoint IDs and relay addresses instead of direct network addresses. Web private-key sign-in stores a readable key in browser storage. [Private groups](https://github.com/lnbits/anagram/blob/6cf9cb144572eff88ad047c81970777751a5bd4e/docs/private-groups.md), [Security review](https://github.com/lnbits/anagram/blob/6cf9cb144572eff88ad047c81970777751a5bd4e/docs/security-review.md), [Iroh calls](https://github.com/lnbits/anagram/blob/6cf9cb144572eff88ad047c81970777751a5bd4e/nips/iroh-calls.md), [Iroh exposure](https://docs.iroh.computer/deployment/security-privacy) |
| White Noise | Replaceable Nostr delivery. Marmot uses MLS for groups, including two-member conversations. Private attachments use encrypted Blossom blobs. | Public Nostr profile, contacts and key packages can expose lookup interest and identity. A relay can see IP, timing and group event traffic. Private sender keys reduce direct identity linkage. [White Noise privacy policy](https://www.whitenoise.chat/privacy), [Marmot review](https://leastauthority.com/wp-content/uploads/2026/04/Least-Authority-White-Noise-Marmot-Protocol-Review-Summary-Report.pdf) |
| Bitchat live private mesh | Local Noise sessions and encrypted private groups, participant devices or nearby peers carry packets. | Nearby radios can observe persistent keys and nicknames, message direction and traffic. The 82 applies to the live private mesh. Public channels, static-key courier fallback, and public push-to-talk have different protections. [Bitchat 2.2.1 whitepaper](https://github.com/permissionlesstech/bitchat/blob/v2.2.1/WHITEPAPER.md), [Removal and key rotation tests](https://github.com/permissionlesstech/bitchat/blob/v2.2.1/bitchatTests/AuditFixes/GroupKeyRotationAndLinkingTests.swift) |
| Bitchat private internet | Mailbox relays and encrypted Blossom media. The reviewed 2.2.1 iOS/macOS build uses Tor by default on the internet path. | Recipient routing keys, event timing and size remain. Direct envelopes use static recipient keys. Switching Tor off drops five raw messaging points. Android has its own release and protocol evidence. [Bitchat 2.2.1 policy](https://github.com/permissionlesstech/bitchat/blob/v2.2.1/PRIVACY_POLICY.md), [Android client](https://github.com/permissionlesstech/bitchat-android) |
| Briar over Tor | Encrypted endpoint-to-endpoint synchronisation, no required application delivery service or storage operator. Images are available in private one-to-one chats. | Tor can hide peer IP and the application social graph from a single ordinary intermediary. Tor entry and local observers retain timing information. Group image support is outside the credited one-to-one media check. The creator can dissolve a private group. Removal in a continuing group is not credited. [Briar manual](https://briarproject.org/manual/), [Transport architecture](https://briarproject.org/how-it-works/), [Private image support](https://www.briarproject.org/news/2021-briar-1.3-released/) |

### KithMoot’s Vennel/MLS preview

KithMoot already has an OpenMLS-based Vennel implementation for the browser
and Android, with Bothy supporting private delivery and witnessed device
state. The browser interoperability suite passed in Chromium, Firefox and
WebKit. Scoped native checks also passed on a physical Pixel. The live
Private invitations row above covers the released Bothy room route. The
separate MLS Invitation Preview is still gated. [Browser interoperability](https://github.com/forgesworn/kithmoot/blob/d3e04807ca4176c26513633010c1e9b14fe81f9d/docs/2026-11-07-browser-vmls-interop.md),
[Android interoperability](https://github.com/forgesworn/kithmoot-android/blob/eadc34bbb6eef53c63eefc2e1b37e956348de6cb/docs/2026-11-07-android-vmls-interop.md),
[Vennel status](https://github.com/forgesworn/vennel/blob/75f2c694f6d8520ee642da47edbee252921d1753/STATUS.md#19-november-invitation-preview-checkpoint)

The two-Android lab demonstrated trusted restart, removal and a fresh rejoin
with a new device session. It also demonstrated that the old session refused
an exact later record that the surviving session could read. That test
exercised the removed-session guard. The cryptographic check still needs to
show that retained old keys cannot decrypt that later ciphertext. Lost-Welcome
recovery and mixed-client qualification also remain open. The preview has no
released score. [Preview evidence and outstanding checks](https://github.com/forgesworn/vennel/blob/75f2c694f6d8520ee642da47edbee252921d1753/docs/2026-11-10-invitation-preview-m1b-preflight.md#9-resumed-b4-development--19-november-2026)

## How KithMoot earns more

- **Keys.** Ordinary rooms rekey on removal, but a working link can admit the
  removed participant under a new identity. Count exclusion for a specific
  approved or members-only route after testing exclusion through reconnection
  and recovery. A room epoch does not confer per-conversation forward secrecy.
  Vennel’s MLS work can earn five raw points for exclusion in a continuing
  group after the built clients prove it across recovery and rejoin. The
  separate five points for forward secrecy require evidence on the evaluated
  direct-conversation route. Verify what current keys can decrypt and that
  supported clients hold the room or recover it without silently downgrading
  when a Welcome is lost.
  MLS leaves operator-visible IP, event traffic, profiles, file storage, STUN and TURN
  as separate checks. [KithMoot security model](security-model.md),
  [Vennel delivery plan](https://github.com/forgesworn/vennel/blob/main/docs/DELIVERY-PLAN.md),
  [MLS RFC](https://www.rfc-editor.org/rfc/rfc9420.html#section-16.4)
- **Relays and Wildbloom.** Show the configured and observed routes, their
  operator, and allowed fallbacks. A verified participant-run Nostr relay can
  add five raw points when no public fallback may carry the same traffic. A
  participant-run Wildbloom can add four when the uploader encrypts locally
  and the device and room both use that destination. A self-hosted Blossom
  server receives the same treatment under the same conditions. A user-entered
  domain alone earns the selected-operator tier. A room policy, a recipient's
  download route, public account activity and a copy to another endpoint
  can create separate exposures.
- **STUN and TURN.** Model these as two services even if one address provides
  both. STUN handles address discovery and exposes a source address and
  timing to its operator. TURN forwards encrypted call packets and can see
  allocations, reachable media addresses, size, timing and duration. Direct
  routes can reveal addresses to contacts. Enforced relay-only calls through
  a verified participant-run TURN can earn all 15 calling points if they
  skip public STUN and fail closed when the relay is unavailable. A public
  relay-only route with the same properties earns 12. Credentials should
  limit who may allocate a relay and for how long. They do not conceal
  metadata from that relay's operator. [STUN RFC 8489](https://www.rfc-editor.org/rfc/rfc8489.html),
  [TURN RFC 8656](https://www.rfc-editor.org/rfc/rfc8656.html)
- **Quiet communications.** Quiet mode can reduce attribution and timing for
  the covered text traffic. Its signalling, live presence, file transfers,
  rekeys and other application activity have separate paths. Leave the
  overall score unchanged until the mixed-path attribution has been checked.
  [Quiet and ordinary event exposure](security-model.md)

For one configuration exercise, start with KithMoot's standard benchmark at
57. Keep the default identity and content properties, replace the public
message and attachment paths with a verified private relay and a
user-run Wildbloom route, then select fail-closed user-run TURN without public
STUN. The documented deltas would be +5 message route, +4 file route, and +8
calling, giving **74 overall**. A continuing private room that independently
passes group removal adds another five, to **79**. These are examples of
properties to verify for a particular setup. A paired node or a server
hostname cannot prove the whole route on its own. Account discovery, relay
logging and retained copies are still relevant.

## Delivery goal of 100 overall for private invitations

The delivery goal is **100/100 overall through KithMoot’s ordinary private
invitation flow**, with all 85 messaging points and all 15 calling points
earned by one supported setup. **96/100 for messaging** is an intermediate
milestone. The protected setup keeps the released private route’s existing
protections. Award points when the supported clients verify the effective
room route and its permitted fallbacks.

### Messaging milestones

| Protection to deliver and verify | Added raw points | Raw messaging points /85 | Messages /100 |
| --- | ---: | ---: | ---: |
| Released Private invitations with selected Bothy and encrypted files | — | 56 | **66** |
| Vennel/MLS excludes removed members and devices, including through restart and rejoin | +5 | 61 | **72** |
| Verify participant-run Bothy and encrypted Wildbloom with public fallback disabled | +5 | 66 | **78** |
| Verify forward secrecy on the supported direct-conversation path | +5 | 71 | **84** |
| Hide the originating address from the delivery operator and recipient throughout the covered path | +5 | 76 | **89** |
| Protect contact, profile and group discovery and hide the stable sender at the envelope layer | +6 | 82 | **96** |

**78** is in White Noise’s range. **84** is in Bitchat’s live private mesh
range. Those steps still leave address and relationship metadata. To reach
Briar’s range, test what each observer can link across invites, messages,
attachment transfers, revocation and recovery. Record both sides of matched
journeys and include traffic controls that prove the observers could detect
a leak. Test outages and reconnects to catch direct or public fallback. A
Tor or I2P route can support the address check if enrolment, discovery and
file transfer also meet it. The group authority and routing design must
separately satisfy the discovery and sender-linkage checks. Calls continue
to have their own transport, relay and peer-IP checks. [Vennel delivery and evidence plan](https://github.com/forgesworn/vennel/blob/75f2c694f6d8520ee642da47edbee252921d1753/docs/DELIVERY-PLAN.md),
[Briar delivery architecture](https://briarproject.org/how-it-works/)

### What earns 100

The 96 milestone earns 82 of the 85 raw messaging points. It assumes
participant-run delivery and encrypted Wildbloom storage, MLS member
exclusion, direct forward secrecy, protected discovery, origin IP masking
and envelopes that hide the stable sender. Two changes earn the final
three raw points.

| Remaining check | Credit at the 96 milestone | Full credit | Conditions for full credit |
| --- | ---: | ---: | --- |
| Active encrypted file route | 4/5 | 5/5 | Deliver encrypted attachments between participant devices over the protected route. Keep any pending copy on a participant device and avoid persistent copies on delivery infrastructure. When the recipient is offline, a participant device must hold the file until delivery. |
| Conversation relationships | 3/5 | 5/5 | Prevent any single ordinary delivery intermediary from learning the stable sender–recipient pair. Keep envelopes unlinkable across hops and verify that authentication, mailbox identifiers, address information, timing and logs do not reveal the pair to one operator. Apply the same checks to invitations, attachments, retries and revocation. |

Verify the file path in both directions, including offline queueing,
interruption and retry, and inspect the allowed carriers for persisted blobs
and public fallback. For relationship privacy, collect the view available to
each operator separately. Shared ownership, logs or stable identifiers can
join two views even when traffic crosses separate hostnames. Independently
operated ingress and delivery, unlinkable credentials and, where needed,
padding or batching are mechanisms to evaluate. Test linkable controls on the
same paths and document the remaining timing exposure. The rubric evaluates
each ordinary intermediary’s view. Colluding operators, network-wide observers
and participants with access to their own messages have additional visibility.
[IETF privacy partitioning](https://www.rfc-editor.org/rfc/rfc9614.html),
[IETF traffic analysis considerations](https://www.rfc-editor.org/rfc/rfc9458.html#section-6.2.3)

**100 overall** requires all 85 messaging points and all 15 calling points
in the same supported setup. One candidate call policy is authenticated
end-to-end encryption for media and connection details, no public STUN,
and relay-only calls through a verified participant-run TURN service. Every
permitted path must keep originating IPs away from the other caller and
hold the call if the relay is unavailable. The TURN operator can still see
addresses, allocations and call traffic patterns. The 82-point messaging
route paired with full calling credit would score **97 overall**.
[TURN protocol and IP-location privacy](https://www.rfc-editor.org/rfc/rfc8656.html#section-1)

Verify full credit from a fresh private invitation on the supported clients.
The same setup must keep its protections through device removal, restart,
offline attachment delivery and call reconnect. During a private service
outage, messages and files wait for the protected route, and calls wait or
end if a qualifying relay cannot be reached. Record the exact client builds
and observed routes before awarding the score.

For KithMoot to publish a verified 100, publish the privacy-critical client
source and independent evidence matching it to the distributed builds for the
claimed channels. Publish independent review of the privacy-critical paths,
including how default services and update delivery affect those claims.
State which build and service routes the evidence covers. A signed artifact
identifies who published it. Verifying how that artifact was built requires
source-to-build evidence for the actual download.

## Interpret and maintain the benchmark

The **57 versus 56** default result for KithMoot and Signal is sensitive
to weights and evidence. KithMoot earns more on independence and account
ownership. Signal earns more on key lifecycle and private metadata.

| Overall-score scenario | KithMoot standard | Signal |
| --- | ---: | ---: |
| Published draft weights and awarded credit | 57 | 56 |
| Move five points from user-held identity to direct forward secrecy | 52 | 61 |
| Keep the draft weights and confirm that Signal's active call paths meet the public discovery check | 57 | 58 |

For the released device circle, the checks need local configuration and
provenance. For the room circle, they also need room admission, effective
participant routes, file permissions and specific protection modes. A local
device setting is insufficient evidence of what other participants did.
Track enabled settings and the least private authorised fallback separately
from the most recent route used. Keep room content and identity scoring
scope visible when transport is held or unavailable.

Keep an exposure record alongside the points for device storage and
recovery, optional cloud backups, push tokens and lock-screen previews,
retention, logging, link previews and embeds, diagnostics, read receipts,
profile fetches, participant recording, bridges and AI integrations.
These vary by device, usage and configuration. A readable private-file
upload already loses content points. A readable remote copy of chat text
on the evaluated default path must also invalidate the corresponding
content credit. Assess local compromise and optional backups separately.
A higher transport score cannot tell someone whether another participant
can copy their messages or whether their unlocked device has protected keys.
Review the status and evidence link for each affected profile when app
defaults change. Record the client, version, region if relevant, and which
mode was observed.
