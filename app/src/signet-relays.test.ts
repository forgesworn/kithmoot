import { describe, expect, it } from 'vitest'
import { parseBunkerInput } from 'nostr-tools/nip46'
import { AccountNetwork, ACCOUNT_NETWORK_KEY } from './account-network.js'
import { ORDINARY_SIGNET_KEYS as keys } from './ordinary-signet-snapshot.js'
import { PersonaSessionStorage } from './persona-store.js'
import { SIGNET_RELAY, signinRelays, signerRestoreStorage, withSignetRelay } from './signet-relays.js'

const signer = 'a'.repeat(64)

describe('signinRelays', () => {
  it('keeps the first relay first and puts Signet\'s within the three a link carries', () => {
    expect(signinRelays(['wss://nostr.mom', 'wss://relay.damus.io', 'wss://nos.lol'])).toEqual(['wss://nostr.mom', SIGNET_RELAY, 'wss://relay.damus.io', 'wss://nos.lol'])
  })

  it('does not repeat Signet\'s relay already in the list', () => {
    expect(signinRelays(['wss://relay.primal.net/', 'wss://nostr.mom'])).toEqual(['wss://relay.primal.net/', 'wss://nostr.mom'])
    expect(signinRelays(['wss://nostr.mom', 'wss://RELAY.primal.net'])).toEqual(['wss://nostr.mom', SIGNET_RELAY])
  })

  it('with Signet\'s relay as the first relay, the next relays fill the three a link carries', () => {
    const out = signinRelays(['wss://relay.primal.net/', 'wss://nostr.mom', 'wss://relay.damus.io', 'wss://nos.lol'])
    expect(out).toEqual(['wss://relay.primal.net/', 'wss://nostr.mom', 'wss://relay.damus.io', 'wss://nos.lol'])
    expect(out.slice(0, 3)).toEqual(['wss://relay.primal.net/', 'wss://nostr.mom', 'wss://relay.damus.io'])
  })

  it('falls back to Signet\'s relay alone', () => {
    expect(signinRelays([])).toEqual([SIGNET_RELAY])
  })
})

describe('restoring a saved signer', () => {
  const uri = 'bunker://' + signer + '?relay=wss%3A%2F%2Fpaired.example'
  function saved(credential = uri) {
    const local = new PersonaSessionStorage({ [keys.bunkerUri]: credential, [keys.method]: 'bunker' })
    const network = new AccountNetwork(local, 'private-invitations')
    const restore = signerRestoreStorage(() => local, network)
    return { local, network, restore }
  }

  it('keeps a public fallback out of saved pairings across retries and network changes', () => {
    const { local, network, restore } = saved()
    expect(restore.getItem(keys.bunkerUri)).toBe(uri)
    network.choose('nostr')
    expect(restore.getItem(keys.bunkerUri)).toBe(withSignetRelay(uri))
    expect(local.getItem(keys.bunkerUri)).toBe(uri)
    network.choose('private-invitations')
    expect(restore.getItem(keys.bunkerUri)).toBe(uri)
    local.setItem(ACCOUNT_NETWORK_KEY, 'corrupt')
    expect(restore.getItem(keys.bunkerUri)).toBe(uri)
  })

  it('keeps an explicit signer route, and applies SDK relay updates and sign-out to that persona only', () => {
    const explicit = withSignetRelay(uri)!
    const a = saved(explicit), b = saved()
    expect(a.restore.getItem(keys.bunkerUri)).toBe(explicit)
    a.network.choose('nostr')
    a.restore.setItem(keys.bunkerUri, uri.replace('paired', 'replacement'))
    a.network.choose('private-invitations')
    expect(a.restore.getItem(keys.bunkerUri)).toBe(uri.replace('paired', 'replacement'))
    a.restore.removeItem(keys.bunkerUri)
    expect(a.local.getItem(keys.bunkerUri)).toBeNull()
    expect(b.restore.getItem(keys.bunkerUri)).toBe(uri)
  })

  it('does not add a relay for other sign-in methods or rewrite unrelated keys', () => {
    const { local, network, restore } = saved()
    network.choose('nostr')
    local.setItem(keys.method, 'nip07')
    expect(restore.getItem(keys.bunkerUri)).toBe(uri)
    local.setItem(keys.displayName, 'Guest')
    expect(restore.getItem(keys.displayName)).toBe('Guest')
  })
})

describe('withSignetRelay', () => {
  it('adds Signet\'s relay to a stored link and keeps everything else', async () => {
    const stored = `bunker://${signer}?relay=wss%3A%2F%2Fnostr.mom&secret=s3cret`
    const updated = withSignetRelay(stored)!
    const pointer = await parseBunkerInput(updated)
    expect(pointer).toEqual({ pubkey: signer, relays: ['wss://nostr.mom', SIGNET_RELAY], secret: 's3cret' })
  })

  it('leaves a link that already names it, or is not a bunker link', () => {
    expect(withSignetRelay(`bunker://${signer}?relay=wss://relay.primal.net/`)).toBeUndefined()
    expect(withSignetRelay('nostrconnect://x?relay=wss://a')).toBeUndefined()
    expect(withSignetRelay('not a link')).toBeUndefined()
  })
})
