import { expect, it } from 'vitest'
import { fleetwingProgress, recordFrameProgress } from './fleetwing-progress.js'

it('keeps only valid per-receiver frame counts across replacements', () => {
  const a = {} as RTCRtpReceiver, b = {} as RTCRtpReceiver
  const pc = { getReceivers: () => [a] } as unknown as RTCPeerConnection
  expect(fleetwingProgress(pc)).toBeUndefined()
  recordFrameProgress(a, 'camera', 12, 1)
  recordFrameProgress(b, 'camera', 22, 0)
  recordFrameProgress(a, 'camera', NaN, 2)
  recordFrameProgress(a, 'camera', 10, -1)
  expect(fleetwingProgress(pc)).toEqual([{ role: 'camera', accepted: 12, rejected: 1, sampledAt: expect.any(Number) }])
  recordFrameProgress(a, 'camera', 15, 3)
  expect(fleetwingProgress(pc)?.[0]?.rejected).toBe(3)
})
