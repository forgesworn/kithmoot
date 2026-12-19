/** Private groups delivery driver contract (E10). The unions below are the
 * design spec's section 11 contract, verbatim; Android exposes the same names
 * as a StateFlow. Do not extend a union here without changing both platforms.
 *
 * Additions to the spec (owner decisions, 19 December 2026), marked ADDED:
 * - `deposited.evidence`: `signed` is an engine-verified signed receipt
 *   (commit slots); `echo` is the box's authenticated echo of the envelope
 *   hash over the paired Link route (chat messages today). Both read as
 *   "Delivered to home box"; the field lets the UI show or tighten it.
 * - safety words are compared after the reply (leg 4), before adding:
 *   `InvitationState.leg: 'compare-words'`, `role`, `words`, and the driver's
 *   `confirmWords` / `rejectWords`.
 *
 * Mappings the contract leaves to the driver:
 * - a quiet or Tor-only call in progress (docked or on screen) pauses as
 *   `tor-only`; viewing or switching to a quiet room does not;
 * - app lock, account change and sign-out pause as `signed-out` (the
 *   account is unusable until unlocked or chosen again);
 * - the device switch off pauses as `switch-off`.
 *
 * `Message` is not spelt out in the spec; its shape is defined here. */

export type HomeLink =
  | { state: 'paused'; reason: 'hidden' | 'tor-only' | 'switch-off' | 'signed-out' | 'not-set-up' }
  | { state: 'connecting' }
  | { state: 'connected'; since: number }
  | { state: 'unreachable'; since: number; nextAttemptAt: number }
  | { state: 'limited'; nextAttemptAt: number }
  | { state: 'refused'; reason: 'device' | 'installation' | 'credential' }

export type DeviceState =
  | { state: 'not-set-up' }
  | { state: 'setting-up'; step: 'home' | 'restore' | 'device'; waiting?: 'consent' | 'keeper' }
  | { state: 'ready'; credentialExpiresAt: number }
  | { state: 'renewal-due'; at: number }
  | { state: 'expired' }
  | { state: 'fenced'; reason: 'state-loss' | 'import' | 'clone' | 'rollback' | 'unverifiable' }
  | { state: 'unsupported-signer' }

export type GroupSummary = {
  session: string; name: string; memberCount: number; isAdmin: boolean; isKeeperDevice: boolean
  phase: 'active' | 'joining' | 'removed' | 'fenced' | 'ended'
  sync: 'not-checked' | 'catching-up' | 'up-to-date' | 'partial'
  bindingExpiresAt: number; renewalDue: boolean
  last?: { sender: string; mine: boolean; text: string; at: number }
  unread: number; heldCount: number
}

/** ADDED. `signed`: every record has an engine-verified signed receipt.
 * `echo`: at least one record has only the authenticated hash echo, which
 * matched the exact envelope this device deposited. */
export type DepositEvidence = 'signed' | 'echo'

export type MessageState =
  | { state: 'sending' }
  | { state: 'deposited'; evidence: DepositEvidence } // ADDED evidence; never shown without one for every record
  | { state: 'held'; reason: 'box-unreachable' | 'earlier-held' | 'update-required' | 'consent-needed'
      | 'credential-expired' | 'compromised-hold' | 'paused-tor-only' | 'refused' | 'unknown-outcome' }
  | { state: 'failed'; reason: 'group-ended' | 'removed' | 'fenced' }

export type MemberState = { person: string; devices: { leaf: string; own: boolean; admin: boolean;
  pending: boolean; removing: boolean }[]; claimCopy?: string; canContinueRemoval: boolean }

/** ADDED `role`, `leg: 'compare-words'` and `words`. After Join signs the
 * reply (leg 4), both sides are in `compare-words`: each says `words.say` and
 * confirms or rejects what they heard. The inviter's app registers no package
 * and proposes no Add, and the invitee's app adopts no Welcome, until that
 * side confirms. A rejection ends the invitation on that side with
 * `error: 'mismatch'`. `words` is absent once the reveal is no longer held
 * (it is kept in memory only, so after a restart): reject and start again.
 * For the invitee, `id` is the pending group's session; for the inviter it is
 * the issued invitation id. */
export type InvitationState = { id: string; label: string; role: 'inviter' | 'invitee'
  leg: 1 | 2 | 3 | 4 | 'compare-words' | 'adding' | 'done'
  expiresAt: number; words?: { say: string }
  error?: 'mismatch' | 'expired' | 'refused' | 'add-failed' }

/** ADDED. Answer to confirmWords / rejectWords. `not-ready` (ADDED): this
 * side has not recorded the reply and derived the words for that invitation
 * on this page, so nothing was recorded. After a restart the words are gone
 * and the answer stays `not-ready`: offer "start again". */
export type WordsAnswer = { state: 'confirmed' | 'rejected' }
  | { state: 'refused'; reason: 'not-ready' | 'unknown-invitation' | 'already-decided' | 'busy' | 'refused' }

/** One message in a group conversation. `id` is the engine history id
 * (`sent:<operation>` or `received:<envelope hash>`), so a record that is
 * fetched twice after a lost acknowledgement still appears once. `sender` is
 * the sending MLS leaf (hex); the UI maps it to a person through `members`.
 * `at` is when this device first saw or sent it (seconds), not a sender
 * claim: the MLS history carries no timestamp. Only own messages have `state`. */
export type Message = { id: string; sender: string; mine: boolean; text: string; at: number; state?: MessageState }

export type Event =
  | { type: 'home'; link: HomeLink }
  | { type: 'device'; device: DeviceState }
  | { type: 'groups'; groups: GroupSummary[] }
  | { type: 'messages'; session: string; added: Message[]; changed: { id: string; state: MessageState }[] }
  | { type: 'members'; session: string; members: MemberState[] }
  | { type: 'invitations'; session: string; invitations: InvitationState[] }
  | { type: 'consent-needed'; scope: string /* existing typed consent */ }
  | { type: 'history-limit'; session: string }

export type SendAnswer = { state: 'queued'; id: string } | { state: 'checking'; id: string } | { state: 'refused'; reason: Extract<MessageState, { state: 'held' | 'failed' }>['reason'] | 'busy' | 'too-long' }

/** What the UI holds. One instance per account; no UI code calls a round. */
export interface PrivateGroupsDriver {
  /** The listener first receives the current home, device and groups state. */
  subscribe(listener: (event: Event) => void): () => void
  /** The open conversation, polled every 5 s while visible; undefined closes it. */
  open(session: string | undefined): void
  send(session: string, text: string): Promise<SendAnswer>
  /** Resets the back-off and runs a round now. */
  tryNow(): void
  /** Explicit "Renew now": asks for the signer approvals renewal needs. */
  renewNow(): void
  /** ADDED. "The words match". The invitee omits `invitationId` (its pending
   * group has one invitation); the inviter names the issued invitation. */
  confirmWords(session: string, invitationId?: string): Promise<WordsAnswer>
  /** ADDED. "The words do not match": final, abandons the invitation. */
  rejectWords(session: string, invitationId?: string): Promise<WordsAnswer>
}
