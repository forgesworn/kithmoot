import { describe, expect, it } from 'vitest'
import { base64urlnopad } from '@scure/base'
import { pollResultAltText, pollResultCaption, pollResultUrl, readPollResult, verifiedPollResult } from './veil-poll-result.js'

const result = { question: 'Approve the café agenda?', ayes: 6, noes: 2, closesAt: 1796810000 }

describe('Veil poll result sharing', () => {
  it('passes only the question, aggregate counts and date in the hash of the result link', () => {
    const input = { ...result, ticket: 'private-ticket', origin: 'https://node.example', members: ['enrolment-key'], authority: 'keeper' }
    const url = new URL(pollResultUrl('https://kithmoot.example/j/', input))
    expect(url.pathname).toBe('/j/poll-result.html')
    expect(url.search).toBe('')
    const decoded = JSON.parse(new TextDecoder().decode(base64urlnopad.decode(url.hash.slice('#result='.length))))
    expect(decoded).toEqual({ v: 1, ...result })
    expect(readPollResult(url.hash)).toEqual(result)
    const bad = '#result=' + base64urlnopad.encode(new TextEncoder().encode(JSON.stringify({ v: 1, ...input })))
    expect(readPollResult(bad)).toBeUndefined()
    expect(pollResultCaption(result)).toContain('6 Yes · 2 No · 8 votes')
    expect(pollResultAltText(result)).toContain('6 votes for Yes and 2 for No')
  })

  it('rejects malformed data and counts that disagree with the signed tally', () => {
    expect(() => pollResultUrl('https://kithmoot.example/j/', { ...result, ayes: -1 })).toThrow()
    expect(() => pollResultUrl('https://kithmoot.example/j/', { ...result, noes: 99 })).toThrow()
    expect(() => pollResultUrl('https://kithmoot.example/j/', { ...result, closesAt: Infinity })).toThrow()
    const view = { phase: 'counted', poll: 'a'.repeat(64), question: result.question, closesAt: result.closesAt,
      counts: { ayes: result.ayes, noes: result.noes, turnout: 8 }, tally: {} as never } as const
    const matches = { verifyTally: () => ({ valid: true as const, ayes: 6, noes: 2, turnout: 8, notVoting: 0, outcome: 'aye-majority' as const }) }
    expect(verifiedPollResult(view, matches, result.closesAt)).toEqual(result)
    expect(() => verifiedPollResult({ ...view, counts: { ayes: 5, noes: 3, turnout: 8 } }, matches, result.closesAt)).toThrow(/verified/)
    expect(() => verifiedPollResult({ ...view, phase: 'open' }, matches, result.closesAt)).toThrow(/verified/)
  })

  it('round-trips questions at the size limit even when JSON must escape every unit', () => {
    const escaped = { ...result, question: '\u0001'.repeat(280) }
    const url = new URL(pollResultUrl('https://kithmoot.example/j/', escaped))
    expect(readPollResult(url.hash)).toEqual(escaped)
  })
})
