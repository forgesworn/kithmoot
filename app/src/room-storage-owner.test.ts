import { bytesToHex } from '@noble/hashes/utils'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import type { GroupGrantHost } from '../../src/group-grants-keeper.js'
import { storeRoomStorageRecord } from './room-storage-record.js'
import { kithAccess, checkClosedStorage, forgetStorageOwner, openStorageOwner, signStorageChoice, storageBase, storageOwner } from './room-storage-owner.js'

const base = 'https://files.example.org'
const roomId = 'ab'.repeat(32)
const device = 'cd'.repeat(32), participant = 'ef'.repeat(32)
const authoritySk = generateSecretKey(), authority = getPublicKey(authoritySk)
const host: GroupGrantHost = {
  roomId, authoritySk, keeperParticipant: participant, now: () => 1_800_000_000,
  devices: () => [{ device, participant }], removed: () => new Set(),
  send: vi.fn(async () => {}), removeParticipant: async () => {},
}
const map = new Map<string, string>()
beforeEach(() => {
  map.clear()
  vi.clearAllMocks()
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, value: string) => { map.set(k, value) },
    removeItem: (k: string) => { map.delete(k) },
  })
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 201 })))
})
afterEach(() => { vi.unstubAllGlobals() })

test('storage setup takes a canonical HTTPS address and disallows credentials, fragments and queries', () => {
  expect(storageBase(base + '/')).toBe(base)
  for (const address of ['http://files.example.org', base + '?token=private', base + '#pass', 'https://secret@files.example.org', 'https://files.onion']) {
    expect(() => storageBase(address)).toThrow()
  }
})

test('the setup probe must meet a closed server and never follows redirects or includes cookies', async () => {
  const signal = new AbortController().signal
  await expect(checkClosedStorage(base, signal)).rejects.toThrow(/private access/)
  expect(fetch).toHaveBeenCalledWith(base + '/' + '0'.repeat(64), expect.objectContaining({
    method: 'HEAD', redirect: 'error', referrerPolicy: 'no-referrer', credentials: 'omit',
  }))
  vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 401 }))
  await checkClosedStorage(base, signal)
})

test('one journal survives reopening, never holds the authority secret, and withdrawal stops issuing grants', async () => {
  const next = signStorageChoice(host, [base], '8388608', 'room')
  const abort = new AbortController()
  const keeper = await openStorageOwner(host, next, abort.signal, true)
  storeRoomStorageRecord(localStorage, roomId, next.policy)
  try {
    await keeper.start()
    expect(host.send).toHaveBeenCalledWith(expect.objectContaining({ op: 'storage-grant' }))
  } finally { abort.abort() }
  const saved = storageOwner(localStorage, roomId, authority)!
  expect(saved.journal).toBeTruthy()
  expect(JSON.stringify(saved)).not.toContain(bytesToHex(authoritySk))
  expect(() => storageOwner(localStorage, roomId, getPublicKey(generateSecretKey()))).toThrow()
  expect(() => signStorageChoice(host, [base], '8388608', 'room')).toThrow(/device/)
  const second = new AbortController()
  const resumed = await openStorageOwner(host, saved, second.signal, false)
  try { await resumed.start() } finally { second.abort() }
  expect(host.send).toHaveBeenCalledTimes(1)
  const off = signStorageChoice(host, [], saved.bytes, saved.audience, saved)
  expect(off.policy.version).toBeGreaterThan(saved.policy.version)
  const third = new AbortController()
  const withdrawn = await openStorageOwner(host, off, third.signal, true)
  storeRoomStorageRecord(localStorage, roomId, off.policy)
  try { await withdrawn.start() } finally { third.abort() }
  expect(host.send).toHaveBeenCalledTimes(1)
  forgetStorageOwner(localStorage, roomId)
  expect(storageOwner(localStorage, roomId, authority)).toBeUndefined()
})

test('only fresh, mutually verified Kith or Kin is eligible, even with a matching name', () => {
  const now = host.now()
  const contact = { pubkey: participant, name: 'Robin', tier: 'kith' as const, verification: 'mutual' as const, checks: [] }
  const view = { status: 'ready' as const, expiresAt: now + 60, contacts: [contact], blocked: new Set<string>(), truncated: false }
  expect(kithAccess(view, participant, now)).toBe('allow')
  expect(kithAccess(view, device, now)).toBe('deny')
  expect(kithAccess(view, participant, now + 60)).toBe('wait')
  expect(kithAccess({ ...view, status: 'stale' }, participant, now)).toBe('wait')
  expect(kithAccess({ ...view, contacts: [{ ...contact, verification: 'proven' }] }, participant, now)).toBe('deny')
  expect(kithAccess({ ...view, contacts: [{ ...contact, tier: 'ken' }] }, participant, now)).toBe('deny')
  expect(kithAccess({ ...view, blocked: new Set([participant]) }, participant, now)).toBe('deny')
  expect(kithAccess({ ...view, status: 'revoked' }, participant, now)).toBe('deny')
})

test('a Kith share caps grants at the invitation end, excludes bystanders and revokes a blocked guest', async () => {
  const guest = '31'.repeat(32), other = '32'.repeat(32), guestDevice = '33'.repeat(32)
  const until = host.now() + 86400
  const next = signStorageChoice(host, [base], '1048576', { owner: participant, guest, until })
  const abort = new AbortController()
  const events: string[][][] = []
  let permission: 'allow' | 'wait' | 'deny' = 'wait'
  let now = host.now()
  const group: GroupGrantHost = {
    ...host, now: () => now,
    devices: () => [...host.devices(), { device: guestDevice, participant: guest }, { device: '34'.repeat(32), participant: other }],
    async send(op) { if (op.op === 'storage-grant') events.push(op.event.tags.map(tag => [...tag])) },
  }
  const keeper = await openStorageOwner(group, next, abort.signal, true, () => permission)
  storeRoomStorageRecord(localStorage, roomId, next.policy)
  try {
    await keeper.start()
    expect(events).toHaveLength(1)
    expect(events[0]).toContainEqual(['device', device])
    permission = 'allow'
    await keeper.sweep()
    expect(events).toHaveLength(2)
    expect(events[1]).toContainEqual(['device', guestDevice])
    expect(events[1]).toContainEqual(['bytes', '1048576'])
    expect(events[1]).toContainEqual(['expiration', String(until)])
    now += 600
    await keeper.sweep()
    expect(events).toHaveLength(2)
    permission = 'deny'
    await keeper.sweep()
    expect(events[2]).toContainEqual(['status', 'revoked'])
    expect(events[2]).toContainEqual(['device', guestDevice])
    now = until
    permission = 'allow'
    await keeper.sweep()
    expect(events).toHaveLength(3)
  } finally { abort.abort() }
})
