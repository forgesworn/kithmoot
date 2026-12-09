import { schnorr } from '@noble/curves/secp256k1.js'
import type { Event } from 'nostr-tools/pure'
import { createTrustCircle, type Contribution } from 'nostr-veil/proof'
import { verifyEventUncached } from './verify.js'

export const VEIL_POLL_ROUTES = {
  manage: '/node/v1/polls/manage',
  view: '/node/v1/polls/view',
  ballot: '/node/v1/polls/ballot',
} as const
export const VEIL_POLL_MAX_VOTERS = 16
export const VEIL_POLL_MAX_QUESTION = 280
export const VEIL_POLL_MAX_SECONDS = 1800
export const VEIL_POLL_RETENTION = 86400
export const POLL_HEX = /^[0-9a-f]{64}$/
const IMAGE = /^(02|03)[0-9a-f]{64}$/
const ROUND = /^nostr-veil:advisory-motion:[0-9a-z][0-9a-z._-]{0,63}$/

export type VeilPollPhase = 'open' | 'closed' | 'no-quorum' | 'counted'
export interface VeilPollCounts { ayes: number; noes: number; turnout: number }
export interface VeilPollView {
  poll: string
  question: string
  closesAt: number
  phase: VeilPollPhase
  counts?: VeilPollCounts
  motion?: Event
  members?: string[]
  tally?: Event
}
export interface VeilPollHostRow {
  id: string
  question: string
  closesAt: number
  phase: VeilPollPhase
  ticket: string
}
export type VeilPollLink = { origin: string; poll: string } & (
  { authority?: undefined; ticket?: undefined } | { authority: string; ticket: string })

export function pollObject(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(field => fields.includes(field))
}
export function pollHex(value: unknown): value is string { return typeof value === 'string' && POLL_HEX.test(value) }

export function readPollCircle(members: unknown) {
  if (!Array.isArray(members) || members.length < 2 || members.length > VEIL_POLL_MAX_VOTERS || !members.every(pollHex)) {
    throw Error('Choose 2 to ' + VEIL_POLL_MAX_VOTERS + ' distinct voting keys.')
  }
  for (const key of members) schnorr.utils.lift_x(BigInt('0x' + key))
  return createTrustCircle(members)
}

export function readPollMotion(value: unknown, authority: string, id?: string) {
  if (!pollObject(value, ['kind', 'pubkey', 'id', 'sig', 'created_at', 'tags', 'content'])
    || value.kind !== 30078 || value.pubkey !== authority || !pollHex(value.id) || id !== undefined && id !== value.id
    || typeof value.content !== 'string' || value.content.trim() !== value.content || !value.content || value.content.length > VEIL_POLL_MAX_QUESTION
    || typeof value.created_at !== 'number' || !Number.isSafeInteger(value.created_at) || value.created_at < 0
    || !Array.isArray(value.tags) || value.tags.length !== 4 || !value.tags.every(tag =>
      Array.isArray(tag) && tag.length === 2 && tag.every(field => typeof field === 'string' && field.length <= 128))) {
    throw Error('Invalid signed poll.')
  }
  const motion = value as unknown as Event
  const tags = new Map(motion.tags.map(tag => [tag[0], tag[1]]))
  const closesAt = Number(tags.get('endsAt')), quorum = Number(tags.get('quorum'))
  if (!ROUND.test(tags.get('d') ?? '') || !pollHex(tags.get('circle'))
    || !Number.isSafeInteger(closesAt) || String(closesAt) !== tags.get('endsAt')
    || closesAt <= motion.created_at || closesAt > motion.created_at + VEIL_POLL_MAX_SECONDS
    || !Number.isSafeInteger(quorum) || quorum < 1 || quorum > VEIL_POLL_MAX_VOTERS || String(quorum) !== tags.get('quorum')
    || !verifyEventUncached(motion)) throw Error('Invalid signed poll.')
  return { motion, opensAt: motion.created_at, closesAt, quorum }
}

export function readPollBallot(value: unknown, size: number): Contribution | undefined {
  if (!pollObject(value, ['keyImage', 'metrics', 'signature']) || typeof value.keyImage !== 'string' || !IMAGE.test(value.keyImage)
    || !pollObject(value.metrics, ['rank']) || value.metrics.rank !== 0 && value.metrics.rank !== 1) return undefined
  const signature = value.signature
  if (!pollObject(signature, ['keyImage', 'c0', 'responses', 'ring', 'message', 'electionId', 'domain'])
    || signature.keyImage !== value.keyImage || !pollHex(signature.c0)
    || !Array.isArray(signature.responses) || signature.responses.length !== size || !signature.responses.every(pollHex)
    || !Array.isArray(signature.ring) || signature.ring.length !== size || !signature.ring.every(pollHex)
    || typeof signature.message !== 'string' || signature.message.length > 512
    || typeof signature.electionId !== 'string' || signature.electionId.length > 512
    || signature.domain !== undefined && (typeof signature.domain !== 'string' || signature.domain.length > 128)) return undefined
  return value as unknown as Contribution
}
