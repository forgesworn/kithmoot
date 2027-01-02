import { spryCredentials, spryGrant, spryPeers, spryRegisterDevices, spryVouch, newSpryKey, spryDeviceKey, SpryRequestError,
  isSpryStandardOffer, SHARED_RELAY_UNAVAILABLE, type SpryOffer, type SpryPairing, type SpryCredential } from '../../src/spry.js'
import { spryDevicePublicKey } from '../../src/spry-key.js'
import { parseSpryControl, spryNodeCard } from '../../src/spry-link.js'
import type { RoomSession } from '../../src/session.js'
import { SPRY_WITHDRAWAL_KEYS, SpryWithdrawalsFull, SpryWithdrawalsUnreadable, type SpryWithdrawal, type SpryWithdrawalId, type SpryWithdrawalSettled, type SpryWithdrawalState } from './spry-pairing.js'
import { SpryWithdrawals, type SpryWithdrawalOutcome } from './spry-withdrawals.js'

/** Keys registered per participant, so a link holder cannot churn devices to
 *  push genuine members out of a grant's 64 entries. A person's third device
 *  is let in by a member vouching for it on a call. */
export const SPRY_KEYS_PER_PARTICIPANT = 2
/** Stop adding other members' keys once the node reports this many entries,
 *  leaving room under its 64 for the owner's own devices and vouches. */
export const SPRY_GRANT_HEADROOM = 56
/** A node without the room-grant paths is not asked again for this long. */
export const SPRY_UNSUPPORTED_MS = 60 * 60 * 1000
/** Retries after a refused redemption in the first minute of an offer or call. */
export const SPRY_RETRY_MS: readonly number[] = [3000, 10000, 30000]
const RETRY_WINDOW_MS = 60_000
const SPRY_REGISTRATION_COALESCE_MS = 150
/** A member vouches only while its own redemption of the grant is this fresh. */
const VOUCH_FRESH_MS = 10 * 60 * 1000

export interface SpryRoomOptions {
  /**
   * Whether this device shares its own relay in this room: it publishes the
   * room's grant (with its node card, for a private node) to the room and
   * registers members' keys. Either way a paired device holds the grant for
   * its own calls and registers its own key. Defaults to true.
   */
  share?: boolean
  /** Told the time (milliseconds) whenever this device's own node refuses or does not answer a credential request. Never stored. */
  ownFailure?: (at: number) => void
  /** Test seam for the vouch delay, in milliseconds. */
  jitter?: () => number
  /**
   * Whether this device may use another member's relay (a built-in relay
   * over `spry:`, or a paired node over `https:`), given the participant who
   * runs it (the one whose own, unmarked descriptor carries the offer), or
   * undefined when no single participant does. Using one shows
   * that member this device's internet address; with Hide my IP address on,
   * the app allows it only after a one-time choice naming them. Until this
   * says yes, the offer is neither redeemed nor applied. Defaults to yes.
   * Never asked about this device's own node.
   */
  mayUse?: (host: string | undefined) => boolean
  /** Local acceptance builds only (`VITE_E2E_SPRY_LOOPBACK_TURN`): a
   *  standard node may answer with 127.0.0.1. */
  loopbackTurn?: boolean
  /** This computer's own built-in relay's local listener, read at each
   *  credential request for the pairing in use, given its endpoint; undefined
   *  for any pairing that is not that relay (see
   *  `SpryCredentialOptions.localTurn`). */
  localTurn?: (endpoint: string) => { host: string; port: number } | undefined
  /** The pairing id the `saved` offer came from, when it was this pairing's
   *  own `/v1/grants` answer. Only then is it treated as this device's grant. */
  savedPairing?: string
  /** The requests to end sharing kept for this participant and room, read
   *  before the room listens to anything. Defaults to `withdrawals`' own. */
  recorded?: SpryWithdrawal[]
  /** The app-wide worker that ends sharing the node has not confirmed.
   *  Defaults to one of the room's own, kept in memory. */
  withdrawals?: SpryRoomWithdrawals
  /** The share choice as stored now (made here, or chosen), or undefined
   *  when storage cannot say. Re-read before a fresh grant is published. */
  shareChoice?: () => boolean | undefined
  /** Store the share choice. */
  saveShare?: (on: boolean) => void
  /** Told when the room's sharing or its pending request changes. */
  changed?: () => void
}

/** What the room needs of the withdrawal worker. */
export type SpryRoomWithdrawals = Pick<SpryWithdrawals, 'forRoom' | 'add' | 'put' | 'remove' | 'renew' | 'wake' | 'settleNow' | 'settledFor' | 'subscribe' | 'damagedFor' | 'clearDamaged'>
/** The longest `prepare()` waits for a pending removal before a call. */
export const SPRY_PREPARE_WAIT_MS = 3000

/** How stopping sharing went: `confirmed` (S1), `pending` (S2, or S4 from an
 *  old node that does not enforce the seal), `named` (S3: an old `spry:` node
 *  removed every key KithMoot knew of), `full` (S7: nothing was kept, and the
 *  relay is still shared). */
/** Why a stop kept no request: the 64 cap (S7), an unreadable store (the
 *  relay is no longer offered here, but nothing could be asked), or any other
 *  write failure (sharing continues). */
export type SpryStopFailure = 'full' | 'unreadable' | 'unsaved'
export type SpryStopOutcome = 'confirmed' | 'pending' | 'named' | SpryStopFailure

const memoryStore = (): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> => {
  const values = new Map<string, string>()
  return { getItem: key => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value) }, removeItem: key => { values.delete(key) } }
}
const HEX_KEY = /^[0-9a-f]{64}$/

/**
 * The one participant whose own descriptor offers this endpoint (`spry:` or
 * `https:`) unmarked, or undefined when none or more than one does. Current
 * clients republish another member's offer only marked as a copy
 * (`relayed: true`), and a marked copy never names anyone: it says nothing
 * verifiable about who runs the relay. An old client's unmarked copy makes
 * two unmarked publishers, so nobody is named. With `token`, only an offer
 * carrying that token counts.
 */
export function spryOfferHost(descriptors: readonly { participant: string; spry?: SpryOffer }[], endpoint: string, token?: string): string | undefined {
  const hosts = new Set(descriptors.filter(descriptor => descriptor.spry?.endpoint === endpoint && !descriptor.spry.relayed &&
    (token === undefined || descriptor.spry.token === token)).map(descriptor => descriptor.participant))
  return hosts.size === 1 ? [...hosts][0] : undefined
}

/** One room owns its credentials and timers, including while its call is docked. */
export class SpryRoom {
  #offer?: SpryOffer
  #own?: SpryOffer
  #shared?: SpryOffer
  #credentialUntil = 0
  #credentials = new Map<string, SpryCredential>()
  #applied = ''
  #key: string
  #spryPublic: string
  #closed = false
  #work?: Promise<void>
  #pairRevision = 0
  #peerUpdatePending = false
  #peerRevision = Date.now()
  /** The peer list last told to the paired node, and under which pairing:
   *  told again only when it changes. It went every 30 s per room. */
  #peersSent?: { list: string; pairing: number }
  #timer: ReturnType<typeof setInterval>
  #unsub: Array<() => void> = []
  #roster = ''
  #lastPublication = 0
  #publication?: ReturnType<typeof setTimeout>
  #registration?: ReturnType<typeof setTimeout>
  #publishAfterRegistration = false
  #forcePublish = false
  #waiters = new Set<() => void>()
  #share: boolean
  #jitter: () => number
  #mayUse: (host: string | undefined) => boolean
  #loopbackTurn: boolean
  #localTurn: (endpoint: string) => { host: string; port: number } | undefined
  /** Tokens this device withdrew; never republished. */
  #withdrawn = new Set<string>()
  /**
   * Tokens under a request to end sharing that the node has not confirmed:
   * never published, registered on, vouched on or taken from a descriptor,
   * though this device still redeems its own for its own calls.
   */
  #blocked = new Set<string>()
  /** The requests kept for this participant and room, any pairing. */
  #records: SpryWithdrawal[] = []
  /** Records that vanished without the node's confirmation (Forget, another
   *  tab, a cap): their gate stays until the pairing changes or share is
   *  turned on. */
  #ghosts: SpryWithdrawal[] = []
  /** A kept entry this version cannot read gates this pairing here: like an
   *  expired record with no token. Lifted only by turning share on here (a
   *  readable entry), or by a confirmed unpair, Forget or a new pairing. */
  #damage?: SpryWithdrawal
  /** The last stop could not name every key it knew of to an old node. */
  #keysDropped = false
  /** The grant under this pairing's request: redeemed, never shared. */
  #recorded?: SpryOffer
  /** The pairing whose own grant `#offer` is, if it is one. */
  #offerPairing?: string
  #withdrawals: SpryRoomWithdrawals
  #ownWorker?: SpryWithdrawals
  #stopping = false
  /** Stopped or left: the room shares nothing again, whatever the stored
   *  choice says (it may not have been saved), until share is turned on. */
  #latched = false
  #shareChoice: () => boolean | undefined
  #saveShare: (on: boolean) => void
  #changed: () => void
  // Registrar state for the grant `#registeredFor`, this session only.
  #registeredFor?: string
  #registered = new Map<string, string>()
  #seen = new Map<string, Set<string>>()
  #sealed = false
  #grantDevices = 0
  #revision = Date.now()
  #unsupportedUntil = 0
  // Member state: when each offer last redeemed, and whom this session vouched for.
  #redeemedAt = new Map<string, number>()
  #vouched = new Set<string>()
  /** Devices present when this device could first vouch: not newcomers. */
  #vouchBase?: Set<string>
  #vouchedPer = new Map<string, number>()
  #vouchTimers = new Set<ReturnType<typeof setTimeout>>()
  // Early retry after a refusal.
  #windowStart = 0
  #onOwnFailure: (at: number) => void
  #retryStep = 0
  #retryTimer?: ReturnType<typeof setTimeout>
  /** Status of the last refused redemption of another member's relay. */
  #sharedRefusal = 0
  constructor(private session: RoomSession, private pairing: SpryPairing | undefined,
    private apply: (servers: RTCIceServer[]) => void, private fetcher: typeof fetch = fetch,
    deviceKey?: Uint8Array, saved?: SpryOffer, private retain: (offer: SpryOffer, pairing?: string, shared?: boolean) => void = () => {}, options: SpryRoomOptions = {}) {
    this.#key = deviceKey ? spryDeviceKey(deviceKey) : newSpryKey()
    this.#spryPublic = deviceKey ? spryDevicePublicKey(deviceKey) : ''
    this.#share = options.share ?? true
    this.#jitter = options.jitter ?? (() => 1000 + Math.floor(Math.random() * 4000))
    this.#mayUse = options.mayUse ?? (() => true)
    this.#onOwnFailure = options.ownFailure ?? (() => {})
    this.#loopbackTurn = options.loopbackTurn === true
    this.#localTurn = options.localTurn ?? (() => undefined)
    this.#shareChoice = options.shareChoice ?? (() => undefined)
    this.#saveShare = options.saveShare ?? (() => {})
    this.#changed = options.changed ?? (() => {})
    if (options.withdrawals) this.#withdrawals = options.withdrawals
    else this.#withdrawals = this.#ownWorker = new SpryWithdrawals({ store: memoryStore(), fetch: (input, init) => this.fetcher(input, init), nostr: () => true, current: () => true })
    // Requests to end sharing are loaded before anything else listens, so an
    // old descriptor arriving at once is neither published nor vouched for.
    this.#seed(options.recorded ?? this.#withdrawals.forRoom(session.participant, session.roomId))
    // A saved offer from this device's own node is its own old grant: not
    // reused or republished while it does not share here.
    this.#offer = saved && !this.#blocked.has(saved.token) ? saved : undefined
    this.#offerPairing = this.#offer ? options.savedPairing : undefined
    if (this.#offer) this.#windowStart = Date.now()
    this.#unsub.push(this.#withdrawals.subscribe(() => this.#reload()))
    // Opening a room whose share resolves on while it holds a request: turning
    // share on, as the switch would.
    const mine = this.#record()
    // A damaged entry is not lifted by a stored choice: the switch shows off
    // until it is turned on.
    if (this.#share && mine) { if (mine === this.#damage) this.#share = false; else this.#turnOn(mine) }
    this.#unsub.push(session.onDescriptor(descriptor => {
      if (this.#closed || !descriptor.spry) return
      const next = descriptor.spry
      // Private adverts travel to our paired node; they never open foreign
      // sockets. Another member's standard node (a built-in relay) is the
      // one foreign `spry:` offer a device redeems.
      if (this.#foreignControl(next) && !isSpryStandardOffer(next)) return
      if (this.#withdrawn.has(next.token) || this.#blocked.has(next.token)) return
      // A request with no token: nothing from this pairing's own node.
      if (this.#record()?.offer === null && this.#ownNode(next)) return
      const fresh = this.#shared?.token !== next.token
      this.#shared = next
      const id = next.endpoint + ':' + next.token
      const hasLiveCredential = (this.#credentials.get(id)?.expiresAt ?? 0) > Date.now() / 1000
      if (fresh || (!hasLiveCredential && this.#retryTimer === undefined && Date.now() - this.#windowStart > RETRY_WINDOW_MS)) {
        this.#windowStart = Date.now()
        this.#retryStep = 0
      }
      if (this.pairing && this.#own) return
      const same = this.#offer?.token === next.token && this.#offer.endpoint === next.endpoint
      this.#offer = same ? { ...next, expiresAt: Math.max(next.expiresAt, this.#offer!.expiresAt) } : next
      if (!same) this.#offerPairing = undefined
      this.retain(this.#offer)
      for (const wake of this.#waiters) wake()
      if (session.call) void this.refresh().catch(() => {})
    }))
    if (session.onPeerDescriptors) this.#unsub.push(session.onPeerDescriptors(() => {
      if (!this.#closed && this.pairing?.endpoint.startsWith('spry:')) {
        if (this.#work) this.#peerUpdatePending = true
        else void this.refresh().catch(() => {})
      }
    }))
    this.#unsub.push(session.onChange(views => {
      if (this.#closed) return
      this.#scheduleVouches()
      // The Spry roster also holds devices of people this device blocked.
      // A returning device can gain a key without changing id. A member
      // can also be removed after going offline, leaving presence unchanged.
      // Removals only accumulate during a session.
      const entries = session.spryRoster
        ? session.spryRoster().map(row => `${row.device}:${row.participant}:${row.spryKey ?? ''}:${row.agent}`)
        : views.flatMap(view => view.devices)
      const roster = `${session.removed?.size ?? 0}/${entries.sort().join(',')}`
      if (roster === this.#roster) return
      this.#roster = roster
      // A registrar adds newcomers' keys and drops removed participants'.
      // Defer own-offer publication until registration finishes so sealed grants
      // already include newcomers before they receive the offer.
      const deferPublish = this.#shares() && !this.#record() && (this.#registrar() || (this.#asksOwnNode() && !!this.#work))
      if (this.#registrar() && this.#registration === undefined) {
        if (this.#shares()) this.#publishAfterRegistration = true
        this.#registration = setTimeout(() => {
          this.#registration = undefined
          if (this.#work) this.#peerUpdatePending = true
          else void this.refresh().catch(() => {})
        }, SPRY_REGISTRATION_COALESCE_MS)
      } else if (deferPublish && !this.#registrar()) {
        this.#publishAfterRegistration = true
        this.#peerUpdatePending = true
      }
      if (deferPublish) return
      if (!this.#publishable() || this.#publication !== undefined) return
      this.#publication = setTimeout(() => {
        this.#publication = undefined
        void this.publish().catch(() => {})
      }, Math.max(0, 1000 - (Date.now() - this.#lastPublication)))
    }))
    this.#timer = setInterval(() => {
      if (this.#closed) return
      this.#applyCredentials()
      if (this.#asksOwnNode() || session.call) void this.refresh().catch(() => {})
    }, 30000)
    if (this.#asksOwnNode()) void this.refresh().catch(() => {})
    // At room open, a pending request is tried at once.
    const pending = this.#stored()
    if (pending?.state === 'pending') void this.#withdrawals.settleNow(pending, () => this.#nextRevision()).catch(() => {})
  }
  /** Whether this device shares its own relay in this room. */
  get sharing(): boolean { return this.#shares() }
  /** The state of this pairing's request to end sharing here, if any. */
  get withdrawal(): SpryWithdrawalState | undefined { return this.#record()?.state }
  /** This pairing's request, if any: it gates every use of its grant. */
  #record(): SpryWithdrawal | undefined {
    const id = this.pairing?.id
    return id === undefined ? undefined : this.#records.find(record => record.pairing === id) ?? this.#ghosts.find(record => record.pairing === id) ?? this.#damage
  }
  /** Whether a damaged entry gates this pairing here, as a tokenless
   *  expired record. */
  #readDamage(): boolean {
    const pair = this.pairing
    let damaged: boolean
    try { damaged = !!pair && this.#withdrawals.damagedFor(this.session.participant, this.session.roomId, pair.id) } catch { damaged = !!pair }
    const had = !!this.#damage
    this.#damage = damaged && pair ? {
      v: 1, participant: this.session.participant, room: this.session.roomId, endpoint: pair.endpoint, pairing: pair.id, offer: null,
      reason: 'stop', share: false, state: 'expired', keys: [], revision: 0, createdAt: 0, attempts: 0, nextAt: 0,
    } : undefined
    if (damaged && !had) this.#moveOwn()
    return damaged !== had
  }
  /** This pairing's request as stored: the one the worker can still settle. */
  #stored(): SpryWithdrawal | undefined {
    const id = this.pairing?.id
    return id === undefined ? undefined : this.#records.find(record => record.pairing === id)
  }
  #idOf(): SpryWithdrawalId | undefined {
    return this.pairing ? { participant: this.session.participant, room: this.session.roomId, pairing: this.pairing.id } : undefined
  }
  #nextRevision(): number {
    this.#revision = Math.max(Date.now(), this.#revision + 1)
    return this.#revision
  }
  #seed(records: SpryWithdrawal[]): void {
    this.#records = records.filter(record => record.participant === this.session.participant && record.room === this.session.roomId)
    for (const record of this.#records) if (record.offer) this.#blocked.add(record.offer.token)
    this.#readDamage()
    const mine = this.#record()
    this.#recorded = mine?.offer ?? undefined
  }
  /**
   * The records changed, here or in another tab. A request that appeared for
   * this pairing is adopted (its grant moves out of use for sharing). A
   * request the node confirmed ends its tokens for good, and only then is a
   * fresh grant taken, shared as the settled record's own flag says. One that
   * vanished any other way keeps its gate, as a ghost.
   */
  #reload(): void {
    if (this.#closed || this.#stopping) return
    const records = this.#withdrawals.forRoom(this.session.participant, this.session.roomId)
    const previous = this.#records
    const had = this.#record()
    this.#records = records
    const damageChanged = this.#readDamage()
    const ended: string[] = []
    let settledMine: SpryWithdrawalSettled | undefined
    for (const old of previous) {
      const still = records.find(record => record.pairing === old.pairing)
      if (still) {
        // The worker found the node holds another grant here and ended that.
        if (old.offer && still.offer?.token !== old.offer.token) ended.push(old.offer.token)
        continue
      }
      const settled = this.#withdrawals.settledFor(old)
      if (settled) {
        ended.push(...settled.tokens, ...(old.offer ? [old.offer.token] : []))
        if (old.pairing === this.pairing?.id) settledMine = settled
      } else if (!this.#ghosts.some(ghost => ghost.pairing === old.pairing)) this.#ghosts.push(old)
    }
    this.#ghosts = this.#ghosts.filter(ghost => !records.some(record => record.pairing === ghost.pairing))
    for (const record of [...records, ...this.#ghosts]) if (record.offer) this.#blocked.add(record.offer.token)
    const mine = this.#record()
    let changed = false
    if (mine && !had) {
      // Another tab stopped sharing: this tab's own grant is the same grant.
      if (this.#own) this.#blocked.add(this.#own.token)
      this.#recorded = mine.offer ?? this.#own ?? this.#recorded
      this.#moveOwn()
      if (!mine.share) this.#latched = true
      this.#reread()
      changed = true
    } else if (mine?.offer && mine.offer.token !== this.#recorded?.token) this.#recorded = mine.offer
    if (ended.length) this.#ended([...new Set(ended)])
    if (settledMine && !mine) {
      // Confirmed. Shared again only if the settled record says so: a stop
      // whose choice was never saved is not undone by reading storage.
      this.#pairRevision++
      if (settledMine.share) this.#share = !this.#latched
      else { this.#latched = true; this.#share = false; this.#saveShare(false) }
      changed = true
    }
    if (damageChanged) changed = true
    if (!changed && !ended.length) { if (mine?.state !== had?.state || mine?.share !== had?.share) this.#changed(); return }
    if (this.#work) this.#peerUpdatePending = true
    else void this.refresh().catch(() => {})
    this.#changed()
  }
  /** The share choice as stored, unless this room was left. */
  #reread(): void {
    if (this.#latched) { this.#share = false; return }
    const choice = this.#shareChoice()
    if (choice !== undefined) this.#share = choice
  }
  /** These tokens' requests went: never used or republished again. */
  #ended(tokens: readonly string[]): void {
    for (const token of tokens) { this.#blocked.delete(token); this.#withdrawn.add(token) }
    for (const id of this.#credentials.keys()) {
      if (tokens.includes(id.slice(id.lastIndexOf(':') + 1))) this.#credentials.delete(id)
    }
    this.#applyCredentials()
    if (this.#recorded && tokens.includes(this.#recorded.token)) this.#recorded = undefined
    if (this.#own && tokens.includes(this.#own.token)) this.#own = undefined
    if (this.#offer && tokens.includes(this.#offer.token)) { this.#offer = this.#shared && !this.#withdrawn.has(this.#shared.token) ? this.#shared : undefined; this.#offerPairing = undefined }
  }
  /** The own grant leaves the sharing slot, and the registrar starts over. */
  #moveOwn(): void {
    this.#pairRevision++
    this.#own = undefined
    this.#registeredFor = undefined; this.#registered.clear(); this.#sealed = false
    if (this.#offer && (this.#blocked.has(this.#offer.token) || this.#ownNode(this.#offer))) {
      const shared = this.#shared
      this.#offer = shared && !this.#withdrawn.has(shared.token) && !this.#blocked.has(shared.token) ? shared : undefined
      this.#offerPairing = undefined
    }
  }
  /** Share turned on while this pairing holds a request: a pending one
   *  settles first and then shares a fresh grant; a withheld or expired one
   *  goes, and the grant it held is shared again. */
  #turnOn(record: SpryWithdrawal): void {
    if (record === this.#damage) {
      // Only a readable entry of this room lifts here.
      try { this.#withdrawals.clearDamaged({ participant: this.session.participant, room: this.session.roomId }) } catch { /* Kept: still gated. */ }
      this.#readDamage()
      this.#changed()
      return
    }
    const ghost = this.#ghosts.includes(record)
    if (record.state === 'pending' && !ghost) {
      if (!record.share) { try { this.#withdrawals.put({ ...record, share: true }) } catch { /* Shares once settled either way. */ } }
      return
    }
    const token = record.offer?.token
    const offer = this.#recorded
    if (token) this.#blocked.delete(token)
    this.#records = this.#records.filter(other => other !== record)
    this.#ghosts = this.#ghosts.filter(other => other !== record)
    this.#recorded = undefined
    this.#stopping = true
    try { if (!ghost) this.#withdrawals.remove(record) } catch { /* Kept: the gate lifts here either way. */ } finally { this.#stopping = false }
    if (offer && offer.token === token) { this.#own = this.#offer = offer; this.#offerPairing = this.pairing?.id }
    this.#changed()
  }
  #shares(): boolean { return this.#share }
  #ownNode(offer: SpryOffer): boolean { return !!this.pairing && offer.endpoint === this.pairing.endpoint }
  /** Another member's offer reached over `spry:` control. */
  #foreignControl(offer: SpryOffer): boolean { return offer.endpoint.startsWith('spry:') && !this.#ownNode(offer) }
  /** The participant running this offer's relay, as the room's descriptors
   *  show it: the one unmarked publisher, never a copy. */
  #hostOf(offer: Pick<SpryOffer, 'endpoint' | 'token'>): string | undefined {
    try { return spryOfferHost(this.session.peerDescriptors?.() ?? [], offer.endpoint, offer.token) } catch { return undefined }
  }
  /** Another member's offer, over any transport; this device's own node is not. */
  #foreign(offer: SpryOffer): boolean { return !this.#ownNode(offer) }
  /** A foreign `spry:` offer is used only from a standard node, and any
   *  foreign offer only while the app allows that member's relay. */
  #usable(offer: SpryOffer): boolean {
    if (!this.#foreign(offer)) return true
    return (!this.#foreignControl(offer) || isSpryStandardOffer(offer)) && this.#mayUse(this.#hostOf(offer))
  }
  /** Give an invitation priority even while the owner is registering this
   *  device or its relay is waiting for consent. This grants no access. */
  get hasRoomRelay(): boolean {
    const now = Date.now() / 1000
    return [this.#own, this.#offer, this.#shared, this.#recorded].some(offer =>
      !!offer && offer.expiresAt > now && !this.#withdrawn.has(offer.token) && !this.#blocked.has(offer.token))
  }

  /**
   * Another member's relay this device holds an offer for but may not use
   * yet, and who offers it (undefined when no single participant does):
   * what a one-time choice would name.
   */
  blocked(): { endpoint: string; host: string | undefined } | undefined {
    for (const offer of [this.#offer, this.#shared]) {
      if (!offer || offer.expiresAt <= Date.now() / 1000 || this.#withdrawn.has(offer.token)) continue
      if (this.#foreign(offer) && !this.#usable(offer)) return { endpoint: offer.endpoint, host: this.#hostOf(offer) }
    }
    return undefined
  }
  /**
   * The endpoint of this device's own built-in relay (a standard node) while
   * it shares it in this room: the relay a host may ask a member to test
   * from outside. Undefined when it does not share one here.
   */
  hostedEndpoint(): string | undefined {
    const own = this.#own
    if (!own || !this.#shares() || this.#withdrawn.has(own.token) || this.#blocked.has(own.token) || own.expiresAt <= Date.now() / 1000 || !isSpryStandardOffer(own)) return undefined
    return own.endpoint
  }
  /** The standard offer this device holds for `endpoint`, unwithdrawn and unexpired. */
  #heldStandard(endpoint: string): SpryOffer | undefined {
    const now = Date.now() / 1000
    return [this.#shared, this.#offer, this.#own].find(offer => !!offer && offer.endpoint === endpoint && offer.expiresAt > now &&
      !this.#withdrawn.has(offer.token) && !this.#blocked.has(offer.token) && isSpryStandardOffer(offer))
  }
  /**
   * For a relay outside test: who offers the built-in relay at `endpoint` in
   * this room (undefined when no single participant does) and whether this
   * device may use it now (Hide my IP address asks first). Undefined when this
   * device holds no such offer.
   */
  testOffer(endpoint: string): { host: string | undefined; usable: boolean } | undefined {
    if (this.#closed) return undefined
    const offer = this.#heldStandard(endpoint)
    return offer ? { host: this.#hostOf(offer), usable: this.#usable(offer) } : undefined
  }
  /**
   * A relay login for a relay outside test of the built-in relay at
   * `endpoint`: one this device already holds while it has a minute left,
   * or a fresh redemption. Never applied to the room's calls and never
   * counted as a redemption for vouching. Throws when there is no usable
   * offer or the node refuses.
   */
  async testCredential(endpoint: string): Promise<SpryCredential> {
    const offer = this.#heldStandard(endpoint)
    if (this.#closed || !offer || !this.#usable(offer)) throw new Error(SHARED_RELAY_UNAVAILABLE)
    const held = this.#credentials.get(offer.endpoint + ':' + offer.token)
    if (held && held.expiresAt - Date.now() / 1000 > 60) return held
    return spryCredentials(offer, this.#key, this.fetcher, this.pairing, { loopbackTurn: this.#loopbackTurn, localTurn: this.pairing ? this.#localTurn(this.pairing.endpoint) : undefined })
  }
  /** A paired device always holds its room grant, for its own calls. */
  #asksOwnNode(): boolean { return !!this.pairing }
  #registrar(): boolean { return this.#asksOwnNode() && !!this.#own }
  /** The offer this device republishes: its own grant when it shares, or the
   *  one another member shared (marked as a copy), never a grant it withdrew or
   *  keeps to itself. */
  #publishable(): SpryOffer | undefined {
    const offer = this.#shares() ? this.#own ?? this.#offer : this.#offer
    if (!offer || this.#withdrawn.has(offer.token) || this.#blocked.has(offer.token)) return undefined
    // While this pairing holds a request, nothing from its own node is
    // published: not the token, and with no token, nothing at all.
    if (this.#record() && this.#ownNode(offer)) return undefined
    // Another member's offer is kept in the room as a marked copy, so the
    // host stays the only unmarked publisher and consent can name them. Only
    // an offer this device may use is copied.
    if (this.#foreign(offer)) return this.#usable(offer) ? { ...offer, relayed: true } : undefined
    if (!this.#shares() && this.#ownNode(offer) && offer.token !== this.#shared?.token) return undefined
    return offer
  }
  async publish(): Promise<void> {
    const offer = this.#publishable()
    if (!offer || this.#closed || offer.expiresAt <= Date.now() / 1000) return
    this.#lastPublication = Date.now()
    const old = this.session.descriptor
    await this.session.publishDescriptor({ forwarders: old?.forwarders, iceServers: old?.iceServers, spry: offer })
  }
  refresh(): Promise<void> {
    if (this.#work) return this.#work
    this.#work = this.#refresh().finally(() => {
      this.#work = undefined
      if (this.#peerUpdatePending && !this.#closed) { this.#peerUpdatePending = false; void this.refresh().catch(() => {}) }
    })
    return this.#work
  }
  #applyCredentials(): void {
    const now = Date.now() / 1000
    for (const [key, credential] of this.#credentials) if (credential.expiresAt <= now) this.#credentials.delete(key)
    this.#credentialUntil = Math.max(0, ...[...this.#credentials.values()].map(value => value.expiresAt))
    const servers = [...this.#credentials.values()].map(value => ({ urls: value.urls, username: value.username, credential: value.credential }))
    const encoded = JSON.stringify(servers)
    if (encoded !== this.#applied && (servers.length || this.#applied)) { this.#applied = encoded; this.apply(servers) }
  }
  async #registerPeers(): Promise<void> {
    const pair = this.pairing
    // A standard node (the built-in relay) has no private mesh to tell.
    if (!pair?.endpoint.startsWith('spry:') || this.#own && isSpryStandardOffer(this.#own)) return
    const own = parseSpryControl(pair.endpoint).publicKey
    const peers = new Map<string, NonNullable<SpryOffer['node']>>()
    for (const descriptor of this.session.peerDescriptors()) {
      const node = spryNodeCard(descriptor.spry?.node)
      if (!node || node.pubkey === own) continue
      const old = peers.get(node.pubkey)
      if (!old || node.created_at > old.created_at || node.created_at === old.created_at && node.id > old.id) peers.set(node.pubkey, node)
    }
    const list = [...peers.values()].sort((a, b) => a.pubkey.localeCompare(b.pubkey)).slice(0, 8)
    // A card is re-signed when its node renews it, so its id changing is a
    // change worth telling: the node keeps only cards that have not expired.
    const fingerprint = list.map(node => `${node.pubkey}:${node.id}`).join(',')
    const pairing = this.#pairRevision
    if (this.#peersSent?.list === fingerprint && this.#peersSent.pairing === pairing) return
    this.#peersSent = undefined
    await spryPeers(pair, this.session.roomId, this.#key, list, this.fetcher, ++this.#peerRevision)
    if (pairing === this.#pairRevision) this.#peersSent = { list: fingerprint, pairing }
  }
  /** One registration request, retried once with a fresh revision when the
   *  node says it is out of date. Stop the whole batch if a withdrawal or
   *  pairing change overtakes the answer, including before a retry. */
  async #send(pair: SpryPairing, offer: SpryOffer, change: { add?: string[]; remove?: string[]; seal?: boolean }): Promise<boolean> {
    const revision = this.#pairRevision
    const current = () => !this.#closed && revision === this.#pairRevision && this.pairing === pair && this.#own?.token === offer.token
    for (let attempt = 0; ; attempt++) {
      this.#revision = Math.max(Date.now(), this.#revision + 1)
      try {
        const answer = await spryRegisterDevices(pair, offer, change, this.#revision, this.fetcher)
        if (!current()) return false
        this.#sealed = answer.sealed
        this.#grantDevices = answer.devices
        return true
      } catch (error) {
        if (!current()) return false
        if (error instanceof SpryRequestError && error.status === 409 && attempt === 0) continue
        if (error instanceof SpryRequestError && error.status === 404) this.#unsupportedUntil = Date.now() + SPRY_UNSUPPORTED_MS
        throw error
      }
    }
  }
  /**
   * The registrar's delta: removals for participants removed from the room,
   * then this device's own key and present members' keys, then a seal once
   * no present device that is not an agent lacks a key. Each in a request of
   * its own, since the node drops a whole refused request. Keys are never
   * removed because a device left: presence is not membership.
   */
  async #registerDevices(): Promise<boolean> {
    const pair = this.pairing, offer = this.#own
    if (!pair || !offer || Date.now() < this.#unsupportedUntil || this.#closed || this.#blocked.has(offer.token) || this.#record()) return false
    if (this.#registeredFor !== offer.token) {
      this.#registeredFor = offer.token
      this.#registered.clear(); this.#sealed = false; this.#grantDevices = 0
    }
    const roster = this.session.spryRoster?.() ?? []
    const removed = this.session.removed
    for (const row of roster) {
      if (!row.spryKey || row.spryKey === this.#spryPublic || removed.has(row.participant)) continue
      const keys = this.#seen.get(row.participant) ?? new Set<string>()
      keys.add(row.spryKey); this.#seen.set(row.participant, keys)
    }
    // A timeout can mean either the request or just the answer was lost.
    // Keep each key until the node acknowledges its batch, so the next
    // registration pass can retry it, including after the member has left.
    const gone = [...this.#seen].filter(([participant]) => removed.has(participant))
    const remove = [...new Set(gone.flatMap(([, keys]) => [...keys]))]
    for (let i = 0; i < remove.length; i += 32) {
      const batch = remove.slice(i, i + 32)
      if (!await this.#send(pair, offer, { remove: batch })) return false
      for (const key of batch) this.#registered.delete(key)
      for (const [participant, keys] of gone) {
        for (const key of batch) keys.delete(key)
        if (!keys.size) this.#seen.delete(participant)
      }
    }

    const add: { key: string; participant: string }[] = []
    if (this.#spryPublic && !this.#registered.has(this.#spryPublic)) add.push({ key: this.#spryPublic, participant: this.session.participant })
    const perParticipant = new Map<string, number>()
    for (const owner of this.#registered.values()) perParticipant.set(owner, (perParticipant.get(owner) ?? 0) + 1)
    // Not shared here: nobody else holds the token, so only this device's key.
    for (const row of this.#shares() ? roster : []) {
      const key = row.spryKey
      // Agents redeem no Spry offers: their keys would only spend the grant's slots.
      if (!key || row.agent || key === this.#spryPublic || this.#registered.has(key) || removed.has(row.participant) || add.some(item => item.key === key)) continue
      const count = perParticipant.get(row.participant) ?? 0
      if (count >= SPRY_KEYS_PER_PARTICIPANT) continue
      perParticipant.set(row.participant, count + 1)
      add.push({ key, participant: row.participant })
    }
    let added = false
    while (add.length) {
      // This device's own key always goes; others only while the grant has room.
      const own = add[0]!.key === this.#spryPublic
      const room = own ? 32 : Math.min(32, SPRY_GRANT_HEADROOM - this.#grantDevices)
      if (room <= 0) break
      const batch = add.splice(0, room)
      if (!await this.#send(pair, offer, { add: batch.map(item => item.key) })) return added
      added = true
      for (const item of batch) this.#registered.set(item.key, item.participant)
    }

    // Sealed only while every present person's device announces a key: an
    // older client present keeps the grant open, as it was, until it leaves.
    const ready = roster.length > 0 && roster.every(row => row.agent || row.spryKey) && this.#registered.has(this.#spryPublic)
    if (!this.#sealed && ready) await this.#send(pair, offer, { seal: true })
    return added
  }
  #canVouch(offer: SpryOffer): boolean {
    const now = Date.now()
    const redeemed = this.#redeemedAt.get(offer.endpoint + ':' + offer.token)
    return !this.#closed && now >= this.#unsupportedUntil && offer.expiresAt > now / 1000 &&
      redeemed !== undefined && now >= redeemed && now - redeemed < VOUCH_FRESH_MS &&
      offer.token !== this.#own?.token && !this.#blocked.has(offer.token) && !this.#withdrawn.has(offer.token) &&
      !(this.#record() && this.#ownNode(offer)) && this.#usable(offer)
  }
  /**
   * Members vouch for a device admitted to the room after them, once each,
   * after a random delay, while their own redemption of that grant is fresh:
   * so a newcomer, relay-only or not, gets the room's relay while the owner
   * is away. Devices already present when this one could first vouch are not
   * newcomers (every key named counts against its daily allowance), and at
   * most two keys per participant, as the registrar allows.
   */
  #scheduleVouches(): void {
    if (!this.session.spryRoster) return
    const offer = [this.#shared, this.#offer].find(candidate => candidate && this.#canVouch(candidate))
    if (!offer) return
    const rows = this.session.spryRoster()
    if (!this.#vouchBase) { this.#vouchBase = new Set(rows.map(row => row.device)); return }
    for (const row of rows) {
      if (!row.spryKey || row.agent || row.device === this.session.device || row.spryKey === this.#spryPublic || this.#vouchBase.has(row.device) || this.#vouched.has(row.device)) continue
      const count = this.#vouchedPer.get(row.participant) ?? 0
      if (count >= SPRY_KEYS_PER_PARTICIPANT) continue
      this.#vouchedPer.set(row.participant, count + 1)
      this.#vouched.add(row.device)
      const { device, participant, spryKey: key } = row
      const timer = setTimeout(() => {
        this.#vouchTimers.delete(timer)
        // Admission, the device key or permission to use this relay can
        // change in the seconds between seeing a newcomer and vouching.
        if (this.#closed) return
        const current = [this.#shared, this.#offer].find(item => item?.endpoint === offer.endpoint && item.token === offer.token)
        if (!current || !this.#canVouch(current) || this.session.removed.has(participant)) return
        if (!this.session.spryRoster().some(entry => !entry.agent && entry.device === device &&
          entry.participant === participant && entry.spryKey === key)) return
        spryVouch(current, this.#key, [key], this.fetcher).catch(error => {
          if (error instanceof SpryRequestError && error.status === 404) this.#unsupportedUntil = Date.now() + SPRY_UNSUPPORTED_MS
        })
      }, this.#jitter())
      this.#vouchTimers.add(timer)
    }
  }
  /** After a refusal in the first minute of an offer or a call: 3, 10 and 30
   *  seconds, then the ordinary 30-second timer. */
  #scheduleRetry(): void {
    if (this.#closed || this.#retryTimer !== undefined || this.#retryStep >= SPRY_RETRY_MS.length) return
    if (Date.now() - this.#windowStart > RETRY_WINDOW_MS) return
    const delay = SPRY_RETRY_MS[this.#retryStep++]!
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined
      void this.refresh().catch(() => {})
    }, delay)
  }
  async #refresh(): Promise<void> {
    if (this.#closed) return
    const revision = this.#pairRevision
    const now = Date.now() / 1000
    let failure: unknown, ownFailure: unknown
    let shouldPublish = false
    this.#sharedRefusal = 0
    // While this pairing holds a request, the node is never asked for the
    // room's grant: it would renew the very grant being ended.
    if (this.pairing && !this.#record() && (!this.#own || this.#own.expiresAt - now < 360)) {
      try {
        const pairing = this.pairing
        const own = await spryGrant(pairing, this.session.roomId, this.fetcher)
        if (this.#closed || revision !== this.#pairRevision || this.#record()) return
        this.#offer = this.#own = own
        this.#offerPairing = pairing.id
        // Another tab may have changed the choice: read it again before publishing.
        this.#reread()
        this.retain(own, pairing.id, this.#shares())
        if (this.#shares()) shouldPublish = true
      } catch (error) {
        if (this.#closed || revision !== this.#pairRevision) return
        failure = ownFailure = error
        this.#onOwnFailure(Date.now())
      }
    }
    if (this.#closed || revision !== this.#pairRevision) return
    const deferredPublish = this.#publishAfterRegistration
    const forcePublish = this.#forcePublish
    this.#publishAfterRegistration = false
    this.#forcePublish = false
    // Registered before the first redemption and before publishing the room
    // offer, so a node that seals every grant serves this device and present
    // guests from their first request.
    const registeredNew = await this.#registerDevices().catch(() => false)
    if (this.#closed || revision !== this.#pairRevision) return
    if (this.#shares()) {
      const elapsed = Date.now() - this.#lastPublication
      if (shouldPublish || registeredNew || forcePublish || (deferredPublish && elapsed >= 1000)) {
        await this.publish().catch(() => {})
      } else if (deferredPublish && this.#publication === undefined) {
        this.#publication = setTimeout(() => {
          this.#publication = undefined
          if (!this.#closed && this.#shares()) void this.publish().catch(() => {})
        }, Math.max(0, 1000 - elapsed))
      }
    }
    if (this.#closed || revision !== this.#pairRevision) return
    const seen = new Set<string>()
    for (const offer of [this.#own, this.#recorded, this.#offer, this.#shared]) {
      if (!offer || offer.expiresAt <= now || !this.#usable(offer)) continue
      if (this.#withdrawn.has(offer.token)) continue
      const id = offer.endpoint + ':' + offer.token
      if (seen.has(id)) continue
      seen.add(id)
      if ((this.#credentials.get(id)?.expiresAt ?? 0) - now > 90) continue
      const mine = this.#own?.token === offer.token && this.#own.endpoint === offer.endpoint
      // The grant under this pairing's request still serves this device's own calls.
      const recorded = !mine && this.#recorded?.token === offer.token && this.#recorded.endpoint === offer.endpoint
      try {
        const credential = await spryCredentials(offer, this.#key, this.fetcher, this.pairing, { loopbackTurn: this.#loopbackTurn, localTurn: this.pairing ? this.#localTurn(this.pairing.endpoint) : undefined })
        if (this.#closed || revision !== this.#pairRevision) return
        if (this.#withdrawn.has(offer.token) || !this.#usable(offer)) continue
        this.#credentials.set(id, credential)
        this.#redeemedAt.set(id, Date.now())
        const renewed = { ...offer, expiresAt: credential.accessExpiresAt, ...(credential.node ? { node: credential.node } : {}) }
        if (recorded) {
          this.#recorded = renewed
          this.retain(renewed, this.pairing?.id, false)
          // Kept renewed in the record too, so a reopen still redeems it.
          const id = this.#idOf()
          if (id) { try { this.#withdrawals.renew(id, renewed) } catch { /* Renewed in memory either way. */ } }
          continue
        }
        if (mine) {
          const changed = credential.node?.id !== this.#own!.node?.id
          this.#own = renewed
          if (changed) await this.publish().catch(() => {})
          if (this.#closed || revision !== this.#pairRevision) return
        }
        if (!this.#own || mine) {
          // The same grant renewed keeps where it came from.
          if (mine) this.#offerPairing = this.pairing?.id
          else if (this.#offer?.token !== renewed.token || this.#offer.endpoint !== renewed.endpoint) this.#offerPairing = undefined
          this.#offer = renewed
        }
        this.retain(renewed, mine ? this.pairing?.id : undefined, mine ? this.#shares() : false)
      } catch (error) {
        if (this.#closed || revision !== this.#pairRevision) return
        failure = error
        // An explicit denial supersedes a cached login immediately. A
        // timeout or a busy server can use it until its ordinary expiry.
        if (error instanceof SpryRequestError && error.status === 403) {
          this.#credentials.delete(id)
          this.#redeemedAt.delete(id)
        }
        if (recorded) {
          ownFailure = error
          this.#onOwnFailure(Date.now())
          // Refused: perhaps already ended on the node. The worker asks.
          if (error instanceof SpryRequestError && error.status === 403) this.#withdrawals.wake()
        } else if (mine) {
          ownFailure = error
          this.#onOwnFailure(Date.now())
          // The grant was removed or lapsed on the node: ask again next time.
          if (error instanceof SpryRequestError && error.status === 403) this.#own = undefined
        } else if (error instanceof SpryRequestError && error.status === 403) {
          this.#sharedRefusal = 403
          this.#scheduleRetry()
        }
      }
    }
    this.#applyCredentials()
    this.#scheduleVouches()
    await this.#registerPeers().catch(error => { failure = error })
    // This device's own pairing speaks first: its hint is the useful one.
    if ((ownFailure ?? failure) && !this.#credentialUntil) throw ownFailure ?? failure
  }
  /**
   * Ready the room's relay before a call. `patient` is for a call that may
   * not go direct (Hide my IP address): a refusal of another member's relay
   * is retried at 3 and 10 seconds first, since the owner's app registers a
   * newcomer's key only once it has seen it join.
   *
   * With nothing on offer yet, only a patient call waits for an offer still
   * on its way, because it cannot go direct. An ordinary call starts at once
   * and takes an offer that lands in the same window when it lands. Waiting
   * for every call held each one 2.5 seconds before its microphone opened in
   * any room with no relay offered, which is most rooms: measured, the people
   * already on the call heard a newcomer about 2.2 seconds after the newcomer
   * heard them.
   */
  async prepare(patient = false): Promise<void> {
    this.#windowStart = Date.now(); this.#retryStep = 0
    // A pending request is tried first, whatever its backoff; a withheld or
    // expired one is not waited for.
    // Bounded: the removal attempt alone, for at most three seconds; an old
    // node's seal-out goes on in the background.
    const pending = this.#stored()
    if (pending?.state === 'pending') {
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        this.#withdrawals.settleNow(pending, () => this.#nextRevision(), { removalOnly: true }).catch(() => {}),
        new Promise<void>(resolve => { timer = setTimeout(resolve, SPRY_PREPARE_WAIT_MS) }),
      ])
      clearTimeout(timer)
    }
    if (!this.#offer && !this.#shared && !this.pairing) {
      const arrival = new Promise<void>(resolve => {
        const finish = () => { clearTimeout(timer); this.#waiters.delete(finish); resolve() }
        const timer = setTimeout(finish, 2500)
        this.#waiters.add(finish)
      })
      if (!patient) {
        // Not left to the descriptor handler, which refreshes only once the
        // call is declared: the offer can land before that.
        void arrival.then(() => {
          if (!this.#closed && (this.#offer || this.#shared || this.pairing)) return this.refresh()
        }).catch(() => {})
        this.#applyCredentials()
        return
      }
      await arrival
    }
    for (let step = 0; ; step++) {
      try { await this.refresh(); break } catch (error) {
        if (this.#credentialUntil > Date.now() / 1000) break
        if (!patient || this.#sharedRefusal !== 403 || step >= 2 || this.#closed) throw error
        clearTimeout(this.#retryTimer); this.#retryTimer = undefined
        this.#retryStep = step + 1
        await new Promise(resolve => setTimeout(resolve, SPRY_RETRY_MS[step]))
      }
    }
    this.#applyCredentials()
  }
  /** Another of this account's devices shared the room's root owner key after
   *  this room opened: share the paired relay unless a stop/leave latched off
   *  or a withdrawal record still gates this pairing. */
  adoptOwnership(): boolean {
    if (this.#closed || this.#latched || this.#record()) return false
    if (this.#share) return true
    this.#share = true
    this.#publishAfterRegistration = true
    this.#forcePublish = true
    this.#changed()
    if (this.#work) this.#peerUpdatePending = true
    else void this.refresh().catch(() => {})
    return true
  }
  /**
   * Start or stop sharing this device's relay in this room. Starting
   * publishes the grant this device already holds and registers members.
   * Stopping follows the stop ordering (design section 1): the grant is
   * blocked, a request to end it is written, the choice is saved off, the
   * grant leaves the sharing slot, and the worker asks the node to end it.
   * Until the node confirms, this device keeps redeeming that grant for its
   * own calls and never asks for, publishes or registers on it.
   */
  async setShare(on: boolean): Promise<SpryStopOutcome> {
    if (this.#closed) return 'confirmed'
    if (on) {
      if (this.#share) return 'confirmed'
      this.#latched = false
      this.#share = true
      this.#saveShare(true)
      const mine = this.#record()
      if (mine) this.#turnOn(mine)
      this.#publishAfterRegistration = true
      this.#forcePublish = true
      if (this.#work) this.#peerUpdatePending = true
      else void this.refresh().catch(() => {})
      this.#changed()
      return 'confirmed'
    }
    if (!this.#share) return this.#record() ? 'pending' : 'confirmed'
    const stopped = this.#stop('stop')
    if (stopped !== 'queued') return stopped === 'none' ? 'confirmed' : stopped
    const outcome = await this.#withdrawals.settleNow(this.#idOf()!, () => this.#nextRevision()).catch((): SpryWithdrawalOutcome => ({ state: 'pending' }))
    if (outcome.state === 'settled') return 'confirmed'
    // S3 names every device KithMoot knew of: only when none was left out.
    if (outcome.state === 'withheld' && outcome.enforced && !this.#keysDropped) return 'named'
    return 'pending'
  }
  /**
   * The explicit Leave, or Forget room, while this device shares here: a
   * request to end sharing is written, synchronously, and the choice saved
   * off. Never waits for the network: the page may reload at once. A
   * failure: nothing was kept (S8).
   */
  leave(): 'queued' | 'none' | SpryStopFailure {
    if (this.#closed || !this.#share) return 'none'
    const stopped = this.#stop('leave')
    if (stopped !== 'full' && stopped !== 'unsaved') this.#latched = true
    const id = this.#idOf()
    if (stopped === 'queued' && id) void this.#withdrawals.settleNow(id, () => this.#nextRevision()).catch(() => {})
    return stopped
  }
  /** Steps 1 to 5 of the stop ordering, with nothing awaited between them. */
  #stop(reason: 'stop' | 'leave'): 'queued' | 'none' | SpryStopFailure {
    const pair = this.pairing
    // A damaged entry's gate is not a request: one is written as well.
    const existing = this.#record() === this.#damage ? undefined : this.#record()
    if (!pair || existing) {
      if (existing?.share && this.#records.includes(existing)) { try { this.#withdrawals.put({ ...existing, share: false }) } catch { /* It settles either way. */ } }
      this.#share = false
      if (existing) this.#latched = true
      this.#saveShare(false)
      this.#changed()
      return existing ? 'queued' : 'none'
    }
    // Only a grant from this pairing's own `/v1/grants` answer: never another
    // member's, and never one matched by endpoint alone.
    const own = this.#own ?? (this.#offer && this.#ownNode(this.#offer) && this.#offerPairing === pair.id ? this.#offer : undefined)
    // 1. Block the token.
    if (own) this.#blocked.add(own.token)
    // Read before the registrar resets: every key KithMoot knew of, but its own.
    const known = pair.endpoint.startsWith('spry:')
      ? [...new Set([...this.#registered.keys(), ...(this.session.spryRoster?.() ?? []).flatMap(row => row.spryKey ? [row.spryKey] : [])])]
        .filter(key => key !== this.#spryPublic && HEX_KEY.test(key))
      : []
    const keys = known.slice(0, SPRY_WITHDRAWAL_KEYS)
    this.#keysDropped = known.length > keys.length
    const now = Date.now()
    const record: SpryWithdrawal = { v: 1, participant: this.session.participant, room: this.session.roomId, endpoint: pair.endpoint, pairing: pair.id,
      secret: pair.secretKey, offer: own ?? null, reason, share: false, state: 'pending', keys, revision: 0, createdAt: now, attempts: 0, nextAt: now }
    this.#stopping = true
    try {
      // 2. Write the record.
      let kept: SpryWithdrawal
      try { kept = this.#withdrawals.add(record) } catch (error) {
        if (own) this.#blocked.delete(own.token)
        if (error instanceof SpryWithdrawalsFull) return 'full'
        if (!(error instanceof SpryWithdrawalsUnreadable)) return 'unsaved'
        // Unreadable: the room is gated by it already, so nothing of this
        // pairing's is offered here; the choice goes off to match.
        this.#readDamage()
        this.#share = false
        this.#latched = true
        this.#saveShare(false)
        this.#changed()
        return 'unreadable'
      }
      // 3. Save the share choice off.
      this.#share = false
      this.#latched = true
      this.#saveShare(false)
      // 4. The own grant moves to the recorded slot; the registrar resets.
      this.#records = [...this.#records.filter(other => other.pairing !== kept.pairing), kept]
      if (kept.offer) this.#blocked.add(kept.offer.token)
      this.#recorded = kept.offer ?? own
      this.#moveOwn()
    } finally { this.#stopping = false }
    // 5. Wake the worker.
    this.#withdrawals.wake()
    if (this.#work) this.#peerUpdatePending = true
    else void this.refresh().catch(() => {})
    this.#changed()
    return 'queued'
  }
  /** Account sync can arrive after the room opens; no room rejoin is needed. */
  setPairing(pair: SpryPairing | undefined): void {
    if (this.#closed || pair?.id === this.pairing?.id && pair?.endpoint === this.pairing?.endpoint && pair?.secretKey === this.pairing?.secretKey) return
    this.#pairRevision++
    this.pairing = pair
    this.#own = undefined
    this.#offer = this.#shared && !this.#blocked.has(this.#shared.token) && !this.#withdrawn.has(this.#shared.token) ? this.#shared : undefined
    this.#offerPairing = undefined
    this.#records = this.#withdrawals.forRoom(this.session.participant, this.session.roomId)
    for (const record of this.#records) if (record.offer) this.#blocked.add(record.offer.token)
    this.#damage = undefined
    this.#readDamage()
    this.#recorded = this.#record()?.offer ?? undefined
    this.#credentials.clear()
    this.#redeemedAt.clear()
    this.#applyCredentials()
    this.#registeredFor = undefined; this.#registered.clear(); this.#sealed = false; this.#unsupportedUntil = 0
    for (const finish of this.#waiters) finish()
    if (this.#work) this.#peerUpdatePending = true
    else void this.refresh().catch(() => {})
  }
  close(): void {
    this.#closed = true; clearInterval(this.#timer)
    clearTimeout(this.#publication); clearTimeout(this.#registration); clearTimeout(this.#retryTimer)
    for (const timer of this.#vouchTimers) clearTimeout(timer)
    this.#vouchTimers.clear()
    for (const unsubscribe of this.#unsub) unsubscribe()
    this.#ownWorker?.stop()
    for (const finish of this.#waiters) finish()
    this.#waiters.clear()
    if (this.pairing?.endpoint.startsWith('spry:')) void spryPeers(this.pairing, this.session.roomId, this.#key, [], this.fetcher, ++this.#peerRevision).catch(() => {})
  }
}
