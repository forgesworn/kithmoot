import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import type { BrowserMlsBoxClient, BoxAnswer } from './mls-box-client.js'
import { MLS_PACKAGE_EXPIRY_SKEW_SECONDS } from './mls-room-operations.js'
import type { BrowserMlsRoomOperations, MlsDriverCommand, MlsDriverGuard, MlsDriverState, MlsRoomContext, MlsRoomResult } from './mls-room-operations.js'

type Rooms = Pick<BrowserMlsRoomOperations, 'driverState' | 'confirmTransport' | 'drive' | 'process'>
type Client = Pick<BrowserMlsBoxClient, 'box' | 'capabilities' | 'deposit' | 'depositSlot' | 'slotStatus' | 'fetch' | 'ack' | 'invalidate' | 'isCurrent' | 'settled'>
/** Per outbox record (hex id) this round. `signed`: the engine accepted a
 * box-signed receipt for it. `echo`: the authenticated box stored it and echoed
 * its content hash; no signed receipt exists for that destination today, so it
 * is not delivery evidence. `refused`/`held`: still retained in the outbox. */
export type MlsRecordOutcome = 'signed' | 'echo' | 'refused' | 'held'
export type MlsDriverRound =
  | { state: 'done'; generation: string; installation: string; phase: string; delivered: number; processed: number; held: number; leafHeld: number; stalled: boolean; limited: boolean
      /** Every watched mailbox was read to its end with no refusal, page or
       * record cap, cursor loop or stall. Only this may back "up to date". */
      complete: boolean; records: Record<string, MlsRecordOutcome> }
  | { state: 'stopped'; phase: string; reason?: string }
  | { state: 'offline'; answer: Exclude<BoxAnswer<unknown>, { state: 'ok' }> }
  | Exclude<MlsRoomResult<never>, { state: 'active' }>
const stale = (): MlsDriverRound => ({ state: 'pending', reason: 'stale', refused: false })
class Stop { constructor(readonly result: MlsDriverRound) {} }
const runnable = (s: MlsDriverState) => s.phase.type === 'Active' || s.phase.type === 'PendingJoin' || s.phase.type === 'NeedsRecovery' && s.phase.reason === 'Gap'

/** Development-only, one room and one explicitly paired box. The client must
 * own a separate Link endpoint, never the persona witness lease. The caller
 * invalidates on account/privacy/offline transitions and awaits close() before
 * replacing that endpoint. No timers, network or WASM start in the constructor.
 * Call round() on open/reconnection or a caller-owned timer. Production has no
 * caller. The round lock precedes (and never replaces) the persona lock. */
export class BrowserMlsMessageDriver {
  readonly #context: MlsRoomContext
  readonly #abort = new AbortController()
  #closed = false
  #round?: Promise<MlsDriverRound>
  #closing?: Promise<void>
  constructor(private readonly rooms: Rooms, private readonly client: Client, context: MlsRoomContext,
    private readonly session: string, private readonly shutdown: () => Promise<void>,
    private readonly locks: Pick<LockManager, 'request'> = navigator.locks,
    private readonly now: () => number = () => Math.floor(Date.now() / 1000),
    private readonly maxPages = 8, private readonly maxRecords = 64) {
    if (!/^[0-9a-f]{64}$/.test(session) || !locks || !Number.isInteger(maxPages) || maxPages < 1 || maxPages > 16 ||
      !Number.isInteger(maxRecords) || maxRecords < 1 || maxRecords > 1024) throw new Error('Invalid MLS driver configuration')
    this.#context = Object.freeze({ vault: Object.freeze({ ...context.vault }), rendezvousKey: context.rendezvousKey, current: context.current.bind(context) })
  }
  invalidate(): void { this.#closed = true; this.#abort.abort(); this.client.invalidate() }
  close(): Promise<void> {
    this.invalidate()
    return this.#closing ??= (async () => {
      // Start endpoint shutdown immediately, but join every local tail even
      // when shutdown fails. A replaced driver cannot inherit pending work.
      const outcomes = await Promise.allSettled([
        Promise.resolve().then(() => this.shutdown()),
        Promise.resolve().then(() => this.client.settled()),
        this.#round ?? Promise.resolve(),
      ])
      const failure = outcomes.find(answer => answer.status === 'rejected')
      if (failure?.status === 'rejected') throw failure.reason
    })()
  }
  /** Coalesce this instance; Web Locks serialise other tabs/instances. A
   * queued round is cancellable and never inherits an earlier account. */
  round(): Promise<MlsDriverRound> {
    if (this.#closed) return Promise.resolve(stale())
    return this.#round ??= this.#locked().finally(() => { this.#round = undefined })
  }
  async #locked(): Promise<MlsDriverRound> {
    const current = () => !this.#closed && this.#context.current() && this.client.isCurrent()
    const context = { ...this.#context, current }
    const poll = setInterval(() => { if (!current()) this.invalidate() }, 50)
    try {
      const result = await this.locks.request(`kithmoot:mls-driver:${context.vault.persona}:${this.session}`, { signal: this.#abort.signal }, async () => {
        if (!current()) return stale()
        try { return await this.#run(context) }
        finally { await this.client.settled() }
      })
      return current() ? result : stale()
    } catch (error) {
      if (!current() || (error as Error)?.name === 'AbortError') return stale()
      throw error
    } finally { clearInterval(poll) }
  }

  async #run(context: MlsRoomContext): Promise<MlsDriverRound> {
    let state: MlsDriverState | undefined, expected: string | undefined, installation = ''
    const owned: unknown[] = []
    const done = { state: 'done' as const, generation: '', installation: '', phase: '', delivered: 0, processed: 0, held: 0, leafHeld: 0, stalled: false, limited: false,
      complete: false, records: {} as Record<string, MlsRecordOutcome> }
    let incomplete = false, reachedEnd = false
    const mark = (record: Uint8Array, outcome: MlsRecordOutcome) => { done.records[bytesToHex(record)] = outcome }
    const live = () => context.current()
    const check = () => { if (!live()) throw new Stop(stale()) }
    const take = <T>(result: MlsRoomResult<T>): T => {
      if (result.state === 'active') owned.push(result.value)
      check()
      if (result.state !== 'active') throw new Stop(result)
      return result.value
    }
    // Adjacent loops inspect the same witnessed view until an operation
    // yields. Clear it before every request, command or inbound record,
    // including refused and empty replies. Each actual box request still
    // gets a fresh confirmTransport and the last tick always gets a read.
    let immediate: MlsDriverState | undefined
    const adjacent = () => { check(); return immediate }
    const refresh = async () => {
      const next = take(await this.rooms.driverState(context, this.session))
      if (expected !== undefined && next.generation !== expected) throw new Stop(stale())
      if (next.binding.homeBox !== this.client.box) throw new Stop({ state: 'refused', reason: 'wrong-box' })
      if (state) { wipe(state); owned.splice(owned.indexOf(state), 1) }
      immediate = state = next; expected = done.generation = next.generation
      done.phase = next.phase.type
      return next
    }
    const guard = (): MlsDriverGuard => ({ generation: expected!, homeBox: this.client.box, installation })
    const authenticated = async <T>(request: () => Promise<T>): Promise<T> => {
      immediate = undefined
      take(await this.rooms.confirmTransport(context, this.session, { generation: expected!, homeBox: this.client.box }))
      check()
      return request()
    }
    const stepped = async (command: MlsDriverCommand, soft = false) => {
      check()
      immediate = undefined
      const result = await this.rooms.drive(context, this.session, guard(), command)
      if (soft && result.state === 'refused' && result.reason.startsWith('engine:')) { check(); return false }
      expected = done.generation = take(result).generation
      return true
    }
    const processed = async (mailbox: Uint8Array, envelope: Uint8Array, receipt?: Uint8Array) => {
      check()
      immediate = undefined
      const result = take(await this.rooms.process(context, this.session, { ...guard(), mailbox, envelope, receipt }))
      expected = done.generation = result.generation; done.processed++
      return result
    }
    const stopPhase = (s: MlsDriverState) => {
      if (!runnable(s)) throw new Stop({ state: 'stopped', phase: s.phase.type, ...(s.phase.reason ? { reason: s.phase.reason } : {}) })
    }
    const noAnswer = (a: BoxAnswer<unknown>) => a.state === 'unavailable' || a.state === 'not-signed'
    const finishDone = async () => {
      // Every completed (including stalled/limited) round has one final
      // witnessed tick and exact phase/generation. An expiry crossed during
      // network work cannot escape as a successful Active round.
      await stepped({ type: 'tick' })
      stopPhase(await refresh())
      done.complete = !incomplete && !done.stalled && !done.limited && reachedEnd
      return done
    }
    try {
      // Confirm the persona before asking its signer; capabilities is the
      // first BOX request, made outside the persona transaction.
      await refresh()
      const caps = await authenticated(() => this.client.capabilities(live)); check()
      if (caps.state !== 'ok') return { state: 'offline', answer: caps }
      installation = done.installation = caps.value.installation
      await stepped({ type: 'installation' })
      stopPhase(await refresh())
      await stepped({ type: 'tick' })
      let s = await refresh(); stopPhase(s)
      if (s.packages.some(route => route.expiresAt < this.now() - MLS_PACKAGE_EXPIRY_SKEW_SECONDS)) {
        await stepped({ type: 'prune-packages' }); s = await refresh(); stopPhase(s)
      }
      // Keep a bounded list of exact witnessed records, never step.outbound
      // from an uncertain call. Generation guards stop any competing edit.
      const outgoing = structuredClone(s.outbox.slice(0, this.maxRecords)); owned.push(outgoing)
      const heldLeaves = new Set<string>()
      for (const out of outgoing) {
        s = adjacent() ?? await refresh(); stopPhase(s)
        const d = out.destination
        // Private OOB has no box deposit route. Link invitation introductions
        // require independently provisioned carrier rights and stay held here.
        if (d.type === 'InvitationOob' || d.type === 'InvitationMailbox') { done.held++; mark(out.recordId, 'held'); continue }
        const leaf = d.type === 'Leaf' ? bytesToHex(d.leafId) : undefined
        if (leaf && heldLeaves.has(leaf)) { done.leafHeld++; mark(out.recordId, 'held'); continue }
        if (!s.outbox.some(r => bytesToHex(r.recordId) === bytesToHex(out.recordId))) continue
        if (d.type === 'CommitSlot' && s.epoch !== null && d.epoch < s.epoch) {
          await stepped({ type: 'delivered', records: [out.recordId] }); done.delivered++; continue
        }
        if (d.type === 'CommitSlot' && s.phase.type !== 'Active') continue
        const packageRoute = d.type === 'Welcome' ? s.packages.find(route => route.packageId === bytesToHex(d.packageId)) : undefined
        const box = d.type === 'Introduction'
          ? s.join && bytesToHex(d.peerRz) === s.join.adderRz ? s.join.introductionBox : undefined
          : d.type === 'Welcome' ? packageRoute?.homeBox : bytesToHex(d.homeBox)
        if (box !== this.client.box) { done.held++; mark(out.recordId, 'held'); if (leaf) heldLeaves.add(leaf); continue }
        if (d.type === 'Welcome' && (!packageRoute || bytesToHex(out.mailbox) !== packageRoute.welcomeMailbox)) { done.held++; mark(out.recordId, 'held'); continue }
        const expires = d.type === 'Introduction' ? s.join!.expiresAt : d.type === 'Welcome' ? packageRoute!.expiresAt : d.type === 'ForkEvidence' ? Number(d.expiresAt) : Infinity
        const valid = () => live() && this.now() < expires
        if (!valid()) { done.held++; mark(out.recordId, 'held'); continue }
        const answer = d.type === 'CommitSlot'
          ? await authenticated(() => this.client.depositSlot(out.mailbox, d.attempt, out.envelope, valid))
          : await authenticated(() => this.client.deposit(out.mailbox, out.envelope, valid))
        check()
        if (!valid() || noAnswer(answer)) { done.stalled = true; mark(out.recordId, 'held'); return await finishDone() }
        if (answer.state !== 'ok') {
          mark(out.recordId, 'refused')
          if (leaf) heldLeaves.add(leaf)
          if (answer.state === 'refused' && answer.code === 'rate-limited') done.limited = true
          continue
        }
        owned.push(answer.value)
        // The echo is the delivery evidence for non-slot records ("Delivered
        // to home box", owner decision 19 December 2026): it must name the
        // exact envelope deposited. The client checks this too; a mismatch is
        // a refusal here as well, never delivery.
        if (d.type !== 'CommitSlot' && bytesToHex((answer.value as { receipt: Uint8Array }).receipt) !== bytesToHex(sha256(out.envelope))) {
          mark(out.recordId, 'refused'); if (leaf) heldLeaves.add(leaf); continue
        }
        if (d.type === 'CommitSlot') {
          const receipt = (answer.value as { signedReceipt: Uint8Array | null }).signedReceipt
          // Framing alone is no receipt proof. No durable signed answer:
          // retain exact bytes; the status read may decide the slot below.
          if (!receipt || !await stepped({ type: 'deposit', attempt: d.attempt, receipt }, true)) { mark(out.recordId, 'held'); continue }
        }
        if (d.type === 'Welcome') {
          const acknowledgement = (answer.value as { welcomeAcknowledged: boolean | null }).welcomeAcknowledged
          if (acknowledgement === null) { done.held++; mark(out.recordId, 'held'); continue }
          if (acknowledgement) await stepped({ type: 'confirm', packageId: d.packageId })
        }
        await stepped({ type: 'delivered', records: [out.recordId] }); done.delivered++
        mark(out.recordId, d.type === 'CommitSlot' ? 'signed' : 'echo')
      }

      s = adjacent() ?? await refresh(); stopPhase(s)
      const watched = structuredClone(s.watch); owned.push(watched)
      let fetched = 0
      // One mailbox per request makes empty evidence unambiguous. Cursor
      // pages are sequential and bounded. Slots NEVER use fetch.
      for (const w of watched) {
        if (w.kind.type === 'CommitSlot') continue
        if (w.homeBox && bytesToHex(w.homeBox) !== this.client.box) { incomplete = true; continue }
        s = adjacent() ?? await refresh(); stopPhase(s)
        if (!s.watch.some(v => bytesToHex(v.mailbox) === bytesToHex(w.mailbox))) continue
        let after: string | undefined, seen = false
        const cursors = new Set<string>()
        for (let page = 0; page < this.maxPages && fetched < this.maxRecords; page++) {
          const answer = await authenticated(() => this.client.fetch([w.mailbox], after, live)); check()
          if (noAnswer(answer)) { done.stalled = true; return await finishDone() }
          if (answer.state !== 'ok') { incomplete = true; break }
          owned.push(answer.value)
          for (const record of answer.value.records) {
            seen = true
            if (fetched++ >= this.maxRecords) { incomplete = true; return await finishDone() }
            const effect = await processed(record.mailbox, record.envelope)
            if (effect.ack?.type === 'Now' || effect.ack?.type === 'AfterCommitAck') {
              const ack = await authenticated(() => this.client.ack([{ mailbox: record.mailbox, receipt: record.receipt }], live)); check()
              if (ack.state !== 'ok') { done.stalled = true; return await finishDone() }
            }
          }
          if (answer.value.next === null) {
            // A page containing records is never an empty assertion. A later
            // round fetches again after successful acknowledgements. Exact
            // generation rejects an empty reply overtaken by any processing.
            if (!seen && w.kind.type === 'RetainedLeaf') await stepped({ type: 'drained', mailbox: w.mailbox })
            break
          }
          if (cursors.has(answer.value.next)) { incomplete = true; break }
          cursors.add(answer.value.next); after = answer.value.next
          if (page === this.maxPages - 1 || fetched >= this.maxRecords) incomplete = true
        }
        if (seen) incomplete = true
      }

      reachedEnd = true
      s = adjacent() ?? await refresh(); stopPhase(s)
      const slots = structuredClone(s.watch.filter(w => w.kind.type === 'CommitSlot')); owned.push(slots)
      for (const w of slots.slice(0, this.maxRecords)) {
        if (w.kind.type !== 'CommitSlot' || w.homeBox && bytesToHex(w.homeBox) !== this.client.box) continue
        s = adjacent() ?? await refresh(); stopPhase(s)
        const attempt = w.kind.attempt
        if (!s.watch.some(v => bytesToHex(v.mailbox) === bytesToHex(w.mailbox) && v.kind.type === 'CommitSlot' && v.kind.attempt === attempt)) continue
        const answer = await authenticated(() => this.client.slotStatus(w.mailbox, attempt, live)); check()
        if (noAnswer(answer)) { done.stalled = true; return await finishDone() }
        if (answer.state !== 'ok' || !answer.value.signedReceipt) continue
        const value = answer.value; owned.push(value)
        if (value.state === 'filled') await processed(w.mailbox, value.envelope!, value.signedReceipt)
        else if (value.state === 'void' || value.state === 'expired') await stepped({ type: 'slot', attempt: w.kind.attempt, status: value.state === 'void' ? 'Void' : 'Expired', receipt: value.signedReceipt! }, true)
      }
      s = adjacent() ?? await refresh(); stopPhase(s)
      const queries = structuredClone(s.ordering)
      for (const q of queries.slice(0, this.maxRecords)) {
        s = adjacent() ?? await refresh(); stopPhase(s)
        if (!s.ordering.some(v => v.slot === q.slot && v.attempt === q.attempt)) continue
        const answer = await authenticated(() => this.client.slotStatus(hexToBytes(q.slot), q.attempt, live)); check()
        if (noAnswer(answer)) { done.stalled = true; return await finishDone() }
        if (answer.state === 'ok' && answer.value.signedReceipt) {
          owned.push(answer.value)
          await stepped({ type: 'receipt', ...q, receipt: answer.value.signedReceipt }, true)
        }
      }
      return await finishDone()
    } catch (error) {
      if (error instanceof Stop) return error.result
      throw error
    } finally { for (const value of owned) wipe(value) }
  }
}
function wipe(value: unknown): void {
  if (value instanceof Uint8Array) value.fill(0)
  else if (value && typeof value === 'object') for (const v of Object.values(value)) wipe(v)
}
