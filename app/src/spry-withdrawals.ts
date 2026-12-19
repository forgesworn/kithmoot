import { spryGrant, spryHoldsNoGrant, spryRegisterDevices, spryRemovalRefusal, spryRemoveGrant, type SpryOffer, type SpryPairing, type SpryRequestError } from '../../src/spry.js'
import { loadSpryPairing, markSpryPairingRevoked, removeSpryPairing, clearSpryWithdrawalDamage, dropSpryWithdrawalDamage, readSpryWithdrawalStore, spryWithdrawalDamage, findSpryWithdrawal, findSpryWithdrawalSettled, loadSpryWithdrawals, noteSpryWithdrawalSettled, SPRY_SETTLED_KEY, type SavedSpryOffer, type SpryWithdrawalSettled, putSpryWithdrawal, removeSpryOffer, removeSpryWithdrawal, removeSpryWithdrawalsOf,
  SPRY_WITHDRAWAL_LIFETIME_MS, SPRY_WITHDRAWALS_KEY, type SpryWithdrawal, type SpryWithdrawalId } from './spry-pairing.js'

/**
 * Ending Spry sharing the node has not confirmed (spry withdrawal design,
 * section 1). A room that stops sharing its relay, or is left or forgotten
 * while it shares, writes a record; this worker is the only thing that asks
 * the node to end it, one request in flight per record, until the node
 * confirms, the record expires or it is deleted. It runs on timers and on
 * the `online` and `storage` events, never while the app is closed.
 */

/** Waits after a failed pass: 30 s, 1, 2, 5 and 10 minutes, then these. */
export const SPRY_WITHDRAWAL_BACKOFF_MS: readonly number[] = [30_000, 60_000, 120_000, 300_000, 600_000]
export const SPRY_WITHDRAWAL_PENDING_MS = 30 * 60_000
export const SPRY_WITHDRAWAL_WITHHELD_MS = 24 * 60 * 60_000

export function spryWithdrawalDelay(attempts: number, state: SpryWithdrawal['state']): number {
  return SPRY_WITHDRAWAL_BACKOFF_MS[attempts - 1] ?? (state === 'withheld' ? SPRY_WITHDRAWAL_WITHHELD_MS : SPRY_WITHDRAWAL_PENDING_MS)
}

/** Where one pass left a record. `settled`: the node holds no grant for it
 *  and the record is gone. `withheld`: an old `spry:` node took the seal-out,
 *  and `enforced` is its answer. `gone`: the record was deleted or changed by
 *  someone else while this pass ran, so its result was dropped. */
export interface SpryWithdrawalOutcome { state: 'settled' | 'pending' | 'withheld' | 'expired' | 'gone'; enforced?: boolean }

/** The node calls one pass makes; tests replace them. */
export interface SpryWithdrawalNode {
  grant(pair: SpryPairing, room: string): Promise<SpryOffer>
  remove(pair: SpryPairing, offer: SpryOffer): Promise<unknown>
  devices(pair: SpryPairing, offer: SpryOffer, change: { remove?: string[]; seal?: boolean }, revision: number): Promise<{ enforced: boolean }>
}

export interface SpryWithdrawalsOptions {
  store: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
  /** The app's HTTP path (`accountNetwork.fetch`). */
  fetch: typeof fetch
  /** Whether `spry:` control may be used now: it needs the account network on Nostr. */
  nostr: () => boolean
  /**
   * Whether `pairing` is still the pairing `participant` uses here, or
   * undefined while that cannot be known yet (this computer's built-in relay
   * not yet reported). An expired record of a pairing still in use stays, so
   * its old grant is never asked for again; one known to be out of use goes.
   */
  current: (participant: string, pairing: string) => boolean | undefined
  now?: () => number
  node?: SpryWithdrawalNode
  /** Cross-tab exclusion where the browser has it. */
  locks?: Pick<LockManager, 'request'>
  events?: Pick<Window, 'addEventListener' | 'removeEventListener'>
}

const idOf = (id: SpryWithdrawalId): string => `${id.participant}:${id.room}:${id.pairing}`
const pairOf = (record: SpryWithdrawal): SpryPairing => ({ v: 1, endpoint: record.endpoint, id: record.pairing, secretKey: record.secret! })

export class SpryWithdrawals {
  #store: SpryWithdrawalsOptions['store']
  #nostr: () => boolean
  #current: SpryWithdrawalsOptions['current']
  #now: () => number
  #node: SpryWithdrawalNode
  #locks?: Pick<LockManager, 'request'>
  #events?: Pick<Window, 'addEventListener' | 'removeEventListener'>
  #inflight = new Map<string, Promise<SpryWithdrawalOutcome>>()
  #listeners = new Set<() => void>()
  #timer?: ReturnType<typeof setTimeout>
  #running?: Promise<void>
  #again = false
  #started = false
  #stopped = false
  #online = () => this.wake()
  #storage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== SPRY_WITHDRAWALS_KEY && event.key !== SPRY_SETTLED_KEY) return
    this.#emit()
    this.wake()
  }

  constructor(options: SpryWithdrawalsOptions) {
    this.#store = options.store
    this.#nostr = options.nostr
    this.#current = options.current
    this.#now = options.now ?? Date.now
    this.#locks = options.locks
    this.#events = options.events
    const fetcher = options.fetch
    this.#node = options.node ?? {
      grant: (pair, room) => spryGrant(pair, room, fetcher),
      remove: (pair, offer) => spryRemoveGrant(pair, offer, fetcher),
      devices: (pair, offer, change, revision) => spryRegisterDevices(pair, offer, change, revision, fetcher),
    }
  }

  /** At app start: listen, and run what is due. */
  start(): void {
    if (this.#started) return
    this.#started = true
    this.#events?.addEventListener('online', this.#online)
    this.#events?.addEventListener('storage', this.#storage as EventListener)
    this.wake()
  }
  stop(): void {
    this.#stopped = true
    clearTimeout(this.#timer)
    this.#events?.removeEventListener('online', this.#online)
    this.#events?.removeEventListener('storage', this.#storage as EventListener)
  }
  /** Told whenever the records change, in this tab or another. */
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => { this.#listeners.delete(listener) }
  }
  #emit(): void { for (const listener of [...this.#listeners]) { try { listener() } catch { /* One room's failure is not another's. */ } } }

  all(): SpryWithdrawal[] { return loadSpryWithdrawals(this.#store) }
  forRoom(participant: string, room: string): SpryWithdrawal[] {
    return this.all().filter(record => record.participant === participant && record.room === room)
  }
  find(id: SpryWithdrawalId): SpryWithdrawal | undefined { return findSpryWithdrawal(this.#store, id) }
  /** Whether an entry this version cannot read gates this pairing's own
   *  endpoint in this room. */
  damagedFor(participant: string, room: string, pairing: string): boolean {
    return spryWithdrawalDamage(readSpryWithdrawalStore(this.#store), participant, room, pairing)
  }
  /** Lift damaged gates: one room's readable entries when share is turned on
   *  there; all of them (and an unreadable value) on a confirmed unpair, on
   *  Forget, or when the current pairing changes. */
  clearDamaged(room?: { participant: string; room: string }): void {
    clearSpryWithdrawalDamage(this.#store, room)
    this.#emit()
  }
  /** The node's confirmation for exactly this record, if there is one. */
  settledFor(record: SpryWithdrawalId & { createdAt: number }): SpryWithdrawalSettled | undefined { return findSpryWithdrawalSettled(this.#store, record) }

  /**
   * Keep a new record, synchronously, or the one already kept for its
   * participant, room and pairing (so queuing twice keeps one record and one
   * `createdAt`). Throws when the store is full or cannot be written: then
   * nothing is kept.
   */
  add(record: SpryWithdrawal): SpryWithdrawal {
    const old = this.find(record)
    if (old && old.state !== 'expired') return old
    putSpryWithdrawal(this.#store, record)
    this.#emit()
    return record
  }
  /** Rewrite a record (its share choice). Throws as `putSpryWithdrawal` does. */
  put(record: SpryWithdrawal): void {
    putSpryWithdrawal(this.#store, record)
    this.#emit()
  }
  /** The recorded grant was redeemed and renewed: keep its later expiry, so
   *  the room can still redeem it after a reopen. Only for the same token. */
  renew(id: SpryWithdrawalId, offer: SpryOffer): void {
    const record = this.find(id)
    if (!record?.offer || record.offer.token !== offer.token || record.offer.endpoint !== offer.endpoint || offer.expiresAt <= record.offer.expiresAt) return
    putSpryWithdrawal(this.#store, { ...record, offer: { ...record.offer, expiresAt: offer.expiresAt } })
    this.#emit()
  }
  remove(id: SpryWithdrawalId): void {
    removeSpryWithdrawal(this.#store, id)
    this.#emit()
  }
  /** Every record of one pairing: on a confirmed unpair, on Forget, or when
   *  another device clears the synced pairing. */
  removePairing(pairing: string): void {
    removeSpryWithdrawalsOf(this.#store, pairing)
    this.#emit()
  }

  /** Run what is due, soon. */
  wake(): void {
    if (this.#stopped) return
    clearTimeout(this.#timer)
    this.#timer = setTimeout(() => { this.#timer = undefined; void this.#runAll() }, 0)
  }

  /**
   * One pass for a pending record now, ignoring its backoff: `prepare()` and
   * the stop itself. A withheld or expired record is not asked again here.
   * `nextRevision` is the open room's registration counter, for a seal-out.
   */
  async settleNow(id: SpryWithdrawalId, nextRevision?: () => number, options: { removalOnly?: boolean } = {}): Promise<SpryWithdrawalOutcome> {
    const record = this.find(id)
    if (!record) return { state: 'gone' }
    if (record.state !== 'pending' || this.#now() >= record.createdAt + SPRY_WITHDRAWAL_LIFETIME_MS) {
      if (record.state === 'pending') this.wake()
      return { state: record.state }
    }
    const outcome = await this.#settleOne(record, nextRevision, options.removalOnly === true)
    // The rest (an old node's seal-out) is the worker's, in the background.
    if (options.removalOnly && outcome.state === 'pending') this.wake()
    return outcome
  }

  /** Run every due record now and wait for it. */
  run(): Promise<void> { return this.#runAll() }

  async #runAll(): Promise<void> {
    if (this.#running) { this.#again = true; return this.#running }
    this.#running = (async () => {
      do {
        this.#again = false
        try {
          if (dropSpryWithdrawalDamage(this.#store, entry => this.#current(entry.participant, entry.pairing) === false)) this.#emit()
        } catch { /* Kept: it gates until the pairing changes. */ }
        for (const record of this.all()) {
          if (this.#stopped) return
          const now = this.#now()
          if (record.state === 'expired') {
            if (this.#current(record.participant, record.pairing) === false) this.#drop(record)
            continue
          }
          if (now >= record.createdAt + SPRY_WITHDRAWAL_LIFETIME_MS) { this.#expire(record); continue }
          if (record.nextAt <= now) await this.#settleOne(record).catch(() => {})
        }
      } while (this.#again && !this.#stopped)
    })().finally(() => { this.#running = undefined; this.#schedule() })
    return this.#running
  }

  #schedule(): void {
    if (this.#stopped) return
    const now = this.#now()
    const due = this.all().filter(record => record.state !== 'expired')
      .map(record => Math.min(record.nextAt, record.createdAt + SPRY_WITHDRAWAL_LIFETIME_MS))
    if (!due.length) return
    const wait = Math.min(Math.max(1000, Math.min(...due) - now), SPRY_WITHDRAWAL_WITHHELD_MS)
    clearTimeout(this.#timer)
    this.#timer = setTimeout(() => { this.#timer = undefined; void this.#runAll() }, wait)
  }

  /** At 30 days: while its pairing is still in use, the record stays as
   *  `expired`, without its secret or keys, and is never asked again; else
   *  it goes. */
  #expire(record: SpryWithdrawal): void {
    if (this.#current(record.participant, record.pairing) === false) { this.#drop(record); return }
    const { secret: _secret, ...rest } = record
    try { putSpryWithdrawal(this.#store, { ...rest, state: 'expired', keys: [], share: false }) } catch { this.#drop(record); return }
    this.#emit()
  }
  #drop(record: SpryWithdrawalId): void {
    removeSpryWithdrawal(this.#store, record)
    this.#emit()
  }

  #settleOne(record: SpryWithdrawal, nextRevision?: () => number, removalOnly = false): Promise<SpryWithdrawalOutcome> {
    const key = idOf(record)
    const running = this.#inflight.get(key)
    if (running) return running
    // `spry:` control needs the account network on Nostr. Not counted as a
    // try, but not due again at once either: no polling while it is off.
    if (record.endpoint.startsWith('spry:') && !this.#nostr()) return Promise.resolve(this.#defer(record))
    const pass = async (): Promise<SpryWithdrawalOutcome> => {
      // Re-read: another tab may have settled or changed it meanwhile.
      const fresh = this.find(record)
      if (!fresh || fresh.state === 'expired') return { state: fresh ? 'expired' : 'gone' }
      return settleSpryWithdrawal(fresh, {
        node: this.#node,
        now: this.#now,
        nextRevision,
        removalOnly,
        update: (expect, patch) => this.#update(expect, patch),
        settle: (expect, tokens) => this.#settled(expect, tokens),
      })
    }
    const locked = async (): Promise<SpryWithdrawalOutcome> => await this.#locks!.request(`kithmoot.spry-withdrawal.${key}`, { ifAvailable: true },
      // Another tab is asking: not due here again at once.
      async (lock): Promise<SpryWithdrawalOutcome> => lock ? pass() : this.#defer(record))
    const run = (this.#locks ? locked() : pass()).finally(() => { this.#inflight.delete(key) })
    this.#inflight.set(key, run)
    return run
  }

  /** Not asked now: due again after the usual wait, without counting a try. */
  #defer(record: SpryWithdrawal): SpryWithdrawalOutcome {
    const next = this.#update(record, { nextAt: this.#now() + spryWithdrawalDelay(Math.max(1, record.attempts), record.state) })
    return { state: next?.state ?? record.state }
  }

  /** Apply `patch` to the stored record only while it still carries the offer
   *  this pass started from; otherwise drop the result. */
  #update(expect: SpryWithdrawal, patch: Partial<SpryWithdrawal>): SpryWithdrawal | undefined {
    const current = this.find(expect)
    if (!current || current.state === 'expired' || (current.offer?.token ?? null) !== (expect.offer?.token ?? null)) return undefined
    const next = { ...current, ...patch }
    try { putSpryWithdrawal(this.#store, next) } catch { return undefined }
    this.#emit()
    return next
  }
  #settled(expect: SpryWithdrawal, tokens: readonly string[]): boolean {
    const current = this.find(expect)
    if (!current || (current.offer?.token ?? null) !== (expect.offer?.token ?? null)) return false
    // The confirmation first: a room takes a fresh grant only on it.
    try {
      noteSpryWithdrawalSettled(this.#store, { participant: current.participant, room: current.room, pairing: current.pairing,
        createdAt: current.createdAt, tokens: [...tokens].slice(0, 8), share: current.share })
    } catch { /* Without it, rooms stay gated until the pairing changes: safe. */ }
    removeSpryWithdrawal(this.#store, current)
    try { removeSpryOffer(this.#store, current.participant, current.room, tokens) } catch { /* The room drops it from memory either way. */ }
    this.#emit()
    return true
  }
}

export interface SpryWithdrawalIo {
  node: SpryWithdrawalNode
  now: () => number
  nextRevision?: () => number
  /** Only the removal (and its verification): an old `spry:` node's
   *  seal-out is left to the worker in the background. */
  removalOnly?: boolean
  /** Write a change to the record, or undefined when it changed under us. */
  update(expect: SpryWithdrawal, patch: Partial<SpryWithdrawal>): SpryWithdrawal | undefined
  /** Delete a settled record and the saved offers holding its tokens. */
  settle(expect: SpryWithdrawal, tokens: readonly string[]): boolean
}

/**
 * One pass over one record (design section 1, "Settle(record)"):
 * 1. a null offer is fetched with `/v1/grants` under the room's scope;
 * 2. `/v1/grants/remove`;
 * 3. a refusal that could mean another grant is verified with `/v1/grants`;
 * 4. an old `spry:` node without the removal path gets the seal-out, once.
 * Each step that learns something writes it before the next, so a pass that
 * dies at any step is picked up by the next one.
 */
export async function settleSpryWithdrawal(start: SpryWithdrawal, io: SpryWithdrawalIo): Promise<SpryWithdrawalOutcome> {
  let record = start
  const pair = pairOf(record)
  const tokens = new Set<string>()
  const retry = (): SpryWithdrawalOutcome => {
    const attempts = record.attempts + 1
    const next = io.update(record, { attempts, nextAt: io.now() + spryWithdrawalDelay(attempts, record.state) })
    return next ? { state: next.state } : { state: 'gone' }
  }
  const settled = (): SpryWithdrawalOutcome => {
    if (record.offer) tokens.add(record.offer.token)
    return io.settle(record, [...tokens]) ? { state: 'settled' } : { state: 'gone' }
  }
  if (!record.offer) {
    let offer: SpryOffer
    try { offer = await io.node.grant(pair, record.room) }
    catch (error) { return spryHoldsNoGrant(error) ? settled() : retry() }
    const next = io.update(record, { offer })
    if (!next) return { state: 'gone' }
    record = next
  }
  for (let repeat = 0; ; repeat++) {
    const offer = record.offer!
    tokens.add(offer.token)
    try { await io.node.remove(pair, offer); return settled() }
    catch (error) {
      const kind = spryRemovalRefusal(error)
      if (kind === 'verify') {
        let held: SpryOffer
        try { held = await io.node.grant(pair, record.room) }
        catch (refusal) { return spryHoldsNoGrant(refusal) ? settled() : retry() }
        // The node still holds this very grant and would not remove it.
        if (held.token === offer.token && held.endpoint === offer.endpoint) return retry()
        if (repeat > 0) return retry()
        const next = io.update(record, { offer: held })
        if (!next) return { state: 'gone' }
        record = next
        continue
      }
      if (kind === 'unanswered' && record.endpoint.startsWith('spry:') && record.state === 'pending') {
        // A node without the removal path answers 404. One request left
        // unanswered may be a slow node that has it, so that takes a second
        // unanswered pass first, as on Android.
        if ((error as SpryRequestError).status !== 404 && record.attempts === 0) return retry()
        if (io.removalOnly) {
          // Due at once for the worker, which does the seal-out.
          const next = io.update(record, { nextAt: io.now() })
          return next ? { state: 'pending' } : { state: 'gone' }
        }
        return sealOut(record, pair, io, retry)
      }
      return retry()
    }
  }
}

/** An old `spry:` node has no removal path: drop every key KithMoot knew of
 *  from the grant and seal it, so nobody else can be added. */
async function sealOut(start: SpryWithdrawal, pair: SpryPairing, io: SpryWithdrawalIo, retry: () => SpryWithdrawalOutcome): Promise<SpryWithdrawalOutcome> {
  let record = start
  const offer = record.offer!
  const revision = (): number | undefined => {
    const value = Math.max(io.nextRevision?.() ?? 0, io.now(), record.revision + 1)
    const next = io.update(record, { revision: value })
    if (!next) return undefined
    record = next
    return value
  }
  try {
    for (let i = 0; i < start.keys.length; i += 32) {
      const at = revision()
      if (at === undefined) return { state: 'gone' }
      await io.node.devices(pair, offer, { remove: start.keys.slice(i, i + 32) }, at)
    }
    const at = revision()
    if (at === undefined) return { state: 'gone' }
    const answer = await io.node.devices(pair, offer, { seal: true }, at)
    const attempts = record.attempts + 1
    const next = io.update(record, { keys: [], state: 'withheld', attempts, nextAt: io.now() + spryWithdrawalDelay(attempts, 'withheld') })
    return next ? { state: 'withheld', enforced: answer.enforced } : { state: 'gone' }
  } catch { return retry() }
}

/** What ends access in every room, by pairing kind: R1 for a pairing made by
 *  hand, R2 for this computer's built-in relay. */
export function spryRemedy(kind: 'hand' | 'built-in'): string {
  return kind === 'built-in' ? 'Removing your built-in relay ends access in every room, your own calls included.'
    : 'Unpairing Spry ends access in every room, your own calls included.'
}
/** The words shown about ending sharing (design section 1, with the legal
 *  check's wording). Web says "in this browser" where Android says "on this phone". */
export const SPRY_TEXT = {
  stopConfirmed: 'Your call relay is no longer shared in this room from this device. Anyone using it loses it within five minutes, unless another of your devices still shares it here.',
  stopPending: (remedy: string) => 'You have stopped sharing your call relay here, but Spry has not yet confirmed that access already given has ended. ' +
    'Until it does, people in this room who have it can keep using it. KithMoot asks again while the app is open, for up to 30 days, then stops. ' + remedy,
  stopNamed: 'You have stopped sharing your call relay here. Spry removed every device KithMoot knew of. Any other device that has it may keep using it ' +
    'until Spry is updated and confirms. KithMoot asks again daily for up to 30 days.',
  rowPending: 'Waiting for Spry to confirm. People in this room who had your relay can still use it.',
  rowWithheld: 'Not offered here. People in this room who had your relay may still use it.',
  stopFull: (remedy: string) => 'KithMoot is already waiting for Spry to confirm 64 requests to stop sharing, so your call relay is still shared here. ' + remedy,
  /** The record could not be written for a reason other than the cap. */
  unsaved: 'KithMoot could not keep a request to stop sharing, so your call relay is still shared here. Try again.',
  /** The store of requests could not be read: the room is gated by it. */
  stopUnreadable: (remedy: string) => 'Your call relay is no longer offered here, but KithMoot could not read its requests to stop sharing, so it could not ask Spry to end access here. ' +
    'People in this room who have it can keep using it. ' + remedy,
  leaveFull: (remedy: string) => 'You left, but KithMoot could not keep a request to stop sharing your call relay there. People in that room who have it can keep using it. ' + remedy,
  unpaired: 'Spry unpaired. Existing relay access expires within five minutes.',
  unpairedNoneHeld: 'Spry no longer had this pairing, so it is removed here.',
  /** Unpair with a pairing that could not be read: removed here only. */
  unreadableRemoved: 'The Spry pairing in this browser could not be read, so it is removed here, but Spry was not told. ' +
    'Until you remove this browser\'s pairing in Spry, people in rooms where you shared it may keep using it.',
  /** Unpair with no pairing kept for this account. */
  notPairedHere: 'No Spry pairing is kept in this browser for this account, so there was nothing to unpair.',
  /** Forget failed before anything changed here. */
  forgetUnsynced: 'Your Nostr account could not be updated, so nothing has been forgotten yet. ' +
    'If the update goes through later, your other devices and this browser may forget the pairing then. Check your signer and relays, then try again.',
  forgetTitleHere: 'Forget Spry in this browser?',
  forgetTitleEverywhere: 'Forget Spry on all your devices?',
  unpairedUntold: 'Spry unpaired, but your other devices could not be told yet. They will stop when they next try it. KithMoot tells them when your account next connects, unless you pair another Spry here first.',
  unpairFailed: 'Spry could not be reached, so the pairing is kept. Try again when connected. If the node is gone for good, you can forget it without telling Spry.',
  unpairDialog: 'This revokes this pairing for every device that loaded it from your Nostr account. Once Spry confirms, existing call access ends within five minutes.',
  forgetDialog: 'Spry is not told. Until the pairing is removed on the node, it may keep it, and people in rooms where you shared this relay may keep using it. ' +
    'KithMoot stops asking it to end sharing you turned off.',
  forgetAllDevices: 'Your other devices forget it too.',
  forgetHere: 'Forget in this browser',
  forgetEverywhere: 'Forget on all your devices',
} as const

/**
 * The request Forget room (or Leave, with no room open) writes for a room
 * that is not open: only if this device shared its relay there, as far as it
 * kept: the share choice was on, or its saved grant from this pairing was
 * offered to the room. The saved grant is used only when it is this
 * pairing's own.
 */
export function closedRoomWithdrawal(input: { participant: string; room: string; pair: SpryPairing; saved?: SavedSpryOffer; chosen: boolean; now: number }): SpryWithdrawal | undefined {
  const own = input.saved?.pairing === input.pair.id ? input.saved : undefined
  if (!input.chosen && !own?.shared) return undefined
  return { v: 1, participant: input.participant, room: input.room, endpoint: input.pair.endpoint, pairing: input.pair.id, secret: input.pair.secretKey,
    offer: own?.offer ?? null, reason: 'leave', share: false, state: 'pending', keys: [], revision: 0, createdAt: input.now, attempts: 0, nextAt: input.now }
}

/**
 * The local steps of an unpair the node confirmed, whoever is signed in by
 * now: the stored pairing goes if it is still this one, the pairing is
 * remembered as revoked (account sync never takes it back), the rooms leave
 * it, and its requests and every damaged entry go.
 */
export function finishSpryUnpair(io: {
  store: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
  participant: string
  pair?: SpryPairing
  /** The identity signed in now, if it can be read. */
  signedIn: () => string | undefined
  dropRooms: () => void
  withdrawals: Pick<SpryWithdrawals, 'removePairing' | 'clearDamaged'>
}): void {
  const { store, participant, pair } = io
  let stored: SpryPairing | undefined
  let unreadable = false
  try { stored = loadSpryPairing(store, participant) } catch { unreadable = true }
  let now: string | undefined
  try { now = io.signedIn() } catch { now = undefined }
  if (pair ? stored?.id === pair.id : unreadable && now === participant) { try { removeSpryPairing(store) } catch { /* Refused on adoption: revoked. */ } }
  if (pair) { try { markSpryPairingRevoked(store, pair.id) } catch { /* The removal above still holds. */ } }
  // The rooms close first, then the pairing's requests go: every grant of
  // the pairing went with it.
  try { io.dropRooms() } catch { /* Each room closes on its own. */ }
  if (!pair) return
  try { io.withdrawals.removePairing(pair.id) } catch { /* Gated until it settles or expires. */ }
  try { io.withdrawals.clearDamaged() } catch { /* Still gated. */ }
}

export interface SpryUnpairSteps {
  /** Ask the node to remove this pairing: throws unless it confirmed. */
  unpair: () => Promise<'removed' | 'none-held'>
  /** The local steps, once the node confirmed: always run, whoever is
   *  signed in by then. */
  finish: () => void
  /** Tell the account: false when it could not be told, undefined when this
   *  pairing was never the account's. */
  tell: () => Promise<boolean | undefined>
}
/** Unpair: S11 only when the node did not confirm. Once it has, the local
 *  steps always finish, and the words say whether other devices were told. */
export async function runSpryUnpair(steps: SpryUnpairSteps): Promise<string> {
  let result: 'removed' | 'none-held'
  try { result = await steps.unpair() } catch { return SPRY_TEXT.unpairFailed }
  // Each local step guards itself; a throw here still tells the account.
  try { steps.finish() } catch { /* Shown as unpaired: the node removed it. */ }
  let told: boolean | undefined
  try { told = await steps.tell() } catch { told = false }
  if (told === false) return SPRY_TEXT.unpairedUntold
  return result === 'none-held' ? SPRY_TEXT.unpairedNoneHeld : SPRY_TEXT.unpaired
}

/**
 * Unpair here. A pairing that cannot be read is removed here only, and the
 * words say Spry was not told; with none kept, nothing is asked or claimed.
 * Undefined: the person cancelled.
 */
export async function unpairSpryHere(io: {
  /** This account's pairing here; throws when it cannot be read. */
  read: () => SpryPairing | undefined
  /** Remove an unreadable pairing here, and the gates kept for it. */
  dropUnreadable: () => void
  confirm: () => Promise<boolean>
  unpair: (pair: SpryPairing) => Promise<'removed' | 'none-held'>
  finish: (pair: SpryPairing) => void
  tell: () => Promise<boolean | undefined>
}): Promise<string | undefined> {
  let pair: SpryPairing | undefined
  try { pair = io.read() } catch {
    try { io.dropUnreadable() } catch { /* Shown either way: Spry was not told. */ }
    return SPRY_TEXT.unreadableRemoved
  }
  if (!pair) return SPRY_TEXT.notPairedHere
  if (!await io.confirm()) return undefined
  const kept = pair
  return runSpryUnpair({ unpair: () => io.unpair(kept), finish: () => io.finish(kept), tell: io.tell })
}
