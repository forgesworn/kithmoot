import { describe, expect, it } from 'vitest'
import { presentationFaults } from './performance-presentations.js'

describe('simultaneous presentation playback', () => {
  const one = { presenter: 1, frame: 4090 }
  const two = { presenter: 2, frame: 120 }
  const next = [{ presenter: 1, frame: 20 }, { presenter: 2, frame: 140 }]

  it('checks the other presenter on each sending device and both on a listener', () => {
    expect(presentationFaults(1, [two])).toEqual([])
    expect(presentationFaults(2, [one])).toEqual([])
    expect(presentationFaults(3, next, [one, two])).toEqual([])
    expect(presentationFaults(3, [one])).toEqual([{ presenter: 2, receiver: 3, reason: 'missing' }])
  })

  it('rejects a mismatched marker and two copies of one presenter', () => {
    expect(presentationFaults(3, [one, { presenter: 2, frame: null }])).toEqual([
      { presenter: 2, receiver: 3, reason: 'missing' },
    ])
    expect(presentationFaults(3, [one, one])).toHaveLength(2)
  })

  it('cannot hide a freeze or rewind behind a moving picture', () => {
    for (const frame of [120, 110]) {
      expect(presentationFaults(4, [next[0]!, { presenter: 2, frame }], [one, two])).toEqual([
        { receiver: 4, presenter: 2, reason: 'stalled' },
      ])
    }
  })
})
