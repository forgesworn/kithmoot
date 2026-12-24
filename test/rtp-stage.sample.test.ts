import { expect, it, vi } from 'vitest'
import { playoutReport } from './rtp-stage.sample.js'

function report(state: string, responsesReceived: number, candidate = 'r', kind = 'relay') {
  return new Map([
    ['t', { type: 'transport', selectedCandidatePairId: 'p' }],
    ['p', { type: 'candidate-pair', localCandidateId: 'l', remoteCandidateId: candidate, state, responsesReceived }],
    ['l', { type: 'local-candidate', candidateType: 'relay' }],
    [candidate, { type: 'remote-candidate', candidateType: kind }],
  ]) as unknown as RTCStatsReport
}

it('requires successful consent on the same selected relay before counting playout', async () => {
  vi.useFakeTimers()
  try {
    for (const scenario of ['ready', 'confirmed', 'changed', 'stale', 'missing', 'lost', 'direct', 'aborted', 'hung', 'pending']) {
      const life = new AbortController()
      const next = report(scenario === 'pending' ? 'in-progress' : 'succeeded', scenario === 'stale' ? 7 : 8,
        scenario === 'changed' ? 'different' : 'r')
      const getStats = vi.fn(async () => next)
      if (scenario === 'hung') getStats.mockImplementation(() => new Promise(() => {}))
      if (scenario === 'missing') getStats.mockResolvedValueOnce(new Map() as RTCStatsReport)
      else if (scenario !== 'ready') getStats.mockResolvedValueOnce(report('in-progress', 7, 'r', scenario === 'direct' ? 'host' : 'relay'))
      const peer = { connectionState: 'connected', iceConnectionState: 'connected', getStats } as unknown as RTCPeerConnection
      const read = playoutReport(peer, life.signal)
      const passed = scenario === 'ready' || scenario === 'confirmed'
      const result = passed ? expect(read).resolves.toEqual({ stats: next, retries: Number(scenario === 'confirmed') })
        : expect(read).rejects.toThrow()
      await vi.advanceTimersByTimeAsync(10)
      if (scenario === 'aborted') life.abort()
      if (scenario === 'lost') Object.assign(peer, { iceConnectionState: 'disconnected' })
      await vi.advanceTimersByTimeAsync(300)
      await result
      if (['missing', 'direct', 'aborted', 'ready'].includes(scenario)) expect(getStats).toHaveBeenCalledTimes(1)
      expect(getStats.mock.calls.length).toBeLessThanOrEqual(5)
    }
  } finally { vi.useRealTimers() }
})
