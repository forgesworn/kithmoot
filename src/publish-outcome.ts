/**
 * What a failed publish says about where the event is now.
 *
 * A publish that throws has not always failed. A relay can keep an event and
 * have its answer lost, and the caller sees the same timeout it would see
 * from a relay that was never there. Most callers can send again and let
 * relays drop the duplicate. One that would sign something different instead
 * has to know whether the first event may be out: two rekeys for one epoch
 * split a room between them (see `RoomSession.rekey`).
 *
 * So a transport marks the failures it is sure of, and only those: nothing
 * was written, or every relay it was written to said it would not have it.
 * An unmarked error, whoever threw it, means a relay may hold the event.
 */
import { relayReason } from './relay-dial-gate.js'

/** A registered symbol, so an error marked by one copy of this module is
 *  recognised by another, and out of sight of anything that prints or
 *  compares errors. */
const NOTHING_KEPT = Symbol.for('kithmoot.publish.nothing-kept')

/** Mark `error` as one after which no relay holds the event. Its name and
 *  message, which people are shown, are left as they are. */
export function markNothingKept<E extends Error>(error: E): E {
  Object.defineProperty(error, NOTHING_KEPT, { value: true })
  return error
}

/** Whether `error` is certain that no relay holds the event. */
export function nothingKept(error: unknown): boolean {
  return error instanceof Error && (error as { [NOTHING_KEPT]?: unknown })[NOTHING_KEPT] === true
}

/** The NIP-01 prefixes that mean a relay looked at an event and turned it
 *  away. `error` is not one, because a relay that failed part way through may
 *  have stored it, nor is `duplicate`, because that relay has it already. */
const REFUSALS = new Set(['auth-required', 'blocked', 'invalid', 'pow', 'rate-limited', 'restricted'])

/** Whether an `OK false` with this reason leaves the event unkept. A reason
 *  without one of the prefixes above could mean anything, so it does not. */
export function refusesOutright(reason: string): boolean {
  const prefix = relayReason(reason)
  return prefix !== undefined && REFUSALS.has(prefix)
}
