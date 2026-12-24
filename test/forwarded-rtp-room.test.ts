import { readFileSync } from 'node:fs'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { expect, it, vi } from 'vitest'
import { initSync } from '../app/src/vendor/fleetwing/forgesworn_sframe.js'
import { openApprovedRtp, type RtpRoomApproval } from '../app/src/forwarded-rtp-room.js'
import { RoomSession } from '../src/session.js'
import { localIdentity } from '../src/identity.js'
import { SimRelay, SimTransport } from './sim-relay.js'

initSync({ module: readFileSync('app/src/vendor/fleetwing/forgesworn_sframe_bg.wasm') })

it('retires live grants on departure, same-device return, a new participant and room or route withdrawal', async () => {
  const relay = new SimRelay()
  const operator = getPublicKey(generateSecretKey())
  const keys = Array.from({ length: 4 }, () => generateSecretKey())
  const sessions = keys.map(deviceSk => new RoomSession({
    transport: new SimTransport(relay, { once: true }), deviceSk, secret: new Uint8Array(32).fill(40),
    identity: localIdentity(generateSecretKey()), announceJitterMs: 0,
    fleetwing: () => { throw Error('The ordinary mesh must stay idle') },
  }))
  const [a, b, c, d] = sessions
  const call = { id: '12'.repeat(16), since: Math.floor(Date.now() / 1000) }
  const lifetime = new AbortController(), link = new AbortController()
  const route = { policy: 'relay' as const, operator, signal: link.signal }
  const snapshot = (generation: number): RtpRoomApproval => ({
    room: a.roomId, epoch: a.epoch, call: call.id, operator, signal: lifetime.signal,
    generation: generation.toString(16).padStart(32, '0'),
    members: [a, b, c].map((s, i) => ({
      profile: 'signed-rtp-v1', participant: s.participant, device: s.device, sid: s.sid, join: s.callJoin!,
      tracks: { mic: String(i + 1).repeat(32), camera: String(i + 4).repeat(32) },
    })),
  })
  try {
    for (const room of sessions) await room.join([], {})
    for (const room of [a, b, c]) await room.setCall(call)
    await vi.waitFor(() => expect(a.participants().filter(p => p.call)).toHaveLength(3))
    const first = snapshot(1)
    expect(() => openApprovedRtp(a, first, { ...route, operator: d.device })).toThrow()
    expect(() => openApprovedRtp(a, { ...first, epoch: a.epoch + 1 }, route)).toThrow()
    const group = [a, b, c].map(s => openApprovedRtp(s, first, route))
    const envelopes = group.map((g, i) => g.publish(keys[i]))
    expect(() => group[1].transform(a.device, 'mic')).toThrow()
    for (const [i, g] of group.entries()) {
      for (const [j, events] of envelopes.entries()) if (i !== j) {
        expect(g.receive(events.get(sessions[i].device)!, keys[i])).toBe(true)
      }
    }
    const send = group[0].transform(a.device, 'mic')
    const hear = group[1].transform(a.device, 'mic')
    const packet = send(new ArrayBuffer(48))
    expect(hear(packet).byteLength).toBe(48)
    await c.setCall(null)
    await vi.waitFor(() => expect(group.every(g => g.signal.aborted)).toBe(true))
    expect(() => send(new ArrayBuffer(48))).toThrow()
    expect(() => hear(packet)).toThrow()
    await c.setCall(call)
    await vi.waitFor(() => expect(a.participants().filter(p => p.call)).toHaveLength(3))
    expect(() => openApprovedRtp(a, first, route)).toThrow()
    const again = openApprovedRtp(a, snapshot(2), route)
    expect(again.receive(envelopes[1].get(a.device)!, keys[0])).toBe(false)
    // Somebody new may wait outside without ending what the others have.
    await d.setCall(call)
    await vi.waitFor(() => expect(a.participants().filter(p => p.call)).toHaveLength(4))
    expect(again.verify()).toBe(true)
    expect(again.receive(envelopes[1].get(a.device)!, keys[0])).toBe(false)
    await d.setCall(null)
    await vi.waitFor(() => expect(a.participants().filter(p => p.call)).toHaveLength(3))
    expect(again.verify()).toBe(true)
    again.close()
    const third = openApprovedRtp(a, snapshot(3), route)
    link.abort()
    expect(third.signal.aborted).toBe(true)
    const fourth = openApprovedRtp(a, snapshot(4), { ...route, signal: new AbortController().signal })
    lifetime.abort()
    expect(fourth.signal.aborted).toBe(true)
  } finally {
    lifetime.abort()
    await Promise.all(sessions.map(s => s.leave()))
  }
}, 15000)
