/**
 * Pre-decision identity context, decision-time authority rechecks and
 * lock-screen-safe notification wording for Web and Desktop.
 *
 * Pure functions with zero network calls: every fact comes strictly from what
 * this device already holds under authorised local stores (local identity
 * checks, active Signet contact grants, saved contact cards, follows, saved
 * rooms and verified introductions).
 */
import { npubEncode } from 'nostr-tools/nip19'
import {
  assessIdentityLookalike,
  authorisedLookalikeContacts,
  normaliseIdentityLabel,
  type LookalikeAssessment,
} from '../../src/lookalike.js'
import type { KnownParticipant } from '../../src/verification.js'
import type { GrantedContactsView } from './granted-contacts.js'

export type PreDecisionKind =
  | 'invitation-knock'
  | 'node-knock'
  | 'keeper-knock'
  | 'member-ask'
  | 'private-invitation'
  | 'new-key-message'

export type KeyProofKind =
  | 'signed-request'
  | 'room-credential'
  | 'claimed-unverified'
  | 'unsigned'

export type PreviousCheckStatus =
  | 'signet-checked'
  | 'local-checked'
  | 'not-checked'
  | 'unavailable'

export interface PriorInteractionInfo {
  hasPrivateChat: boolean
  messageCount: number
  lastAt?: number
}

export interface MutualRoomInfo {
  roomId: string
  name: string
}

export interface VerifiedIntroductionInfo {
  sponsor: string
  sponsorName?: string
  bot: boolean
  expiresAt: number
}

export interface PreDecisionInput {
  kind: PreDecisionKind
  /** Raw or sanitised name chosen by the guest/sender. */
  chosenName?: string
  /** Optional NIP-05 address already held locally (never triggers a fetch). */
  nip05?: string
  deviceKey?: string
  /** Proved participant pubkey (signed request, verified credential or sealed sender). */
  verifiedParticipant?: string
  /** Unverified account claim (never treated as proof of key control). */
  claimedParticipant?: string
  /** True for member re-entry requests verified by the room's device credential. */
  roomCredentialVerified?: boolean
  selfPubkey?: string
  blocked: ReadonlySet<string>
  grantedContacts?: GrantedContactsView
  verifiedLocal: readonly KnownParticipant[]
  cards: readonly { pubkey: string; name?: string; nip05?: string; readAt?: number }[]
  follows: readonly { pubkey: string; name?: string; nip05?: string }[]
  priorInteraction?: PriorInteractionInfo
  mutualRooms?: readonly MutualRoomInfo[]
  introduction?: VerifiedIntroductionInfo
  now: number
  expiresAt?: number
}

export interface PreDecisionContext {
  kind: PreDecisionKind
  chosenName?: string
  chosenNameLine: string
  authorisedContactName?: string
  keyProofKind: KeyProofKind
  keyProofLine: string
  /** Set strictly when key control was cryptographically proved. */
  provedPubkey?: string
  fullNpub?: string
  shortKeyLabel?: string
  deviceKey?: string
  previousCheckStatus: PreviousCheckStatus
  previousCheckLine: string
  /** True when `previousCheckStatus === 'signet-checked'` (used to catch revocation at decision time). */
  reliedOnSignetCheck: boolean
  lookalike: LookalikeAssessment
  priorInteractionLine?: string
  mutualRooms: readonly MutualRoomInfo[]
  mutualRoomsLine?: string
  introductionLine?: string
  canMarkCheckedLocally: boolean
  locallyChecked: boolean
  requiresConfirmation: boolean
  expired: boolean
  blocked: boolean
}

export type DecisionRefusalReason =
  | 'expired'
  | 'blocked'
  | 'contact-access-unavailable'
  | 'contact-access-revoked'
  | 'authority-lost'

export interface DecisionRecheckResult {
  ok: boolean
  reason?: DecisionRefusalReason
  message?: string
}

const HEX64 = /^[0-9a-f]{64}$/

const SIGNET_METHODS: Record<'words' | 'in-person' | 'nip05' | 'app-attested', string> = {
  words: 'word comparison',
  'in-person': 'in-person check',
  nip05: 'NIP-05 check',
  'app-attested': 'app attestation',
}

function shortNpubLabel(pubkey: string): string {
  try {
    const npub = npubEncode(pubkey)
    return `${npub.slice(0, 12)}…${npub.slice(-6)}`
  } catch {
    return `${pubkey.slice(0, 8)}…${pubkey.slice(-6)}`
  }
}

function shortHex(key: string): string {
  return key.length > 16 ? `${key.slice(0, 8)}…${key.slice(-8)}` : key
}

function formatDate(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  })
}

export function buildPreDecisionContext(input: PreDecisionInput): PreDecisionContext {
  const verifiedKey = input.verifiedParticipant?.toLowerCase()
  const validVerified = verifiedKey && HEX64.test(verifiedKey) ? verifiedKey : undefined
  const claimedKey = input.claimedParticipant?.toLowerCase()
  const validClaimed = claimedKey && HEX64.test(claimedKey) ? claimedKey : undefined

  const keyProofKind: KeyProofKind = validVerified
    ? input.roomCredentialVerified ? 'room-credential' : 'signed-request'
    : validClaimed ? 'claimed-unverified' : 'unsigned'

  const provedPubkey = keyProofKind === 'signed-request' || keyProofKind === 'room-credential'
    ? validVerified
    : undefined

  const allBlocked = new Set<string>()
  for (const k of input.blocked) allBlocked.add(k.toLowerCase())
  if (input.grantedContacts) for (const k of input.grantedContacts.blocked) allBlocked.add(k.toLowerCase())

  const signetUnavailable = input.grantedContacts?.status === 'unavailable'
  const blocked = signetUnavailable ||
    (provedPubkey !== undefined && allBlocked.has(provedPubkey)) ||
    (validClaimed !== undefined && allBlocked.has(validClaimed))
  const expired = input.expiresAt !== undefined && input.now >= input.expiresAt

  const cleanChosen = input.chosenName ? normaliseIdentityLabel(input.chosenName).stripped : ''
  const chosenName = cleanChosen || undefined

  const signetReady = input.grantedContacts?.status === 'ready'
  const signetUsableNames = signetReady || input.grantedContacts?.status === 'stale'

  // Build authorised local contact set strictly from permitted sources.
  const authorisedContacts = authorisedLookalikeContacts({
    ...(input.selfPubkey ? { selfPubkey: input.selfPubkey } : {}),
    blocked: allBlocked,
    verified: input.verifiedLocal.map(v => ({
      participant: v.participant,
      name: v.name,
      ...(v.nip05 ? { nip05: v.nip05 } : {}),
      verifiedAt: v.verifiedAt,
    })),
    ...(input.grantedContacts
      ? {
          signet: {
            status: input.grantedContacts.status,
            contacts: input.grantedContacts.contacts.map(c => {
              const latestCheck = c.checks.length
                ? c.checks.reduce((a, b) => (a.checkedAt >= b.checkedAt ? a : b))
                : undefined
              const checked = c.checks.length > 0 || c.verification === 'proven' || c.verification === 'mutual'
              return {
                pubkey: c.pubkey,
                ...(c.name ? { name: c.name } : {}),
                checked,
                ...(latestCheck ? { checkedAt: Math.floor(latestCheck.checkedAt / 1000) } : {}),
              }
            }),
          },
        }
      : {}),
    cards: input.cards,
    follows: input.follows,
  })

  // Note: For lookalike comparison, pass `provedPubkey` ONLY when key control was proved.
  // An unverified claim (`claimedParticipant`) must NEVER be treated as matching a known key!
  const lookalike = assessIdentityLookalike(authorisedContacts, {
    ...(provedPubkey ? { pubkey: provedPubkey } : {}),
    ...(input.chosenName !== undefined ? { name: input.chosenName } : {}),
    ...(input.nip05 !== undefined ? { nip05: input.nip05 } : {}),
  })

  // Authorised contact name ONLY for a proved, non-blocked key.
  const signetContact = provedPubkey && !blocked && signetUsableNames
    ? input.grantedContacts!.contacts.find(c => c.pubkey.toLowerCase() === provedPubkey)
    : undefined
  const localRecord = provedPubkey && !blocked
    ? input.verifiedLocal.find(v => v.participant.toLowerCase() === provedPubkey)
    : undefined
  const cardRecord = provedPubkey && !blocked
    ? input.cards.find(c => c.pubkey.toLowerCase() === provedPubkey)
    : undefined

  const authorisedContactName = signetContact?.name || cardRecord?.name || (localRecord?.name || undefined)

  const chosenNameLine = chosenName
    ? input.kind === 'private-invitation' || input.kind === 'new-key-message'
      ? `Chosen name: ${chosenName} (self-reported)`
      : `Chosen name: ${chosenName} (supplied by the guest)`
    : input.kind === 'private-invitation'
      ? 'Chosen name: none shown'
      : 'Chosen name: none given'

  const fullNpub = provedPubkey ? npubEncode(provedPubkey) : undefined
  const shortKeyLabel = provedPubkey
    ? shortNpubLabel(provedPubkey)
    : validClaimed ? shortNpubLabel(validClaimed) : undefined

  const keyProofLine = (() => {
    switch (keyProofKind) {
      case 'signed-request':
        return input.kind === 'private-invitation'
          ? `Key proof: Sealed and signed by ${shortKeyLabel}`
          : input.kind === 'new-key-message'
            ? `Key proof: Account key ${shortKeyLabel}`
            : `Key proof: Proved control of ${shortKeyLabel} (signed this request)`
      case 'room-credential':
        return `Key proof: Proved control of ${shortKeyLabel} (this room’s device credential)`
      case 'claimed-unverified':
        return `Key proof: Claimed ${shortKeyLabel}, not proved for this request`
      case 'unsigned':
        return input.deviceKey
          ? `Key proof: No verified account key (request device ${shortHex(input.deviceKey)})`
          : 'Key proof: No verified account key'
    }
  })()

  // Previous identity check — strictly for proved keys, respecting Signet freshness & revocation.
  let previousCheckStatus: PreviousCheckStatus = 'not-checked'
  let previousCheckLine = 'Previous identity check: Not checked before'
  let reliedOnSignetCheck = false

  if (blocked) {
    previousCheckStatus = 'unavailable'
    previousCheckLine = 'Previous identity check: Unavailable'
  } else if (!provedPubkey) {
    previousCheckStatus = 'not-checked'
    previousCheckLine = 'Previous identity check: None (no proved key to check)'
  } else {
    const freshSignet = signetReady ? signetContact : undefined
    const signetChecks = freshSignet?.checks ?? []
    if (signetChecks.length > 0) {
      const latest = signetChecks.reduce((a, b) => (a.checkedAt >= b.checkedAt ? a : b))
      const method = SIGNET_METHODS[latest.method] ?? 'identity check'
      previousCheckStatus = 'signet-checked'
      reliedOnSignetCheck = true
      previousCheckLine = `Previous identity check: Checked in Signet (${method}, ${formatDate(Math.floor(latest.checkedAt / 1000))})`
    } else if (freshSignet?.verification === 'proven' || freshSignet?.verification === 'mutual') {
      previousCheckStatus = 'signet-checked'
      reliedOnSignetCheck = true
      previousCheckLine = `Previous identity check: Checked in Signet (${freshSignet.verification})`
    } else if (localRecord) {
      previousCheckStatus = 'local-checked'
      previousCheckLine = `Previous identity check: Checked on this device (${formatDate(localRecord.verifiedAt)})`
    } else if (input.grantedContacts?.status === 'revoked') {
      previousCheckStatus = 'not-checked'
      previousCheckLine = 'Previous identity check: Not checked (Signet contact access was revoked)'
    } else if (input.grantedContacts?.status === 'stale' || input.grantedContacts?.status === 'lapsed') {
      previousCheckStatus = 'not-checked'
      previousCheckLine = 'Previous identity check: Not checked here (Signet check data expired)'
    }
  }

  // Authorised context: ONLY exposed when key control was proved and viewer is permitted.
  const canShowContext = provedPubkey !== undefined && !blocked

  let priorInteractionLine: string | undefined
  if (canShowContext && input.priorInteraction) {
    const { hasPrivateChat, messageCount } = input.priorInteraction
    if (hasPrivateChat && messageCount > 0) {
      priorInteractionLine = `Prior interactions: Private chat on this device (${messageCount} ${messageCount === 1 ? 'message' : 'messages'})`
    } else if (hasPrivateChat) {
      priorInteractionLine = 'Prior interactions: Private chat on this device'
    } else if (messageCount > 0) {
      priorInteractionLine = `Prior interactions: ${messageCount} prior ${messageCount === 1 ? 'message' : 'messages'} on this device`
    }
  }

  const mutualRooms = canShowContext ? (input.mutualRooms ?? []) : []
  let mutualRoomsLine: string | undefined
  if (mutualRooms.length > 0) {
    const shown = mutualRooms.slice(0, 3).map(r => r.name)
    const extra = mutualRooms.length - shown.length
    mutualRoomsLine = extra > 0
      ? `Mutual rooms: ${shown.join(', ')} and ${extra} more`
      : `Mutual rooms: ${shown.join(', ')}`
  }

  let introductionLine: string | undefined
  if (
    canShowContext &&
    input.introduction &&
    input.introduction.expiresAt > input.now &&
    !allBlocked.has(input.introduction.sponsor.toLowerCase())
  ) {
    const who = input.introduction.sponsorName || shortNpubLabel(input.introduction.sponsor)
    introductionLine = input.introduction.bot
      ? `Introduction: Bot sponsored by ${who} until ${formatDate(input.introduction.expiresAt)}`
      : `Introduction: Private introduction from ${who}`
  }

  const canMarkCheckedLocally =
    provedPubkey !== undefined &&
    !blocked &&
    provedPubkey !== input.selfPubkey?.toLowerCase()

  const requiresConfirmation =
    lookalike.status === 'warning' ||
    (lookalike.status === 'known-renamed' && lookalike.matches.length > 0)

  return {
    kind: input.kind,
    ...(chosenName ? { chosenName } : {}),
    chosenNameLine,
    ...(authorisedContactName ? { authorisedContactName } : {}),
    keyProofKind,
    keyProofLine,
    ...(provedPubkey ? { provedPubkey } : {}),
    ...(fullNpub ? { fullNpub } : {}),
    ...(shortKeyLabel ? { shortKeyLabel } : {}),
    ...(input.deviceKey ? { deviceKey: input.deviceKey } : {}),
    previousCheckStatus,
    previousCheckLine,
    reliedOnSignetCheck,
    lookalike,
    ...(priorInteractionLine ? { priorInteractionLine } : {}),
    mutualRooms,
    ...(mutualRoomsLine ? { mutualRoomsLine } : {}),
    ...(introductionLine ? { introductionLine } : {}),
    canMarkCheckedLocally,
    locallyChecked: localRecord !== undefined,
    requiresConfirmation,
    expired,
    blocked,
  }
}

export function recheckDecisionAuthority(args: {
  now: number
  expiresAt?: number
  blocked: boolean
  grantedStatus?: GrantedContactsView['status']
  reliedOnSignetCheck?: boolean
  requiresSignetAccess?: boolean
  hasAuthority: boolean
}): DecisionRecheckResult {
  if (args.expiresAt !== undefined && args.now >= args.expiresAt) {
    return { ok: false, reason: 'expired', message: 'This request has expired.' }
  }
  if (args.grantedStatus === 'unavailable') {
    return {
      ok: false,
      reason: 'contact-access-unavailable',
      message: 'Contact permissions are unavailable. Review your Signet link before deciding.',
    }
  }
  if (args.blocked) {
    return { ok: false, reason: 'blocked', message: 'This person is blocked.' }
  }
  if (
    (args.reliedOnSignetCheck || args.requiresSignetAccess) &&
    (args.grantedStatus === 'revoked' || args.grantedStatus === 'lapsed')
  ) {
    return {
      ok: false,
      reason: 'contact-access-revoked',
      message: 'Signet contact access was revoked or expired. Review this identity before deciding.',
    }
  }
  if (!args.hasAuthority) {
    return {
      ok: false,
      reason: 'authority-lost',
      message: 'You no longer have authority to decide this request.',
    }
  }
  return { ok: true }
}

/**
 * Lock-screen-safe OS notification copy for join requests.
 * Never includes identity checks, mutual rooms, prior interactions,
 * introductions, NIP-05 addresses or lookalike details.
 */
export function safeKnockNotificationContent(args: {
  roomLabel: string
  guestLabel: string
  includePreview: boolean
}): { title: string; body: string } {
  if (!args.includePreview) {
    return {
      title: 'KithMoot',
      body: 'Somebody wants to join a room. Open KithMoot to review.',
    }
  }
  const cleanRoom = normaliseIdentityLabel(args.roomLabel).stripped || 'a room'
  const cleanGuest = normaliseIdentityLabel(args.guestLabel).stripped || 'Somebody'
  return {
    title: `${cleanGuest} wants to join`,
    body: `Asking to join ${cleanRoom}. Open KithMoot to review.`,
  }
}

/** Lock-screen-safe OS notification copy for private chat invitations. */
export function safeInvitationNotificationContent(): { title: string; body: string } {
  return {
    title: 'KithMoot',
    body: 'New private conversation invitation.',
  }
}
