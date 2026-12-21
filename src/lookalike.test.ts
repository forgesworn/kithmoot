import { describe, expect, it } from 'vitest'
import {
  assessIdentityLookalike,
  authorisedLookalikeContacts,
  normaliseIdentityLabel,
  type KnownIdentityContact,
} from './lookalike.js'

const ADA = 'a'.repeat(64)
const BOB = 'b'.repeat(64)
const CAI = 'c'.repeat(64)
const DAN = 'd'.repeat(64)

describe('identity lookalike engine', () => {
  it('describes exact character difference for Cyrillic confusables', () => {
    const contacts: KnownIdentityContact[] = [
      { pubkey: ADA, name: 'Alice', source: 'verified', checked: true, checkedAt: 1_700_000_000 },
    ]
    const result = assessIdentityLookalike(contacts, { pubkey: BOB, name: '\u0410lice' })
    expect(result.status).toBe('warning')
    expect(result.matches).toHaveLength(1)
    expect(result.matches[0]!.difference).toContain('U+0410')
    expect(result.matches[0]!.difference).toContain('Alice')
    expect(result.verifyHint).toContain('verify')
  })

  it('lists exact invisible and bidi code points in the difference explanation', () => {
    const contacts: KnownIdentityContact[] = [
      { pubkey: ADA, name: 'Ada', source: 'verified', checked: true, checkedAt: 1_700_000_000 },
    ]
    const result = assessIdentityLookalike(contacts, { pubkey: BOB, name: 'A\u200bda\u202e' })
    expect(result.status).toBe('warning')
    expect(result.matches[0]!.reason).toBe('invisible-marks')
    expect(result.matches[0]!.difference).toContain('U+200B')
    expect(result.matches[0]!.difference).toContain('U+202E')
  })

  it('distinguishes unsigned or unproved requests in the exact-name difference text', () => {
    const contacts: KnownIdentityContact[] = [
      { pubkey: ADA, name: 'Ada', source: 'verified', checked: true, checkedAt: 1_700_000_000 },
    ]
    const result = assessIdentityLookalike(contacts, { name: 'Ada' })
    expect(result.status).toBe('warning')
    expect(result.matches[0]!.difference).toContain('no verified account key')
  })

  it('never merges two genuine namesakes when both keys are authorised contacts', () => {
    const contacts: KnownIdentityContact[] = [
      { pubkey: ADA, name: 'Sam', source: 'verified', checked: true, checkedAt: 1_700_000_000 },
      { pubkey: BOB, name: 'Sam', source: 'card', checked: false, checkedAt: 1_700_000_100 },
    ]
    const first = assessIdentityLookalike(contacts, { pubkey: ADA, name: 'Sam' })
    const second = assessIdentityLookalike(contacts, { pubkey: BOB, name: 'Sam' })
    expect(first.status).toBe('known')
    expect(first.knownContact?.pubkey).toBe(ADA)
    expect(first.matches).toEqual([])
    expect(second.status).toBe('known')
    expect(second.knownContact?.pubkey).toBe(BOB)
    expect(second.matches).toEqual([])
  })

  it('reports known-renamed calmly when a known key uses a new name', () => {
    const contacts: KnownIdentityContact[] = [
      { pubkey: ADA, name: 'Ada', source: 'verified', checked: true, checkedAt: 1_700_000_000 },
    ]
    const result = assessIdentityLookalike(contacts, { pubkey: ADA, name: 'Ada Lovelace' })
    expect(result.status).toBe('known-renamed')
    expect(result.previousName).toBe('Ada')
    expect(result.summary).toContain('Ada')
    expect(result.summary).toContain('Ada Lovelace')
    expect(result.matches).toEqual([])
  })

  it('collects only authorised contacts, dropping revoked/lapsed/unavailable Signet grants and blocked keys', () => {
    const contacts = authorisedLookalikeContacts({
      selfPubkey: DAN,
      blocked: new Set([BOB]),
      verified: [
        { participant: ADA, name: 'Ada', verifiedAt: 1_700_000_000 },
        { participant: BOB, name: 'Blocked Bob', verifiedAt: 1_700_000_050 },
      ],
      signet: {
        status: 'revoked',
        contacts: [{ pubkey: CAI, name: 'Revoked Signet Cai', checked: true }],
      },
      cards: [{ pubkey: CAI, name: 'Card Cai', readAt: 1_700_000_010 }],
      follows: [{ pubkey: BOB, name: 'Followed Blocked Bob' }],
    })
    // Blocked Bob is excluded from all sources; revoked Signet Cai is excluded,
    // while locally saved Card Cai remains authorised.
    expect(contacts.map(c => ({ pubkey: c.pubkey, source: c.source, checked: c.checked }))).toEqual([
      { pubkey: ADA, source: 'verified', checked: true },
      { pubkey: CAI, source: 'card', checked: false },
    ])
  })

  it('uses stale Signet names only without marking them checked', () => {
    const contacts = authorisedLookalikeContacts({
      selfPubkey: DAN,
      blocked: new Set(),
      signet: {
        status: 'stale',
        contacts: [{ pubkey: CAI, name: 'Stale Signet Cai', checked: true, checkedAt: 1_700_000_200 }],
      },
    })
    expect(contacts).toEqual([
      { pubkey: CAI, name: 'Stale Signet Cai', source: 'signet', checked: false },
    ])
  })

  it('normalises control characters and exotic spaces cleanly', () => {
    const norm = normaliseIdentityLabel('Ada\u00a0\u200bLovelace')
    expect(norm.stripped).toBe('Ada Lovelace')
    expect(norm.hasInvisibleOrBidi).toBe(true)
    expect(norm.invisibleCodePoints).toEqual(['U+200B'])
  })
})
