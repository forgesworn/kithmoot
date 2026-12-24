import type { NodeRoomRecord } from '@forgesworn/fold-kit/node-room'
import { getPublicKey, type Event } from 'nostr-tools/pure'
import { KINDS } from '../../src/kinds.js'
import type { RelayPoolClient } from '../../src/relay-pool.js'
import { unwrapRtpKeeping, wrapRtpKeeping } from '../../src/signal.js'
import { sendRtpSignal } from './forwarded-rtp-member.js'

export interface RtpTurnOptions {
  call: string
  device: string
  /** The room's key, which each of the owner's devices holds. */
  authority: Uint8Array
  signal: AbortSignal
  /** How long to listen before keeping a call that nobody seems to keep. Give
   * each of the owner's devices a different time, so that one goes first. */
  patience(): number
  /** Is this device of the owner's still in the room, as far as the room shows? */
  present?(device: string): boolean
  /** Keep the call until the signal aborts. */
  keep(signal: AbortSignal): void
  onChange?(keeping: boolean): void
}
type Claim = { device: string; since: number }

const REPEAT_MS = 8000, SILENT_MS = 25_000
/** The room can hear of a device a little after its first message. */
const UNSEEN_MS = 3000
/** Whoever has kept the call longest goes on keeping it. */
const before = (a: Claim, b: Claim) => a.since < b.since || a.since === b.since && a.device < b.device

/** Several of the owner's devices can have the room open, and any of them can
 * keep its call. Two at once would end each other's audiences, so they agree
 * on one between themselves. It says so now and then. If it stops, or falls
 * silent, another takes the call over with a new audience. */
export function takeTurnsKeeping(node: NodeRoomRecord, relay: RelayPoolClient, options: RtpTurnOptions) {
  const { authority, call, device, signal } = options, lifetime = new AbortController()
  if (getPublicKey(authority) !== node.authority) throw Error('Only the room keeper can approve a call')
  const others = new Map<string, Claim & { heard: number }>()
  let turn: { claim: Claim; control: AbortController; said: number } | undefined, free: number | undefined

  function say(claim: Claim, done: boolean): void {
    let event: Event
    try {
      event = wrapRtpKeeping({ roomId: node.room, nodeId: node.event.id, call, ...claim, done }, { senderSk: authority, recipientPubkey: node.authority, expiresAt: node.endsAt })
    } catch { return }
    void sendRtpSignal(relay, event, () => done || turn?.claim === claim).catch(() => { /* It is said again. */ })
  }
  function stop(done: boolean): void {
    const old = turn
    if (!old) return
    turn = undefined
    old.control.abort()
    if (done) say(old.claim, true)
    options.onChange?.(false)
  }
  function look(): void {
    if (lifetime.signal.aborted) return
    const now = performance.now()
    for (const [id, other] of others) if (now - other.heard > (options.present?.(id) === false ? UNSEEN_MS : SILENT_MS)) others.delete(id)
    if (turn) {
      if ([...others.values()].some(other => before(other, turn!.claim))) stop(false)
      else if (now - turn.said >= REPEAT_MS) { turn.said = now; say(turn.claim, false) }
      return
    }
    if (others.size) { free = undefined; return }
    free ??= now
    if (now - free < options.patience()) return
    const own = turn = { claim: { device, since: Date.now() }, control: new AbortController(), said: now }
    free = undefined
    say(own.claim, false)
    options.onChange?.(true)
    try { options.keep(own.control.signal) } catch { if (turn === own) stop(true) }
  }
  function heard(event: Event): void {
    if (event.kind !== KINDS.SIGNAL_WRAP || lifetime.signal.aborted) return
    const said = unwrapRtpKeeping(event, { recipientSk: authority, roomId: node.room })?.body
    if (!said || said.nodeId !== node.event.id || said.call !== call || said.device === device) return
    if (said.done) others.delete(said.device)
    else {
      others.set(said.device, { device: said.device, since: said.since, heard: performance.now() })
      // It began before it could hear this one.
      if (turn && before(turn.claim, said)) { turn.said = performance.now(); say(turn.claim, false) }
    }
    look()
  }
  function close(): void {
    if (lifetime.signal.aborted) return
    stop(true)
    lifetime.abort()
    signal.removeEventListener('abort', close)
    clearInterval(timer)
    unsubscribe()
  }
  const unsubscribe = relay.subscribe([{ kinds: [KINDS.SIGNAL_WRAP], '#p': [node.authority] }], event => { try { heard(event) } catch { /* One bad signal changes nothing. */ } })
  const timer = setInterval(look, 250)
  if (signal.aborted) close(); else signal.addEventListener('abort', close, { once: true })
  return { close, keeping: () => turn !== undefined, /** Another of the owner's devices keeps it. */ kept: () => others.size > 0 }
}
