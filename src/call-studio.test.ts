import { describe, expect, it } from 'vitest'
import { getPublicKey } from 'nostr-tools/pure'
import { CallStudioState, signStudioRoles, studioMessage } from './call-studio.js'

const key = new Uint8Array(32).fill(1)
const authority = getPublicKey(key)
const room = 'ab'.repeat(32)
const owner = 'aa'.repeat(32)
const guest = 'bb'.repeat(32)
const host = 'cc'.repeat(32)
const call = '77'.repeat(16)
const scope = { call, epoch: 3 }
const revision = 1200
const rolePolicy = (people = new Map([[host, 'host' as const]]), at = revision) =>
  signStudioRoles(room, scope, owner, people, at, key)
const msg = (id: string, participant: string, payload: unknown) => ({ id, device: participant, participant, sentAt: 2, text: JSON.stringify(payload) })
const edit = (control: string, value: number, moderated = false, patch: Record<string, unknown> = {}) => ({
  op: 'studio-mix', ...scope, source: 'room', control, value, moderated, roleRevision: moderated ? revision : 0, ...patch,
})

describe('shared call studio', () => {
  it('converges independently edited faders and resolves concurrent edits by signed chat order', () => {
    const messages = [
      msg('c', guest, edit('gain', -6)),
      msg('a', host, edit('gain', 4)),
      msg('b', host, edit('mid', -3)),
    ]
    const one = new CallStudioState(room, scope, authority)
    const two = new CallStudioState(room, scope, authority)
    one.ingest(messages, 'open', 3)
    two.ingest([...messages].reverse(), 'open', 3)
    expect(one.edit('room', 'gain')).toEqual(two.edit('room', 'gain'))
    expect(one.edit('room', 'gain')).toMatchObject({ value: -6, previous: 4, by: guest })
    expect(one.get('room', 'mid')).toBe(-3)
  })

  it('requires the room signature and exact role revision, and rescinds earlier edits when a role is revoked', () => {
    const policy = rolePolicy()
    const messages = [
      msg('a', guest, edit('gain', -24, true)),
      msg('b', host, edit('gain', 4, true)),
      msg('c', guest, { ...policy, roles: [[guest, 'admin']] }),
      msg('d', guest, policy),
      msg('e', host, edit('mid', 6, true, { roleRevision: 0 })),
      msg('f', owner, edit('gain', 9, true, { epoch: 2 })),
    ]
    const studio = new CallStudioState(room, scope, authority)
    studio.ingest(messages, 'moderated', 3)
    expect(studio.role(guest)).toBeUndefined()
    expect(studio.get('room', 'gain')).toBe(4)
    expect(studio.get('room', 'mid')).toBe(0)
    studio.ingest([...messages, msg('g', owner, rolePolicy(new Map(), 1900))], 'moderated', 3)
    expect(studio.role(host)).toBeUndefined()
    expect(studio.get('room', 'gain')).toBe(0)
    // Delivering an earlier policy later cannot resurrect the revoked role.
    studio.ingest(messages, 'moderated', 3)
    expect(studio.role(host)).toBeUndefined()
  })

  it('reuses room roles on a subsequent call without accepting earlier mix edits', () => {
    const later = new CallStudioState(room, { ...scope, call: '88'.repeat(16) }, authority)
    later.ingest([msg('a', owner, rolePolicy()), msg('b', host, edit('gain', 4, true))], 'moderated', 3)
    expect(later.role(host)).toBe('host')
    expect(later.get('room', 'gain')).toBe(0)
  })

  it('validates each source and control, refuses unrelated calls, and only gives a moderator the mute controls', () => {
    const studio = new CallStudioState(room, scope, authority)
    studio.ingest([
      msg('a', owner, signStudioRoles(room, scope, owner, new Map([[guest, 'moderator']]), revision, key)),
      msg('b', guest, edit('gain', 12, true)),
      msg('c', guest, edit('mute', 1, true)),
      msg('d', owner, edit('scene', 2, true, { call: '66'.repeat(16) })),
    ], 'moderated', 3)
    expect(studio.get('room', 'gain')).toBe(0)
    expect(studio.get('room', 'mute')).toBe(1)
    expect(studio.get('room', 'scene')).toBe(0)
    expect(studioMessage(JSON.stringify(edit('gate', -30)))).toMatchObject({ source: 'room', value: -30 })
    expect(studioMessage(JSON.stringify(edit('gate', -19)))).toBeUndefined()
    expect(studioMessage(JSON.stringify(edit('gain', 13)))).toBeUndefined()
    expect(studioMessage(JSON.stringify(edit('gain', 1, false, { source: 'somebody' })))).toBeUndefined()
  })
})
