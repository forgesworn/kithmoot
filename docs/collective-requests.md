# Collective requests in KithMoot

**Synthetic web rehearsal · 13 December 2026 · off by default.**

The keeper of a hosted Veil call can open four requests together for
five minutes. A prompt appears after three enrolled keys support the
same request, or five for a secret ballot. The operator, who may also
be the keeper, can read the first request immediately. No request starts
a vote, pauses the call or sends a message.

| Request | Distinct keys out of eight | What the keeper can prepare |
| --- | ---: | --- |
| Written recap | 3 | An unsent summary in room chat |
| Five-minute break | 3 | A draft asking whether to take a break |
| Secret ballot | 5 | A draft asking how to arrange a secret ballot |
| Follow-up meeting | 3 | A draft asking when to meet again |

These are fixed rehearsal thresholds. Five keys give the ballot request
a majority of the eight enrolled keys. A person may hold several keys.
A request for a secret ballot provides no voting system or guarantee of
ballot secrecy. A Veil poll can expose individual ballots to ticket holders.
Always provide a direct way to ask, especially for access needs or a break.

### In the call

1. Follow the [local setup](./kithmoot-node-operations.md#collective-requests-web-rehearsal).
   Use eight disposable enrolment keys and keep a trusted copy of the
   original roster. Keep recording and transcription off.
2. The keeper chooses **Room details → Collective requests → Open all four
   requests**. **Back to call** leaves the window open. Everyone sees the
   same four choices in the panel from the start.
3. Choose a request to reveal the key picker. Read the exact sentence, select your key file and
   use **Count me in**. Switching the selection stays local and clears
   the file picker. To support another request, select your file again.
   Each key counts once per choice. Retry resends the same sealed offer.
   A receipt acknowledges delivery. Only the proof shows what counted.
   A returning guest can check a completed result with the original
   roster alone.
4. There is no running total. Two requests for a recap and one for a
   break leave both prompts closed. When a choice reaches its threshold
   the keeper sees **Ready**. **Decline**, **Write recap** and **Draft a
   reply** each mark just that prompt handled. Other requests stay open.
   Existing drafts remain untouched. Review a draft before sending.
5. If a reply is lost, check the panel again. A prompt can be handled
   even when no draft appeared. A second host tab cannot claim it again.
   A host can still write a message manually. **End all requests** or
   Escape in the keeper's panel ends the whole window. A guest's Close or
   Escape stops local checks. A submitted request cannot be withdrawn.

### Who sees what

**The operator sees even a single request**, including its subject,
timing and connection details. Opening the panel contacts the operator
even without contributing. Polling continues while minimised. The keeper
can also be the operator and may contribute with an enrolled key.
Anyone with a call ticket can see the roster and save completed proofs.
The proof omits the signers' names. A repeated signature from the same
key has the same key image within one choice and window. A different
choice or a fresh window changes the image. Anyone who obtains a private key
can check it against a saved proof. Repeated requests, timing and what
others reveal may identify supporters. A missing proof says nothing
about how many people opposed a request.

Ticket holders also see a handled flag reported by the node. It is
outside the signed proof and records neither the decision nor a draft.
A dishonest node can suppress offers or misreport handling. Keep
workplace concerns, allegations, emergencies, binding votes and appeals
out of this experiment. Review the actual deployment independently
before considering any human trial. Earlier review of the
[standalone recap](./veil-recap-review.md) covered a different build.

### Request format and lifetime

The [shared protocol](../src/veil-requests.ts) keeps the original
`kithmoot-recap-v1` signing and ticket formats. The new
`kithmoot-collective-v1` window has a separate call and epoch ticket.
The keeper signs the room, ticket binding, service key, nonce, ordered
roster, circle ID, room audience, expiry and the exact list of
`[action, threshold, statement]` entries. Clients reconstruct the list
locally. A new choice or threshold needs a new protocol version.

Each Veil subject is the lowercase SHA-256 digest of the UTF-8 JSON array
`["kithmoot-collective-v1", windowEventId, action]`. Each contribution is
one positive unit. Clients check the trusted roster, subject, publisher,
sum, exact signer count and expiry independently for each proof.
A single call ticket reads all the results without disclosing the
currently selected choice. The node can retain up to fourteen sealed
offers across the four choices, subject-scoped digests of key images,
four proofs and their handled flags. They share the original window's
lease, cancellation and [cleanup rules](./kithmoot-node-operations.md#rehearsing-the-call).
Previously saved copies and backups survive cleanup.

#### Interoperability check

Use compact JSON without spaces. With an epoch secret of 32 bytes each
equal to hex `6a`, call ID `call-a` and epoch `7`, compute HMAC-SHA256 of
the UTF-8 JSON array `[purpose,"call-a",7]` using the epoch secret as key.
For the subject examples, use a synthetic window ID of 64 copies of the
character `1`. No valid event or signature is implied by the example ID.

| Derivation | Expected lowercase hex |
| --- | --- |
| Standalone recap ticket | `4ca3416aea6852e12b8113b0a6d39e062928be7b754b2d69597cf54664046972` |
| Collective ticket | `561cdcd87207b812b03730020b79dfcc48dd468c180dbac719d4b41ddb28cd2e` |
| Subject for `recap` | `0e9e9e00ec6a58e283dfceebcba9491a6f397a27b3947a3ed858e675f6b88cff` |
| Subject for `break` | `5182d38765f85518bdf7342f25a7378613c9f053db11f6682b74c4953631655d` |
| Subject for `ballot` | `492c82e5fcd4a49943a903507c50c70032d7538a864d3ce7b6ae9eee1e85e5ed` |
| Subject for `follow-up` | `4fa98195c9e6992755dfd926705e4108f0bbf9cfe0412f07af7754e1ad813572` |

### Future uses

The proposed board-card workflow below needs a stable reference to a
specific revision. It is separate from the four fixed requests above.

Use a collective request when people want to ask the same specific
question, each can check exactly what it means, and a human can decide
how to respond. The benefit to test is whether someone who would stay
silent feels able to ask. Counting requests is a poor measure of that.

## Which route fits?

| Need | Route | What to build or check first |
| --- | --- | --- |
| “Could we have a written recap?” | Test the current three-key request alongside a direct option. | Compare it with a [Veil poll](./kithmoot-node-operations.md#veil-polls) across two meetings. Check understanding and effort. |
| “Can we discuss this card?” | Try a member-led request for an existing, room-visible item. | Agree on a small set of cards before asking. Keep the first and second requests invisible in the room. |
| “Please slow down, repeat that, pause or turn captions on.” | Respond to one person immediately. | Keep Raise your hand, [room expressions](../src/room-art-data.ts) and a direct route available without an enrolment key. Test keyboard, mobile and screen reader access. |
| “Which time do people prefer?” | Use a poll if the group needs choices, turnout and a tally. | Explain who can see individual ballots in the proof. Avoid repeated polls that single someone out. |
| “I want to tell the facilitator something privately.” | Let one person contact a trusted recipient. | Agree who reads the message, who sees the contact, how long it survives and how to reply. Keep text out of collective proofs. |
| “Please have someone else review that decision.” | Provide an individual appeal. Consider collective support for a review later. | Establish a reviewer independent of the decision maker, a private channel and a response deadline. |

## Asking to discuss a card

Suppose the room already has cards for a rehearsal date and a venue.
The keeper opens one five-minute window covering both cards. A member
chooses **Ask to discuss the venue** without raising a named hand.
Two other enrolled keys make the same request. The keeper gets a
prompt to discuss the venue now, defer it or decline. Neither the board
nor the chat changes until someone takes an explicit action.

### How the first member can ask

Opening a new motion as soon as one member nominates a card would reveal
that someone asked. Instead, the keeper pre-authorises the eligible
cards together. Every client sees the same list from the start. The
first member initiates support by choosing a card on their own device.
No new card, notification, badge or change of order appears on the first
or second request. The node can still see a single submission.

This only covers cards the keeper included. A member with a new or
excluded topic needs a separate path to a facilitator. If the group
wants to protect the author of a new topic, stop here and design the
recipient and disclosure rules for confidential feedback first.

### Delivery plan

1. **Start with the board.** The [room board panel](../app/src/room-board-panel.ts)
   currently hands card ID, title and description to Discuss.
   Add the board identity, room visibility and an immutable revision
   that every eligible client can verify. Agree on a canonical encoding
   and supply cross-client test vectors. Limit the first trial to two
   cards visible to everyone. If clients cannot identify the same
   revision, leave the existing Discuss action available.
2. **Sign the choices in advance.** Define a new purpose and version
   with a purpose-specific ticket. The keeper signs a window containing
   room, call binding, service, roster, deadline, fresh nonce and the
   ordered card references. Sign one statement per card binding the
   window ID, board ID, card ID, revision digest, intended audience and
   exact action. Each client reconstructs the wording from its local
   card before enabling support. Keep titles, descriptions and reasons
   out of the proof. A digest of guessable text can still reveal it.
3. **Collect separately.** Allow one active window per room. Use the
   signed statement ID as the Veil subject for each card. Keep eight
   dedicated keys, three positive units per card and a maximum of five
   minutes for this comparison. A member can support both cards once
   each. A retry counts once. Two on one card plus one on the other
   unlocks neither. Use an independent roster comparison, identical
   pre-threshold views, bounded retention and one frozen proof per card.
   Explain that ticket holders can see the roster and completed proofs.
4. **Act once on the right revision.** Check room, window, audience,
   expiry, proof and live card revision again at the prompt and when
   the keeper acts. Close a changed or deleted item. Never transfer
   support to an edit. Key the keeper's response by window, statement
   and revision so reconnecting cannot duplicate it. Preserve drafts,
   ask before posting and let the keeper explain a deferral or refusal.
5. **Test before a group sees it.** Cover a missing card, divergent
   revisions, an excluded item, a changed audience, a late reply,
   simultaneous third requests on both cards, a lost receipt, restart,
   cancellation, stale prompts and retry after response. Check that a
   recap proof cannot authorise a card request or vice versa. Compare
   the ordinary Discuss draft with the request using synthetic data
   before arranging any further trial.

## What can be reused

Keep the shared behaviour inside KithMoot while testing these uses.
Use a closed set of versioned request types. Each type defines its own
signed sentence, subject, eligible roster, who can open and read it,
who can respond, time limits and permitted human action. Reject an
unknown version or a missing binding. Keep `kithmoot-recap-v1` unchanged.

| Layer | Reuse | Keep specific to the feature |
| --- | --- | --- |
| Veil and ring signatures | Distinct keys per signed subject, required unit contributions, verified circle, publisher and sum. | The app decides what an event means and which roster it trusts. |
| [Browser client](../app/src/recap-client.ts) | Local roster comparison, key selection, sealed offers, retry and checking a pending request against a proof. | Local rendering of the exact statement, audience and current revision. |
| [Hosted node](../src/node/kithmoot-node/recaps.ts) | Signed management, credential-free ticket routes, transactional acceptance, lease, cancellation and journal cleanup. | A board window needs a verified card reference and revision for each independent subject. The table holds one window per room. |
| [Panel](../app/src/recap-panel.ts) | Operator disclosure, deadline, no progress count, explicit close and accessible recovery. | The keeper's response, any private recipient and how a draft is prepared. |

The protocol, node, browser client and panel share both modes. Keep free-text actions and automated decisions out of this experiment.

## Confidential feedback

A single comment can matter. Even without a signature naming the sender,
wording, timing or a distinctive incident can identify them. For an
ordinary named conversation, KithMoot's [direct message invitation](./messages.md#direct-messages)
shows the room who started a conversation with whom. Tell people this
before offering it. If that association is sensitive, agree a private
route outside the room.

A future inbox needs a separately verified recipient key, an explicit
choice about replies, expiry, access and deletion, and a way to handle
abuse without revealing contributors to the room. Test recipient absence,
rotation, unwanted replies and retained copies. Keep comments, incident
details and attachments out of the recap collector. Do not promise
anonymous delivery on the strength of encryption.

## Appeals and member-led escalation

[Moderator endorsements](./kithmoot-node-operations.md#moderator-endorsements)
govern who may receive a role. Reviewing a decision needs different
people and a different audience.

- Give one person an independent way to appeal, including when the
  keeper is involved or the person can no longer enter the room. The
  original keeper must have no veto over delivery to that reviewer.
- Only consider collective support for “Please review this decision”
  where the decision is already visible to those asked. Bind a stable
  decision ID and revision, named review authority, audience, expiry
  and response deadline. Keep the account of events with the reviewer.
- Design a separate reviewer-only route before implementation. The
  current shared call ticket exposes the roster and completed proof to
  every holder. Test a conflicted reviewer, lost access, no response,
  a superseded decision and an unavailable operator.
- A successful proof can request review. It can never establish guilt,
  assign a role, revoke access or dismiss a lone complaint. If a safe
  independent route is missing, defer collective escalation.

## When to proceed

First complete the [review and integration checks](./veil-recap-review.md#before-inviting-people)
and [recap comparison](./veil-recap-trial.md). Fix access, roster or
key handling first if those dominated the experience. Try the agenda
prototype only if someone found asking easier, everyone understood
the limits and the group wants another use. Stop if anyone feels
pressured, can infer a lone request from the room interface or needs
privacy from the operator. Keep the simplest useful route available
regardless of the trial outcome.
