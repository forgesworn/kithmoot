import { describe, expect, it } from 'vitest'
import { DEFAULT_RELAYS } from './agent.js'
import { DEFAULT_PUBLIC_RELAYS } from './public-relays.js'

describe('public room relay defaults', () => {
  it('are the three curated third-party public defaults', () => {
    expect(DEFAULT_RELAYS).toEqual(['wss://relay.primal.net/', 'wss://relay.ditto.pub/', 'wss://nostr.data.haus/'])
    expect(DEFAULT_RELAYS).toEqual(DEFAULT_PUBLIC_RELAYS.map(relay => relay.url))
  })
})
