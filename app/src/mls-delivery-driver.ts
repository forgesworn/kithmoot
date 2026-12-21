import { moveTargets } from './room-mls-move.js'
import type { DeviceState, Event, GroupSummary, HomeLink, InvitationState, MemberState, Message, MessageState, PrivateGroupsDriver, SendAnswer, WordsAnswer } from './mls-delivery-contract.js'
import type { MlsRecordOutcome } from './mls-message-driver.js'
import { forgetDerivedSafetyWords } from './mls-safety-words-gate.js'
import { PairedInvitation, type InvitationOperation } from './mls-paired-invitation.js'
import { admin2ProductSelected } from './mls-invitation-profile.js'
import type { SafetyWordsTranscript } from './mls-safety-words.js'

/** Owner answers, mirroring MlsRoomForegroundResult: `busy` means another
 * foreground operation holds the owner (retry shortly, not unreachable). */
export type PortResult<T> = { state: 'done'; value: T } | { state: 'busy' } | { state: 'interrupted' }
export type DeviceReading = { state: 'ready'; credentialExpiresAt: number } | Exclude<DeviceState, { state: 'ready' | 'renewal-due' | 'setting-up' }>
export interface GroupReading {
  session: string; name: string; destination?: string
  /** Engine phase type (`Active`, `PendingJoin`, `NeedsRecovery`, `Removed`, `Expired`) and recovery reason. */
  phase: string; phaseReason?: string
  isAdmin: boolean; isKeeperDevice: boolean
  /** This device's own leaf binding expiry (seconds). */
  bindingExpiresAt: number
  updateRequired: boolean; compromisedHold: boolean
  members: { leafId: string; identity: string; own: boolean; pending: boolean; admin: boolean }[]
  /** Witnessed local history, oldest first, already decoded as text. Own
   * sends carry the persisted record id prefixes they fanned out, so the
   * evidence survives a restart (absent for sends saved before that). */
  history: { id: string; direction: 'sent' | 'received'; leaf: string; text: string; records?: string[] }[]
  /** History reached the local bound and older entries were dropped. */
  historyLimited: boolean
  /** Hex ids of records still in the engine outbox. */
  outbox: string[]
  /** The invitee's pending join (E4): `pending` until the person confirms the
   * safety words. A pending join is not delivered to, so no Welcome is
   * fetched or adopted. Rejected joins are not listed at all. */
  join?: { expiresAt: number; words: 'pending' | 'confirmed' }
}
export type RoundReading =
  | { state: 'done'; complete: boolean; processed: number; limited: boolean; stalled: boolean; records: Record<string, MlsRecordOutcome> }
  | { state: 'unreachable' }
  | { state: 'limited' }
  | { state: 'refused'; reason: 'device' | 'installation' | 'credential' }
  | { state: 'consent-needed'; scope: string }
  | { state: 'stopped'; phase: string; reason?: string }
  | { state: 'held'; reason: string }
export type SendReading = { state: 'sent'; operation: string; records: string[] } | { state: 'refused'; reason: 'update-required' | 'compromised-hold' | 'credential-expired' | 'refused' }
export type WordsReading = { state: 'confirmed' | 'rejected' } | { state: 'refused'; reason: 'not-ready' | 'unknown-invitation' | 'already-decided' | 'refused' }
export type DerivedWordsReading = { state: 'ready'; say: string } | { state: 'refused'; reason: 'mismatch' | 'rejected' | 'unknown-invitation' | 'refused' }
export type RenewReading = { state: 'renewed'; bindingExpiresAt: number } | { state: 'consent-needed'; scope: string } | { state: 'refused'; reason: string }

/** The production port is the room owner (one foreground operation at a
 * time, its own persona and endpoint fences). Tests substitute it. */
export interface DeliveryPort {
  invitation?: InvitationOperation
  device(): Promise<PortResult<DeviceReading>>
  groups(): Promise<PortResult<GroupReading[]>>
  round(session: string): Promise<PortResult<RoundReading>>
  send(session: string, text: string, allocated?: (operation: string) => void): Promise<PortResult<SendReading>>
  /** Renew this device's group binding (also satisfies an engine-required
   * Update). `interactive` false must refuse instead of prompting. */
  renew(session: string, interactive: boolean): Promise<PortResult<RenewReading>>
  /** Record the person's safety words decision (E4). */
  decideWords(session: string, decision: 'confirmed' | 'rejected', invitationId?: string): Promise<PortResult<WordsReading>>
  /** Derive this side's words from the exchanged transcript (after the reply). */
  deriveWords(session: string, transcript: SafetyWordsTranscript, invitationId?: string): Promise<PortResult<DerivedWordsReading>>
  /** Synchronously invalidate all in-flight work; the promise joins its tails. */
  invalidate(): Promise<void>
}
/** Read synchronously at every step. `token` changes on account change, lock,
 * sign-out, identity generation and switch generation. */
export interface DeliveryFences {
  visible(): boolean; switchOn(): boolean; signedIn(): boolean; quiet(): boolean; token(): string | undefined
}
export interface DeliveryClock { now(): number; setTimeout(run: () => void, ms: number): unknown; clearTimeout(handle: unknown): void }
type VisibilitySource = Pick<Document, 'addEventListener' | 'removeEventListener'>

export const OPEN_POLL_MS = 5_000
export const IDLE_POLL_MS = 30_000
export const MAX_BACKOFF_MS = 60_000
export const BUSY_RETRY_MS = 2_000
/** Spec Q6: the visible warning appears only within 3 days of expiry. */
export const RENEWAL_WARNING_SECONDS = 3 * 86_400
/** Foreground renewal starts earlier, so the warning only shows if it failed. */
export const RENEWAL_AHEAD_SECONDS = 4 * 86_400
const CATCH_UP_LIMIT = 4
const runnablePhase = (g: GroupReading) => g.join?.words !== 'pending' && (g.phase === 'Active' || g.phase === 'PendingJoin' || g.phase === 'NeedsRecovery' && g.phaseReason === 'Gap')

export function groupPhase(g: Pick<GroupReading, 'phase' | 'phaseReason'>): GroupSummary['phase'] {
  switch (g.phase) {
    case 'Active': return 'active'
    case 'PendingJoin': return 'joining'
    case 'Removed': return 'removed'
    case 'Expired': return 'ended'
    case 'NeedsRecovery': return g.phaseReason === 'Gap' ? 'active' : 'fenced'
    default: return 'fenced'
  }
}

interface Tracked { records?: string[]; refused?: SendReading & { state: 'refused' }; outcomes: Record<string, MlsRecordOutcome>; at: number }
export interface MessageContext {
  phase: GroupSummary['phase']; outbox: readonly string[]; quiet: boolean; credentialExpired: boolean
  compromisedHold: boolean; updateRequired: boolean; consentNeeded: boolean; link: HomeLink['state']
}

/** Own-message state. `deposited` needs delivery evidence for every record
 * of the send: an engine-accepted signed receipt (`signed`) or the box's
 * authenticated echo of that exact envelope's hash over the paired Link route
 * (`echo`, owner decision 19 December 2026). The message driver records
 * `echo` only after the echo matched the bytes deposited; a mismatched echo
 * is a refusal. A record that left the outbox with neither, or a send with no
 * records (a group with only this device), is `unknown-outcome`. */
export function ownMessageState(tracked: Tracked | undefined, c: MessageContext, earlierHeld: boolean): MessageState {
  if (c.phase === 'removed') return { state: 'failed', reason: 'removed' }
  if (c.phase === 'ended') return { state: 'failed', reason: 'group-ended' }
  if (c.phase === 'fenced') return { state: 'failed', reason: 'fenced' }
  if (tracked?.refused) return { state: 'held', reason: tracked.refused.reason }
  const records = tracked?.records
  if (records && records.length && records.every(r => tracked!.outcomes[r] === 'signed' || tracked!.outcomes[r] === 'echo'))
    return { state: 'deposited', evidence: records.every(r => tracked!.outcomes[r] === 'signed') ? 'signed' : 'echo' }
  const waiting = records ? records.some(r => c.outbox.includes(r)) : tracked ? true : c.outbox.length > 0
  if (!waiting) return { state: 'held', reason: 'unknown-outcome' }
  if (records?.some(r => tracked!.outcomes[r] === 'refused' && c.outbox.includes(r))) return { state: 'held', reason: 'refused' }
  if (c.quiet) return { state: 'held', reason: 'paused-tor-only' }
  if (c.credentialExpired) return { state: 'held', reason: 'credential-expired' }
  if (c.compromisedHold) return { state: 'held', reason: 'compromised-hold' }
  if (c.updateRequired) return { state: 'held', reason: c.consentNeeded ? 'consent-needed' : 'update-required' }
  if (c.link === 'unreachable' || c.link === 'limited') return { state: 'held', reason: 'box-unreachable' }
  if (c.link === 'refused') return { state: 'held', reason: 'refused' }
  if (earlierHeld) return { state: 'held', reason: 'earlier-held' }
  return { state: 'sending' }
}

/** After a restart the in-memory outcomes are gone. A Leaf record leaves the
 * engine outbox only through the delivered step, which the message driver
 * takes only after the box echoed that exact envelope's hash, so a persisted
 * record no longer in the outbox carries `echo` evidence. */
export function persistedOrTracked(tracked: Tracked | undefined, records: readonly string[] | undefined, c: MessageContext, earlierHeld: boolean): MessageState {
  if (!records) return ownMessageState(tracked, c, earlierHeld)
  const outbox = c.outbox.map(record => record.slice(0, 16))
  if (tracked) {
    // A second tab may have completed these records since our last round.
    // Require the same persisted fan-out and keep any direct refusal.
    if (!tracked.records || records.length !== tracked.records.length ||
        !tracked.records.every((id, i) => id.slice(0, 16) === records[i])) return ownMessageState(tracked, c, earlierHeld)
    const outcomes = { ...tracked.outcomes }
    for (const id of tracked.records) {
      if ((!outcomes[id] || outcomes[id] === 'held') && !outbox.includes(id.slice(0, 16))) outcomes[id] = 'echo'
    }
    return ownMessageState({ ...tracked, outcomes }, c, earlierHeld)
  }
  const outcomes: Record<string, MlsRecordOutcome> = {}
  for (const record of records) if (!outbox.includes(record)) outcomes[record] = 'echo'
  return ownMessageState({ records: [...records], outcomes, at: 0 }, { ...c, outbox }, earlierHeld)
}

export function memberStates(members: GroupReading['members']): MemberState[] {
  const people = new Map<string, MemberState>()
  for (const m of members) {
    const person = people.get(m.identity) ?? { person: m.identity, devices: [], canContinueRemoval: false }
    person.devices.push({ leaf: m.leafId, own: m.own, admin: m.admin, pending: m.pending, removing: false })
    people.set(m.identity, person)
  }
  return [...people.values()]
}

interface View {
  summary: GroupSummary; messages: Map<string, Message>; membersKey: string; limitSent: boolean
  rounds: number; reading: GroupReading; invitationsKey: string
}

/** Foreground delivery for Private groups (E10). Rounds run only while the
 * page is visible, the switch is on, an account is signed in and no quiet or
 * Tor-only context is open. Hiding, account change, lock, sign-out and switch
 * off stop it synchronously: the pending timer is cleared, the owner is
 * invalidated and `paused` is emitted before the call returns. There is no
 * timer while paused. Each round is the existing witnessed message driver. */
export class BrowserMlsDeliveryDriver implements PrivateGroupsDriver {
  readonly #listeners = new Set<(event: Event) => void>()
  readonly #views = new Map<string, View>()
  readonly #sent = new Map<string, Map<string, Tracked>>()
  readonly #consentAsked = new Set<string>()
  #epoch = 0
  #timer?: unknown
  #running = false
  #poll?: Promise<void>
  #action?: symbol
  #again = false
  #open?: string
  #home: HomeLink = { state: 'paused', reason: 'signed-out' }
  #device: DeviceState = { state: 'not-set-up' }
  #failures = 0
  #catchUp = 0
  #token?: string
  #renewInteractive = false
  #renewTried = new Map<string, number>()
  /** Phrases this person says, set by the invitation flow while it holds the reveal (memory only). */
  #words = new Map<string, string>()
  #exchange?: PairedInvitation
  readonly #onVisibility = () => { if (this.fences.visible()) this.#kick(0); else this.#stop() }

  constructor(private readonly port: DeliveryPort, private readonly fences: DeliveryFences,
    private readonly clock: DeliveryClock = { now: () => Date.now(), setTimeout: (run, ms) => setTimeout(run, ms), clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>) },
    private readonly visibility: VisibilitySource = document) {
    visibility.addEventListener('visibilitychange', this.#onVisibility)
  }

  // A late screen can only see the active account's latest witnessed window.
  #sameAccount(): boolean {
    return !!this.#token && this.#token === this.fences.token() && this.fences.signedIn() && this.fences.switchOn()
  }
  currentHome(): HomeLink { return { ...this.#home } }
  currentDevice(): DeviceState { return this.#sameAccount() ? { ...this.#device } : { state: 'not-set-up' } }
  /** The foreground owner accepts one operation at a time. Let a running
   * delivery round finish, then keep the next poll out of the current
   * button action (including the handoff from registration to Add). */
  async interact<T>(work: () => Promise<T>): Promise<T> {
    if (this.#action || !this.#sameAccount() || this.#pauseReason()) throw new Error('Device unavailable')
    const id = this.#action = Symbol()
    try {
      await this.#poll
      if (this.#action !== id || !this.#sameAccount() || this.#pauseReason()) throw new Error('Device changed')
      return await work()
    } finally {
      if (this.#action === id) {
        this.#action = undefined
        this.#kick(0)
      }
    }
  }
  cancelInteraction(): void {
    this.closeExchange()
    if (!this.#action) return
    this.#action = undefined
    const epoch = this.#epoch
    void this.port.invalidate().catch(() => undefined).finally(() => {
      if (this.#epoch === epoch && this.#sameAccount()) this.#kick(0)
    })
  }
  closeExchange(): void {
    this.#exchange?.close(); this.#exchange = undefined
    this.#words.clear()
    forgetDerivedSafetyWords()
  }
  /** Re-read device and membership through the witnessed owner, even if a
   * stale group with the same label is still in the list. */
  async chatMoveTargets(persona: string) {
    const token = this.fences.token()
    return this.interact(async () => {
      const valid = () => token && this.fences.token() === token && this.#sameAccount() && !this.#pauseReason()
      const device = await this.port.device()
      if (!valid() || device.state !== 'done' || device.value.state !== 'ready' ||
          device.value.credentialExpiresAt <= this.clock.now()) return []
      const groups = await this.port.groups()
      return valid() && groups.state === 'done' ? moveTargets(groups.value, persona, this.clock.now()) : []
    })
  }
  currentGroups() { return this.#sameAccount() ? this.#summaries() : [] }
  currentMembers(session: string) {
    return this.#sameAccount() ? memberStates(this.#views.get(session)?.reading.members ?? []) : []
  }
  currentMessages(session: string) {
    const view = this.#sameAccount() ? this.#views.get(session) : undefined
    return view ? [...view.messages.values()].map(m => structuredClone(m)) : []
  }
  limitedHistory() {
    return this.#sameAccount() ? [...this.#views.values()].filter(v => v.limitSent).map(v => v.summary.session) : []
  }
  markRead(session: string): void {
    const view = this.#sameAccount() ? this.#views.get(session) : undefined
    if (view?.summary.unread) { view.summary.unread = 0; this.#emit({ type: 'groups', groups: this.#summaries() }) }
  }
  subscribe(listener: (event: Event) => void): () => void {
    this.#listeners.add(listener)
    try {
      listener({ type: 'home', link: this.#home })
      listener({ type: 'device', device: this.currentDevice() })
      listener({ type: 'groups', groups: this.currentGroups() })
    } catch { /* A listener's failure stays its own. */ }
    this.#kick(0)
    return () => { this.#listeners.delete(listener) }
  }
  open(session: string | undefined): void {
    this.#open = session
    const view = session && this.#sameAccount() ? this.#views.get(session) : undefined
    if (view) {
      view.summary.unread = 0
      this.#emit({ type: 'messages', session: session!, added: [...view.messages.values()], changed: [] })
      this.#emit({ type: 'groups', groups: this.#summaries() })
    }
    this.#kick(0)
  }
  tryNow(): void { this.#failures = 0; this.#kick(0) }
  /** Re-checks the fences without forcing a round: pauses at once when a
   * fence now holds, and resumes when a fence pause has lifted. Cheap enough
   * to call on every call-state change. */
  recheck(): void {
    const pause = this.#pauseReason()
    if (pause) { if (this.#home.state !== 'paused' || this.#home.reason !== pause || this.#timer !== undefined || this.#running) this.#stop(pause); return }
    if (this.#home.state === 'paused' && this.#home.reason !== 'not-set-up' && this.#timer === undefined && !this.#running) this.#kick(0)
  }
  /** A foreground exchange uses the same owner, account and delivery fences.
   * Starting another one discards the old in-memory reveal and comparison. */
  pairedInvitation(routeId: string): PairedInvitation | undefined {
    if (!admin2ProductSelected() || !this.port.invitation || this.#pauseReason()) return
    const epoch = this.#epoch, token = this.fences.token()
    this.closeExchange()
    this.#exchange = new PairedInvitation(routeId, this.port.invitation.bind(this.port), this,
      () => epoch === this.#epoch && token === this.fences.token() && !this.#pauseReason())
    return this.#exchange
  }

  /** Called by the invitation flow (E5) once this side has the reply and
   * the full transcript: derives the words, which is what makes a decision
   * possible, and shows the invitee's phrase in `compare-words`. Memory only. */
  async prepareWords(session: string, transcript: SafetyWordsTranscript, invitationId?: string): Promise<DerivedWordsReading | { state: 'refused'; reason: 'busy' }> {
    if (this.#pauseReason()) return { state: 'refused', reason: 'busy' }
    const epoch = this.#epoch, token = this.fences.token()
    const answer = await this.port.deriveWords(session, transcript, invitationId)
    if (epoch !== this.#epoch || token !== this.fences.token() || answer.state !== 'done') return { state: 'refused', reason: 'busy' }
    if (answer.value.state !== 'ready') return answer.value
    this.#words.set(wordsKey(session, invitationId), answer.value.say)
    const view = this.#views.get(session)
    if (view && !invitationId) this.#publishJoin(view, view.reading)
    return answer.value
  }
  confirmWords(session: string, invitationId?: string): Promise<WordsAnswer> { return this.#decideWords(session, 'confirmed', invitationId) }
  rejectWords(session: string, invitationId?: string): Promise<WordsAnswer> { return this.#decideWords(session, 'rejected', invitationId) }
  async #decideWords(session: string, decision: 'confirmed' | 'rejected', invitationId?: string): Promise<WordsAnswer> {
    if (this.#pauseReason()) return { state: 'refused', reason: 'busy' }
    // Words not derived in this driver (never, or before a lock or restart).
    if (!this.#words.has(wordsKey(session, invitationId))) return { state: 'refused', reason: 'not-ready' }
    const epoch = this.#epoch, token = this.fences.token()
    const answer = await this.port.decideWords(session, decision, invitationId)
    if (epoch !== this.#epoch || token !== this.fences.token() || answer.state !== 'done') return { state: 'refused', reason: 'busy' }
    if (answer.value.state === 'refused') return answer.value
    // The words stay until a lock or account change, so a second press is
    // answered by the room (same decision, or already decided).
    const view = this.#views.get(session)
    if (view && view.reading.join && !invitationId) {
      // The invitee's answer is shown at once; the next pass lists the group
      // as adding (confirmed) or drops it (rejected).
      const invitations: InvitationState[] = [{ id: session, label: view.reading.name, role: 'invitee',
        leg: decision === 'confirmed' ? 'adding' : 'compare-words', expiresAt: view.reading.join.expiresAt, ...(decision === 'rejected' ? { error: 'mismatch' as const } : {}) }]
      view.invitationsKey = JSON.stringify(invitations)
      this.#emit({ type: 'invitations', session, invitations })
    }
    this.#kick(0)
    return { state: answer.value.state }
  }
  renewNow(): void { this.#renewInteractive = true; this.#renewTried.clear(); this.#failures = 0; this.#kick(0) }

  async send(session: string, text: string): Promise<SendAnswer> {
    if (typeof text !== 'string' || !text.trim()) return { state: 'refused', reason: 'refused' }
    if (new TextEncoder().encode(text).byteLength > 16_384) return { state: 'refused', reason: 'too-long' }
    const pause = this.#pauseReason()
    if (pause === 'tor-only') return { state: 'refused', reason: 'paused-tor-only' }
    if (pause) return { state: 'refused', reason: 'busy' }
    const epoch = this.#epoch, token = this.fences.token(), at = Math.floor(this.clock.now() / 1000)
    let pending: string | undefined
    const answer = await this.port.send(session, text, operation => { pending = 'sent:' + operation })
    const current = epoch === this.#epoch && token === this.fences.token()
    if (answer.state === 'interrupted' && pending) {
      if (current) this.#kick(0)
      return { state: 'checking', id: pending }
    }
    if (answer.state !== 'done') return { state: 'refused', reason: 'busy' }
    if (answer.value.state === 'refused') return { state: 'refused', reason: answer.value.reason }
    const id = 'sent:' + answer.value.operation
    // A changed account must never inherit the send. Reporting busy here
    // would put already committed text back into the old composer's draft.
    if (!current) return { state: 'queued', id }
    const sends = this.#sent.get(session) ?? new Map<string, Tracked>()
    this.#sent.set(session, sends)
    sends.set(id, { at, records: [...answer.value.records], outcomes: {} })
    // After a send the driver rounds immediately (spec section 11).
    this.#kick(0)
    return { state: 'queued', id }
  }

  /** Synchronous fence for account change, lock, sign-out and switch off. */
  invalidate(): Promise<void> {
    this.#stop()
    this.#forget()
    this.#token = undefined
    return this.port.invalidate()
  }
  /** Re-evaluate the fences, for example after sign-in or switching on. */
  resume(): void { this.#kick(0) }
  dispose(): Promise<void> {
    this.visibility.removeEventListener('visibilitychange', this.#onVisibility)
    this.#listeners.clear()
    return this.invalidate()
  }

  #forget(): void {
    this.#action = undefined
    this.closeExchange()
    const had = this.#views.size > 0
    this.#open = undefined
    this.#setDevice({ state: 'not-set-up' })
    this.#views.clear(); this.#sent.clear(); this.#consentAsked.clear(); this.#renewTried.clear()
    this.#failures = 0; this.#catchUp = 0; this.#again = false
    if (had) this.#emit({ type: 'groups', groups: [] })
  }
  #pauseReason(): Extract<HomeLink, { state: 'paused' }>['reason'] | undefined {
    try {
      if (!this.fences.visible()) return 'hidden'
      if (!this.fences.switchOn()) return 'switch-off'
      if (!this.fences.signedIn() || this.fences.token() === undefined) return 'signed-out'
      if (this.fences.quiet()) return 'tor-only'
      return undefined
    } catch { return 'signed-out' }
  }
  #emit(event: Event): void {
    for (const listener of [...this.#listeners]) try { listener(event) } catch { /* Listener failures never stop delivery. */ }
  }
  #setHome(link: HomeLink): void {
    if (JSON.stringify(link) === JSON.stringify(this.#home)) return
    this.#home = link
    this.#emit({ type: 'home', link })
  }
  #setDevice(device: DeviceState): void {
    if (JSON.stringify(device) === JSON.stringify(this.#device)) return
    this.#device = device
    this.#emit({ type: 'device', device })
  }
  #stop(reason = this.#pauseReason() ?? 'signed-out'): void {
    this.#epoch++
    this.#action = undefined
    this.closeExchange()
    if (this.#timer !== undefined) { this.clock.clearTimeout(this.#timer); this.#timer = undefined }
    this.#again = false
    void this.port.invalidate().catch(() => undefined)
    this.#setHome({ state: 'paused', reason })
    // Messages held for the pause are recomputed when delivery resumes.
  }
  #kick(delay: number): void {
    const pause = this.#pauseReason()
    if (pause) { if (this.#home.state !== 'paused' || this.#home.reason !== pause || this.#timer !== undefined || this.#running) this.#stop(pause); return }
    const token = this.fences.token()
    if (token !== this.#token) {
      // A different account or generation never inherits work or state.
      if (this.#token !== undefined) {
        this.#epoch++; this.#running = false
        void this.port.invalidate().catch(() => undefined)
        this.#forget()
      }
      this.#token = token
    }
    if (this.#running) { if (delay === 0) this.#again = true; return }
    if (this.#timer !== undefined) this.clock.clearTimeout(this.#timer)
    const epoch = this.#epoch
    this.#timer = this.clock.setTimeout(() => {
      this.#timer = undefined
      if (epoch === this.#epoch && !this.#action) this.#poll = this.#cycle()
    }, delay)
  }

  async #cycle(): Promise<void> {
    const epoch = this.#epoch, token = this.fences.token()
    const live = () => epoch === this.#epoch && this.fences.token() === token && !this.#pauseReason()
    if (!live()) return this.#kick(0)
    this.#running = true
    let next: number | undefined
    try {
      if (this.#home.state === 'paused') this.#setHome({ state: 'connecting' })
      next = await this.#pass(live)
    } catch {
      next = this.#backoff()
    } finally { this.#running = false }
    if (!live()) return this.#kick(0)
    if (this.#again) { this.#again = false; next = 0 }
    if (next !== undefined) this.#kick(next)
  }
  #interval(): number { return this.#open ? OPEN_POLL_MS : IDLE_POLL_MS }
  #backoff(): number {
    this.#failures++
    return Math.min(MAX_BACKOFF_MS, this.#interval() * 2 ** (this.#failures - 1))
  }

  /** One delivery pass. Returns the next delay, or undefined when stale. */
  async #pass(live: () => boolean): Promise<number | undefined> {
    const nowSeconds = () => Math.floor(this.clock.now() / 1000)
    const device = await this.port.device()
    if (!live() || device.state === 'interrupted') return undefined
    if (device.state === 'busy') return BUSY_RETRY_MS
    const d = device.value
    if (d.state !== 'ready') {
      this.#setDevice(d)
      if (d.state === 'not-set-up' || d.state === 'unsupported-signer') { this.#setHome({ state: 'paused', reason: 'not-set-up' }); return undefined }
    } else {
      this.#setDevice(d.credentialExpiresAt - nowSeconds() <= RENEWAL_WARNING_SECONDS ? { state: 'renewal-due', at: d.credentialExpiresAt } : d)
    }
    const ready = d.state === 'ready' && d.credentialExpiresAt > nowSeconds()
    const credentialExpired = d.state === 'expired' || d.state === 'ready' && !ready
    const before = await this.port.groups()
    if (!live() || before.state === 'interrupted') return undefined
    if (before.state === 'busy') return BUSY_RETRY_MS
    const order = [...before.value].sort((a, b) => Number(b.session === this.#open) - Number(a.session === this.#open))
    const rounds = new Map<string, RoundReading>()
    let consentNeeded = false
    for (const group of ready ? order.filter(runnablePhase) : []) {
      // E8: foreground binding renewal, and any engine-required Update.
      const due = group.phase === 'Active' && (group.updateRequired || group.bindingExpiresAt - nowSeconds() <= RENEWAL_AHEAD_SECONDS)
      const last = this.#renewTried.get(group.session)
      if (due && (this.#renewInteractive || last === undefined || this.clock.now() - last >= 3_600_000)) {
        this.#renewTried.set(group.session, this.clock.now())
        const renewed = await this.port.renew(group.session, this.#renewInteractive)
        if (!live() || renewed.state === 'interrupted') return undefined
        if (renewed.state === 'done' && renewed.value.state === 'consent-needed') { consentNeeded = true; this.#askConsent(renewed.value.scope) }
      }
      const view = this.#views.get(group.session)
      if (view && view.summary.sync === 'not-checked') { view.summary.sync = 'catching-up'; this.#emit({ type: 'groups', groups: this.#summaries() }) }
      const round = await this.port.round(group.session)
      if (!live() || round.state === 'interrupted') return undefined
      if (round.state === 'busy') return BUSY_RETRY_MS
      rounds.set(group.session, round.value)
      if (round.value.state === 'consent-needed') { consentNeeded = true; this.#askConsent(round.value.scope) }
      if (round.value.state === 'done') {
        const sends = this.#sent.get(group.session)
        for (const tracked of sends?.values() ?? []) for (const record of tracked.records ?? []) {
          const outcome = round.value.records[record]
          if (outcome) tracked.outcomes[record] = outcome
        }
      }
    }
    this.#renewInteractive = false
    const after = await this.port.groups()
    if (!live() || after.state === 'interrupted') return undefined
    if (after.state === 'busy') return BUSY_RETRY_MS
    const delay = this.#settleHome(rounds)
    this.#publish(after.value, rounds, { quiet: this.fences.quiet(), credentialExpired, consentNeeded })
    const catchingUp = [...rounds.values()].some(r => r.state === 'done' && !r.complete && r.processed > 0 && !r.stalled)
    if (catchingUp && delay === this.#interval() && this.#catchUp < CATCH_UP_LIMIT) { this.#catchUp++; return 0 }
    this.#catchUp = 0
    return delay
  }

  #askConsent(scope: string): void {
    if (this.#consentAsked.has(scope)) return
    this.#consentAsked.add(scope)
    this.#emit({ type: 'consent-needed', scope })
  }

  #settleHome(rounds: Map<string, RoundReading>): number {
    const now = this.clock.now(), all = [...rounds.values()]
    const refused = all.find((r): r is Extract<RoundReading, { state: 'refused' }> => r.state === 'refused')
    if (refused) { this.#setHome({ state: 'refused', reason: refused.reason }); return this.#backoff() }
    if (all.some(r => r.state === 'done' && !r.stalled && !r.limited)) {
      this.#failures = 0
      this.#setHome(this.#home.state === 'connected' ? this.#home : { state: 'connected', since: now })
      return this.#interval()
    }
    if (all.some(r => r.state === 'limited' || r.state === 'done' && r.limited)) {
      this.#setHome({ state: 'limited', nextAttemptAt: now + MAX_BACKOFF_MS })
      return MAX_BACKOFF_MS
    }
    if (all.some(r => r.state === 'unreachable' || r.state === 'done' && r.stalled)) {
      const delay = this.#backoff()
      this.#setHome({ state: 'unreachable', since: this.#home.state === 'unreachable' ? this.#home.since : now, nextAttemptAt: now + delay })
      return delay
    }
    // No group needed the box (none runnable, or only held or stopped): no
    // box answer exists, so `connected` is not claimed.
    return this.#interval()
  }

  #publish(groups: GroupReading[], rounds: Map<string, RoundReading>, flags: { quiet: boolean; credentialExpired: boolean; consentNeeded: boolean }): void {
    const seen = new Set<string>()
    const now = Math.floor(this.clock.now() / 1000)
    for (const g of groups) {
      seen.add(g.session)
      let view = this.#views.get(g.session)
      const fresh = !view
      const phase = groupPhase(g)
      const round = rounds.get(g.session)
      const previousSync = view?.summary.sync ?? 'not-checked'
      const sync: GroupSummary['sync'] = !round ? previousSync
        : round.state === 'done' ? round.complete ? 'up-to-date' : round.processed > 0 && !round.stalled ? 'catching-up' : 'partial'
        : g.phase === 'NeedsRecovery' ? 'partial' : previousSync === 'not-checked' ? 'not-checked' : 'partial'
      view ??= { summary: undefined as unknown as GroupSummary, messages: new Map(), membersKey: '', limitSent: false, rounds: 0, reading: g, invitationsKey: '' }
      view.reading = g
      if (round) view.rounds++
      const added: Message[] = [], changed: { id: string; state: MessageState }[] = []
      const context: MessageContext = { phase, outbox: g.outbox, quiet: flags.quiet, credentialExpired: flags.credentialExpired,
        compromisedHold: g.compromisedHold, updateRequired: g.updateRequired, consentNeeded: flags.consentNeeded, link: this.#home.state }
      let earlierHeld = false, unread = view.summary?.unread ?? 0, heldCount = 0
      const sends = this.#sent.get(g.session)
      // The room store rolls history by count and byte size. Never replay
      // evicted bodies when a conversation reopens on this page.
      const retained = new Set(g.history.map(entry => entry.id))
      for (const id of view.messages.keys()) {
        if (!retained.has(id)) { view.messages.delete(id); sends?.delete(id) }
      }
      for (const entry of g.history) {
        const mine = entry.direction === 'sent'
        const state = mine ? persistedOrTracked(sends?.get(entry.id), entry.records, context, earlierHeld) : undefined
        if (state?.state === 'held') { heldCount++; if (state.reason !== 'unknown-outcome') earlierHeld = true }
        const known = view.messages.get(entry.id)
        if (!known) {
          const message: Message = { id: entry.id, sender: entry.leaf, mine, text: entry.text, at: sends?.get(entry.id)?.at ?? now, ...(state ? { state } : {}) }
          view.messages.set(entry.id, message); added.push(message)
          if (!fresh && !mine && this.#open !== g.session) unread++
        } else if (state && JSON.stringify(known.state) !== JSON.stringify(state)) {
          known.state = state; changed.push({ id: entry.id, state })
        }
      }
      const latest = g.history.at(-1)
      view.summary = { session: g.session, name: g.name, memberCount: new Set(g.members.map(m => m.identity)).size,
        isAdmin: g.isAdmin, isKeeperDevice: g.isKeeperDevice, phase, sync, bindingExpiresAt: g.bindingExpiresAt,
        renewalDue: phase === 'active' && g.bindingExpiresAt - now <= RENEWAL_WARNING_SECONDS,
        ...(latest ? { last: { sender: latest.leaf, mine: latest.direction === 'sent', text: latest.text, at: view.messages.get(latest.id)?.at ?? now } } : {}),
        unread: this.#open === g.session ? 0 : unread, heldCount }
      this.#views.set(g.session, view)
      if (added.length || changed.length) this.#emit({ type: 'messages', session: g.session, added, changed })
      const members = memberStates(g.members), key = JSON.stringify(members)
      if (key !== view.membersKey) { view.membersKey = key; this.#emit({ type: 'members', session: g.session, members }) }
      if (g.historyLimited && !view.limitSent) { view.limitSent = true; this.#emit({ type: 'history-limit', session: g.session }) }
      this.#publishJoin(view, g)
    }
    for (const session of [...this.#views.keys()]) if (!seen.has(session)) { this.#views.delete(session); this.#sent.delete(session) }
    this.#emit({ type: 'groups', groups: this.#summaries() })
  }
  /** The invitee's side of its own invitation (E4): compare words, then
   * adding until the Welcome is adopted, then done. The inviter's side is
   * driven by the invitation flow (E5), not by rounds. */
  #publishJoin(view: View, g: GroupReading): void {
    const label = g.name, base = { id: g.session, label, role: 'invitee' as const }
    const words = this.#words.get(wordsKey(g.session))
    const invitations: InvitationState[] = g.join
      ? [{ ...base, leg: g.join.words === 'pending' ? 'compare-words' : 'adding', expiresAt: g.join.expiresAt, ...(g.join.words === 'pending' && words ? { words: { say: words } } : {}) }]
      : view.invitationsKey ? [{ ...base, leg: 'done', expiresAt: 0 }] : []
    const key = JSON.stringify(invitations)
    if (key === view.invitationsKey || !invitations.length) return
    view.invitationsKey = key
    this.#emit({ type: 'invitations', session: g.session, invitations })
  }
  #summaries(): GroupSummary[] { return [...this.#views.values()].map(view => ({ ...view.summary, ...(view.summary.last ? { last: { ...view.summary.last } } : {}) })) }
}

const wordsKey = (session: string, invitationId?: string) => `${session}:${invitationId ?? ''}`
