import { hmac } from '@noble/hashes/hmac'
import { sha256 } from '@noble/hashes/sha256'
import { bytesToHex, randomBytes, utf8ToBytes } from '@noble/hashes/utils'
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure'
import { aggregateEventContributions, contributeEventAssertion, type Contribution } from 'nostr-veil/proof'
import { CO_SIGNED_ADVISORIES_STATEMENTS_PROFILE, createDeploymentPolicy, verifyDeploymentPolicy } from 'nostr-veil/profiles'
import { openSealed, sealTo } from './seal.js'
import { verifyEventUncached } from './verify.js'
import { pollHex, pollObject, readPollBallot, readPollCircle } from './veil-room-poll.js'
import { RECAP_MEMBERS } from './veil-recap-routes.js'

export { RECAP_MEMBERS }
export const RECAP_SECONDS = 300
export const RECAP_TARGET = 3
const purpose = 'kithmoot-recap-v1'
export const RECAP_STATEMENT = 'Ask the host for a human-written recap in this room only.'
const units = { proofVersion: 'v2', aggregate: 'sum',
  contributionBounds: { rank: { min: 1, max: 1, integer: true, required: true } } } as const
const fields = ['id', 'kind', 'content', 'tags', 'pubkey', 'sig', 'created_at']
function invalid(): never { throw Error('Invalid Veil recap request.') }
export interface RecapContext {
  room: string
  authority: string
  serviceKey: string
  members: string[]
  binding: string
}

// The node sees a per-call capability. A proposal alone cannot be used to fetch a result.
export function recapTicket(secret: Uint8Array, call: string, epoch: number): string {
  if (secret.length !== 32 || !call || !Number.isSafeInteger(epoch) || epoch < 0) return invalid()
  return bytesToHex(hmac(sha256, secret, utf8ToBytes(JSON.stringify([purpose, call, epoch]))))
}
export function recapBinding(ticket: string): string {
  if (!pollHex(ticket)) return invalid()
  return bytesToHex(sha256(utf8ToBytes(ticket)))
}

function roster(members: string[]) {
  if (!Array.isArray(members) || members.length !== RECAP_MEMBERS) return invalid()
  return readPollCircle(members)
}
function content(context: RecapContext, nonce: string, start: number): string {
  const { room, binding, serviceKey, authority } = context
  if (![room, binding, serviceKey, authority, nonce].every(pollHex) || serviceKey === authority
    || !Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(start + RECAP_SECONDS)) return invalid()
  const { members, circleId } = roster(context.members)
  if (members.includes(authority) || members.includes(serviceKey)) return invalid()
  return JSON.stringify([purpose, room, binding, serviceKey, nonce, members, circleId, RECAP_TARGET, start + RECAP_SECONDS, RECAP_STATEMENT])
}
export function createRecapProposal(context: RecapContext, secret: Uint8Array, now: number): Event {
  if (getPublicKey(secret) !== context.authority) return invalid()
  return finalizeEvent({ kind: 20479, tags: [], created_at: now,
    content: content(context, bytesToHex(randomBytes(32)), now) }, secret)
}

// Read only enough to reconstruct the expected proposal. Always authenticate it before use.
function parts(raw: unknown): unknown[] {
  if (!pollObject(raw, fields) || typeof raw.content !== 'string' || raw.content.length > 2048) return invalid()
  const values: unknown = JSON.parse(raw.content)
  if (!Array.isArray(values) || values.length !== 10 || values[0] !== purpose) return invalid()
  return values
}
export function proposalBinding(raw: unknown): string {
  const binding = parts(raw)[2]
  return pollHex(binding) ? binding : invalid()
}
export function proposalMembers(raw: unknown): string[] {
  return roster(parts(raw)[5] as string[]).members
}
export function readRecapProposal(raw: unknown, context: RecapContext, now: number): Event {
  const nonce = parts(raw)[4], event = raw as Event
  if (!pollHex(nonce) || !pollHex(event.id) || event.kind !== 20479 || event.pubkey !== context.authority
    || !Array.isArray(event.tags) || event.tags.length || typeof event.sig !== 'string' || event.sig.length !== 128
    || !Number.isSafeInteger(now) || now < event.created_at || now >= event.created_at + RECAP_SECONDS
    || event.content !== content(context, nonce, event.created_at) || !verifyEventUncached(event)) return invalid()
  return event
}

export function sealRecapOffer(proposal: Event, context: RecapContext, secret: Uint8Array, now: number) {
  const { id } = readRecapProposal(proposal, context, now)
  const circle = roster(context.members), index = circle.members.indexOf(getPublicKey(secret))
  if (index < 0) return invalid()
  const contribution = contributeEventAssertion(circle, id, { rank: 1 }, bytesToHex(secret), index)
  const temporary = generateSecretKey()
  try {
    const body = JSON.stringify([purpose, id, contribution])
    return { envelope: getPublicKey(temporary) + ':' + sealTo(body, temporary, context.serviceKey),
      keyImage: contribution.keyImage }
  } finally { temporary.fill(0) }
}

// The node has already checked the proposal against its active room and clock.
export function openRecapOffer(envelope: string, proposal: Event, members: string[], serviceSecret: Uint8Array): Contribution {
  if (typeof envelope !== 'string' || envelope.length > 12288) return invalid()
  const [sender, ciphertext, extra] = envelope.split(':')
  if (!pollHex(sender) || !ciphertext || extra !== undefined) return invalid()
  const payload: unknown = JSON.parse(openSealed(ciphertext, sender, serviceSecret))
  if (!Array.isArray(payload) || payload.length !== 3 || payload[0] !== purpose || payload[1] !== proposal.id) return invalid()
  const contribution = readPollBallot(payload[2], RECAP_MEMBERS)
  if (!contribution || contribution.metrics.rank !== 1) return invalid()
  aggregateEventContributions(roster(members), proposal.id, [contribution], units)
  return contribution
}

export function signRecapProof(proposal: Event, members: string[], contributions: Contribution[], serviceSecret: Uint8Array, now: number): Event {
  if (contributions.length !== RECAP_TARGET || parts(proposal)[3] !== getPublicKey(serviceSecret)
    || !Number.isSafeInteger(now) || now < proposal.created_at || now >= proposal.created_at + RECAP_SECONDS) return invalid()
  const template = aggregateEventContributions(roster(members), proposal.id, contributions, units)
  return finalizeEvent({ ...template, created_at: now }, serviceSecret)
}

export function verifyRecapProof(raw: unknown, proposal: Event, context: RecapContext, now: number): boolean {
  try {
    const { id } = readRecapProposal(proposal, context, now)
    if (!pollObject(raw, fields) || raw.pubkey !== context.serviceKey || raw.kind !== 30383 || raw.content !== ''
      || typeof raw.created_at !== 'number' || !Number.isSafeInteger(raw.created_at) || raw.created_at < proposal.created_at
      || raw.created_at > now || !Array.isArray(raw.tags) || raw.tags.length > 12
      || raw.tags.some(tag => !Array.isArray(tag) || tag[0] === 'veil-scope' || tag[0] === 'veil-sig' && tag.length !== 3)
      || raw.tags.filter(tag => tag[0] === 'veil-sig').length !== RECAP_TARGET) return false
    const policy = createDeploymentPolicy(CO_SIGNED_ADVISORIES_STATEMENTS_PROFILE, {
      expectedSubject: id, acceptedCircleIds: [roster(context.members).circleId], acceptedPublishers: [context.serviceKey],
      minDistinctSigners: RECAP_TARGET, maxAgeSeconds: RECAP_SECONDS, maxFutureSeconds: 0,
    })
    const result = verifyDeploymentPolicy(raw as unknown as Event, policy, { now, limits: { maxRingSize: RECAP_MEMBERS } })
    return result.valid && result.profileVerification.events[0].proof.distinctSigners === RECAP_TARGET
  } catch { return false }
}
