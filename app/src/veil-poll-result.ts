import { base64urlnopad } from '@scure/base'
import type { AdvisoryVote } from 'nostr-veil/profiles'
import { pollObject, VEIL_POLL_MAX_QUESTION, VEIL_POLL_MAX_VOTERS, type VeilPollView } from '../../src/veil-room-poll.js'

/** A portable result contains only the fields a host can preview for sharing. */
export interface PollResult {
  question: string
  ayes: number
  noes: number
  closesAt: number
}

const properties = ['question', 'ayes', 'noes', 'closesAt'] as const
const hashPrefix = '#result='
// JSON may escape each UTF-16 unit with six ASCII bytes.
const maxHashLength = hashPrefix.length + Math.ceil((VEIL_POLL_MAX_QUESTION * 6 + 128) * 4 / 3)
const date = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })

function readResult(value: unknown): PollResult | undefined {
  if (!pollObject(value, properties)) return undefined
  const { question, ayes, noes, closesAt } = value
  if (typeof question !== 'string' || !question.trim() || question.length > VEIL_POLL_MAX_QUESTION
    || typeof ayes !== 'number' || !Number.isSafeInteger(ayes) || ayes < 0
    || typeof noes !== 'number' || !Number.isSafeInteger(noes) || noes < 0
    || ayes + noes < 1 || ayes + noes > VEIL_POLL_MAX_VOTERS
    || typeof closesAt !== 'number' || !Number.isSafeInteger(closesAt) || closesAt <= 0 || closesAt > 253402300799) return undefined
  return { question, ayes, noes, closesAt }
}

export function verifiedPollResult(view: VeilPollView, vote: Pick<AdvisoryVote, 'verifyTally'>, now: number): PollResult {
  const checked = view.phase === 'counted' && view.tally && vote.verifyTally(view.tally, now)
  if (!checked || !checked.valid || !view.counts || checked.ayes !== view.counts.ayes
    || checked.noes !== view.counts.noes || checked.turnout !== view.counts.turnout) throw Error('This result could not be verified.')
  const result = readResult({ question: view.question, ayes: checked.ayes, noes: checked.noes, closesAt: view.closesAt })
  if (!result) throw Error('This result could not be verified.')
  return result
}

export function pollResultUrl(base: string, result: PollResult): string {
  const { question, ayes, noes, closesAt } = result
  const snapshot = readResult({ question, ayes, noes, closesAt })
  if (!snapshot) throw Error('Invalid poll result.')
  const url = new URL('poll-result.html', base)
  url.hash = hashPrefix + base64urlnopad.encode(new TextEncoder().encode(JSON.stringify({ v: 1, ...snapshot })))
  return url.href
}

export function readPollResult(hash: string): PollResult | undefined {
  if (hash.length > maxHashLength || !hash.startsWith(hashPrefix)) return undefined
  try {
    const bytes = base64urlnopad.decode(hash.slice(hashPrefix.length))
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    if (!pollObject(value, ['v', ...properties]) || value.v !== 1) return undefined
    const { v: _, ...result } = value
    return readResult(result)
  } catch { return undefined }
}

export function pollResultDate(result: PollResult): string { return date.format(result.closesAt * 1000) + ' UTC' }
export function pollResultTurnout(result: PollResult): string {
  const turnout = result.ayes + result.noes
  return turnout + (turnout === 1 ? ' vote' : ' votes')
}

export function pollResultCaption(result: PollResult, forX = false): string {
  const totals = result.ayes + ' Yes · ' + result.noes + ' No · ' + pollResultTurnout(result)
  const footer = totals + '\nClosed ' + pollResultDate(result)
  const title = Array.from(result.question)
  // X weights some Unicode characters as two. Leave the figures and date
  // intact in the draft even when the question fills the entire poll field.
  const room = 139 - Array.from(footer).length
  const question = forX && title.length > room ? title.slice(0, room - 2).join('').trimEnd() + '…' : result.question
  return question + '\n' + footer
}

export function pollResultAltText(result: PollResult): string {
  return 'KithMoot Veil poll. ' + result.question + ' ' + result.ayes + ' votes for Yes and ' + result.noes
    + ' for No. ' + pollResultTurnout(result) + '. Closed ' + pollResultDate(result) + '.'
}
