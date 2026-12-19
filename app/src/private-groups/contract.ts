/**
 * The delivery driver contract for Private groups (spec section 11, E10).
 *
 * This module is the seam between the screens and the engine. The screens only
 * ever see `PrivateGroupsDriver`. A separate engineer swaps the fake driver
 * for the real one by returning it from `createDriver` in `driver-client.ts`.
 * Nothing under `private-groups/` imports the engine, the WASM modules or the
 * lab panels, and nothing here may.
 *
 * Part one repeats the spec's types as written. Part two is what the screens
 * need on top of them: every command, the message shape and the review data.
 * Part two is the list the engine work must supply (`ENGINE_MUST_SUPPLY`).
 */

// ---------------------------------------------------------------------------
// Part one: the spec's event contract, section 11.
// ---------------------------------------------------------------------------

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

export type MessageState =
  | { state: 'sending' }
  | { state: 'deposited'; evidence?: 'signed' | 'echo' }
  | { state: 'held'; reason: HoldReason }
  | { state: 'failed'; reason: FailureReason }

export type HoldReason = 'box-unreachable' | 'earlier-held' | 'update-required' | 'consent-needed'
  | 'credential-expired' | 'compromised-hold' | 'paused-tor-only' | 'refused' | 'unknown-outcome'
export type FailureReason = 'group-ended' | 'removed' | 'fenced'

export type MemberState = {
  person: string
  devices: { leaf: string; own: boolean; admin: boolean; pending: boolean; removing: boolean }[]
  claimCopy?: string
  canContinueRemoval: boolean
}

export type InvitationState = {
  id: string; label: string; leg: 1 | 2 | 3 | 4 | 'compare-words' | 'adding' | 'done'
  role?: 'inviter' | 'invitee'
  expiresAt: number; error?: 'mismatch' | 'expired' | 'refused' | 'add-failed'
}

/** Named `Event` in the engine contract (`app/src/mls-delivery-contract.ts`); `DriverEvent` avoids shadowing the DOM type here. */
export type Event =
  | { type: 'home'; link: HomeLink }
  | { type: 'device'; device: DeviceState }
  | { type: 'groups'; groups: GroupSummary[] }
  | { type: 'messages'; session: string; added: Message[]; changed: { id: string; state: MessageState }[] }
  | { type: 'members'; session: string; members: MemberState[] }
  | { type: 'invitations'; session: string; invitations: InvitationState[] }
  | { type: 'consent-needed'; scope: string /* existing typed consent */ }
  | { type: 'history-limit'; session: string }
export type DriverEvent = Event

/** Same as the engine contract: the answer to `send`. */
export type SendAnswer = { state: 'queued'; id: string } | { state: 'checking'; id: string } | { state: 'refused'; reason: Extract<MessageState, { state: 'held' | 'failed' }>['reason'] | 'busy' | 'too-long' }

// ---------------------------------------------------------------------------
// Part two: what the screens need beyond the event contract.
// The engine work must supply every item below. The fake driver stands in.
// ---------------------------------------------------------------------------

/** One message as the engine contract defines it (`id` is the engine history id, `sender` the MLS leaf in hex,
 * `at` when this device first saw or sent it). Only own messages carry `state`. */
export type Message = { id: string; sender: string; mine: boolean; text: string; at: number; state?: MessageState }

/** What the conversation draws: a `Message` with the sender resolved to a person and a name, and a state always present.
 * The store builds it from `Message` and the group's members, so a real driver supplies only `Message`. */
export type MessageView = Message & {
  /** The person's key. Used for the avatar colour and to group runs. */
  person: string
  /** Already passed through `sanitiseDisplayName`. */
  senderName: string
  state: MessageState
}

/** A person's display data. The driver resolves names; the screens never see raw keys as text. */
export type PersonRef = { person: string; name: string; isYou: boolean; role: 'admin' | 'member' }

/** A home box this device could use. `ownerName` is the first name used for "{home}". */
export type HomeBox = {
  id: string
  ownerName?: string
  ownerIsYou: boolean
  supportsPrivateGroups: boolean
  /** True only when this device is the keeper of the box. */
  keeperHere: boolean
}

export type Payload = {
  kind: 'home-pass' | 'join-code' | 'invitation' | 'reply'
  /** The text to copy. The screens add the C-P9-13 line when copying. */
  text: string
}

/** The code transfer for one payload. VMI2 for invitation and reply, a new kind for the others (E5). */
export type ExchangeCodec = {
  frames(payload: Payload): string[]
  scanner(expect: Payload['kind']): FrameScanner
}
export type FrameScanner = {
  /** Returns the whole payload text when complete. Throws `Error` on a mixed transfer. */
  read(frame: string): string | undefined
  readonly received: number
  readonly total: number
  close(): void
}

/** Whether pasted text is a complete, valid payload of the kind expected. */
export type PasteCheck =
  | { ok: true; text: string }
  | { ok: false; why: 'incomplete' | 'wrong-kind' | 'mismatch' | 'not-a-code' }

/** Safety words, derived as Signet Contacts v1 does (spoken-token `deriveDirectionalPair`, counter 0). */
export type SafetyWords = { youSay: string; theySay: string }

export type InvitationReview = {
  /** Inviter persona key. Matched against local contacts by the UI. */
  inviter: string
  inviterName: string
  group: string
  memberCount: number
  safety: SafetyWords
  /** The engine still compares the expected persona before signing. */
  digest: string
}

export type JoinProblem = 'wrong-device' | 'expired' | 'changed' | 'withdrawn'

export type HomeSetupInput = { homeBoxId: string } | { homePass: string }
export type SetupProblem = 'pass-used' | 'box-silent' | 'stopped'

export type InviteLeg = 'home-pass' | 'join-code' | 'invitation' | 'reply'
export type InviteProblem = 'wrong-join-code' | 'wrong-reply' | 'expired' | 'add-failed'

/** The part of the driver the engine contract defines, with its names (`app/src/mls-delivery-contract.ts`).
 * When the engine branch is merged, replace this interface and the types above with
 * `export * from '../mls-delivery-contract.js'`; the rest of the file is the screens' own extension. */
export interface EngineDriver {
  /** The listener first receives the current home, device and groups state. */
  subscribe(listener: (event: Event) => void): () => void
  /** The open conversation, polled every 5 s while visible; undefined closes it. */
  open(session: string | undefined): void
  send(session: string, text: string): Promise<SendAnswer>
  /** Resets the back-off and runs a round now. */
  tryNow(): void
  /** Explicit "Renew now": asks for the signer approvals renewal needs. */
  renewNow(): void
}

/** What the screens may ask the engine to do, beyond `EngineDriver`. Every method resolves; failures come back as values. */
export interface PrivateGroupsDriver extends EngineDriver {
  readonly paired?: false
  /** Current state for a late subscriber, so a screen opened later need not wait for a change. */
  snapshot(): DriverSnapshot
  codec(): ExchangeCodec
  checkPaste(text: string, expect: Payload['kind'], context?: { invitationId?: string }): PasteCheck

  // Device
  homeBoxes(): Promise<HomeBox[]>
  setUp(input: HomeSetupInput): Promise<{ ok: true } | { ok: false; problem: SetupProblem }>
  /** Answers a `consent-needed` event. */
  answerConsent(approved: boolean): void
  removeThisDevice(options: { compromised: boolean }): Promise<void>
  devices(): Promise<{ id: string; own: boolean }[]>
  groupCountOnThisHome(): number

  // Groups
  create(input: { name: string; homeBoxId: string }): Promise<{ ok: true; session: string } | { ok: false }>
  rename(session: string, name: string): Promise<void>
  messages(session: string): Promise<MessageView[]>
  retryHistory(session: string): void
  markRead(session: string): void
  people(session: string): PersonRef[]
  homeName(session?: string): string
  leave(session: string): Promise<void>
  forget(session: string): Promise<void>
  removeMember(session: string, person: string): Promise<void>
  continueRemoval(session: string, person: string): Promise<void>
  setAdmin(session: string, person: string, admin: boolean): Promise<{ ok: boolean }>

  // Invite (inviter side)
  startInvitation(session: string, label: string): { id: string; skipHomePass: boolean } | undefined
  invitationPayload(id: string, leg: 'home-pass' | 'invitation'): Promise<Payload | undefined>
  submitInvitationPayload(id: string, leg: 'join-code' | 'reply', text: string): Promise<{ ok: true } | { ok: false; problem: InviteProblem }>
  cancelInvitation(id: string): Promise<void>

  // Join (invitee side)
  joinHomePass(text: string): Promise<{ ok: true } | { ok: false; problem: SetupProblem }>
  joinCode(): Promise<Payload>
  receiveInvitation(text: string): Promise<{ ok: true; review: InvitationReview } | { ok: false; problem: JoinProblem }>
  /** Called once the safety words are confirmed or the inviter is a saved contact. */
  acceptInvitation(digest: string): Promise<{ ok: true; reply: Payload } | { ok: false }>
  declineInvitation(digest: string): void
  /** True when this device already uses the home the invitation names, so the home pass leg is skipped. */
  needsHomePass(): boolean
}

export type DriverSnapshot = {
  home: HomeLink
  device: DeviceState
  groups: GroupSummary[]
  invitations: Record<string, InvitationState[]>
  members: Record<string, MemberState[]>
  historyLimited: string[]
  /** The keeper of an eligible home box is here. Gates New private group (Q2). */
  keeperHere: boolean
}

/** The engine must supply these, in addition to the event contract. The fake driver stands in. */
export const ENGINE_MUST_SUPPLY = [
  'E0  Product selection that does not need the private-invitations account network default',
  'E1  Home pass payload (Link relays, witness pairing, route pairing) and ExchangeCodec kind for it',
  'E2  Enrolment authorised by the home pass, so setUp needs no command on the box',
  'E3  One batched consent for the device credential, leaf binding and box sign-in (consent-needed, answerConsent)',
  'E4  Safety words as a directional pair, identical on web and Android, with shared vectors (InvitationReview.safety)',
  'E5  Join code payload and ExchangeCodec frames for join code, home pass, invitation and reply',
  'E6  Leave request (leave) to the admins over the home box',
  'E8  Foreground renewal of credential and binding (renew, renewal-due, bindingExpiresAt)',
  'E10 The foreground delivery driver and the events above, plus snapshot, open, tryNow, renewNow (engine names)',
  'Also: homeBoxes, keeperHere, people, homeName, create, rename, messages, retryHistory, send, markRead,',
  '      removeMember, continueRemoval, setAdmin, startInvitation and its payload and submit calls, cancelInvitation,',
  '      join calls, devices, removeThisDevice, groupCountOnThisHome, checkPaste',
] as const


/** An exchange is scoped to one foreground account and one paired home.
 * The UI never holds the registration receipt or a phrase for the other side. */
export interface PairedExchange {
  codec(): ExchangeCodec
  checkPaste(text: string, kind: Payload['kind']): PasteCheck
  joinCode(): Promise<Payload>
  issue(session: string, code: string, expiresAt: number): Promise<Payload>
  accept(text: string, inviter: string, name: string): Promise<Payload>
  record(text: string): Promise<void>
  compare(): Promise<{ session: string; say: string }>
  decide(heard: string | null): Promise<'confirmed' | 'rejected'>
  registerAndAdd(): Promise<void>
  close(): void
}

/** Operations available to the paired-device product. Keep the development
 * gallery's onboarding and simulated administration out of this interface. */
export interface PairedGroupsDriver extends Pick<PrivateGroupsDriver,
  'subscribe' | 'open' | 'send' | 'tryNow' | 'renewNow' | 'snapshot' | 'markRead' | 'people' | 'homeName' | 'retryHistory'> {
  readonly paired: true
  retained(session: string): Message[]
  routes(): Promise<string[]>
  parseAccount(text: string): string | undefined
  joinAccount(code: string): string
  exchange(route: string): PairedExchange | undefined
  createOnRoute(route: string, name: string): Promise<string | undefined>
  interact<T>(work: () => Promise<T>): Promise<T>
  cancel(): void
}
export type ScreenDriver = PrivateGroupsDriver | PairedGroupsDriver
