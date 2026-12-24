import { getPublicKey, type Event } from 'nostr-tools/pure'
import { readNodeRoom, type NodeRoomRecord } from '@forgesworn/fold-kit/node-room'
import { KINDS } from '../../src/kinds.js'
import { SLOT_ORDER } from '../../src/peer-slots.js'
import type { RelayPoolClient } from '../../src/relay-pool.js'
import type { RoomSession } from '../../src/session.js'
import { unwrapForwardedSignal, unwrapRtpReady } from '../../src/signal.js'
import type { RtpEndpoint } from '../../src/realtime/rtp-admission.js'
import { readRtpDecision } from '../../src/realtime/rtp-decision.js'
import { readRtpChallenge, requestRtpSlots } from '../../src/realtime/rtp-readiness.js'
import { newPublication } from '../../src/realtime/wire.js'
import type { TrackRole } from '../../src/types.js'
import { SignedRtpCall } from './forwarded-rtp-call.js'
import type { OpenRtpKeys } from './forwarded-rtp-keys.js'
import { publishRoomSignal, publishRtpBatch } from './forwarded-rtp-node.js'
import { showsRtpMembers } from './forwarded-rtp-room.js'

export type RtpAudience = ReturnType<SignedRtpCall['open']>
type Decision = NonNullable<ReturnType<typeof readRtpDecision>>
interface Round { serial: number; nonce: string; epoch: number }
interface Asked extends Round { tracks: RtpEndpoint['tracks']; until: number }

export interface RtpMemberOptions {
  /** The forwarder's answer key, from the node's own signed statement. */
  operator: string
  signal: AbortSignal
  /** What this person would publish now. The keeper may allow less. A place
   * for a source turns nothing on. Nothing yet means not ready for a call. */
  wants(): readonly TrackRole[]
  /** The keeper approved a new audience. The previous one has already ended,
   * with its media torn down in the listener on its signal. */
  onAudience(audience: RtpAudience): void
  openKeys?: OpenRtpKeys
}
const seconds = () => Math.floor(Date.now() / 1000)
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const GRANTS_PER_PERSON = 4, EARLY_PEOPLE = 31
/** When to say again that something has not arrived. The relay keeps none of
 * these messages, so one sent while a device reconnects is lost. */
const CHASE_MS = [2000, 5000, 12_000], UNHEARD_MS = 17_000
/** The keeper renews well before this much is left. */
const UNRENEWED_MS = 80_000
const taken = new WeakSet<RoomSession>(), joined = new WeakMap<RoomSession, string>()

/** Send the same signal again if the relay did not confirm it. The reader
 * keeps one copy. */
export async function sendRtpSignal(relay: RelayPoolClient, event: Event, current: () => boolean): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try { return await publishRoomSignal(relay, event, current) } catch (error) {
      if (attempt === 3 || !current()) throw error
      await pause(attempt * 400)
      if (!current()) throw error
    }
  }
}

/** This device's place in a call that the room's node forwards, for one join.
 *
 * The keeper invites, this device asks for what it wants to publish, and the
 * keeper approves an audience. A later approval replaces the audience at once.
 * A lost message or a relay that comes and goes leaves the present audience
 * alone: the node, the room's roster and the approval's deadline each end it
 * by themselves. */
export function takePartInRtpCall(room: RoomSession, record: NodeRoomRecord, relay: RelayPoolClient, secret: Uint8Array, options: RtpMemberOptions) {
  const { operator, signal } = options
  signal.throwIfAborted()
  const node = readNodeRoom(structuredClone(record.event), seconds(), record.authority), call = room.call?.id, join = room.callJoin
  if (!node || !call || !join || relay.closed || !/^[0-9a-f]{64}$/.test(operator) || getPublicKey(secret) !== room.device) throw Error('Inactive node join')
  room.assertNodeRtpTrial(node, relay)
  // Serials and keys belong to one join. Leaving gives the next one a new join.
  if (taken.has(room) || joined.get(room) === join) throw Error('Already taking part')
  const admission = new SignedRtpCall(room, node, undefined, options.openKeys)
  taken.add(room)
  joined.set(room, join)

  const lifetime = new AbortController()
  let epoch = room.epoch, serial = 0, asked: Asked | undefined, last: Round | undefined
  /** An invitation that came before this device was ready to answer. */
  let offered: Round & { roles: readonly TrackRole[] } | undefined
  let current: RtpAudience | undefined, waiting: Decision | undefined, ahead: Event | undefined
  const early = new Map<string, Event[]>()
  /** For the call's diagnostics: media keys that came before the room showed
   * their sender, and those that had to be asked for. */
  const keys = { ahead: 0, asked: 0 }
  let chasing: ReturnType<typeof setInterval> | undefined
  const repeated = new Map<string, number>()
  let unsubscribe: (() => void) | undefined, off: (() => void) | undefined
  function close(): void {
    if (lifetime.signal.aborted) return
    lifetime.abort()
    clearInterval(chasing)
    admission.close()
    asked = waiting = ahead = offered = undefined
    early.clear()
    taken.delete(room)
    signal.removeEventListener('abort', close)
    off?.()
    unsubscribe?.()
  }
  function live(): boolean {
    if (lifetime.signal.aborted) return false
    // Removed: the node has already cut this device off. Stop capture as well.
    if (signal.aborted || relay.closed || room.closed || room.removed.has(room.participant) || room.call?.id !== call || room.callJoin !== join) { close(); return false }
    if (room.epoch !== epoch) {
      // Somebody was removed or the room's key moved on. Nothing asked for or
      // approved before that applies now.
      epoch = room.epoch
      asked = waiting = last = offered = undefined
      early.clear()
      current?.close()
      const held = ahead
      ahead = undefined
      if (held) queueMicrotask(() => { if (live()) receive(held) })
    }
    // Between keys, or while this device's pass is being renewed, say nothing.
    try { room.assertNodeRtpTrial(node!, relay); return true } catch { return false }
  }
  const me = () => ({ call: call!, operator, device: room.device, participant: room.participant, sid: room.sid, join: join! })

  function ask({ serial, nonce, epoch }: Round, roles: readonly TrackRole[]): boolean {
    const tracks: Partial<Record<TrackRole, string>> = {}
    for (const role of options.wants()) if (roles.includes(role) && (role !== 'screen-audio' || roles.includes('screen'))) tracks[role] = newPublication(room.device).id
    if (tracks['screen-audio'] && !tracks.screen) delete tracks['screen-audio']
    if (!Object.keys(tracks).length) return false
    offered = undefined
    const request = asked = { serial, nonce, epoch, tracks, until: performance.now() + 20_000 }
    const pending = () => live() && asked === request
    state(request, pending)
    for (const ms of CHASE_MS.slice(0, 2)) setTimeout(() => { if (pending()) state(request, pending) }, ms)
    return true
  }
  /** Tell the keeper, or one other member, what this device is to publish.
   * They may have it even if the relay's receipt was lost. */
  function state({ serial, nonce, epoch, tracks }: Pick<Asked, 'serial' | 'nonce' | 'epoch' | 'tracks'>, allowed: () => boolean, to?: string): void {
    const { device, participant, sid } = me()
    const event = requestRtpSlots(node!, { room: room.roomId, call: call!, operator, serial, nonce, epoch },
      { device, participant, sid, join: join!, profile: 'signed-rtp-v1', tracks }, secret, to)
    void sendRtpSignal(relay, event, allowed).catch(() => {})
  }
  /** Ask each person whose media key has not come for it, and the keeper for
   * a renewal that should be here by now. */
  function chase(audience: RtpAudience): void {
    const from = performance.now(), allowed = () => live() && current === audience && !audience.signal.aborted
    const round = last!, tracks = audience.members.find(m => m.device === room.device)!.tracks
    let step = 0, renewal = 0, gaveUp = false
    clearInterval(chasing)
    chasing = setInterval(() => {
      if (!allowed()) return
      const now = performance.now()
      if (step < CHASE_MS.length && now - from >= CHASE_MS[step]) {
        step++
        const heard = new Set(audience.heard())
        for (const { device } of audience.members) if (!heard.has(device)) { keys.asked++; state({ ...round, tracks }, allowed, device) }
      }
      // Nothing else will bring it. Start again with everybody's new keys.
      if (!gaveUp && now - from >= UNHEARD_MS) { gaveUp = true; if (!audience.grantsReady()) ask(round, SLOT_ORDER) }
      if (audience.remaining() < UNRENEWED_MS && now - renewal >= 20_000) { renewal = now; state({ ...round, tracks }, allowed) }
    }, 500)
    audience.signal.addEventListener('abort', () => { if (current === audience) clearInterval(chasing) }, { once: true })
  }
  /** Somebody in this audience has not had this device's key. */
  function repeat(event: Event): boolean {
    if (!current || current.signal.aborted || !last) return false
    const inner = unwrapRtpReady(event, { recipientSk: secret, roomId: room.roomId })
    if (!inner) return false
    const { nonce, serial, endpoint } = inner.body, member = current.members.find(m => m.device === inner.from), now = performance.now()
    if (!member || nonce !== last.nonce || serial !== last.serial || endpoint.device !== inner.from || endpoint.join !== member.join ||
        SLOT_ORDER.some(role => member.tracks[role] !== endpoint.tracks[role]) || now - (repeated.get(inner.from) ?? -Infinity) < 1500) return true
    repeated.set(inner.from, now)
    const audience = current
    void sendRtpSignal(relay, audience.publishAgain(inner.from, secret), () => live() && current === audience && !audience.signal.aborted).catch(() => {})
    return true
  }
  function invited(event: Event): boolean {
    const read = (at: number) => readRtpChallenge(node!, event, secret, { ...me(), epoch: at }, Math.max(serial, asked?.serial ?? 0))
    const next = read(epoch)
    if (!next) {
      // The keeper moves to a new key before anybody else has seen it.
      if (!read(epoch + 1)) return false
      ahead = structuredClone(event)
      return true
    }
    if (Math.abs(seconds() - next.createdAt) <= 20 && !ask(next, next.roles)) offered = { serial: next.serial, nonce: next.nonce, epoch, roles: next.roles }
    return true
  }
  function decided(event: Event): boolean {
    const decision = readRtpDecision(node!, event, secret)
    if (!decision) return false
    const { plan, permit, digest } = decision
    const mine = plan.members.find(m => m.device === room.device)
    if (!mine || plan.call !== call || plan.epoch !== epoch || mine.join !== join || mine.sid !== room.sid) return true
    if (current && !current.signal.aborted && current.digest === digest) { current.renew(permit); return true }
    if (plan.serial <= serial) return true
    // The node has already ended the previous audience.
    serial = plan.serial
    last = { serial: plan.serial, nonce: plan.nonce, epoch: plan.epoch }
    current?.close()
    waiting = undefined
    const wanted = asked
    if (wanted && wanted.serial > plan.serial) return true
    asked = undefined
    // It cannot authorise anything this device did not ask to publish.
    if (!wanted || wanted.serial !== plan.serial || wanted.nonce !== plan.nonce || performance.now() >= wanted.until ||
        SLOT_ORDER.some(role => wanted.tracks[role] !== mine.tracks[role])) { early.clear(); return true }
    waiting = decision
    open()
    return true
  }
  /** Wait until this device has also heard that everybody in the audience is
   * here. The keeper can hear it first. */
  function open(): void {
    const decision = waiting
    if (!decision || !live() || waiting !== decision || !showsRtpMembers(room, call!, decision.plan.members)) return
    waiting = undefined
    let audience: RtpAudience
    try {
      audience = current = admission.open(decision.plan, decision.permit, { operator, policy: 'relay', signal: lifetime.signal })
      for (const list of early.values()) for (const event of list) audience.receive(event, secret)
      early.clear()
      const allowed = () => live() && current === audience && !audience.signal.aborted
      const grants = audience.publish(secret)
      repeated.clear()
      // One person who cannot be reached must not keep the rest waiting.
      void publishRtpBatch(grants, event => sendRtpSignal(relay, event, allowed).catch(() => {})).catch(() => {})
      chase(audience)
    } catch { current?.close(); return }
    options.onAudience(audience)
  }
  function receive(event: Event): void {
    if (event.kind !== KINDS.SIGNAL_WRAP || !live()) return
    if (current && !current.signal.aborted && current.receive(event, secret)) return
    if (decided(event) || invited(event) || repeat(event) || !(asked || waiting)) return
    // A media key for the audience that is being approved, ahead of its
    // approval and perhaps of the room showing who sent it. Only the approval
    // says whose is of any use.
    const opened = unwrapForwardedSignal(event, { recipientSk: secret, roomId: room.roomId })
    if (!opened || opened.from === room.device) return
    const list = early.get(opened.from) ?? []
    if (list.some(e => e.id === event.id)) return
    const shown = new Set(room.participants().flatMap(v => !v.agent && v.call?.id === call ? v.call!.devices : []))
    if (!early.has(opened.from) && early.size >= EARLY_PEOPLE) {
      // Anybody in the room can send one. People on the call come first.
      const stranger = [...early.keys()].find(device => !shown.has(device))
      if (!stranger || !shown.has(opened.from)) return
      early.delete(stranger)
    }
    if (!shown.has(opened.from)) keys.ahead++
    early.set(opened.from, [...list, structuredClone(event)].slice(-GRANTS_PER_PERSON))
  }

  try {
    signal.addEventListener('abort', close, { once: true })
    off = room.onChange(() => { if (live()) open() })
    unsubscribe = relay.subscribe([{ kinds: [KINDS.SIGNAL_WRAP], '#p': [room.device] }], event => { try { receive(event) } catch { /* One bad signal changes nothing. */ } })
    if (!live()) throw Error('Inactive node join')
  } catch (error) { close(); throw error }
  return {
    signal: lifetime.signal, close,
    /** From a keeper on this same device, instead of through the relay. */
    deliver(event: Event): void { receive(structuredClone(event)) },
    audience: () => current && !current.signal.aborted ? current : undefined,
    /** This device is ready now, or its connection cannot be used any more.
     * Ask the keeper for a new place, by asking for new publications in the
     * round it last heard of. False if there is nothing to refer to: wait to
     * be invited. */
    again(): boolean {
      if (!live()) return false
      // An answer is still due.
      if (waiting || asked && performance.now() < asked.until - 10_000) return true
      if (offered) return ask(offered, offered.roles)
      const round = asked ?? last
      return !!round && ask(round, SLOT_ORDER)
    },
    status: () => ({ serial, asked: asked?.serial, waiting: waiting?.plan.serial, buffered: [...early.values()].reduce((n, l) => n + l.length, 0), keys: { ...keys } }),
  }
}
