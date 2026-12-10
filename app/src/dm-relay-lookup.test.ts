import { describe, expect, it, vi } from 'vitest'
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure'
import { dmRelayListTemplate } from '../../src/dm-relays.js'
import { MIN_EMPTY_ANSWERS, classifyDmRelayLookup, lookUpOwnDmRelayList, type DmRelayOutcome } from './dm-relay-lookup.js'

const secret = generateSecretKey()
const me = getPublicKey(secret)
const list = (relays: string[], at: number, key = secret): Event => finalizeEvent(dmRelayListTemplate(relays, at), key)
const outcome = (url: string, state: DmRelayOutcome['state'], events: Event[] = []): DmRelayOutcome => ({ url, state, events })

describe('classifyDmRelayLookup', () => {
  it('finds a list on any relay, the newest winning, whatever the others said', () => {
    const older = list(['wss://old.example'], 100), newer = list(['wss://new.example'], 200)
    const result = classifyDmRelayLookup([
      outcome('wss://a.example', 'eose', [older]), outcome('wss://b.example', 'timeout'), outcome('wss://c.example', 'eose', [newer]),
    ], me)
    expect(result).toEqual({ status: 'found', relays: ['wss://new.example/'], everyoneAnswered: false })
  })

  it('finds a list a relay sent before it timed out', () => {
    const result = classifyDmRelayLookup([outcome('wss://a.example', 'timeout', [list(['wss://x.example'], 5)])], me)
    expect(result.status).toBe('found')
  })

  it('says everyone answered when every relay reached the end of its stored events', () => {
    const result = classifyDmRelayLookup([outcome('wss://a.example', 'eose', [list(['wss://x.example'], 5)]), outcome('wss://b.example', 'eose')], me)
    expect(result).toMatchObject({ status: 'found', everyoneAnswered: true })
  })

  it('ignores a forged, wrong-author or wrong-kind event', () => {
    // A JSON round trip drops the verified mark finalizeEvent leaves on the object.
    const forged = { ...(JSON.parse(JSON.stringify(list(['wss://x.example'], 5))) as Event), sig: '00'.repeat(64) }
    const stranger = list(['wss://x.example'], 5, generateSecretKey())
    const wrongKind = finalizeEvent({ kind: 10002, created_at: 5, tags: [['r', 'wss://x.example']], content: '' }, secret)
    const result = classifyDmRelayLookup([
      outcome('wss://a.example', 'eose', [forged, stranger, wrongKind]), outcome('wss://b.example', 'eose'),
    ], me)
    expect(result).toEqual({ status: 'absent' })
  })

  it('confirms absence when two relays reached the end with nothing and none failed', () => {
    expect(MIN_EMPTY_ANSWERS).toBe(2)
    expect(classifyDmRelayLookup([outcome('wss://a.example', 'eose'), outcome('wss://b.example', 'eose')], me)).toEqual({ status: 'absent' })
  })

  it('does not confirm absence from a single relay answering empty', () => {
    expect(classifyDmRelayLookup([outcome('wss://a.example', 'eose')], me)).toEqual({ status: 'unknown' })
  })

  it('does not confirm absence when any relay timed out, even beside empty answers', () => {
    expect(classifyDmRelayLookup([outcome('wss://a.example', 'eose'), outcome('wss://b.example', 'eose'), outcome('wss://c.example', 'timeout')], me)).toEqual({ status: 'unknown' })
  })

  it('does not confirm absence when any relay errored', () => {
    expect(classifyDmRelayLookup([outcome('wss://a.example', 'eose'), outcome('wss://b.example', 'eose'), outcome('wss://c.example', 'error')], me)).toEqual({ status: 'unknown' })
  })

  it('counts a CLOSED relay as neither an empty answer nor a failure', () => {
    // Two empty answers still confirm, with a refusal beside them...
    expect(classifyDmRelayLookup([outcome('wss://a.example', 'eose'), outcome('wss://b.example', 'eose'), outcome('wss://c.example', 'closed')], me)).toEqual({ status: 'absent' })
    // ...and a refusal is not a second empty answer.
    expect(classifyDmRelayLookup([outcome('wss://a.example', 'eose'), outcome('wss://c.example', 'closed')], me)).toEqual({ status: 'unknown' })
  })

  it('is unknown when nobody answered at all', () => {
    expect(classifyDmRelayLookup([], me)).toEqual({ status: 'unknown' })
    expect(classifyDmRelayLookup([outcome('wss://a.example', 'closed'), outcome('wss://b.example', 'closed')], me)).toEqual({ status: 'unknown' })
  })

  it('treats a list that names no relays as found: the account emptied it', () => {
    const emptied = finalizeEvent({ kind: 10050, created_at: 9, tags: [], content: '' }, secret)
    expect(classifyDmRelayLookup([outcome('wss://a.example', 'eose', [emptied])], me)).toMatchObject({ status: 'found', relays: [] })
  })
})

describe('lookUpOwnDmRelayList', () => {
  it('asks each given relay alone, for this account, and tells the answers apart', async () => {
    const found = list(['wss://x.example'], 7)
    const query = vi.fn(async (url: string, _filters?: unknown, _timeoutMs?: number) => {
      if (url === 'wss://eose.example') return { events: [found], complete: true }
      if (url === 'wss://closed.example') return { events: [], complete: false, closed: true as const }
      if (url === 'wss://slow.example') return { events: [], complete: false }
      throw new Error('not a readable relay of this pool')
    })
    const urls = ['wss://eose.example', 'wss://closed.example', 'wss://slow.example', 'wss://gone.example']
    const result = await lookUpOwnDmRelayList({ query }, me, urls, 6_000)
    expect(result).toMatchObject({ status: 'found', everyoneAnswered: false })
    expect(query.mock.calls.map(call => call[0])).toEqual(urls)
    for (const call of query.mock.calls) {
      expect(call[1]).toEqual([{ kinds: [10050], authors: [me] }])
      expect(call[2]).toBe(6_000)
    }
  })

  it('is unknown when the relays that answered said nothing and another timed out', async () => {
    const query = async (url: string) => url === 'wss://slow.example' ? { events: [], complete: false } : { events: [], complete: true }
    expect(await lookUpOwnDmRelayList({ query }, me, ['wss://a.example', 'wss://b.example', 'wss://slow.example'], 6_000)).toEqual({ status: 'unknown' })
  })

  it('is absent when two relays answered empty and the rest refused', async () => {
    const query = async (url: string) => url.includes('closed') ? { events: [], complete: false, closed: true as const } : { events: [], complete: true }
    expect(await lookUpOwnDmRelayList({ query }, me, ['wss://a.example', 'wss://b.example', 'wss://closed.example'], 6_000)).toEqual({ status: 'absent' })
  })

  it('asks no relay it was not given', async () => {
    const query = vi.fn(async () => ({ events: [], complete: true }))
    await lookUpOwnDmRelayList({ query }, me, [], 6_000)
    expect(query).not.toHaveBeenCalled()
  })
})
