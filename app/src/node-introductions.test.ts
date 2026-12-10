import { describe, expect, it } from 'vitest'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { npubEncode } from 'nostr-tools/nip19'
import { readNodeRoom, signNodeRoom } from '@forgesworn/fold-kit/node-room'
import { localIdentity } from '../../src/identity.js'
import { memoryDeviceStore } from './device-store.js'
import { saveNodeGroup, removeNodeGroup } from './node-groups.js'
import { forgetNodeRoom } from './node-rooms.js'
import { createNodeIntroduction, findNodeIntroduction, importNodeIntroduction, listNodeIntroductions,
  saveNodeSponsors, removeNodeIntroduction, previewRoomSponsorGroup } from './node-introductions.js'

const now = 1_800_000_000
function fixture() {
  const authoritySk = generateSecretKey(), sponsor = localIdentity(generateSecretKey())
  const participant = getPublicKey(generateSecretKey()), applicant = getPublicKey(generateSecretKey())
  const node = readNodeRoom(signNodeRoom({ authoritySk, room: getPublicKey(generateSecretKey()),
    origin: 'https://node.example', serviceKey: getPublicKey(generateSecretKey()), now, endsAt: now + 7200 }), now)!
  return { store: memoryDeviceStore(), keeper: { node, authoritySk, participant }, sponsor, applicant }
}

describe('private room introductions', () => {
  it('accepts only an approved sponsor and matches the exact guest account without storing plaintext evidence', async () => {
    const { store, keeper, sponsor, applicant } = fixture()
    const envelope = await createNodeIntroduction(keeper.node, sponsor, npubEncode(applicant), now)
    expect(envelope).not.toContain(sponsor.pubkey)
    expect(envelope).not.toContain(applicant)
    expect(envelope).not.toContain(keeper.node.room)
    expect(() => importNodeIntroduction(store, keeper, envelope, now)).toThrow(/sponsor/i)
    saveNodeSponsors(store, keeper, sponsor.pubkey, now)
    expect(importNodeIntroduction(store, keeper, envelope, now)).toBe(true)
    expect(importNodeIntroduction(store, keeper, envelope, now)).toBe(false)
    expect(findNodeIntroduction(store, keeper, applicant, now)).toMatchObject({ sponsor: sponsor.pubkey, applicant, expiresAt: now + 7200 })
    expect(findNodeIntroduction(store, keeper, getPublicKey(generateSecretKey()), now)).toBeUndefined()
    expect(findNodeIntroduction(store, keeper, applicant, now, key => key === sponsor.pubkey)).toBeUndefined()
    expect(findNodeIntroduction(store, { ...keeper, participant: getPublicKey(generateSecretKey()) }, applicant, now)).toBeUndefined()
    expect(findNodeIntroduction(store, keeper, applicant, now + 7200)).toBeUndefined()
    expect(store.keys().map(key => store.get(key)).join('')).not.toContain(applicant)
  })

  it('rejects altered, expired and cross-room envelopes, including rooms with the same keeper key', async () => {
    const { store, keeper, sponsor, applicant } = fixture()
    saveNodeSponsors(store, keeper, sponsor.pubkey, now)
    const envelope = await createNodeIntroduction(keeper.node, sponsor, applicant, now)
    const other = { ...keeper, node: readNodeRoom(signNodeRoom({ authoritySk: keeper.authoritySk,
      room: getPublicKey(generateSecretKey()), origin: keeper.node.origin, serviceKey: keeper.node.serviceKey, now, endsAt: now + 7200 }), now)! }
    saveNodeSponsors(store, other, sponsor.pubkey, now)
    expect(() => importNodeIntroduction(store, other, envelope, now)).toThrow(/current room/i)
    expect(() => importNodeIntroduction(store, keeper, envelope.slice(0, -8), now)).toThrow(/current room/i)
    expect(() => importNodeIntroduction(store, keeper, envelope, now + 7200)).toThrow(/current room/i)
    expect(() => importNodeIntroduction(store, { ...keeper, authoritySk: generateSecretKey() }, envelope, now)).toThrow(/current room/i)
    await expect(createNodeIntroduction(keeper.node, sponsor, sponsor.pubkey, now)).rejects.toThrow(/another person/i)
  })

  it('discards stored introductions when a sponsor is removed or the keeper deletes them', async () => {
    const { store, keeper, sponsor, applicant } = fixture()
    saveNodeSponsors(store, keeper, sponsor.pubkey, now)
    const envelope = await createNodeIntroduction(keeper.node, sponsor, applicant, now)
    importNodeIntroduction(store, keeper, envelope, now)
    saveNodeSponsors(store, keeper, '', now)
    saveNodeSponsors(store, keeper, sponsor.pubkey, now)
    expect(listNodeIntroductions(store, keeper, now)).toEqual([])
    importNodeIntroduction(store, keeper, envelope, now)
    const [entry] = listNodeIntroductions(store, keeper, now)
    removeNodeIntroduction(store, keeper, entry!.id, now)
    expect(listNodeIntroductions(store, keeper, now)).toEqual([])
    importNodeIntroduction(store, keeper, envelope, now)
    forgetNodeRoom(store, keeper.node.room)
    expect(store.keys()).toEqual([])
    expect(listNodeIntroductions(store, keeper, now)).toEqual([])
  })
})


describe('room sponsor groups', () => {
  it('uses reviewed account keys through nested groups and removes stale authority', async () => {
    const { store, keeper, sponsor, applicant } = fixture()
    const scope = { owner: keeper.participant, serviceKey: keeper.node.serviceKey, purpose: 'sponsorship' as const }
    const group = { id: 'crew', name: 'Crew', members: [sponsor.pubkey], groups: [] }
    const parent = { id: 'meeting', name: 'Meeting', members: [], groups: [group.id] }
    saveNodeGroup(store, { owner: scope.owner, serviceKey: scope.serviceKey }, group)
    expect(() => previewRoomSponsorGroup(store, keeper, group.id)).toThrow()
    saveNodeGroup(store, scope, group)
    saveNodeGroup(store, scope, parent)
    const preview = previewRoomSponsorGroup(store, keeper, parent.id)
    expect(preview.members).toEqual([sponsor.pubkey])
    const envelope = await createNodeIntroduction(keeper.node, sponsor, applicant, now)
    const later = localIdentity(generateSecretKey())
    saveNodeGroup(store, scope, { ...group, members: [sponsor.pubkey, later.pubkey] })
    expect(() => saveNodeSponsors(store, keeper, '', now, preview)).toThrow(/changed/i)
    saveNodeSponsors(store, keeper, '', now, previewRoomSponsorGroup(store, keeper, parent.id))
    expect(importNodeIntroduction(store, keeper, envelope, now)).toBe(true)
    removeNodeGroup(store, scope, group.id)
    expect(findNodeIntroduction(store, keeper, applicant, now)).toBeUndefined()
    expect(() => importNodeIntroduction(store, keeper, envelope, now)).toThrow(/sponsor/i)
  })
})
