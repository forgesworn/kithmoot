import { describe, expect, it } from 'vitest'
import { DEFAULT_NOSTR_INBOX_RELAYS, inboxRelaySwap } from './nostr-inbox-settings.js'

describe('swapping an inbox relay some connections cannot reach', () => {
  it('puts a suggestion the list lacks in its place', () => {
    expect(inboxRelaySwap(['wss://relay.primal.net', 'wss://nos.lol', 'wss://relay.ditto.pub/'])).toEqual({
      from: 'wss://nos.lol', to: 'wss://nostr.data.haus/', list: ['wss://relay.primal.net', 'wss://nostr.data.haus/', 'wss://relay.ditto.pub/'],
    })
    expect(inboxRelaySwap(['wss://nos.lol/'])?.list).toEqual(['wss://relay.primal.net/'])
  })

  it('offers nothing for any other list', () => {
    expect(inboxRelaySwap(DEFAULT_NOSTR_INBOX_RELAYS)).toBeUndefined()
    expect(inboxRelaySwap(['wss://mine.example/', 'not a relay'])).toBeUndefined()
    expect(inboxRelaySwap([])).toBeUndefined()
  })
})
