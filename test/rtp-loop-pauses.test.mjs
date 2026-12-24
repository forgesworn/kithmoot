import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { loopPauses } from './rtp-loop-pauses.mjs'

test('observes a late wake-up with process deltas relative to this phase', () => {
  let at = 800
  const usage = () => ({ userCPUTime: at * 10, systemCPUTime: at * 5,
    majorPageFault: Math.floor(at / 1000), involuntaryContextSwitches: at / 100 })
  const stop = loopPauses(at, () => at, usage)
  at = 4000
  assert.deepEqual(stop(), [{ endMs: 3200, gapMs: 3200, cpuMs: 48, majorFaults: 4, preemptions: 32 }])
})

test('ignores ordinary 25 ms sampling intervals', () => {
  const stop = loopPauses(800, () => 825)
  assert.deepEqual(stop(), [])
})
