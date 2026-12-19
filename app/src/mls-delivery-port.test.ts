import { describe, expect, it, vi } from 'vitest'
import { deviceReading, groupReading, OwnerDeliveryPort, wordsReading, type MlsRoomReadValue } from './mls-delivery-port.js'
import { offlineReading } from './mls-room-development-owner.js'
import { MAX_ROOM_MESSAGES } from './mls-room-store.js'

const h = (n: number) => n.toString(16).padStart(2, '0').repeat(32)
const read = (extra: Partial<MlsRoomReadValue> = {}): MlsRoomReadValue => ({
  name: 'Allotment committee', session: h(1), phase: { type: 'Active' }, updateRequired: false, profile: 'InvitationAdmins2',
  members: [
    { leafId: h(2), identity: h(3), device: h(4), homeBox: h(5), bindingExpiresAt: 1_700_000_000, own: true, pending: false },
    { leafId: h(6), identity: h(7), device: h(8), homeBox: h(5), bindingExpiresAt: 1_700_000_500, own: false, pending: true },
  ],
  adminRoles: { adminLeafIds: [h(2)], ownIsAdmin: true },
  history: [{ id: 'received:' + h(9), direction: 'received', leaf: h(6), epoch: '1', body: new TextEncoder().encode('Seed order is in.') }],
  outbox: [{ recordId: new Uint8Array(32).fill(0xaa) }], ...extra,
})

describe('delivery port readings', () => {
  it('maps the witnessed Admin2 room read to a group reading', () => {
    expect(groupReading(read())).toEqual({
      session: h(1), name: 'Allotment committee', phase: 'Active', isAdmin: true, isKeeperDevice: false, bindingExpiresAt: 1_700_000_000,
      updateRequired: false, compromisedHold: false,
      members: [{ leafId: h(2), identity: h(3), own: true, pending: false, admin: true }, { leafId: h(6), identity: h(7), own: false, pending: true, admin: false }],
      history: [{ id: 'received:' + h(9), direction: 'received', leaf: h(6), text: 'Seed order is in.' }],
      historyLimited: false, outbox: ['aa'.repeat(32)],
    })
    expect(groupReading(read({ phase: { type: 'NeedsRecovery', reason: 'Gap' } }))).toMatchObject({ phase: 'NeedsRecovery', phaseReason: 'Gap' })
  })
  it('reads a pending join\'s safety words; a rejected join is abandoned and not listed', () => {
    const pending = { phase: { type: 'PendingJoin' }, join: { expiresAt: 1_800_000_000 } }
    expect(groupReading(read({ ...pending, joinWords: 'pending' }))?.join).toEqual({ expiresAt: 1_800_000_000, words: 'pending' })
    expect(groupReading(read({ ...pending, joinWords: 'confirmed' }))?.join).toEqual({ expiresAt: 1_800_000_000, words: 'confirmed' })
    // Development builds without the gate report no decision: not held.
    expect(groupReading(read(pending))?.join).toEqual({ expiresAt: 1_800_000_000, words: 'confirmed' })
    expect(groupReading(read({ ...pending, joinWords: 'rejected' }))).toBeUndefined()
    expect(groupReading(read())?.join).toBeUndefined()
  })
  it('attaches the persisted record ids to own sends only', () => {
    const sent = { id: 'sent:' + h(10), direction: 'sent' as const, leaf: h(2), epoch: '1', body: new TextEncoder().encode('Gate code changed.') }
    const reading = groupReading(read({ history: [...read().history, sent], sentRecords: { [h(10)]: ['0123456789abcdef'], [h(9)]: ['ffffffffffffffff'] } }))!
    expect(reading.history.map(entry => entry.records)).toEqual([undefined, ['0123456789abcdef']])
  })
  it('maps safety words answers', () => {
    expect(wordsReading({ state: 'confirmed' })).toEqual({ state: 'confirmed' })
    expect(wordsReading({ state: 'rejected' })).toEqual({ state: 'rejected' })
    expect(wordsReading({ state: 'refused', reason: 'safety-words-decided' })).toEqual({ state: 'refused', reason: 'already-decided' })
    expect(wordsReading({ state: 'refused', reason: 'invitation-absent' })).toEqual({ state: 'refused', reason: 'unknown-invitation' })
    expect(wordsReading({ state: 'refused', reason: 'safety-words-not-ready' })).toEqual({ state: 'refused', reason: 'not-ready' })
    expect(wordsReading({ state: 'refused', reason: 'stale' })).toEqual({ state: 'refused', reason: 'refused' })
  })
  it('never offers a non-Admin2 room as a Private group', () => {
    for (const profile of ['FullVmls1', 'Invitation1']) expect(groupReading(read({ profile }))).toBeUndefined()
  })
  it('flags the local history bound', () => {
    const entry = read().history[0]
    const history = Array.from({ length: MAX_ROOM_MESSAGES }, (_, i) => ({ ...entry, id: 'received:' + i.toString(16).padStart(64, '0') }))
    expect(groupReading(read({ history }))?.historyLimited).toBe(true)
  })
  it('maps vault refusals to device states', () => {
    expect(deviceReading({ ok: true, credentialExpiresAt: 5 })).toEqual({ state: 'ready', credentialExpiresAt: 5 })
    expect(deviceReading({ ok: false, refusal: 'expired', signerCapable: true })).toEqual({ state: 'expired' })
    expect(deviceReading({ ok: false, refusal: 'restore-fenced', signerCapable: true })).toEqual({ state: 'fenced', reason: 'state-loss' })
    expect(deviceReading({ ok: false, refusal: 'unauthorised', signerCapable: true })).toEqual({ state: 'not-set-up' })
    expect(deviceReading({ ok: false, refusal: 'unauthorised', signerCapable: false })).toEqual({ state: 'unsupported-signer' })
  })
  it('turns an unfinished round into a reading; a declined automatic prompt is consent-needed', () => {
    expect(offlineReading({ state: 'offline', answer: { state: 'unavailable' } })).toEqual({ state: 'unreachable' })
    expect(offlineReading({ state: 'offline', answer: { state: 'not-signed', reason: 'denied' } }, 'signBoxRequestV1/1')).toEqual({ state: 'consent-needed', scope: 'signBoxRequestV1/1' })
    expect(offlineReading({ state: 'offline', answer: { state: 'not-signed', reason: 'expired' } })).toEqual({ state: 'refused', reason: 'credential' })
    expect(offlineReading({ state: 'offline', answer: { state: 'refused', status: 429, code: 'rate-limited', serverTime: null } })).toEqual({ state: 'limited' })
    expect(offlineReading({ state: 'offline', answer: { state: 'refused', status: 403, code: null, serverTime: null } })).toEqual({ state: 'refused', reason: 'device' })
    expect(offlineReading({ state: 'pending', reason: 'stale', refused: false } as any)).toEqual({ state: 'held', reason: 'stale' })
  })
})

describe('owner delivery port', () => {
  const owner = () => ({
    deliveryDevice: vi.fn(async (): Promise<any> => ({ state: 'done', value: { ok: true, credentialExpiresAt: 9 } })),
    deliverySnapshots: vi.fn(async (): Promise<any> => ({ state: 'done', value: { state: 'active', value: [read(), read({ session: h(10), profile: 'FullVmls1' })] } })),
    deliveryRound: vi.fn(async (): Promise<any> => ({ state: 'busy' })),
    deliverySend: vi.fn(async (): Promise<any> => ({ state: 'done', value: { state: 'refused', reason: 'update-required' } })),
    deliveryRenew: vi.fn(async (): Promise<any> => ({ state: 'done', value: { state: 'consent-needed', scope: 'x' } })),
    pause: vi.fn(async () => undefined),
  })
  it('passes owner answers through and fails closed on a thrown fence', async () => {
    const o = owner(), port = new OwnerDeliveryPort(o as any)
    expect(await port.device()).toEqual({ state: 'done', value: { state: 'ready', credentialExpiresAt: 9 } })
    const groups = await port.groups()
    expect(groups.state === 'done' && groups.value.map(g => g.session)).toEqual([h(1)])
    expect(await port.round(h(1))).toEqual({ state: 'busy' })
    expect(await port.send(h(1), 'hi')).toEqual({ state: 'done', value: { state: 'refused', reason: 'update-required' } })
    const operation = '7:' + h(2)
    o.deliverySend.mockResolvedValueOnce({ state: 'done', value: { state: 'active', value: { operation, records: ['r1'] } } })
    expect(await port.send(h(1), 'hi')).toEqual({ state: 'done', value: { state: 'sent', operation, records: ['r1'] } })
    o.deliverySnapshots.mockResolvedValueOnce({ state: 'done', value: { state: 'pending', reason: 'stale' } })
    expect(await port.groups()).toEqual({ state: 'interrupted' })
    o.deliveryDevice.mockRejectedValueOnce(new Error('Reopen'))
    expect(await port.device()).toEqual({ state: 'interrupted' })
    await port.invalidate(); expect(o.pause).toHaveBeenCalled()
  })
})
