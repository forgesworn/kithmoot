import { describe, expect, it } from 'vitest'
import {
  buildPreDecisionContext,
  recheckDecisionAuthority,
  safeInvitationNotificationContent,
  safeKnockNotificationContent,
} from './pre-decision-context.js'
import type { GrantedContactsView } from './granted-contacts.js'
import type { KnownParticipant } from '../../src/verification.js'

const SELF = '1'.repeat(64)
const ADA = 'a'.repeat(64)
const BOB = 'b'.repeat(64)
const CAI = 'c'.repeat(64)
const DEV = 'd'.repeat(64)
const NOW = 1_700_000_500

function readySignet(overrides: Partial<GrantedContactsView> = {}): GrantedContactsView {
  return {
    status: 'ready',
    contacts: [
      {
        pubkey: ADA,
        name: 'Ada',
        tier: 'kin',
        verification: 'mutual',
        checks: [{ pubkey: ADA, method: 'words', checkedAt: 1_700_000_000_000 }],
      },
    ],
    blocked: new Set(),
    truncated: false,
    issuedAt: 1_700_000_000,
    ...overrides,
  }
}

describe('buildPreDecisionContext', () => {
  it('separates chosen name, proved key and Signet previous check for a known signed request', () => {
    const ctx = buildPreDecisionContext({
      kind: 'invitation-knock',
      chosenName: 'Ada',
      deviceKey: DEV,
      verifiedParticipant: ADA,
      selfPubkey: SELF,
      blocked: new Set(),
      grantedContacts: readySignet(),
      verifiedLocal: [],
      cards: [],
      follows: [],
      priorInteraction: { hasPrivateChat: true, messageCount: 4, lastAt: NOW - 300 },
      mutualRooms: [{ roomId: 'r1', name: 'Design' }, { roomId: 'r2', name: 'Ops' }],
      introduction: { sponsor: CAI, sponsorName: 'Cai', bot: false, expiresAt: NOW + 600 },
      now: NOW,
      expiresAt: NOW + 120,
    })

    expect(ctx.keyProofKind).toBe('signed-request')
    expect(ctx.provedPubkey).toBe(ADA)
    expect(ctx.chosenNameLine).toContain('Ada')
    expect(ctx.authorisedContactName).toBe('Ada')
    expect(ctx.previousCheckStatus).toBe('signet-checked')
    expect(ctx.previousCheckLine).toContain('Signet')
    expect(ctx.previousCheckLine).toContain('word comparison')
    expect(ctx.priorInteractionLine).toContain('Private chat')
    expect(ctx.mutualRoomsLine).toBe('Mutual rooms: Design, Ops')
    expect(ctx.introductionLine).toContain('Cai')
    expect(ctx.lookalike.status).toBe('known')
    expect(ctx.requiresConfirmation).toBe(false)
    expect(ctx.canMarkCheckedLocally).toBe(true)
  })

  it('never exposes Signet checks, prior interactions, mutual rooms or introductions for an unverified account claim', () => {
    const ctx = buildPreDecisionContext({
      kind: 'invitation-knock',
      chosenName: 'Ada',
      deviceKey: DEV,
      claimedParticipant: ADA,
      selfPubkey: SELF,
      blocked: new Set(),
      grantedContacts: readySignet(),
      verifiedLocal: [{ participant: ADA, name: 'Ada', verifiedAt: 1_700_000_000 }],
      cards: [],
      follows: [],
      priorInteraction: { hasPrivateChat: true, messageCount: 99 },
      mutualRooms: [{ roomId: 'r1', name: 'Secret room' }],
      introduction: { sponsor: CAI, sponsorName: 'Cai', bot: false, expiresAt: NOW + 600 },
      now: NOW,
      expiresAt: NOW + 120,
    })

    expect(ctx.keyProofKind).toBe('claimed-unverified')
    expect(ctx.provedPubkey).toBeUndefined()
    expect(ctx.authorisedContactName).toBeUndefined()
    expect(ctx.previousCheckStatus).toBe('not-checked')
    expect(ctx.previousCheckLine).toContain('no proved key')
    expect(ctx.priorInteractionLine).toBeUndefined()
    expect(ctx.mutualRooms).toEqual([])
    expect(ctx.mutualRoomsLine).toBeUndefined()
    expect(ctx.introductionLine).toBeUndefined()
    expect(ctx.canMarkCheckedLocally).toBe(false)
    // Still catches the lookalike / changed-key name match!
    expect(ctx.lookalike.status).toBe('warning')
    expect(ctx.requiresConfirmation).toBe(true)
  })

  it('warns on an unsigned guest using a confusable lookalike of a checked contact', () => {
    const verifiedLocal: KnownParticipant[] = [{ participant: ADA, name: 'Alice', verifiedAt: 1_700_000_000 }]
    const ctx = buildPreDecisionContext({
      kind: 'invitation-knock',
      chosenName: '\u0410lice',
      deviceKey: DEV,
      selfPubkey: SELF,
      blocked: new Set(),
      verifiedLocal,
      cards: [],
      follows: [],
      now: NOW,
    })

    expect(ctx.keyProofKind).toBe('unsigned')
    expect(ctx.lookalike.status).toBe('warning')
    expect(ctx.lookalike.matches[0]!.reason).toBe('confusable-characters')
    expect(ctx.lookalike.matches[0]!.difference).toContain('U+0410')
    expect(ctx.canMarkCheckedLocally).toBe(false)
    expect(ctx.requiresConfirmation).toBe(true)
  })

  it('drops Signet checks and contacts when Signet access was revoked while preserving local checks', () => {
    const revoked: GrantedContactsView = {
      status: 'revoked',
      contacts: [{ pubkey: ADA, name: 'Ada', checks: [{ pubkey: ADA, method: 'words', checkedAt: 1_700_000_000_000 }] }],
      blocked: new Set(),
      truncated: false,
    }
    const ctx = buildPreDecisionContext({
      kind: 'node-knock',
      chosenName: 'Ada',
      deviceKey: DEV,
      verifiedParticipant: ADA,
      selfPubkey: SELF,
      blocked: new Set(),
      grantedContacts: revoked,
      verifiedLocal: [{ participant: ADA, name: 'Ada', verifiedAt: 1_700_000_000 }],
      cards: [],
      follows: [],
      now: NOW,
    })

    expect(ctx.previousCheckStatus).toBe('local-checked')
    expect(ctx.previousCheckLine).toContain('Checked on this device')
    expect(ctx.previousCheckLine).not.toContain('Signet check')

    const uncheckedRevoked = buildPreDecisionContext({
      kind: 'node-knock',
      chosenName: 'Ada',
      deviceKey: DEV,
      verifiedParticipant: BOB,
      selfPubkey: SELF,
      blocked: new Set(),
      grantedContacts: revoked,
      verifiedLocal: [],
      cards: [],
      follows: [],
      now: NOW,
    })
    expect(uncheckedRevoked.previousCheckStatus).toBe('not-checked')
    expect(uncheckedRevoked.previousCheckLine).toContain('revoked')
    expect(uncheckedRevoked.lookalike.status).toBe('none')
  })

  it('omits expired introductions and introductions from blocked sponsors', () => {
    const expired = buildPreDecisionContext({
      kind: 'node-knock',
      chosenName: 'Bob',
      deviceKey: DEV,
      verifiedParticipant: BOB,
      selfPubkey: SELF,
      blocked: new Set(),
      verifiedLocal: [],
      cards: [],
      follows: [],
      introduction: { sponsor: CAI, sponsorName: 'Cai', bot: false, expiresAt: NOW },
      now: NOW,
    })
    expect(expired.introductionLine).toBeUndefined()

    const blockedSponsor = buildPreDecisionContext({
      kind: 'node-knock',
      chosenName: 'Bob',
      deviceKey: DEV,
      verifiedParticipant: BOB,
      selfPubkey: SELF,
      blocked: new Set([CAI]),
      verifiedLocal: [],
      cards: [],
      follows: [],
      introduction: { sponsor: CAI, sponsorName: 'Cai', bot: false, expiresAt: NOW + 600 },
      now: NOW,
    })
    expect(blockedSponsor.introductionLine).toBeUndefined()
  })
})

describe('recheckDecisionAuthority', () => {
  it('refuses expired requests at click time', () => {
    const result = recheckDecisionAuthority({
      now: NOW,
      expiresAt: NOW,
      blocked: false,
      hasAuthority: true,
    })
    expect(result).toEqual({ ok: false, reason: 'expired', message: 'This request has expired.' })
  })

  it('refuses blocked participants and unavailable Signet contact state', () => {
    expect(recheckDecisionAuthority({
      now: NOW,
      expiresAt: NOW + 60,
      blocked: true,
      hasAuthority: true,
    }).reason).toBe('blocked')

    expect(recheckDecisionAuthority({
      now: NOW,
      expiresAt: NOW + 60,
      blocked: false,
      grantedStatus: 'unavailable',
      hasAuthority: true,
    }).reason).toBe('contact-access-unavailable')
  })

  it('flags revoked Signet contact access when relied upon or required', () => {
    const relied = recheckDecisionAuthority({
      now: NOW,
      expiresAt: NOW + 60,
      blocked: false,
      grantedStatus: 'revoked',
      reliedOnSignetCheck: true,
      hasAuthority: true,
    })
    expect(relied.ok).toBe(false)
    expect(relied.reason).toBe('contact-access-revoked')
  })

  it('refuses when the decision-maker has lost authority', () => {
    const lost = recheckDecisionAuthority({
      now: NOW,
      expiresAt: NOW + 60,
      blocked: false,
      hasAuthority: false,
    })
    expect(lost.ok).toBe(false)
    expect(lost.reason).toBe('authority-lost')
  })
})

describe('lock-screen-safe notifications', () => {
  it('keeps all identity context, checks, mutual rooms and lookalike details out of OS notifications', () => {
    const locked = safeKnockNotificationContent({
      roomLabel: 'Secret Strategy Room',
      guestLabel: 'Ada (Signet checked · Mutual: Ops · Lookalike U+0410)',
      includePreview: false,
    })
    expect(locked.title).toBe('KithMoot')
    expect(locked.body).toBe('Somebody wants to join a room. Open KithMoot to review.')
    expect(locked.title + locked.body).not.toContain('Secret Strategy Room')
    expect(locked.title + locked.body).not.toContain('Ada')
    expect(locked.title + locked.body).not.toContain('Signet')
    expect(locked.title + locked.body).not.toContain('Mutual')

    const invite = safeInvitationNotificationContent()
    expect(invite.title).toBe('KithMoot')
    expect(invite.body).toBe('New private conversation invitation.')
  })
})
