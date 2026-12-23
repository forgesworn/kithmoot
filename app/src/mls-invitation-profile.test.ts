import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { admin2ProductSelected, browserMlsEnabled, keeperRequestTransport, mlsInvitationProfile, publicKeeperRequestAllowed, roomProfileAllowed, selectedRoomCreateOptions } from './mls-invitation-profile.js'
import { adminInvitationPreviewEnabled } from './mls-admin-invitation-engine.js'
import { invitationPreviewEnabled } from './mls-invitation-engine.js'
import { AccountNetwork, accountNetworkDefault } from './account-network.js'
const product = { VITE_MLS_INVITATION_PROFILE: 'admin2' }
beforeEach(() => {
  vi.stubEnv('DEV', false)
  vi.stubEnv('VITE_MLS_INVITATION_PROFILE', 'disabled')
  for (const flag of ['VITE_ACCOUNT_NETWORK_DEFAULT', 'VITE_BROWSER_MLS_PREVIEW', 'VITE_BROWSER_MLS_INVITATION_PREVIEW', 'VITE_BROWSER_MLS_ADMIN_INVITATION_PREVIEW', 'VITE_MIXED_INVITATION_LAB', 'VITE_MIXED_VAULT_ENGINE']) vi.stubEnv(flag, '')
})
afterEach(() => vi.unstubAllEnvs())
function select() { for (const [key, value] of Object.entries(product)) vi.stubEnv(key, value) }
test('release builds hold Private groups off by default and allow explicit admin2 opt-in independently of account network', () => {
  expect(mlsInvitationProfile({ PROD: true })).toBe('disabled')
  expect(mlsInvitationProfile({ MODE: 'production', VITE_MLS_INVITATION_PROFILE: '' })).toBe('disabled')
  expect(mlsInvitationProfile({})).toBe('disabled')
  expect(mlsInvitationProfile({ VITE_MLS_INVITATION_PROFILE: 'disabled' })).toBe('disabled')
  for (const value of ['Admin2', ' admin2', 'true', false, null]) expect(() => mlsInvitationProfile({ VITE_MLS_INVITATION_PROFILE: value })).toThrow('VITE_MLS_INVITATION_PROFILE')
  expect(mlsInvitationProfile(product)).toBe('admin2')
  expect(() => mlsInvitationProfile({ ...product, VITE_MIXED_INVITATION_LAB: 'true' })).toThrow('VITE_MIXED_INVITATION_LAB')
  // Owner decision 19 December 2026: new accounts keep Nostr as the default.
  for (const network of [undefined, '', 'nostr', 'private-invitations']) {
    expect(mlsInvitationProfile({ ...product, VITE_ACCOUNT_NETWORK_DEFAULT: network })).toBe('admin2')
  }
})
test.each(['VITE_BROWSER_MLS_PREVIEW', 'VITE_BROWSER_MLS_INVITATION_PREVIEW', 'VITE_BROWSER_MLS_ADMIN_INVITATION_PREVIEW', 'VITE_MIXED_INVITATION_LAB', 'VITE_MIXED_VAULT_ENGINE'])('rejects mixed product/lab property %s', flag => {
  expect(() => mlsInvitationProfile({ ...product, [flag]: 'true' })).toThrow(flag)
})
test('non-DEV product forces Admin2 independently of checkbox state and holds other snapshots', () => {
  expect(browserMlsEnabled()).toBe(false)
  expect(roomProfileAllowed({ profile: 'InvitationAdmins2', invitation: {} })).toBe(false)
  select()
  expect(admin2ProductSelected()).toBe(true)
  expect(browserMlsEnabled()).toBe(true)
  expect(adminInvitationPreviewEnabled()).toBe(true)
  expect(invitationPreviewEnabled()).toBe(false)
  expect(selectedRoomCreateOptions({ experimentalAdminInvitation: false })).toEqual({ experimentalInvitation: false, experimentalAdminInvitation: true })
  expect(() => selectedRoomCreateOptions({ experimentalInvitation: true })).toThrow('refuses legacy')
  for (const room of [{}, { profile: 'FullVmls1' }, { profile: 'Invitation1', invitation: {} }, { profile: 'InvitationAdmins2' }]) expect(roomProfileAllowed(room)).toBe(false)
  expect(roomProfileAllowed({ profile: 'InvitationAdmins2', invitation: {} })).toBe(true)
})
test('explicit DEV legacy and Full paths retain their own selection', () => {
  vi.stubEnv('DEV', true); vi.stubEnv('VITE_BROWSER_MLS_PREVIEW', 'true'); vi.stubEnv('VITE_BROWSER_MLS_INVITATION_PREVIEW', 'true')
  expect(browserMlsEnabled()).toBe(true)
  expect(invitationPreviewEnabled()).toBe(true)
  expect(roomProfileAllowed({})).toBe(true)
  expect(roomProfileAllowed({ profile: 'Invitation1', invitation: {} })).toBe(true)
  expect(selectedRoomCreateOptions({ experimentalInvitation: true })).toEqual({ experimentalInvitation: true })
})
test('the product never sends lost-device requests over public relays in either account network', () => {
  expect(publicKeeperRequestAllowed(true)).toBe(true)
  expect(publicKeeperRequestAllowed(false)).toBe(false)
  select()
  expect(publicKeeperRequestAllowed(true)).toBe(false)
  expect(publicKeeperRequestAllowed(false)).toBe(false)
})
test('the persona panel gets no keeper transport in the product build, so the request is withheld', () => {
  const made: string[][] = [], relays = vi.fn(() => ['wss://public.example'])
  const preview = keeperRequestTransport(true, relays, list => { made.push(list); return list })
  expect(preview).toBeTypeOf('function')
  expect(preview!()).toEqual(['wss://public.example'])
  expect(keeperRequestTransport(false, relays, list => { made.push(list); return list })!()).toEqual([])
  select()
  relays.mockClear(); made.length = 0
  for (const nostr of [true, false]) expect(keeperRequestTransport(nostr, relays, list => { made.push(list); return list })).toBeUndefined()
  expect(relays).not.toHaveBeenCalled(); expect(made).toEqual([])
})
test('admin2 product build keeps Nostr as the default account network', () => {
  select()
  expect(admin2ProductSelected()).toBe(true)
  const fresh = new Map<string, string>()
  const network = new AccountNetwork({ getItem: key => fresh.get(key) ?? null, setItem: (key, value) => { fresh.set(key, value) } },
    accountNetworkDefault(import.meta.env.VITE_ACCOUNT_NETWORK_DEFAULT))
  expect(network.mode).toBe('nostr')
  expect(network.nostr).toBe(true)
})
