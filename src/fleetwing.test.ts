import { expect, it, vi } from 'vitest'
import { pairBinding, type FleetwingConnection } from './fleetwing.js'
import { validSignalExtensions, type SignalBody } from './signal.js'
import { IMPOLITE, POLITE, SlotPair, slotTrack, settle } from '../test/slot-pair.js'

const id = '1'.repeat(32), a = 'a'.repeat(32), b = 'b'.repeat(32)
const binding = pairBinding(id, 7, POLITE, a, IMPOLITE, b)

it('requires the exact session and description shape', () => {
  expect(pairBinding(id, 7, IMPOLITE, b, POLITE, a)).toBe(binding)
  expect(pairBinding(id, 8, POLITE, a, IMPOLITE, b)).not.toBe(binding)
  expect(pairBinding(id, 7, POLITE, b, IMPOLITE, a)).not.toBe(binding)
  const offer: SignalBody = { type: 'offer', roomId: 'r', gen: 1, conn: 'a'.repeat(16), fleetwing: binding, fleetwingGrant: 'b'.repeat(704) }
  expect(validSignalExtensions(offer)).toBe(true)
  for (const changes of [{ gen: undefined }, { conn: undefined }, { fleetwing: undefined }, { fleetwingGrant: undefined },
    { fleetwingGrant: 'b'.repeat(703) }, { fleetwing: 'other' }, { type: 'ice' as const }]) {
    expect(validSignalExtensions({ ...offer, ...changes })).toBe(false)
  }
})

it('protects slots in both directions, ignores old joins and never downgrades', async () => {
  const connections: FleetwingConnection[] = []
  const pair = new SlotPair({ fleetwing: { binding, create() {
    const entry = { grant: String(connections.length).repeat(704), install: vi.fn(), accept: vi.fn(), close: vi.fn() }
    connections.push(entry)
    return entry
  } } })
  try {
    await pair.polite.start([slotTrack('mic')])
    await settle()
    expect(connections).toHaveLength(2)
    for (const [i, entry] of connections.entries()) {
      expect(entry.accept).toHaveBeenCalledWith(connections[1 - i].grant)
      // The track event and slot binding can both announce one transceiver.
      const roles = new Map(vi.mocked(entry.install).mock.calls)
      expect([...roles.keys()].sort()).toEqual(['camera', 'mic', 'screen', 'screen-audio'])
      expect(new Set(roles.values()).size).toBe(4)
    }
    await pair.connect()
    await pair.impolite.start([slotTrack('screen')])
    const offer = pair.sent.find(item => item.body.type === 'offer')!.body
    await pair.impolite.handleSignal({ ...offer, gen: 3, fleetwing: pairBinding(id, 8, POLITE, a, IMPOLITE, b) })
    await pair.impolite.handleSignal({ type: 'offer', roomId: 'r', sdp: 'legacy' })
    await settle()
    expect(pair.downgrades).toHaveLength(0)
    expect(connections).toHaveLength(2)
    expect(pair.sent.every(s => s.body.fleetwing === binding)).toBe(true)
    expect(pair.since(0, 'ice').every(s => !s.body.fleetwingGrant)).toBe(true)
    pair.polite.rebuild()
    await settle(16)
    expect(connections).toHaveLength(4)
    expect(connections[2].grant).not.toBe(connections[0].grant)
  } finally { pair.close() }
  for (const entry of connections) expect(entry.close).toHaveBeenCalledOnce()
})

it('closes before signalling if one sender cannot be protected', async () => {
  const close = vi.fn()
  const pair = new SlotPair({ fleetwing: { binding, create: () => ({
    grant: '0'.repeat(704), accept() {}, install(role) { if (role === 'screen') throw Error('refused') }, close,
  }) } })
  try {
    await expect(pair.polite.start([slotTrack('camera')])).rejects.toThrow('refused')
    expect(close).toHaveBeenCalledOnce()
    expect(pair.sent).toHaveLength(0)
    expect(pair.connections('polite')[0].closed).toBe(true)
  } finally { pair.close() }
})

it.each([false, true])('converges after crossed signed restarts (polite offer lost: %s)', async loseOffer => {
  let grant = 0
  const pair = new SlotPair({ fleetwing: { binding, create: () => ({
    grant: String(++grant).repeat(704), accept() {}, install() {}, close() {},
  }) }, iceRestart: { graceMs: 100 } })
  try {
    await pair.polite.start([slotTrack('mic')])
    await settle()
    await pair.connect()
    pair.clock.advance(300)
    await settle()
    const mark = pair.sent.length
    pair.cut = ({ from, body }) => loseOffer && from === 'polite' && body.type === 'offer' && !!body.restart
    pair.polite.healStalledNegotiation()
    pair.impolite.healStalledNegotiation()
    await settle(20)
    expect(pair.since(mark, 'offer').filter(s => s.body.restart)).toHaveLength(2)
    pair.cut = () => false
    await pair.connect()
    pair.clock.advance(50)
    await settle()
    pair.clock.advance(250)
    await settle()
    for (const side of ['polite', 'impolite'] as const) {
      expect(pair.of(side).generation).toBe(2)
      expect(pair.of(side).queueDepth).toBe(0)
      expect(pair.live(side).signalingState).toBe('stable')
      expect(pair.live(side).getTransceivers()).toHaveLength(4)
      expect(pair.connections(side)[0].closed).toBe(true)
    }
    const recovered = pair.sent.length
    pair.live('polite').setConnectionState('disconnected')
    pair.clock.advance(110)
    await settle()
    expect(pair.since(recovered, 'offer').map(s => s.body.restart)).toEqual([true])
    expect(pair.since(recovered, 'answer')).toHaveLength(1)
    expect(pair.since(mark).every(s => s.body.fleetwing === binding)).toBe(true)
    expect(pair.downgrades).toEqual([])
  } finally { pair.close() }
})
