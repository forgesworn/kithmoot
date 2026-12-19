import { expect, test } from 'vitest'
import { alreadySent, appendMlsHistory, MAX_ROOM_HISTORY_BYTES, MAX_ROOM_MESSAGES, mlsHistory, rememberSentRecords,
  readMlsRoom, saveMlsRoom, type MlsHistoryEntry, type MlsRoomRecord } from './mls-room-store.js'
import { personaManifest, PersonaStorageError } from './mls-persona-store.js'
import { InvalidPersonaRecord, type PersonaTransaction } from './mls-persona-coordinator.js'

const id = (n: number) => n.toString(16).padStart(64, '0')
const room = (): MlsRoomRecord => ({
  version: 1, session: id(1), name: 'Test', generation: '1', history: [],
  binding: { device: id(2), credentialId: id(3), rendezvousKey: id(4), homeBox: id(5), installation: id(6) },
})
function message(n: number, bytes: number, direction: MlsHistoryEntry['direction'] = 'sent'): MlsHistoryEntry {
  return { id: direction + ':' + id(n), direction, leaf: id(7), epoch: '1', body: new Uint8Array(bytes).fill(42) }
}
async function reopen(r: MlsRoomRecord) {
  let stored: Uint8Array | undefined
  const tx = {
    putVault: async (_: string, bytes: Uint8Array) => { stored = bytes.slice() },
    readVault: async () => stored,
  } as unknown as PersonaTransaction
  await saveMlsRoom(tx, r)
  return readMlsRoom(tx, r.session)
}

test('evicts complete bodies, keeps independent receipts and accepts legacy rooms', async () => {
  const current = await reopen(room())
  const first = message(1, 4), second = message(2, 4)
  appendMlsHistory(current, first)
  appendMlsHistory(current, second)
  const last = message(3, MAX_ROOM_HISTORY_BYTES, 'received')
  appendMlsHistory(current, last)
  const restored = await reopen(current)
  expect(restored.history.map(m => m.id)).toEqual([last.id])
  expect(mlsHistory(restored)[0].body.length).toBe(MAX_ROOM_HISTORY_BYTES)
  expect(Object.keys(restored.sentReceipts!)).toEqual([id(1), id(2)])
  expect(restored.sentReceipts![id(1)]).not.toEqual(restored.sentReceipts![id(2)])
  expect(alreadySent(restored, id(1), first.body)).toBe(true)
  expect(() => alreadySent(restored, id(1), new Uint8Array(4))).toThrow('replay')
  appendMlsHistory(restored, first)
  expect(restored.history.map(m => m.id)).toEqual([last.id])
  appendMlsHistory(restored, message(4, 1))
  expect(restored.history.map(m => m.id)).toEqual(['sent:' + id(4)])
})
test('a single over-budget entry leaves the previous window intact', async () => {
  const current = room()
  appendMlsHistory(current, message(1, 1))
  const large = message(2, MAX_ROOM_HISTORY_BYTES + 1)
  appendMlsHistory(current, large)
  appendMlsHistory(current, message(3, large.body.length, 'received'))
  const restored = await reopen(current)
  expect(restored.history.map(m => m.id)).toEqual(['sent:' + id(1)])
  expect(alreadySent(restored, id(2), large.body)).toBe(true)
})
test('inbound eviction keeps no additional receipt', async () => {
  const current = room()
  for (let n = 0; n <= MAX_ROOM_MESSAGES; n++) appendMlsHistory(current, message(n, 0, 'received'))
  const restored = await reopen(current)
  expect(restored.history).toHaveLength(MAX_ROOM_MESSAGES)
  expect(restored.history[0].id).toBe('received:' + id(1))
  expect(restored.sentReceipts).toBeUndefined()
})
test('a receipt must be well formed and cannot shadow a visible send', async () => {
  const current = room()
  appendMlsHistory(current, message(1, 1))
  for (const sentReceipts of [{ [id(1)]: id(3) }, { [id(2)]: 'invalid' }, { bad: id(2) }]) {
    await expect(reopen({ ...current, sentReceipts })).rejects.toBeInstanceOf(InvalidPersonaRecord)
  }
})
test('new sends retain bounded receipts and an old generation can never authorise another send', async () => {
  const r = room()
  const total = MAX_ROOM_MESSAGES * 3
  for (let n = 1; n <= total; n++) {
    const op = n + ':' + id(n)
    expect(alreadySent(r, op, new Uint8Array([42]))).toBe(false)
    appendMlsHistory(r, { ...message(n, 1), id: 'sent:' + op })
    r.generation = String(n + 1)
  }
  const restored = await reopen(r)
  expect(restored.history).toHaveLength(MAX_ROOM_MESSAGES)
  expect(restored.sentReceipts).toBeUndefined()
  expect(Object.keys(restored.recentSends!)).toHaveLength(MAX_ROOM_MESSAGES)
  for (const n of [total, total - MAX_ROOM_MESSAGES]) {
    const op = n + ':' + id(n)
    expect(alreadySent(restored, op, new Uint8Array([42]))).toBe(true)
    expect(() => alreadySent(restored, op, new Uint8Array([43]))).toThrow('replay')
  }
  const stale = '1:' + id(1)
  expect(() => alreadySent(restored, stale, new Uint8Array([42]))).toThrow('stale-send')
  expect(() => appendMlsHistory(restored, { ...message(1, 1), id: 'sent:' + stale })).toThrow('stale-send')
  expect(() => alreadySent(restored, (total + 2) + ':' + id(1), new Uint8Array([42]))).toThrow('stale-send')
  expect(await reopen(restored)).toEqual(r)
  const exact = (record: MlsRoomRecord, n: number) => alreadySent(record, n + ':' + id(n), new Uint8Array([42]))
  expect(() => exact(restored, 512)).toThrow('stale-send')
  expect(exact(restored, 513)).toBe(true)
  appendMlsHistory(restored, { ...message(total + 1, 1), id: 'sent:' + (total + 1) + ':' + id(total + 1) })
  restored.generation = String(total + 2)
  const next = await reopen(restored)
  expect(() => exact(next, 513)).toThrow('stale-send')
  expect(exact(next, 514)).toBe(true)
  expect(exact(next, total + 1)).toBe(true)
})
test('legacy receipts survive compact storage and a new send in a room close to the old limit', async () => {
  const r = room()
  appendMlsHistory(r, message(1, MAX_ROOM_HISTORY_BYTES + 1))
  for (let n = 2; n <= 62000; ++n) r.sentReceipts![id(n)] = id(n + 1)
  appendMlsHistory(r, { ...message(1, MAX_ROOM_HISTORY_BYTES), id: 'sent:1:' + id(1) })
  r.generation = '2'
  let size = 0
  await saveMlsRoom({ putVault: async (_: string, value: Uint8Array) => { size = value.length } } as unknown as PersonaTransaction, r)
  expect(size).toBeLessThan(8 * 1024 * 1024 - 29)
  const restored = await reopen(r)
  expect(restored.sentReceipts![id(62000)]).toBe(id(62001))
  expect(alreadySent(restored, id(1), message(1, MAX_ROOM_HISTORY_BYTES + 1).body)).toBe(true)
  expect(() => alreadySent(restored, id(1), new Uint8Array())).toThrow('replay')
  expect(alreadySent(restored, '1:' + id(1), message(1, MAX_ROOM_HISTORY_BYTES).body)).toBe(true)
}, 30000)
test('saved send generations must be canonical, committed and unique', async () => {
  const r = { ...room(), generation: '2' }
  const op = '1:' + id(1)
  appendMlsHistory(r, { ...message(1, 4), id: 'sent:2:' + id(1) })
  await expect(reopen(r)).rejects.toBeInstanceOf(InvalidPersonaRecord)
  r.generation = '3'
  for (const bad of [id(1), '0:', '00:' + id(2), op + ':extra', '2:' + id(2), '3:' + id(1)]) {
    await expect(reopen({ ...r, recentSends: { [bad]: id(2) } })).rejects.toBeInstanceOf(InvalidPersonaRecord)
  }
  const oversized = Object.fromEntries(Array.from({ length: MAX_ROOM_MESSAGES + 1 }, (_, n) => [n + 1 + ':' + id(n), id(n)]))
  await expect(reopen({ ...room(), generation: '900', recentSends: oversized })).rejects.toBeInstanceOf(InvalidPersonaRecord)
})
test('mixed and repeated legacy receipt encodings fail closed', async () => {
  const read = (extra: object) => readMlsRoom({
    readVault: async () => new TextEncoder().encode(JSON.stringify({ ...room(), ...extra })),
  } as unknown as PersonaTransaction, id(1))
  const pair = btoa('x'.repeat(64))
  for (const bad of [{ packedSendReceipts: [pair] }, { packedSendReceipts: Array(4097).fill(pair) },
    { packedSendReceipts: Array(4097).fill('!'.repeat(88)) }, { packedSendReceipts: [], sentReceipts: {} }]) {
    await expect(read(bad)).rejects.toBeInstanceOf(InvalidPersonaRecord)
  }
})
test('sealed fields accept complete lowercase hex bytes up to the existing limit', () => {
  const manifest = (sealed: string) => personaManifest({ vault: [{ id: '01', sealed }], sessions: [] }, bytes => bytes.subarray(0, 32))
  const valid = 'ab'.repeat(2 * MAX_ROOM_HISTORY_BYTES + 1024)
  expect(manifest(valid)).toHaveLength(1)
  for (const damaged of ['', 'ab'.repeat(28), valid + 'a', valid + 'AB', valid + 'x0', valid + '\n\n', '00'.repeat(8 * MAX_ROOM_HISTORY_BYTES + 1)]) {
    expect(() => manifest(damaged)).toThrow(PersonaStorageError)
  }
})

test('keeps sent record prefixes only for sends still in history, and validates them', async () => {
  const current = room()
  appendMlsHistory(current, message(1, 4))
  rememberSentRecords(current, id(1), ['ab'.repeat(32), 'cd'.repeat(32)])
  expect(current.sentRecords).toEqual({ [id(1)]: ['abababababababab', 'cdcdcdcdcdcdcdcd'] })
  // Not in history: not kept. Already kept: not replaced.
  rememberSentRecords(current, id(2), ['ef'.repeat(32)])
  rememberSentRecords(current, id(1), [])
  expect(current.sentRecords).toEqual({ [id(1)]: ['abababababababab', 'cdcdcdcdcdcdcdcd'] })
  expect((await reopen(current)).sentRecords).toEqual(current.sentRecords)
  // Evicted from history: forgotten at the next send.
  appendMlsHistory(current, message(3, MAX_ROOM_HISTORY_BYTES, 'received'))
  appendMlsHistory(current, message(4, 4))
  rememberSentRecords(current, id(4), [])
  expect(current.sentRecords).toEqual({ [id(4)]: [] })
  await expect(reopen({ ...room(), sentRecords: { [id(1)]: ['short'] } })).rejects.toThrow()
  await expect(reopen({ ...room(), sentRecords: { nothex: [] } })).rejects.toThrow()
})

test('a generation-bound send keeps delivery evidence and the existing safety decision across reload', async () => {
  const current: MlsRoomRecord = { ...room(), profile: 'InvitationAdmins2',
    invitation: { groupId: id(3), groupInstallation: id(4), hostInstallation: id(5), localAnchor: id(6), adminSetCommitment: id(7), issued: [id(8)] },
    safetyWords: { [id(8)]: 'confirmed:' + id(9) as `confirmed:${string}` } }
  const operation = '1:' + id(12)
  appendMlsHistory(current, { ...message(12, 4), id: 'sent:' + operation })
  rememberSentRecords(current, operation, ['ab'.repeat(32)])
  current.generation = '2'
  const saved = await reopen(current)
  expect(saved.sentRecords).toEqual({ [operation]: ['abababababababab'] })
  expect(saved.safetyWords).toEqual(current.safetyWords)
  expect(alreadySent(saved, operation, message(12, 4).body)).toBe(true)
  await expect(reopen({ ...saved, sentRecords: { ['1:' + id(13)]: [] } })).rejects.toThrow()
  appendMlsHistory(saved, message(13, MAX_ROOM_HISTORY_BYTES, 'received'))
  expect(saved.sentRecords?.[operation]).toBeUndefined()
  expect(alreadySent(await reopen(saved), operation, message(12, 4).body)).toBe(true)
})

test('a full delivery window fits after upgrading 62,316 legacy operations', async () => {
  const current: MlsRoomRecord = { ...room(), generation: '100000', sentReceipts: Object.fromEntries(
    Array.from({ length: 62316 }, (_, n) => [id(n + 1), id(n + 2)])) }
  for (let n = 100000; n < 101024; n++) {
    const operation = n + ':' + id(n)
    appendMlsHistory(current, { ...message(n, 2048), id: 'sent:' + operation })
    if (n >= 100512) rememberSentRecords(current, operation, Array.from({ length: 63 }, (_, i) => id(i + n).slice(-16) + '0'.repeat(48)))
    current.generation = String(n + 1)
  }
  let stored!: Uint8Array
  const tx = {
    putVault: async (_: string, bytes: Uint8Array) => { stored = bytes.slice() },
    readVault: async () => stored,
  } as unknown as PersonaTransaction
  await saveMlsRoom(tx, current)
  expect(stored.length).toBeLessThanOrEqual(8 * 1024 * 1024 - 29)
  const reopened = await readMlsRoom(tx, current.session)
  expect(reopened.history).toEqual(current.history)
  expect(reopened.sentRecords).toEqual(current.sentRecords)
  expect(reopened.sentReceipts).toEqual(current.sentReceipts)
  expect(reopened.recentSends).toEqual(current.recentSends)
}, 30000)

test('reads the earlier packed format and refuses ambiguous or malformed compact bodies', async () => {
  const current = room()
  appendMlsHistory(current, message(1, 4, 'received'))
  const pairs = Array.from({ length: 4097 }, (_, n) => btoa(String.fromCharCode(n >> 8, n & 255) + 'a'.repeat(62)))
  const read = (fields: object) => readMlsRoom({
    readVault: async () => new TextEncoder().encode(JSON.stringify({ ...current, packedSendReceipts: pairs, ...fields })),
  } as unknown as PersonaTransaction, current.session)
  expect((await read({})).history).toEqual(current.history)
  const message64 = { ...current.history[0], body: btoa('****') }
  expect((await read({ history: undefined, historyBase64: [message64] })).history).toEqual(current.history)
  await expect(read({ historyBase64: [] })).rejects.toBeInstanceOf(InvalidPersonaRecord)
  for (const historyBase64 of [null, {}, [null], [{ ...message64, body: '!' }], [{ ...message64, body: 'YR==' }],
    Array(513).fill(message64), [{ ...message64, body: 'A'.repeat(4 * Math.ceil(MAX_ROOM_HISTORY_BYTES / 3) + 4) }]]) {
    await expect(read({ history: undefined, historyBase64 })).rejects.toBeInstanceOf(InvalidPersonaRecord)
  }
})
