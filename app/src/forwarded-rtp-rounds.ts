import { bytesToHex } from '@noble/hashes/utils'
import { readNodeRoom, type NodeRoomRecord } from '@forgesworn/fold-kit/node-room'
import { getPublicKey, type Event } from 'nostr-tools/pure'
import { localIdentity } from '../../src/identity.js'
import { KithmootNodeError } from '../../src/kithmoot-node.js'
import { KINDS } from '../../src/kinds.js'
import type { nodeCallKeeper } from '../../src/node-calls.js'
import { SLOT_ORDER } from '../../src/peer-slots.js'
import { signRtpPlan, type RtpPermit, type RtpPlan } from '../../src/realtime/rtp-admission.js'
import { sealRtpDecisions } from '../../src/realtime/rtp-decision.js'
import { collectRtpRequests, sealRtpChallenges, type RtpPermission } from '../../src/realtime/rtp-readiness.js'
import { projectRtpRoutes, rtpRouteDevices } from '../../src/realtime/rtp-routing.js'
import type { RelayPoolClient } from '../../src/relay-pool.js'
import type { RoomSession } from '../../src/session.js'
import { unwrapRtpReady } from '../../src/signal.js'
import type { TrackRole } from '../../src/types.js'
import { rtpPresent } from './forwarded-rtp-keeper.js'
import { sendRtpSignal } from './forwarded-rtp-member.js'
import { rtpRoomTransport } from './forwarded-rtp-node.js'

/** Why somebody who is on the call is not in its audience. */
export type RtpOutside = 'no-access' | 'not-permitted' | 'no-answer' | 'full'
export interface RtpKeeperState {
  phase: 'waiting' | 'convening' | 'open'
  digest?: string
  members: readonly string[]
  outside: ReadonlyMap<string, RtpOutside>
  /** The last thing the node or a round failed on. Cleared by a success. */
  trouble?: string
}
export interface RtpKeeperOptions {
  call: string
  operator: string
  /** Signs approvals. It never leaves this device. */
  authority: Uint8Array
  node: Pick<ReturnType<typeof nodeCallKeeper>, 'open' | 'renew' | 'withdraw'>
  /** May this device publish this kind of source? Read before each decision. */
  permits(device: string, participant: string, role: TrackRole): boolean
  /** When this device's access to the node ends, in seconds, if it has any. */
  access(device: string): number | undefined
  signal: AbortSignal
  /** For a member on this same device. */
  local?: { device: string; deliver(event: Event): void }
  /** The highest round that this device has taken part in. Whoever kept the
   * call until now may have a faster clock. */
  taken?(): number
  onState?(state: RtpKeeperState): void
  /** The keeper's own connection to the room's relay, which its owner closes.
   * The relay allows each connection so many subscriptions and messages, and
   * the room's has chat, files and presence to carry. */
  line?: RelayPoolClient
  /** Another of the same, when there is more to send than one allows. */
  connect?: () => RelayPoolClient
}
type Row = RtpPermission
interface Live { digest: string; plan: RtpPlan; rows: readonly Row[]; expires: number; lost: boolean; permit: RtpPermit }
interface Round { nonce: string; serial: number; epoch: number; rows: readonly Row[]; replies: Map<string, Event>; answered: () => void }

const seconds = () => Math.floor(Date.now() / 1000)
const FIRST_S = 210, RENEWED_S = 270
/** Renew with this long still to run, which leaves time to try again. */
const RENEW_S = 110
/** Leave a device out of new approvals this long before its access ends. An
 * approval may not outlast the access of anybody in it. */
const ACCESS_S = 45
const REPLY_MS = 2500, REMIND_MS = 800, SETTLE_MS = 250
/** The node's relay takes 120 frames a minute from each connection. */
const FRAMES = 100
/** A new place for one person interrupts everybody. Give it at once the first
 * time, then keep somebody waiting longer each time it did not last. */
const AGAIN_MS = [0, 15_000, 60_000, 240_000, 600_000], STEADY_MS = 60_000
const same = (a: Row, b: Row) => a.device === b.device && a.participant === b.participant && a.sid === b.sid && a.join === b.join

/** Invitations and approvals, on a connection of their own that is ready when
 * somebody has to be removed. The room's connection carries its own traffic. */
class KeeperWriter {
  #relay?: { relay: RelayPoolClient; since: number; frames: number }
  #closed = false
  constructor(private readonly connect: () => RelayPoolClient, private readonly line?: RelayPoolClient) {
    if (line) this.#relay = { relay: line, since: performance.now(), frames: 0 }
  }
  ready(frames: number): RelayPoolClient {
    if (this.#closed) throw Error('Keeper stopped')
    const now = performance.now()
    if (this.#relay && !this.#relay.relay.closed && now - this.#relay.since >= 60_000) { this.#relay.since = now; this.#relay.frames = 0 }
    if (!this.#relay || this.#relay.relay.closed || this.#relay.frames + frames > FRAMES) {
      const old = this.#relay?.relay
      // Let what it is still sending finish.
      if (old && old !== this.line) setTimeout(() => old.close(), 5000)
      this.#relay = { relay: this.connect(), since: now, frames: 0 }
    }
    this.#relay.frames += frames
    return this.#relay.relay
  }
  close(): void { this.#closed = true; if (this.#relay?.relay !== this.line) this.#relay?.relay.close() }
}

/** The keeper's side of a call that the room's node forwards, for as long as
 * the call lasts. One thing happens at a time: a round that approves a new
 * audience, or a renewal of the present one.
 *
 * Until the node is told to open the next audience, a round that fails leaves
 * the running call alone. From then on the old audience is over, so a failure
 * calls for another round at once. */
export function keepRtpCall(room: RoomSession, record: NodeRoomRecord, relay: RelayPoolClient, secret: Uint8Array, options: RtpKeeperOptions) {
  const { call, operator, authority, signal } = options
  signal.throwIfAborted()
  const pinned = readNodeRoom(structuredClone(record.event), seconds(), record.authority)
  if (!pinned || getPublicKey(authority) !== pinned.authority || getPublicKey(secret) !== room.device) throw Error('Only the room keeper can approve a call')
  const node = pinned
  room.assertNodeRtpTrial(node, relay, false)
  const lifetime = new AbortController(), writer = new KeeperWriter(options.connect ?? (() => rtpRoomTransport(node, localIdentity(secret))), options.line)
  let live: Live | undefined, round: Round | undefined, serial = 0, phase: RtpKeeperState['phase'] = 'waiting', trouble: string | undefined
  let convened = -Infinity, noticed: number | undefined, hurry = false, renewAfter = 0, failures = 0, blockedUntil = 0, stated = ''
  /** Admitted devices that asked for a new place, and when each may have it. */
  const again = new Map<string, number>(), strikes = new Map<string, { times: number; due: number }>(), repeated = new Map<string, number>()
  /** Devices that did not answer. Try each again later, less and less often. */
  const silent = new Map<string, { join: string; until: number; times: number }>()
  /** The latest invitations, so that a late answer still counts for something. */
  const recent: string[] = []
  const outside = new Map<string, RtpOutside>()

  let version = 0, notify = () => {}
  const wake = () => { version++; notify() }
  const next = (seen: number, ms: number) => new Promise<void>(resolve => {
    if (version !== seen || lifetime.signal.aborted) return resolve()
    const timer = setTimeout(done, Math.min(2 ** 30, Math.max(0, ms)))
    function done() { clearTimeout(timer); notify = () => {}; resolve() }
    notify = done
  })
  function state(): void {
    const value: RtpKeeperState = { phase, members: live?.rows.map(r => r.device) ?? [], outside: new Map(outside), ...(live && { digest: live.digest }), ...(trouble && { trouble }) }
    const key = JSON.stringify([value.phase, value.digest, value.members, [...outside], trouble])
    if (key === stated) return
    stated = key
    try { options.onState?.(value) } catch { /* An observer cannot stop the call. */ }
  }
  const usable = () => { try { room.assertNodeRtpTrial(node, relay, false); return !relay.closed } catch { return false } }

  /** Everyone who should be in the audience now, and what each may publish.
   * People already in it come first if there are too many. */
  function wanted(): Row[] {
    outside.clear()
    const now = seconds(), views = new Map(room.participants().map(v => [v.participant, v]))
    const member = (device: string) => live?.rows.some(r => r.device === device) ? 0 : 1
    const presents = (device: string) => live?.plan.members.some(m => m.device === device && m.tracks.screen) ? 0 : 1
    const rows: { row: Omit<Row, 'roles'>; roles: TrackRole[]; screen: boolean }[] = []
    for (const row of rtpPresent(room, call)) {
      const until = options.access(row.device), quiet = silent.get(row.device)
      if (quiet && quiet.join !== row.join) silent.delete(row.device)
      if (until === undefined || until - now < ACCESS_S) { outside.set(row.device, 'no-access'); continue }
      const roles = SLOT_ORDER.filter(role => options.permits(row.device, row.participant, role))
      const screen = roles.includes('screen') && !!views.get(row.participant)?.tracks.some(t => t.device === row.device && t.role === 'screen')
      const sources = roles.filter(role => role === 'mic' || role === 'camera')
      if (!sources.length && !screen) { outside.set(row.device, 'not-permitted'); continue }
      if (quiet && quiet.join === row.join && performance.now() < quiet.until) { outside.set(row.device, 'no-answer'); continue }
      rows.push({ row, roles: screen ? roles : sources, screen })
    }
    rows.sort((a, b) => member(a.row.device) - member(b.row.device))
    for (const { row } of rows.splice(32)) outside.set(row.device, 'full')
    // Two people can present. Whoever already does keeps their place.
    const presenters = new Set(rows.filter(r => r.screen).sort((a, b) => presents(a.row.device) - presents(b.row.device)).slice(0, 2))
    return rows.flatMap(r => {
      const roles = presenters.has(r) ? r.roles : r.roles.filter(role => role === 'mic' || role === 'camera')
      return roles.length ? [{ ...r.row, roles }] : []
    }).sort((a, b) => a.device < b.device ? -1 : 1)
  }
  /** What a new audience is needed for. `now` if the present one is over, or
   * holds something it no longer may. */
  function reason(rows: readonly Row[]): 'now' | 'soon' | undefined {
    if (!live) return rows.length >= 2 ? 'now' : undefined
    if (live.lost || live.plan.epoch !== room.epoch || live.expires <= seconds()) return 'now'
    let why: 'soon' | undefined, asking = 0
    for (const row of live.rows) {
      const at = rows.find(r => same(r, row)), had = live.plan.members.find(m => m.device === row.device)!.tracks
      if (!at || SLOT_ORDER.some(role => had[role] && !options.permits(row.device, row.participant, role))) return 'now'
      const due = (again.get(row.device) ?? Infinity) <= performance.now()
      if (due) asking++
      if (due || at.roles.includes('screen') && !had.screen) why = 'soon'
    }
    // Not one person's network, then, but what they share.
    if (asking * 2 > live.rows.length) return 'now'
    return why ?? (rows.length > live.rows.length ? 'soon' : undefined)
  }

  function received(event: Event): void {
    if (event.kind !== KINDS.SIGNAL_WRAP || event.content.length > 8192 || !recent.length) return
    const inner = unwrapRtpReady(event, { recipientSk: authority, roomId: node.room })
    if (!inner || inner.body.endpoint.device !== inner.from) return
    const { nonce, endpoint } = inner.body
    if (round && nonce === round.nonce) {
      // Check each one as it comes, so that a bad one is that person's alone.
      const row = round.rows.find(r => r.device === inner.from)
      if (!row || round.replies.has(inner.from) || !permitted(row, inner.body, round)) return
      round.replies.set(inner.from, structuredClone(event))
      round.answered()
    } else if (live && nonce === live.plan.nonce) {
      const had = live.plan.members.find(m => m.device === inner.from)
      if (!had || had.join !== endpoint.join || again.has(inner.from)) return
      const now = performance.now()
      if (SLOT_ORDER.every(role => had.tracks[role] === endpoint.tracks[role])) {
        // It has not had the approval, or the renewal, that it was sent.
        if (now - (repeated.get(inner.from) ?? -Infinity) < 1500) return
        repeated.set(inner.from, now)
        // Sealed afresh, because an old message would be refused.
        void send(writer.ready(1), inner.from, sealRtpDecisions(node, live.plan, live.permit, authority)[live.plan.members.indexOf(had)]!, still(live))
        return
      }
      const before = strikes.get(inner.from)
      const times = live.rows.length > 2 && before && now - before.due < STEADY_MS ? before.times + 1 : 0
      const due = now + AGAIN_MS[Math.min(times, AGAIN_MS.length - 1)]!
      strikes.set(inner.from, { times, due })
      again.set(inner.from, due)
      wake()
    } else if (recent.includes(nonce) && silent.get(inner.from)?.join === endpoint.join) {
      // Too late for its own round, but ready for the next.
      silent.delete(inner.from)
      wake()
    }
  }
  const base = (at: Pick<Round, 'epoch' | 'serial' | 'nonce'>) => ({ room: node.room, call, operator, epoch: at.epoch, serial: at.serial, nonce: at.nonce })
  /** What the whole round is checked for again before it is signed. */
  function permitted(row: Row, body: NonNullable<ReturnType<typeof unwrapRtpReady>>['body'], at: Round): boolean {
    const { endpoint } = body, tracks = Object.entries(endpoint.tracks ?? {})
    return body.nodeId === node.event.id && body.call === call && body.operator === operator && body.epoch === at.epoch && body.serial === at.serial &&
      endpoint.participant === row.participant && endpoint.sid === row.sid && endpoint.join === row.join && endpoint.profile === 'signed-rtp-v1' &&
      tracks.length > 0 && !(endpoint.tracks['screen-audio'] && !endpoint.tracks.screen) && new Set(tracks.map(([, id]) => id)).size === tracks.length &&
      tracks.every(([role, id]) => row.roles.includes(role as TrackRole) && typeof id === 'string' && /^[0-9a-f]{32}$/.test(id))
  }

  const still = (at: Live) => () => live === at && !at.lost && usable() && room.epoch === at.plan.epoch
  async function send(relay: RelayPoolClient, device: string, event: Event, current: () => boolean): Promise<boolean> {
    if (device === options.local?.device) { options.local.deliver(event); return true }
    try { await sendRtpSignal(relay, event, current); return true } catch { return false }
  }
  const missed = (row: Row, ms: number) => {
    const times = (silent.get(row.device)?.times ?? 0) + 1
    silent.set(row.device, { join: row.join, times, until: performance.now() + Math.min(60_000, ms * 2 ** (times - 1)) })
  }

  /** Approve a new audience from `rows`. */
  async function convene(rows: readonly Row[], urgent: boolean): Promise<void> {
    const at: Round = round = { nonce: bytesToHex(crypto.getRandomValues(new Uint8Array(16))), epoch: room.epoch, rows, replies: new Map(), answered: () => {},
      // Above anything a previous page or device could have used.
      serial: serial = Math.max(serial + 1, (options.taken?.() ?? 0) + 1, seconds()) }
    recent.unshift(at.nonce)
    recent.length = Math.min(recent.length, 4)
    phase = 'convening'
    state()
    // Give up as soon as somebody in it leaves or is removed.
    const valid = (who: readonly Row[] = rows) => round === at && !lifetime.signal.aborted && usable() && room.epoch === at.epoch &&
      who.every(row => { const present = rtpPresent(room, call); return present.some(p => p.device === row.device && p.join === row.join && p.sid === row.sid) })
    convened = performance.now()
    const invite = (to: readonly Row[]) => {
      const carrier = writer.ready(to.length)
      const events = sealRtpChallenges(node, base(at), rows, authority)
      for (const [i, row] of rows.entries()) if (to.includes(row)) void send(carrier, row.device, events[i]!, valid)
    }
    try {
      invite(rows)
      const until = performance.now() + REPLY_MS
      let reminded = false
      while (at.replies.size < rows.length && valid()) {
        const now = performance.now(), wait = (reminded ? until : Math.min(until, until - REPLY_MS + REMIND_MS)) - now
        if (wait > 0) {
          const off = room.onChange(() => { if (!valid()) at.answered() })
          await new Promise<void>(resolve => { const timer = setTimeout(resolve, wait); at.answered = () => { if (at.replies.size === rows.length || !valid()) { clearTimeout(timer); resolve() } } })
          off()
        } else if (!reminded) {
          // Their subscription may have started after the first one was sent.
          reminded = true
          invite(rows.filter(r => !at.replies.has(r.device)))
        } else break
      }
      if (!valid()) { hurry = urgent; return }
      const here = rows.filter(r => at.replies.has(r.device)), missing = rows.filter(r => !at.replies.has(r.device))
      for (const row of here) silent.delete(row.device)
      for (const row of missing) {
        const present = !urgent && live?.rows.some(r => same(r, row))
        missed(row, present ? 1000 : 10_000)
        // Somebody in the running call may only have missed a message. Ask once
        // more before going on without them.
        if (present && silent.get(row.device)!.times === 1) { silent.get(row.device)!.until = 0; convened = performance.now(); return }
      }
      if (!urgent && !reason(here)) return
      if (here.length < 2) { if (urgent) drop(); return }

      const plan = collectRtpRequests(node, base(at), here, here.map(r => at.replies.get(r.device)!), authority)
      const issued = seconds(), expires = Math.min(issued + FIRST_S, node.endsAt ?? Infinity, ...here.map(r => options.access(r.device) ?? 0))
      const permit = signRtpPlan(node, plan, authority, issued, expires)
      const decisions = sealRtpDecisions(node, plan, permit, authority)
      const routes = projectRtpRoutes(node, plan, permit, issued), devices = rtpRouteDevices(node, plan, permit, issued)
      const carrier = writer.ready(decisions.length)
      if (!valid(here) || here.some(r => r.roles.some(role => !options.permits(r.device, r.participant, role)))) { hurry = true; return }
      const before = live
      try { await options.node.open(routes, devices) } catch (error) {
        trouble = error instanceof KithmootNodeError ? error.code ?? error.reason : 'node'
        if (error instanceof KithmootNodeError && error.code === 'call-access-changed') {
          // Refused before anything changed. The node knows of somebody's
          // access ending that this device does not, most likely a newcomer's.
          const fresh = here.filter(r => !before?.rows.some(o => same(o, r)))
          for (const row of fresh) missed(row, 10_000)
          if (!fresh.length) pauseAfterFailure()
        } else {
          // The node ends the old audience before it starts the next, so there
          // may be neither.
          if (live) live.lost = true
          hurry = true
          pauseAfterFailure()
        }
        return
      }
      live = { digest: routes.digest, plan, rows: here, expires, lost: false, permit }
      again.clear()
      renewAfter = 0
      trouble = undefined
      // Do not wait. Somebody may have to be removed while these are sent.
      const current = still(live)
      for (const [i, event] of decisions.entries()) void send(carrier, plan.members[i]!.device, event, current)
    } finally {
      if (round === at) round = undefined
      phase = live && !live.lost ? 'open' : 'waiting'
      state()
    }
  }
  /** Try again soon, then less often. */
  function pauseAfterFailure(): void { blockedUntil = performance.now() + Math.min(10_000, 250 * 2 ** failures++) }
  /** When a round may begin. Every audience costs each person a message to
   * every other, and the relay counts them, so the arrivals of a large call
   * share one. Nobody waits when the present audience is over. */
  function startAfter(why: 'now' | 'soon', people: number, now: number): number {
    if (why === 'now') return Math.max(blockedUntil, live ? 0 : convened + 1000)
    noticed ??= now
    return Math.max(blockedUntil, noticed + SETTLE_MS, convened + people * 1000)
  }
  /** Nobody is left to hear anybody. */
  function drop(): void {
    const old = live
    live = undefined
    again.clear()
    if (old) void options.node.withdraw(old.digest).catch(() => {})
  }

  async function renew(at: Live): Promise<void> {
    const issued = seconds(), expires = Math.min(issued + RENEWED_S, node.endsAt ?? Infinity, ...at.rows.map(r => options.access(r.device) ?? 0))
    renewAfter = performance.now() + 5000
    if (expires - at.expires < 5) { renewAfter = performance.now() + 15_000; return }
    const current = still(at)
    try {
      const permit = signRtpPlan(node, at.plan, authority, issued, expires)
      const decisions = sealRtpDecisions(node, at.plan, permit, authority), carrier = writer.ready(decisions.length)
      await options.node.renew(at.digest, expires)
      if (!current()) return
      trouble = undefined
      at.expires = expires
      at.permit = permit
      for (const [i, event] of decisions.entries()) void send(carrier, at.plan.members[i]!.device, event, current)
    } catch (error) {
      // The present approval still runs. Keep trying until it does not.
      trouble = error instanceof KithmootNodeError ? error.code ?? error.reason : 'node'
      if (error instanceof KithmootNodeError && error.code === 'call-not-open') at.lost = true
    }
    state()
  }

  async function run(): Promise<void> {
    while (!lifetime.signal.aborted) {
      const seen = version, now = performance.now()
      let wait = 30_000
      if (usable()) {
        const rows = wanted()
        let why = reason(rows)
        if (hurry && why) why = 'now'
        hurry = false
        if (live && rows.length < 2) { drop(); why = undefined }
        if (!why) noticed = undefined
        if (why) {
          const from = startAfter(why, rows.length, now)
          if (from <= now) {
            noticed = undefined
            const before = live?.digest
            try { await convene(rows, why === 'now') } catch { trouble = 'round'; pauseAfterFailure() }
            if (live && !live.lost && live.digest !== before) failures = 0
            continue
          }
          wait = from - now
        } else if (live) {
          const due = (live.expires - RENEW_S - seconds()) * 1000
          if (due <= 0 && now >= renewAfter) { await renew(live); continue }
          wait = Math.max(due, renewAfter - now, 100)
        }
        for (const { until } of silent.values()) if (until > now) wait = Math.min(wait, until - now)
        for (const due of again.values()) if (due > now) wait = Math.min(wait, due - now)
        for (const r of live?.rows ?? []) wait = Math.min(wait, Math.max(100, ((options.access(r.device) ?? 0) - ACCESS_S - seconds()) * 1000))
        phase = live && !live.lost ? 'open' : why ? 'convening' : 'waiting'
        state()
      }
      await next(seen, wait)
    }
  }
  /** Stop keeping. People on the call carry on until their approval ends, so
   * that this device can come back to it. */
  function close(): void {
    if (lifetime.signal.aborted) return
    lifetime.abort()
    signal.removeEventListener('abort', close)
    off?.()
    unsubscribe?.()
    round?.answered()
    round = undefined
    wake()
    writer.close()
  }
  let off: (() => void) | undefined, unsubscribe: (() => void) | undefined
  try {
    signal.addEventListener('abort', close, { once: true })
    unsubscribe = (options.line ?? relay).subscribe([{ kinds: [KINDS.SIGNAL_WRAP], '#p': [node.authority] }], event => { try { received(event) } catch { /* One bad signal changes nothing. */ } })
    off = room.onChange(wake)
    // Connect now, not when somebody has to be removed.
    writer.ready(0)
  } catch (error) { close(); throw error }
  void run().catch(() => { trouble = 'keeper'; close(); state() })
  return {
    signal: lifetime.signal, close,
    /** End the call for everybody. */
    end(): void { drop(); close() },
    /** Access or permissions changed somewhere the room cannot show. */
    refresh(): void { renewAfter = 0; wake() },
    digest: () => live && !live.lost ? live.digest : undefined,
  }
}
