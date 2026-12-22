import { describe, expect, it, vi } from 'vitest'
import { StandbyRoute } from './standby-route.js'

function call() {
  const route = new StandbyRoute()
  const pc = { connectionState: 'connected', signalingState: 'stable' } as RTCPeerConnection
  const restart = vi.fn(() => route.restarting(pc)), settled = vi.fn()
  const sample = (changes = {}, local = 'relay') => {
    const pair = {
      type: 'candidate-pair', id: 'a', localCandidateId: 'local', nominated: true, state: 'in-progress',
      timestamp: 5000, lastPacketReceivedTimestamp: 2200, consentRequestsSent: 11,
      responsesReceived: 6, requestsReceived: 5, bytesReceived: 12345, ...changes,
    }
    return [{ type: 'transport', selectedCandidatePairId: pair.id }, pair,
      { type: 'local-candidate', id: 'local', candidateType: local }]
  }
  route.watch(pc, restart, settled)
  route.update(pc, sample({ timestamp: 3000, consentRequestsSent: 7, state: 'succeeded' }))
  return { route, pc, restart, settled, sample }
}

describe('approved standby route', () => {
  it.each(['connected', 'disconnected'])('switches once while %s and settles only on a working replacement', connectionState => {
    const { pc, route, restart, settled, sample } = call()
    Object.assign(pc, { connectionState })
    route.update(pc, sample())
    route.update(pc, sample({ timestamp: 7000, consentRequestsSent: 22 }))
    expect(restart).toHaveBeenCalledTimes(1)
    Object.assign(pc, { connectionState: 'connected' })
    route.update(pc, sample({ state: 'succeeded' }))
    route.update(pc, sample({ id: 'b' }))
    expect(settled).not.toHaveBeenCalled()
    route.update(pc, sample({ state: 'succeeded', id: 'b' }))
    route.update(pc, sample({ state: 'succeeded', id: 'b' }))
    expect(settled).toHaveBeenCalledTimes(1)
  })

  it.each([
    { state: 'succeeded' }, { id: 'b' }, { nominated: false }, { consentRequestsSent: 10 },
    { consentRequestsSent: Infinity }, { consentRequestsSent: undefined }, { responsesReceived: 7 },
    { requestsReceived: 6 }, { bytesReceived: 12346 }, { lastPacketReceivedTimestamp: 2300 },
    { timestamp: 4600 }, { timestamp: 2900 }, { timestamp: 7000 }, { lastPacketReceivedTimestamp: NaN },
  ])('leaves incomplete, active or transient samples alone %j', changes => {
    const { pc, route, restart, sample } = call()
    route.update(pc, sample(changes))
    expect(restart).not.toHaveBeenCalled()
  })

  it('requires consecutive observations on a single selected relay pair', () => {
    for (const kind of ['host', 'multiple', 'missing', 'negotiating']) {
      const { pc, route, restart, sample } = call()
      const stats = sample({}, kind === 'host' ? 'host' : 'relay')
      if (kind === 'multiple') stats.push(stats[0]!)
      if (kind === 'negotiating') Object.assign(pc, { signalingState: 'have-local-offer' })
      route.update(pc, kind === 'missing' ? [] : stats)
      Object.assign(pc, { signalingState: 'stable' })
      route.update(pc, sample())
      expect(restart).not.toHaveBeenCalled()
    }
  })

  it('leaves native recovery in charge once it starts', () => {
    const { pc, route, restart, sample } = call()
    route.restarting(pc)
    route.update(pc, sample())
    expect(restart).not.toHaveBeenCalled()
  })

  it('flags suspected stalls for fast re-probing and switches once silence reaches 1.95 s with unanswered consents', () => {
    const { pc, route, restart, sample } = call()
    // Healthy traffic clears suspect state.
    expect(route.update(pc, sample({ timestamp: 3500, lastPacketReceivedTimestamp: 3480, bytesReceived: 15000, responsesReceived: 7, requestsReceived: 6, consentRequestsSent: 8, state: 'succeeded' }))).toBe(false)
    // Traffic stops at t=3480; at t=4500 (1020 ms quiet) it is suspected, not yet switched.
    expect(route.update(pc, sample({ timestamp: 4500, lastPacketReceivedTimestamp: 3480, bytesReceived: 15000, responsesReceived: 7, requestsReceived: 6, consentRequestsSent: 9, state: 'in-progress' }))).toBe(true)
    expect(restart).not.toHaveBeenCalled()
    // Fast re-probe at t=5000 (1520 ms quiet, like a 1.5 s brief pause): still suspected, must not switch yet.
    expect(route.update(pc, sample({ timestamp: 5000, lastPacketReceivedTimestamp: 3480, bytesReceived: 15000, responsesReceived: 7, requestsReceived: 6, consentRequestsSent: 10, state: 'in-progress' }))).toBe(true)
    expect(restart).not.toHaveBeenCalled()
    // Fast re-probe at t=5450 (1970 ms quiet, 3 unanswered consents since baseline at t=3500): switches now.
    expect(route.update(pc, sample({ timestamp: 5450, lastPacketReceivedTimestamp: 3480, bytesReceived: 15000, responsesReceived: 7, requestsReceived: 6, consentRequestsSent: 11, state: 'in-progress' }))).toBe(false)
    expect(restart).toHaveBeenCalledTimes(1)
  })

  it('clears a suspected stall without switching when a 1.5 s pause resumes', () => {
    const { pc, route, restart, sample } = call()
    expect(route.update(pc, sample({ timestamp: 3500, lastPacketReceivedTimestamp: 3480, bytesReceived: 15000, responsesReceived: 7, requestsReceived: 6, consentRequestsSent: 8, state: 'succeeded' }))).toBe(false)
    expect(route.update(pc, sample({ timestamp: 4700, lastPacketReceivedTimestamp: 3480, bytesReceived: 15000, responsesReceived: 7, requestsReceived: 6, consentRequestsSent: 10, state: 'in-progress' }))).toBe(true)
    expect(route.update(pc, sample({ timestamp: 5150, lastPacketReceivedTimestamp: 3480, bytesReceived: 15000, responsesReceived: 7, requestsReceived: 6, consentRequestsSent: 11, state: 'in-progress' }))).toBe(true)
    expect(restart).not.toHaveBeenCalled()
    // Packets resume before the 1.95 s threshold.
    expect(route.update(pc, sample({ timestamp: 5300, lastPacketReceivedTimestamp: 5280, bytesReceived: 16200, responsesReceived: 8, requestsReceived: 7, consentRequestsSent: 11, state: 'succeeded' }))).toBe(false)
    expect(restart).not.toHaveBeenCalled()
  })
})
