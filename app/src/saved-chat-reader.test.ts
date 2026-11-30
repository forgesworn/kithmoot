import { describe, expect, it } from 'vitest'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import type { ArchiveQuery } from '../../src/archive.js'
import { KINDS } from '../../src/kinds.js'
import { savedEpochReadable } from './saved-chat-reader.js'

describe('saved conversation authority evidence', () => {
  const room = 'b'.repeat(64), owner = generateSecretKey(), authority = getPublicKey(owner)
  const check = (read: Parameters<typeof savedEpochReadable>[0]['read']) => savedEpochReadable({ read, keep() {} }, room, authority, 0)
  it('reads an entire, checked local authority stream before showing an old epoch', async () => {
    expect(await check(async (query: ArchiveQuery) => {
      expect(query).toMatchObject({ kind: KINDS.ROOM_REKEY, d: room, checked: true })
      return []
    })).toBe(true)
  })
  it('holds on a partially indexed, unreadable or truncated stream, including a partial empty answer', async () => {
    expect(await check(async query => { query.onIncomplete?.(); return [] })).toBe(false)
    expect(await check(async () => { throw new Error('Indexing') })).toBe(false)
    expect(await check(async query => Array(query.limit).fill(null))).toBe(false)
  })
  it('holds on a retained later epoch signed by the room authority', async () => {
    const rekey = finalizeEvent({ kind: KINDS.ROOM_REKEY, created_at: 10, tags: [['d', room], ['epoch', '1']], content: '' }, owner)
    expect(await check(async () => [rekey])).toBe(false)
  })
})
