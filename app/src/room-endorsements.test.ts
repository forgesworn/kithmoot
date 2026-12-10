import { describe, expect, it } from 'vitest'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { readNodeRoom, signNodeRoom } from '@forgesworn/fold-kit/node-room'
import { memoryDeviceStore } from './device-store.js'
import { endorseModerator, importModeratorEndorsement, moderatorProgress, requireModeratorEndorsements, reviewModeratorRequest,
  sealModeratorRequest, setModeratorEndorsers, startModeratorRequest } from './room-endorsements.js'

const now = 1_800_000_000
const key = () => getPublicKey(generateSecretKey())
function fixture() {
  const authoritySk = generateSecretKey()
  const node = readNodeRoom(signNodeRoom({ authoritySk, room: key(), serviceKey: key(),
    origin: 'https://node.example', now, endsAt: now + 1800 }), now)!
  return { store: memoryDeviceStore(), owner: { authoritySk, participant: key(), node }, role: { call: 'call-a', epoch: 0, revision: 0 }, candidate: key() }
}

describe('private moderator endorsements', () => {
  it('requires distinct eligible keys and applies the proof only to that role request', () => {
    const { store, owner, role, candidate } = fixture()
    const approvers = Array.from({ length: 3 }, generateSecretKey)
    const keys = approvers.map(getPublicKey)
    setModeratorEndorsers(store, owner, keys.join('\n'))
    expect(() => requireModeratorEndorsements(store, owner, role, candidate, now)).toThrow(/collect two/)
    startModeratorRequest(store, owner, role, candidate, now)
    const requests = keys.map(member => sealModeratorRequest(store, owner, role, member, now))
    expect(requests[0]).not.toContain(keys[0]!)
    expect(requests[0]).not.toContain(candidate)
    expect(() => reviewModeratorRequest(owner.node, requests[0]!, approvers[1]!, now)).toThrow(/sealed text/)
    const first = endorseModerator(owner.node, requests[0]!, approvers[0]!, now)
    expect(first).not.toContain(keys[0]!)
    expect(importModeratorEndorsement(store, owner, role, first, now)).toBe(true)
    expect(importModeratorEndorsement(store, owner, role, endorseModerator(owner.node, requests[0]!, approvers[0]!, now), now)).toBe(false)
    expect(moderatorProgress(store, owner, role, now)?.count).toBe(1)
    expect(() => requireModeratorEndorsements(store, owner, role, candidate, now)).toThrow(/collect two/)
    const second = endorseModerator(owner.node, requests[1]!, approvers[1]!, now)
    expect(importModeratorEndorsement(store, owner, role, second, now)).toBe(true)
    expect(() => requireModeratorEndorsements(store, owner, role, candidate, now)).not.toThrow()
    expect(() => requireModeratorEndorsements(store, owner, { ...role, revision: 1 }, candidate, now)).toThrow(/collect two/)
    expect(() => requireModeratorEndorsements(store, owner, { ...role, call: 'call-b' }, candidate, now)).toThrow(/collect two/)
    expect(() => requireModeratorEndorsements(store, owner, role, key(), now)).toThrow(/collect two/)
    expect(() => requireModeratorEndorsements(store, owner, role, candidate, now + 900)).toThrow(/collect two/)
    startModeratorRequest(store, owner, role, candidate, now)
    expect(() => importModeratorEndorsement(store, owner, role, second, now)).toThrow()
    expect(moderatorProgress(store, owner, role, now)?.count).toBe(0)
  })
})
