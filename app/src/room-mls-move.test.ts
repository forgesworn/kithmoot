import { describe, it, expect } from 'vitest'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { memoryDeviceStore } from './device-store.js'
import { mlsDestination, signMlsMove, verifyMlsMove } from '../../src/room-mls-move.js'
import { applyMove, legacyChatHeld, moveTargets, storedMove, MOVE_PREFIX } from './room-mls-move.js'
import { looksLikePrivateGroupCode } from './private-groups/composer-guard.js'
const room = '01'.repeat(32), group = '02'.repeat(32), home = '03'.repeat(32)
const target = mlsDestination(group, home), key = generateSecretKey(), authority = getPublicKey(key)
const code = signMlsMove(room, target, key)
const persona = '04'.repeat(32)
const view = { session: '05'.repeat(32), name: 'A', destination: target, phase: 'Active', bindingExpiresAt: 200, updateRequired: false, compromisedHold: false,
  members: [{ identity: persona, leafId: group, own: true, pending: false }] }
describe('moving the chat of an existing room', () => {
  it('binds the exact authority, source room and destination', () => {
    expect(verifyMlsMove(room, authority, code)).toBe(target)
    expect(verifyMlsMove(home, authority, code)).toBeUndefined()
    expect(verifyMlsMove(room, getPublicKey(generateSecretKey()), code)).toBeUndefined()
    for (const bad of [code + '\n', code.toUpperCase(), code.slice(0,-2), code.replace(target, mlsDestination(group, room)), code.replace(target, mlsDestination(room, home))])
      expect(verifyMlsMove(room, authority, bad)).toBeUndefined()
    expect(looksLikePrivateGroupCode('Do not forward ' + code)).toBe(true)
  })
  it('requires current device membership and excludes removed and pending devices', () => {
    const check = (v: typeof view) => moveTargets([v], persona, 100)
    expect(check(view)).toEqual([{ session: view.session, name: 'A', target, members: [persona], leaves: [persona + '/' + group] }])
    for (const v of [{ ...view, phase: 'Removed' }, { ...view, bindingExpiresAt: 100 }, { ...view, updateRequired: true },
      { ...view, compromisedHold: true }, { ...view, members: [] }, ...[{ pending: true }, { own: false }, { identity: room }].map(x => ({ ...view, members: [{ ...view.members[0]!, ...x }] }))])
      expect(check(v)).toEqual([])
    expect(moveTargets([view, { ...view, session: home }], persona, 100)).toEqual([])
  })
  it('never replaces a pin and keeps the original chat held after restart or corruption', () => {
    const store = memoryDeviceStore()
    expect(legacyChatHeld(store, room)).toBe(false)
    expect(() => applyMove(store, room, authority, code, home)).toThrow()
    applyMove(store, room, authority, code, target)
    applyMove(store, room, authority, code, target)
    expect(storedMove(store, room, authority)).toBe(target)
    expect(legacyChatHeld(store, room)).toBe(true)
    expect(legacyChatHeld(store, home)).toBe(false)
    expect(() => applyMove(store, room, authority, signMlsMove(room, home, key), home)).toThrow()
    expect(storedMove(store, room, authority)).toBe(target)
    store.set(MOVE_PREFIX + room, 'broken')
    expect(storedMove(store, room, authority)).toBeUndefined()
    expect(legacyChatHeld(store, room)).toBe(true)
    expect(() => applyMove(store, room, authority, code, target)).toThrow()
    expect(legacyChatHeld({ get() { throw Error() } }, room)).toBe(true)
  })
})
