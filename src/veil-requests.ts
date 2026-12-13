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
export const RECAP_STATEMENT = 'Ask the host for a human-written recap in this room only.'
const units = { proofVersion: 'v2', aggregate: 'sum',
  contributionBounds: { rank: { min: 1, max: 1, integer: true, required: true } } } as const
const fields = ['id', 'kind', 'content', 'tags', 'pubkey', 'sig', 'created_at']
function invalid(): never { throw Error('Invalid Veil request.') }
export interface RequestContext {
  room: string
  authority: string
  serviceKey: string
  members: string[]
  binding: string
}

export function requestBinding(ticket: string): string {
  if (!pollHex(ticket)) return invalid()
  return bytesToHex(sha256(utf8ToBytes(ticket)))
}

function roster(members: string[]) {
  if (!Array.isArray(members) || members.length !== RECAP_MEMBERS) return invalid()
  return readPollCircle(members)
}

export const recapRule = Object.freeze({ id: 'recap', target: RECAP_TARGET, statement: RECAP_STATEMENT } as const)
export const requestActions = Object.freeze([
  recapRule,
  { id: 'break', target: 3, statement: 'Ask the host to offer this room a five-minute break.' },
  { id: 'ballot', target: 5, statement: 'Ask the host to arrange a secret ballot for this room.' },
  { id: 'follow-up', target: 3, statement: 'Ask the host to arrange a follow-up meeting for this room.' },
] as const)
export type RequestAction = typeof requestActions[number]['id']
for (const choice of requestActions) Object.freeze(choice)

const collectivePurpose = 'kithmoot-collective-v1'
// A node may inspect the version to select the decoder. Only read() authenticates a window.
export function usesCollectiveProtocol(raw: unknown): boolean {
  if (!pollObject(raw, fields) || typeof raw.content !== 'string' || raw.content.length > 2048) return invalid()
  return JSON.parse(raw.content)?.[0] === collectivePurpose
}

function protocol(multiple: boolean) {
  const purpose = multiple ? collectivePurpose : 'kithmoot-recap-v1'
  const actions = multiple ? requestActions : [recapRule]
  const choices = actions.map(({ id, target, statement }) => [id, target, statement])

  function rule(action: RequestAction) {
    return actions.find(choice => choice.id === action) ?? invalid()
  }
  // Keep the original recap subject exactly as published. A choice in a
  // collective window has its own subject even when the words match.
  function subject(proposal: Event, action: RequestAction): string {
    rule(action)
    if (!pollHex(proposal.id)) return invalid()
    if (!multiple) return proposal.id
    return bytesToHex(sha256(utf8ToBytes(JSON.stringify([purpose, proposal.id, action]))))
  }

  // The node sees a per-call capability. A proposal alone cannot be used to fetch a result.
  function ticket(secret: Uint8Array, call: string, epoch: number): string {
    if (secret.length !== 32 || !call || !Number.isSafeInteger(epoch) || epoch < 0) return invalid()
    return bytesToHex(hmac(sha256, secret, utf8ToBytes(JSON.stringify([purpose, call, epoch]))))
  }
  function content(context: RequestContext, nonce: string, start: number): string {
    const { room, binding, serviceKey, authority } = context
    if (![room, binding, serviceKey, authority, nonce].every(pollHex) || serviceKey === authority
      || !Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(start + RECAP_SECONDS)) return invalid()
    const { members, circleId } = roster(context.members)
    if (members.includes(authority) || members.includes(serviceKey)) return invalid()
    const base = [purpose, room, binding, serviceKey, nonce, members, circleId]
    const expires = start + RECAP_SECONDS
    return JSON.stringify(multiple ? [...base, 'room', expires, choices] : [...base, RECAP_TARGET, expires, RECAP_STATEMENT])
  }
  function create(context: RequestContext, secret: Uint8Array, now: number): Event {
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
  function proposalBinding(raw: unknown): string {
    const binding = parts(raw)[2]
    return pollHex(binding) ? binding : invalid()
  }
  function proposalMembers(raw: unknown): string[] {
    return roster(parts(raw)[5] as string[]).members
  }
  function read(raw: unknown, context: RequestContext, now: number): Event {
    const nonce = parts(raw)[4], event = raw as Event
    if (!pollHex(nonce) || !pollHex(event.id) || event.kind !== 20479 || event.pubkey !== context.authority
      || !Array.isArray(event.tags) || event.tags.length || typeof event.sig !== 'string' || event.sig.length !== 128
      || !Number.isSafeInteger(now) || now < event.created_at || now >= event.created_at + RECAP_SECONDS
      || event.content !== content(context, nonce, event.created_at) || !verifyEventUncached(event)) return invalid()
    return event
  }

  function seal(proposal: Event, context: RequestContext, secret: Uint8Array, now: number, action: RequestAction) {
    const id = subject(read(proposal, context, now), action)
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
  function open(envelope: string, proposal: Event, members: string[], serviceSecret: Uint8Array, action: RequestAction): Contribution {
    const id = subject(proposal, action)
    if (typeof envelope !== 'string' || envelope.length > 12288) return invalid()
    const [sender, ciphertext, extra] = envelope.split(':')
    if (!pollHex(sender) || !ciphertext || extra !== undefined) return invalid()
    const payload: unknown = JSON.parse(openSealed(ciphertext, sender, serviceSecret))
    if (!Array.isArray(payload) || payload.length !== 3 || payload[0] !== purpose || payload[1] !== id) return invalid()
    const contribution = readPollBallot(payload[2], RECAP_MEMBERS)
    if (!contribution || contribution.metrics.rank !== 1) return invalid()
    aggregateEventContributions(roster(members), id, [contribution], units)
    return contribution
  }

  function sign(proposal: Event, members: string[], contributions: Contribution[], serviceSecret: Uint8Array, now: number, action: RequestAction): Event {
    if (contributions.length !== rule(action).target || parts(proposal)[3] !== getPublicKey(serviceSecret)
      || !Number.isSafeInteger(now) || now < proposal.created_at || now >= proposal.created_at + RECAP_SECONDS) return invalid()
    const template = aggregateEventContributions(roster(members), subject(proposal, action), contributions, units)
    return finalizeEvent({ ...template, created_at: now }, serviceSecret)
  }

  function verify(raw: unknown, proposal: Event, context: RequestContext, now: number, action: RequestAction): boolean {
    try {
      const { target } = rule(action)
      const id = subject(read(proposal, context, now), action)
      if (!pollObject(raw, fields) || raw.pubkey !== context.serviceKey || raw.kind !== 30383 || raw.content !== ''
        || typeof raw.created_at !== 'number' || !Number.isSafeInteger(raw.created_at) || raw.created_at < proposal.created_at
        || raw.created_at > now || !Array.isArray(raw.tags) || raw.tags.length > 9 + target
        || raw.tags.some(tag => !Array.isArray(tag) || tag[0] === 'veil-scope' || tag[0] === 'veil-sig' && tag.length !== 3)
        || raw.tags.filter(tag => tag[0] === 'veil-sig').length !== target) return false
      const policy = createDeploymentPolicy(CO_SIGNED_ADVISORIES_STATEMENTS_PROFILE, {
        expectedSubject: id, acceptedCircleIds: [roster(context.members).circleId], acceptedPublishers: [context.serviceKey],
        minDistinctSigners: target, maxAgeSeconds: RECAP_SECONDS, maxFutureSeconds: 0,
      })
      const result = verifyDeploymentPolicy(raw as unknown as Event, policy, { now, limits: { maxRingSize: RECAP_MEMBERS } })
      return result.valid && result.profileVerification.events[0].proof.distinctSigners === target
    } catch { return false }
  }

  return Object.freeze({ ticket, create, read, proposalBinding, proposalMembers, subject, seal, open, sign, verify })
}

export const recap = protocol(false)
export const collective = protocol(true)
