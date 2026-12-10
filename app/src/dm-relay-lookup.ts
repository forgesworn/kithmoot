import type { Event } from 'nostr-tools/pure'
import { verifyEvent } from 'nostr-tools/pure'
import { KIND_DM_RELAYS, latestDmRelayList } from '../../src/dm-relays.js'

/**
 * What one relay said when asked for an account's kind 10050 DM relay list.
 *
 * - `eose`: the relay itself said it had sent everything it holds.
 * - `closed`: the relay refused the request with `CLOSED` (auth-required,
 *   restricted and the like). It said nothing about the list either way.
 * - `timeout`: no answer in time, or the socket dropped. Unknown.
 * - `error`: the relay could not be asked at all. Unknown.
 */
export type DmRelayOutcome = {
  url: string
  state: 'eose' | 'closed' | 'timeout' | 'error'
  events: readonly Event[]
}

/** Relays that must each say "nothing here" before an account is taken to
 *  have no list. One relay saying so proves little: it may simply never have
 *  been given the event. */
export const MIN_EMPTY_ANSWERS = 2

export type DmRelayListLookup =
  /** A signed list by the account was found; the newest one counts. */
  | { status: 'found'; relays: string[]; everyoneAnswered: boolean }
  /** At least two relays said they hold none and none was unreachable. */
  | { status: 'absent' }
  /** Not enough was heard to say. Never a licence to replace a list. */
  | { status: 'unknown' }

function validList(event: Event, author: string): boolean {
  return event.kind === KIND_DM_RELAYS && event.pubkey.toLowerCase() === author.toLowerCase() && verifyEvent(event)
}

/**
 * Decides what the relays' answers add up to. A list found anywhere is
 * found, however the other relays answered. Absence needs `MIN_EMPTY_ANSWERS`
 * relays to have answered with an end of stored events and no list, and no
 * relay to have timed out or failed: a silent relay may be the one holding
 * it. A relay that closed the request counts as neither.
 */
export function classifyDmRelayLookup(outcomes: readonly DmRelayOutcome[], author: string): DmRelayListLookup {
  const valid = outcomes.flatMap(outcome => outcome.events).filter(event => validList(event, author))
  if (valid.length) {
    return { status: 'found', relays: latestDmRelayList(valid, author), everyoneAnswered: outcomes.every(outcome => outcome.state === 'eose') }
  }
  if (outcomes.some(outcome => outcome.state === 'timeout' || outcome.state === 'error')) return { status: 'unknown' }
  const empty = outcomes.filter(outcome => outcome.state === 'eose').length
  return empty >= MIN_EMPTY_ANSWERS ? { status: 'absent' } : { status: 'unknown' }
}

/** The part of a relay pool this lookup asks questions of. */
export interface DmRelayQuerier {
  query(url: string, filters: { kinds: number[]; authors: string[] }[], timeoutMs: number): Promise<{ events: Event[]; complete: boolean; closed?: true }>
}

/** Asks each relay alone for the account's list, all at once, and classifies
 *  the answers. Asks only the relays it is given; adds none. */
export async function lookUpOwnDmRelayList(pool: DmRelayQuerier, author: string, urls: readonly string[], timeoutMs: number): Promise<DmRelayListLookup> {
  const outcomes = await Promise.all(urls.map(async (url): Promise<DmRelayOutcome> => {
    try {
      const answer = await pool.query(url, [{ kinds: [KIND_DM_RELAYS], authors: [author] }], timeoutMs)
      return { url, state: answer.complete ? 'eose' : answer.closed ? 'closed' : 'timeout', events: answer.events }
    } catch {
      return { url, state: 'error', events: [] }
    }
  }))
  return classifyDmRelayLookup(outcomes, author)
}
