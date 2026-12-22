import { describe, expect, it } from 'vitest'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { deriveRoom } from './room.js'
import { createDeviceCredential } from './credential.js'
import { localIdentity } from './identity.js'
import { decodeRosterEvent, encodeRosterEvent } from './roster.js'
import { RoomSession } from './session.js'
import { SimRelay, SimTransport } from '../test/sim-relay.js'
import type { RosterEntry } from './types.js'

const NOW = 1_800_000_000

describe('agent fileCapabilities wire round-trip', () => {
  it('encodes and sanitises fileCapabilities on agent roster entries and drops them on non-agents', async () => {
    const { roomId, roomKey } = deriveRoom(new Uint8Array(32).fill(41))
    const deviceSk = generateSecretKey()
    const credential = await createDeviceCredential({
      identity: localIdentity(generateSecretKey()),
      devicePubkey: getPublicKey(deviceSk),
      roomId,
      expiresAt: NOW + 7200,
    })

    const base: RosterEntry = {
      participant: credential.pubkey,
      device: getPublicKey(deviceSk),
      credential,
      tracks: [],
      claims: {},
      updatedAt: NOW,
      name: 'Tally',
    }

    const agentEvent = encodeRosterEvent({
      ...base,
      agent: true,
      fileCapabilities: { accepts: ['TEXT/PLAIN; charset=utf-8', 'image/*', 'not-a-mime'], maxBytes: 4096, updatedAt: NOW - 5 },
    }, { roomId, roomKey, deviceSk, envelope: 2 })
    const decodedAgent = decodeRosterEvent(agentEvent, { roomId, roomKey, now: NOW })
    expect(decodedAgent?.fileCapabilities).toEqual({
      accepts: ['text/plain', 'image/*'],
      maxBytes: 4096,
      updatedAt: NOW - 5,
    })

    const humanEvent = encodeRosterEvent({
      ...base,
      agent: false,
      fileCapabilities: { accepts: ['text/plain'], updatedAt: NOW - 5 },
    }, { roomId, roomKey, deviceSk, envelope: 2 })
    const decodedHuman = decodeRosterEvent(humanEvent, { roomId, roomKey, now: NOW })
    expect(decodedHuman?.fileCapabilities).toBeUndefined()
  })

  it('propagates live fileCapabilities updates across RoomSession participants', async () => {
    const secret = new Uint8Array(32).fill(42)
    const relay = new SimRelay()
    const clock = { time: NOW }
    const agent = new RoomSession({
      transport: new SimTransport(relay),
      secret,
      identity: localIdentity(generateSecretKey()),
      deviceSk: generateSecretKey(),
      name: 'Tally',
      agent: true,
      fileCapabilities: { accepts: ['text/plain'], maxBytes: 2048, updatedAt: NOW - 10 },
      now: () => clock.time,
      announceJitterMs: 0,
    })
    const person = new RoomSession({
      transport: new SimTransport(relay),
      secret,
      identity: localIdentity(generateSecretKey()),
      deviceSk: generateSecretKey(),
      name: 'Ada',
      now: () => clock.time,
      announceJitterMs: 0,
    })
    const settle = () => new Promise(r => setTimeout(r, 20))
    try {
      await person.join([], {})
      await agent.join([], {})
      await settle()
      const initial = person.participants().find(v => v.participant === agent.participant)
      expect(initial?.fileCapabilities).toEqual({ accepts: ['text/plain'], maxBytes: 2048, updatedAt: NOW - 10 })

      clock.time += 30
      await agent.setFileCapabilities({ accepts: ['text/plain', 'image/*'], maxBytes: 8192, updatedAt: clock.time })
      await settle()
      const updated = person.participants().find(v => v.participant === agent.participant)
      expect(updated?.fileCapabilities).toEqual({ accepts: ['text/plain', 'image/*'], maxBytes: 8192, updatedAt: clock.time })
    } finally {
      agent.leave()
      person.leave()
    }
  })
})
