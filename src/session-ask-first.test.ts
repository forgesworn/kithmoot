// A room that changed to asking first, after a link whose admission handed
// out its epoch-0 key without anybody being asked. Holding that key proves
// nothing from then on, so no member's desk may hand anybody the new epoch,
// and the authority's own desk hands it only to people the room knows.
import { describe, expect, it } from 'vitest'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { SimRelay, SimTransport } from '../test/sim-relay.js'
import { EpochUnreachableError, RoomSession } from './session.js'
import { localIdentity } from './identity.js'
import { hostRoomEpoch } from './epoch.js'
import { deriveRoom } from './room.js'

const NOW = 1_800_000_000
const now = () => NOW
const SECRET = new Uint8Array(32).fill(41)

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0))
}

function member(relay: SimRelay, name: string, authority: string, extra: Partial<ConstructorParameters<typeof RoomSession>[0]> = {}) {
  return new RoomSession({
    transport: new SimTransport(relay),
    secret: SECRET,
    identity: localIdentity(generateSecretKey()),
    deviceSk: generateSecretKey(),
    name,
    now,
    announceJitterMs: 0,
    authority,
    epochSettleMs: 0,
    memberEpochJitterMs: 0,
    epochRequestTimeoutMs: 15_000,
    ...extra,
  } as ConstructorParameters<typeof RoomSession>[0])
}

describe('a room that changed to asking first', () => {
  it('no member desk hands a holder of the old key the new epoch', async () => {
    const relay = new SimRelay({ replay: true })
    const authoritySk = generateSecretKey()
    const authority = getPublicKey(authoritySk)
    const maker = member(relay, 'Maker', authority)
    const alice = member(relay, 'Alice', authority)
    await maker.join([], {})
    await alice.join([], {})
    await settle()
    // The change: every desk shuts before the room moves on, removing nobody.
    maker.stopMemberEpochDesk()
    alice.stopMemberEpochDesk()
    await maker.rekey({ authoritySk, scheduled: true })
    await settle()
    expect(alice.epoch).toBe(1)
    await maker.leave()

    // Somebody a stale device let in with the old link holds the epoch-0
    // key and nothing else. Alice is in step and online, and says nothing.
    const stranger = member(relay, 'Stranger', authority, { epochRequestTimeoutMs: 400 })
    await expect(stranger.join([], {})).rejects.toBeInstanceOf(EpochUnreachableError)
    expect(alice.participants().map((v) => v.name)).toEqual(['Alice'])
    await alice.leave()
  }, 30_000)

  it('the authority desk hands the epoch to a known member who missed the change, and asks about anybody else', async () => {
    const relay = new SimRelay({ replay: true })
    const authoritySk = generateSecretKey()
    const authority = getPublicKey(authoritySk)
    const maker = member(relay, 'Maker', authority)
    const bobIdentity = localIdentity(generateSecretKey())
    const bob = member(relay, 'Bob', authority, { identity: bobIdentity })
    await maker.join([], {})
    await bob.join([], {})
    await settle()
    // Bob was here, then went offline before the change.
    await bob.leave()
    maker.stopMemberEpochDesk()
    await maker.rekey({ authoritySk })
    await settle()
    const asked: string[] = []
    const desk = hostRoomEpoch({
      transport: new SimTransport(relay),
      replyDelayMs: [0, 0],
      roomId: maker.roomId,
      authoritySk,
      roomKey: deriveRoom(SECRET).roomKey,
      current: () => maker.currentEpoch(),
      removed: () => maker.removed,
      known: (p) => maker.knows(p),
      requireKnown: true,
      onUnknown: (request) => { asked.push(request.participant) },
      now,
    })
    try {
      // Bob comes back on the same device with the old key: known, so in.
      const back = member(relay, 'Bob', authority, { identity: bobIdentity })
      await back.join([], {})
      await settle()
      expect(back.epoch).toBe(1)
      await back.leave()

      // A stranger with the old key is not, removal or none; the maker is asked.
      const strangerIdentity = localIdentity(generateSecretKey())
      const stranger = member(relay, 'Stranger', authority, { identity: strangerIdentity, epochRequestTimeoutMs: 400 })
      await expect(stranger.join([], {})).rejects.toBeInstanceOf(EpochUnreachableError)
      expect(asked).toContain(strangerIdentity.pubkey)
    } finally {
      desk.close()
      await maker.leave()
    }
  }, 30_000)
})
