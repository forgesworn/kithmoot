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
})
