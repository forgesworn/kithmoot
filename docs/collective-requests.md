# Collective requests in KithMoot

**Design proposal · 12 December 2026.** The [written recap](./veil-recap-review.md)
is the only collective request implemented on the pilot branch. The next
candidate is a request to discuss an existing room board card.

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

Keep the shared behaviour inside KithMoot until a second purpose works.
Use a closed set of versioned request types. Each type defines its own
signed sentence, subject, eligible roster, who can open and read it,
who can respond, time limits and permitted human action. Reject an
unknown version or a missing binding. Keep `kithmoot-recap-v1` unchanged.

| Layer | Reuse | Keep specific to the feature |
| --- | --- | --- |
| Veil and ring signatures | Distinct keys per signed subject, required unit contributions, verified circle, publisher and sum. | The app decides what an event means and which roster it trusts. |
| [Browser client](../app/src/recap-client.ts) | Local roster comparison, key selection, sealed offers, retry and checking a pending request against a proof. | Local rendering of the exact statement, audience and current revision. |
| [Hosted node](../src/node/kithmoot-node/recaps.ts) | Signed management, credential-free ticket routes, transactional acceptance, lease, cancellation and journal cleanup. | An agenda window needs separate per-card storage and proof limits. The current recap table holds one proposal per room. |
| [Panel](../app/src/recap-panel.ts) | Operator disclosure, deadline, no progress count, explicit close and accessible recovery. | The keeper's response, any private recipient and how a draft is prepared. |

Extract a common helper only when the same tests can run for both
purposes. Leave a general voting API and configurable arbitrary actions
out of this experiment.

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
