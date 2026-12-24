import { afterEach, describe, expect, it } from 'vitest'
import { generateSecretKey } from 'nostr-tools/pure'
import { localIdentity } from '../../src/identity.js'
import { RoomSession } from '../../src/session.js'
import { SimRelay, SimTransport } from '../../test/sim-relay.js'
import { joinedChat } from './session-chat.js'

const NOW = 1_800_000_000
const opened = new Set<RoomSession>()

afterEach(async () => {
  const sessions = [...opened]
  opened.clear()
  await Promise.all(sessions.map(session => session.leave().catch(() => {})))
})

describe('joinedChat', () => {
  it('returns undefined when no session exists', () => {
    expect(joinedChat(undefined)).toBeUndefined()
  })

  it('returns undefined before a real RoomSession joins, then returns chat after join()', async () => {
    const relay = new SimRelay()
    const session = new RoomSession({
      transport: new SimTransport(relay),
      secret: new Uint8Array(32).fill(19),
      identity: localIdentity(generateSecretKey()),
      deviceSk: generateSecretKey(),
      now: () => NOW,
      announceJitterMs: 0,
    })
    opened.add(session)

    expect(() => session.chat).toThrow('join the room before using chat')
    expect(joinedChat(session)).toBeUndefined()

    await session.join([], {})

    expect(joinedChat(session)).toBe(session.chat)
  })

  it('rethrows unrelated errors from the chat getter', () => {
    const broken = {
      get chat(): never {
        throw new Error('unexpected failure')
      },
    }

    expect(() => joinedChat(broken)).toThrow('unexpected failure')
  })
})
