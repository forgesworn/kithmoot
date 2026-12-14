import { afterEach, expect, it, vi } from 'vitest'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { localPeerCrypt } from '../src/dm.js'
import { localIdentity } from '../src/identity.js'
import { BrowserMlsGrantDevelopmentOwner } from '../app/src/mls-grant-development-owner.js'
import { BrowserMlsGrantCustody } from '../app/src/mls-grant-custody.js'
import { BrowserMlsKeeperPrivateInboxFetch } from '../app/src/mls-keeper-private-inbox-fetch.js'
import { BrowserPersonaCoordinator } from '../app/src/mls-persona-coordinator.js'
import { CoordinatedMlsVault } from '../app/src/mls-coordinated-vault.js'

// Observe the actual account guard at the Link boundary. No native engine,
// IndexedDB or network. The simulated witness never confirms a write.
let mayConnect: () => boolean
vi.mock('../app/src/mls-persona-link.js', () => ({
  BrowserPersonaLinks: class {
    constructor(allowed: () => boolean) { mayConnect = allowed }
    resume() {}
    async pause() {}
  },
}))
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals() })

it('keeps the new credential write live but retires the inbox and fences later changes', async () => {
  vi.stubEnv('VITE_MIXED_INVITATION_LAB', 'true')
  vi.stubEnv('VITE_BROWSER_MLS_ADMIN_INVITATION_PREVIEW', 'true')
  vi.stubGlobal('location', { origin: 'https://keeper.example' })
  vi.stubGlobal('document', { visibilityState: 'visible' })
  vi.stubGlobal('indexedDB', {})
  vi.stubGlobal('navigator', { locks: {} })
  let revision = ''
  vi.stubGlobal('localStorage', { getItem: () => revision, setItem: (_: string, next: string) => { revision = next } })
  vi.spyOn(BrowserMlsGrantCustody.prototype, 'prepare').mockResolvedValue({ state: 'ready' })

  const secret = generateSecretKey(), identity = localIdentity(secret), crypt = localPeerCrypt(secret)
  const account = { identity, persona: identity.pubkey, mode: 'normal' as const, generation: 'first',
    authority: { owner: identity, signEvent: identity.signEvent, crypt: { owner: crypt, encrypt: crypt.encrypt, decrypt: crypt.decrypt } } }
  const owner = new BrowserMlsGrantDevelopmentOwner(() => account)
  const root = generateSecretKey(), issuer = getPublicKey(root), now = Math.floor(Date.now() / 1000)
  const credential = finalizeEvent({ kind: 20460, created_at: now - 120, content: '',
    tags: [['d', issuer], ['device', getPublicKey(generateSecretKey())], ['expiration', String(now + 3600)], ['scope', 'person']] }, root)
  const deletion = finalizeEvent({ kind: 5, created_at: now - 60, content: '', tags: [['e', credential.id]] }, root)

  let inboxCurrent: () => boolean
  vi.spyOn(BrowserMlsKeeperPrivateInboxFetch.prototype, 'observeCredential').mockImplementation(async (who, input, known, vault) => {
    if (!(vault instanceof CoordinatedMlsVault)) throw new Error('Missing vault')
    inboxCurrent = input.current
    expect(inboxCurrent()).toBe(true)
    expect(mayConnect()).toBe(true)
    return (await vault.observeCredentialTombstone(vault.context(location.origin, who.pubkey), known, deletion)).ok
  })
  const write = vi.spyOn(BrowserPersonaCoordinator.prototype, 'transact').mockImplementation(async (persona, _work, current) => {
    expect(persona).toBe(account.persona)
    expect(inboxCurrent()).toBe(false)
    expect(current() && mayConnect()).toBe(true)
    revision = 'changed-in-another-tab'
    expect(current()).toBe(false)
    account.generation = 'replacement'
    expect(mayConnect()).toBe(false)
    return { state: 'pending', reason: 'stale', refused: false }
  })
  const result = await owner.keeperCredential('saved', issuer, credential.id, credential, true)
  expect(write).toHaveBeenCalledOnce()
  expect(result.state).toBe('interrupted')
  expect(mayConnect()).toBe(false)
})
