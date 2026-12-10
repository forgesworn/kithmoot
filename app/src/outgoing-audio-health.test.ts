import { describe, expect, it } from 'vitest'
import { finding, supportSummary } from './diagnostics.js'
import { OUTGOING_MIN_MEASURED_S, OUTGOING_SKIPS_PROBLEM, outgoingAudioOutcome } from './outgoing-audio-health.js'

describe('outgoing audio outcome', () => {
  it('says nothing without enough measured input', () => {
    expect(outgoingAudioOutcome(undefined)).toBeUndefined()
    expect(outgoingAudioOutcome({ count: 0, silentMs: 0, measuredSeconds: OUTGOING_MIN_MEASURED_S - 1 })).toBeUndefined()
    expect(outgoingAudioOutcome({ count: 5, silentMs: 45, measuredSeconds: Number.NaN })).toBeUndefined()
  })

  it('passes a microphone with no skips', () => {
    const outcome = outgoingAudioOutcome({ count: 0, silentMs: 0, measuredSeconds: 60 })!
    expect(outcome.outcome).toBe('passed')
    expect(outcome.code).toBe('CALL_MIC_STEADY')
    expect(outcome.figures).toBeUndefined()
  })

  it('passes a skip or two, and says what they were', () => {
    const once = outgoingAudioOutcome({ count: 1, silentMs: 8.7, measuredSeconds: 60 })!
    expect(once.outcome).toBe('passed')
    expect(once.code).toBe('CALL_MIC_FEW_SKIPS')
    expect(once.happened).toContain('skipped once')
    expect(once.happened).toContain('In Chrome-based browsers and the desktop app, each one can also leave you heard about 10 ms later')
    expect(outgoingAudioOutcome({ count: 2, silentMs: 17.4, measuredSeconds: 60 })!.happened).toContain('skipped twice')
  })

  it('asks for attention from the threshold, with a next step and figures', () => {
    const outcome = outgoingAudioOutcome({ count: OUTGOING_SKIPS_PROBLEM + 4, silentMs: 61.2, measuredSeconds: 75 })!
    expect(outcome.outcome).toBe('problem')
    expect(outcome.code).toBe('CALL_MIC_SKIPPING')
    expect(outcome.happened).toContain(`skipped ${OUTGOING_SKIPS_PROBLEM + 4} times`)
    expect(outcome.next).toContain('leave the call and join again')
    expect(outcome.figures).toEqual({ skips: OUTGOING_SKIPS_PROBLEM + 4, silentMs: 61 })
  })
})

describe('support summary with outgoing figures', () => {
  it('carries the skip count and the silence', () => {
    const outcome = outgoingAudioOutcome({ count: 4, silentMs: 34.7, measuredSeconds: 92 })!
    const summary = supportSummary('1.0.0', 'Web', [{ ...finding('outgoing', outcome.outcome, outcome.code, outcome.happened, outcome.next), figures: outcome.figures }])
    expect(summary).toContain('Outgoing audio: Needs attention (CALL_MIC_SKIPPING) · since the microphone opened: 4 skips, 35 ms silent')
  })

  it('drops figures that are not numbers', () => {
    const result = { ...finding('outgoing', 'problem', 'CALL_MIC_SKIPPING', 'Skipped.'), figures: { skips: 'Sam' as unknown as number, silentMs: 3 } }
    const summary = supportSummary('1.0.0', 'Web', [result])
    expect(summary).toContain('Outgoing audio: Needs attention (CALL_MIC_SKIPPING)')
    expect(summary).not.toContain('Sam')
  })

  it('leaves a passed microphone out', () => {
    const outcome = outgoingAudioOutcome({ count: 1, silentMs: 8.7, measuredSeconds: 60 })!
    const summary = supportSummary('1.0.0', 'Web', [{ ...finding('outgoing', outcome.outcome, outcome.code, outcome.happened), figures: outcome.figures }])
    expect(summary).not.toContain('Outgoing audio')
  })
})
