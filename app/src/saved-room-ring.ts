/**
 * Ringing for calls in saved rooms that are not on screen, while the app is
 * open: the web and desktop counterpart of the Android background listener
 * (`BackgroundCallListenerService.onBell`, `BackgroundRoomWatch.outcomeFor`).
 *
 * The list already watches every saved room it can read (`RoomWatch`, one
 * REQ per room on that room's own relays). A watch that is allowed to ring
 * adds the room's call-bell tags (kind 1464, see "Call bell" in
 * `docs/protocol.md`) to that same REQ, decodes what comes back, and hands
 * each bell here.
 *
 * A room on a KithMoot node is asked on its own node and nowhere else
 * (`node-room-bells.ts`): one connection per node, for its most recently
 * opened room that may ring, signed in with this device's key for that
 * room, from one tab of the browser. Its bell tags never go to a public
 * relay: on the public route a node room is always skipped ('node-room').
 *
 * This file decides, and is pure apart from the effects it is given:
 *
 * - `savedRoomRingSkip`: whether a room may have its bell tags sent at all,
 *   and on which route.
 * - `bellOutcome`: what one verified bell means for this person.
 * - `SavedRoomRing`: one ring per call, stopped by its `end`, by an answer
 *   on another of this person's devices, by the minute running out, or by
 *   the room being opened, where the open room's own ring takes over.
 */
import { callBellDay, CALL_BELL_FUTURE_SKEW_SECONDS, CALL_BELL_TTL_SECONDS, type CallBell } from '../../src/call-bell.js'
import { ringBannerSeconds } from './incoming-call.js'
import { parseNodeRoomLink } from '@forgesworn/fold-kit/node-room'
import { holdsNodeRoom } from './node-rooms.js'
import type { DeviceStore } from './device-store.js'

/** Why a saved room does not listen for bells. */
export type SavedRoomRingSkip =
  /** Private invitations mode: nothing goes to public relays at all. */
  | 'network-off'
  /** On screen, or carrying this device's docked call: the open room rings. */
  | 'open'
  /** Not in this account's room list, so an alert would have nowhere to open. */
  | 'not-saved'
  /** Closed by its authority, retired at its door, or past its end. */
  | 'ended'
  /** A key rotation waits for this person's approval, or its record is unreadable. */
  | 'awaiting-approval'
  /** A rekey removed this person, or the next one could not be opened here. */
  | 'removed'
  /** A room on a KithMoot node, on the public route: it is asked on its own
   *  node only, never on public relays. */
  | 'node-room'
  /** A room reached only over Tor, which a browser cannot dial. */
  | 'anonymous'
  /** On the node route: not a room on a KithMoot node. */
  | 'not-node-room'
  /** On the node route: this device holds no live grant for the room on its
   *  node, as far as it knows. Nothing is asked of the node to find out. */
  | 'no-access'
  /** On the node route: the ring is not allowed (notifications off, the room
   *  muted or set to Nothing), so no connection is opened for it. */
  | 'muted'

export interface SavedRoomRingFacts {
  /** `accountNetwork.nostr`. */
  networkOn: boolean
  open: boolean
  saved: boolean
  ended: boolean
  awaitingApproval: boolean
  removed: boolean
  nodeRoom: boolean
  /** The relays the room's link names; for the node route, the node's relay. */
  relays: readonly string[]
  /** Where the bells would be asked: the room's relays (the default), or its
   *  KithMoot node. */
  route?: 'public' | 'node'
  /** Node route: this device holds a usable node record and a live grant. */
  nodeAccess?: boolean
  /** Node route: the ring is allowed now. A public room's REQ goes out for
   *  the list anyway, so only the node route asks. */
  ringAllowed?: boolean
}

function onion(url: string): boolean {
  try { return new URL(url).hostname.toLowerCase().endsWith('.onion') } catch { return false }
}

/**
 * Whether a saved room may listen for call bells, and if not, why. The
 * conditions are the ones the list's own watch uses (`watchKnownRoom`) plus
 * what the Android listener skips. Undefined means it may.
 *
 * Two routes. On the public route (the room's own relays) a node room never
 * listens. On the node route only a node room listens, and only while this
 * device holds a grant for it and the ring is allowed: Android likewise
 * watches only rooms set to ring, and stays off in Private invitations mode.
 */
export function savedRoomRingSkip(facts: SavedRoomRingFacts): SavedRoomRingSkip | undefined {
  if (!facts.networkOn) return 'network-off'
  if (facts.open) return 'open'
  if (!facts.saved) return 'not-saved'
  if (facts.ended) return 'ended'
  if (facts.awaitingApproval) return 'awaiting-approval'
  if (facts.removed) return 'removed'
  if (facts.route === 'node') {
    if (!facts.nodeRoom) return 'not-node-room'
    if (facts.relays.some(onion)) return 'anonymous'
    if (!facts.ringAllowed) return 'muted'
    if (!facts.nodeAccess) return 'no-access'
    return undefined
  }
  if (facts.nodeRoom) return 'node-room'
  if (facts.relays.some(onion)) return 'anonymous'
  return undefined
}

/** Whether a saved room is on a KithMoot node, so its bells are never asked
 *  for on public relays: its link is a node link, or this device holds a
 *  node record for it under any identity (a room moved to a node keeps its
 *  old link). */
export function isNodeRoomForBells(room: { roomId: string; link: string; openedAt: number }, store: Pick<DeviceStore, 'keys'>): boolean {
  try {
    if (parseNodeRoomLink(room.link, Math.floor(room.openedAt))) return true
  } catch { /* Not a node link. */ }
  return holdsNodeRoom(store, room.roomId)
}

/** Whether any of the rekeys this device holds removed this person. */
export function removedForBells(self: string, ...lists: (readonly string[] | undefined)[]): boolean {
  const me = self.toLowerCase()
  if (!me) return false
  return lists.some(list => list?.some(p => p.toLowerCase() === me) ?? false)
}

/** What one decoded, verified bell does for this person. */
/** Who rang: the participant, and the name the roster gave them. */
export interface BellCaller { participant: string; name?: string }

export type BellOutcome =
  | { type: 'ring'; callId: string; caller?: BellCaller; since: number }
  /** The call ended: stop the ring for this call, and only this call. */
  | { type: 'end'; callId: string }
  /** Another of this person's devices picked the call up. */
  | { type: 'answered-elsewhere'; callId: string }
  | { type: 'ignore'; reason: 'own-device' | 'own-person' | 'other-answer' }

/**
 * Android's `outcomeFor`. A person's devices act as one: never for this
 * device's own bell (by device key, so it holds when nothing names a
 * participant); a `start` from another of this person's devices does not
 * ring, since they are on the call; a `start` from anybody else rings; an
 * `end` stops it; an `answer` from another of this person's devices stops
 * it, and anybody else's answer changes nothing. `owner` is the bell's
 * own credential's participant, else the roster's owner of `bell.device`,
 * else undefined.
 */
export function bellOutcome(bell: CallBell, self: { device?: string; participant: string }, owner: BellCaller | undefined): BellOutcome {
  if (self.device && bell.device.toLowerCase() === self.device.toLowerCase()) return { type: 'ignore', reason: 'own-device' }
  const ownPerson = owner !== undefined && self.participant !== '' && owner.participant.toLowerCase() === self.participant.toLowerCase()
  switch (bell.state) {
    case 'start':
      return ownPerson ? { type: 'ignore', reason: 'own-person' }
        : { type: 'ring', callId: bell.call.id, since: bell.call.since, ...(owner ? { caller: owner } : {}) }
    case 'end':
      return { type: 'end', callId: bell.call.id }
    case 'decline':
      return { type: 'ignore', reason: 'other-answer' }
    case 'answer':
      return ownPerson ? { type: 'answered-elsewhere', callId: bell.call.id } : { type: 'ignore', reason: 'other-answer' }
  }
}

/** The days `callBellListenTags` covers at `now`. */
function listenDays(now: number): string {
  return [...new Set([now - CALL_BELL_TTL_SECONDS, now, now + CALL_BELL_FUTURE_SKEW_SECONDS].map(callBellDay))].join(',')
}

/**
 * The next unix second at which `callBellListenTags` answers differently:
 * a minute before UTC midnight, when tomorrow's tag joins, and two minutes
 * after, when yesterday's leaves. A watch re-opens its REQ then.
 */
export function nextBellTagChange(now: number): number {
  const midnight = Math.floor(now / 86_400) * 86_400
  const at = [midnight - CALL_BELL_FUTURE_SKEW_SECONDS, midnight + CALL_BELL_TTL_SECONDS,
    midnight + 86_400 - CALL_BELL_FUTURE_SKEW_SECONDS, midnight + 86_400 + CALL_BELL_TTL_SECONDS].filter(t => t > now)
  return Math.min(...at)
}

/** Whether `callBellListenTags` answers differently at `a` and `b`. */
export function bellTagsDiffer(a: number, b: number): boolean {
  return listenDays(a) !== listenDays(b)
}

/** What the ring is allowed to do to the world. */
export interface SavedRoomRingEffects {
  /** Unix seconds. */
  now(): number
  /** The person's notification settings and the room's own: false for a
   *  muted room, one set to Nothing, or notifications off. */
  allowed(roomId: string): boolean
  /** Start the ring sound for this room. */
  startSound(roomId: string): void
  stopSound(roomId: string): void
  /** Show the system alert for the call. */
  alert(roomId: string, callId: string, caller: BellCaller | undefined): void
  closeAlert(roomId: string, callId: string): void
  /** Optional record of the calls already dealt with, so a page reload
   *  within the minute does not ring again for them. */
  storage?: Pick<Storage, 'getItem' | 'setItem'>
  setTimer?(run: () => void, ms: number): unknown
  clearTimer?(timer: unknown): void
}

/** How a ring that was going stopped. Said so a log can tell them apart. */
export type SavedRoomRingStop = 'ended' | 'answered-elsewhere' | 'timed-out' | 'opened' | 'unwatched'

const HANDLED_KEY = 'kithmoot.saved-room-ring.handled.v1'

/**
 * One ring per call in the saved rooms that are not open. A call is rung at
 * most once, whatever order the relays replay its bells in: once it has
 * rung, ended, been answered elsewhere, or been seen by the open room, a
 * later `start` for it is ignored. Only a `start` opens the minute it rings
 * for, counted from its `since`.
 */
export class SavedRoomRing {
  readonly #effects: SavedRoomRingEffects
  /** Per room, the call ringing now and when its minute is up. */
  readonly #ringing = new Map<string, { callId: string; timer: unknown }>()
  /** `roomId:callId` → the unix second after which it no longer matters. */
  readonly #handled = new Map<string, number>()

  constructor(effects: SavedRoomRingEffects) {
    this.#effects = effects
    try {
      const raw = JSON.parse(effects.storage?.getItem(HANDLED_KEY) ?? '{}') as Record<string, unknown>
      for (const [key, until] of Object.entries(raw ?? {})) if (typeof until === 'number') this.#handled.set(key, until)
    } catch { /* A record that cannot be read rings again at worst. */ }
  }

  /** Any saved room has a call ringing now. */
  anyRinging(): boolean {
    return this.#ringing.size > 0
  }

  /** The call ringing for `roomId`, if any. */
  ringing(roomId: string): string | undefined {
    return this.#ringing.get(roomId)?.callId
  }

  /** A bell's outcome for a saved room that is not open. Returns what
   *  happened, for a log: 'rang', a stop reason, or undefined for nothing. */
  bell(roomId: string, outcome: BellOutcome): 'rang' | SavedRoomRingStop | undefined {
    const now = this.#effects.now()
    switch (outcome.type) {
      case 'ignore':
        return undefined
      case 'end':
      case 'answered-elsewhere': {
        this.handled(roomId, outcome.callId, now + 2 * CALL_BELL_TTL_SECONDS)
        const reason = outcome.type === 'end' ? 'ended' : 'answered-elsewhere'
        return this.#ringing.get(roomId)?.callId === outcome.callId ? this.#stop(roomId, reason) : undefined
      }
      case 'ring': {
        const key = `${roomId}:${outcome.callId}`
        if (this.#isHandled(key, now) || this.#ringing.get(roomId)?.callId === outcome.callId) return undefined
        const seconds = ringBannerSeconds(outcome.since, now)
        // Rung once whatever happens next: too old, muted, or ringing now.
        this.handled(roomId, outcome.callId, Math.max(outcome.since, now) + 2 * CALL_BELL_TTL_SECONDS)
        if (seconds <= 0 || !this.#effects.allowed(roomId)) return undefined
        if (this.#ringing.has(roomId)) this.#stop(roomId, 'ended')
        const setTimer = this.#effects.setTimer ?? ((run: () => void, ms: number) => setTimeout(run, ms))
        const timer = setTimer(() => {
          if (this.#ringing.get(roomId)?.callId === outcome.callId) this.#stop(roomId, 'timed-out')
        }, seconds * 1000)
        this.#ringing.set(roomId, { callId: outcome.callId, timer })
        this.#effects.startSound(roomId)
        this.#effects.alert(roomId, outcome.callId, outcome.caller)
        return 'rang'
      }
    }
  }

  /** The room was opened, or is no longer watched: its ring stops here, and
   *  the open room's own ring and Answer take over. */
  stopRoom(roomId: string, reason: 'opened' | 'unwatched' = 'opened'): SavedRoomRingStop | undefined {
    return this.#ringing.has(roomId) ? this.#stop(roomId, reason) : undefined
  }

  /** A call this device has already dealt with elsewhere - the open room
   *  saw it - so it never rings from here. */
  handled(roomId: string, callId: string, until = this.#effects.now() + 2 * CALL_BELL_TTL_SECONDS): void {
    const key = `${roomId}:${callId}`
    // Already on record: the open room says so on every redraw, and this is
    // not worth a storage write each time.
    if (this.#isHandled(key, this.#effects.now()) || (this.#handled.get(key) ?? 0) >= until) return
    this.#handled.set(key, until)
    this.#save()
  }

  #isHandled(key: string, now: number): boolean {
    const until = this.#handled.get(key)
    return until !== undefined && until >= now
  }

  #stop(roomId: string, reason: SavedRoomRingStop): SavedRoomRingStop {
    const ringing = this.#ringing.get(roomId)
    if (!ringing) return reason
    this.#ringing.delete(roomId)
    ;(this.#effects.clearTimer ?? ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>)))(ringing.timer)
    this.#effects.stopSound(roomId)
    this.#effects.closeAlert(roomId, ringing.callId)
    return reason
  }

  #save(): void {
    const storage = this.#effects.storage
    if (!storage) return
    const now = this.#effects.now()
    for (const [key, until] of this.#handled) if (until < now) this.#handled.delete(key)
    try { storage.setItem(HANDLED_KEY, JSON.stringify(Object.fromEntries(this.#handled))) } catch { /* Memory still holds it. */ }
  }
}
