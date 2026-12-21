import { describe, expect, it } from 'vitest'
import vectors from './identity-lookalike-v1.json'
import {
  assessIdentityLookalike,
  normaliseIdentityLabel,
  type KnownIdentityContact,
} from '../src/lookalike.js'

const ACCUSATORY = /\b(impostor|imposter|fake|scammer|attacker|fraud|spoof)\b/i

describe('identity-lookalike vectors', () => {
  it.each(vectors.normalisation)('normalises $id', v => {
    const actual = normaliseIdentityLabel(v.raw)
    expect({
      stripped: actual.stripped,
      folded: actual.folded,
      skeleton: actual.skeleton,
      hasInvisibleOrBidi: actual.hasInvisibleOrBidi,
      invisibleCodePoints: actual.invisibleCodePoints,
    }).toEqual({
      stripped: v.stripped,
      folded: v.folded,
      skeleton: v.skeleton,
      hasInvisibleOrBidi: v.hasInvisibleOrBidi,
      invisibleCodePoints: v.invisibleCodePoints,
    })
  })

  it.each(vectors.assessments)('assesses $id', v => {
    const result = assessIdentityLookalike(
      v.contacts as readonly KnownIdentityContact[],
      v.candidate,
    )
    expect(result.status).toBe(v.expectedStatus)
    if ('expectedPreviousName' in v && v.expectedPreviousName !== undefined) {
      expect(result.previousName).toBe(v.expectedPreviousName)
    }
    expect(
      result.matches.map(m => ({
        contactPubkey: m.contactPubkey,
        field: m.field,
        reason: m.reason,
        changedCheckedKey: m.changedCheckedKey,
      })),
    ).toEqual(v.expectedMatches)

    // Non-accusatory wording and actionable difference/verify hint checks.
    for (const text of [result.summary, result.verifyHint, ...result.matches.map(m => m.difference)]) {
      if (text) expect(text).not.toMatch(ACCUSATORY)
    }
    if (result.status === 'warning') {
      expect(result.summary?.length).toBeGreaterThan(0)
      expect(result.verifyHint?.length).toBeGreaterThan(0)
      for (const m of result.matches) expect(m.difference.length).toBeGreaterThan(0)
    }
  })
})
