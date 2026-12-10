import { schnorr } from '@noble/curves/secp256k1.js'
import { bytesToHex, randomBytes } from '@noble/hashes/utils.js'
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure'
import type { NodeRoomRecord } from '@forgesworn/fold-kit/node-room'
import { aggregateContributions, contributeAssertion, createTrustCircle, type Contribution } from 'nostr-veil/proof'
import { openSealed, sealTo } from '../../src/seal.js'
import { verifyEventUncached } from '../../src/verify.js'
import { readPollBallot } from '../../src/veil-room-poll.js'
import type { DeviceStore } from './device-store.js'
import { introductionAccountKey, type NodeIntroductionKeeper } from './node-introductions.js'

export const ROOM_ENDORSEMENTS_PREFIX = 'kithmoot.room-endorsements.v1.'
const REQUEST = 'kithmoot-endorse-request1:', RESPONSE = 'kithmoot-endorsement1:'
const KIND = 20479, TTL = 900, KEY = /^[a-f0-9]{64}$/
const MAX_RING = 16
export const MAX_ENDORSEMENT_ENVELOPE = 16384
const bounds = { rank: { min: 1, max: 1, required: true } } as const
export interface RoleCall { call: string; epoch: number; revision: number }
interface RoleRequest extends RoleCall { candidate: string; members: string[]; expiry: number; id: string }

function allowedKeys(items: unknown): string[] {
  if (!Array.isArray(items) || items.length < 2 || items.length > MAX_RING || items.some(item => typeof item !== 'string' || !KEY.test(item))
    || new Set(items).size !== items.length) throw Error('Choose 2 to 16 distinct public endorsement keys.')
  try { for (const key of items) schnorr.utils.lift_x(BigInt('0x' + key)) }
  catch { throw Error('Use valid public endorsement keys.') }
  return [...items].sort()
}

function readRequest(node: NodeRoomRecord, event: Event, now: number): RoleRequest {
  if (event?.pubkey !== node.authority || event.kind !== KIND || !Array.isArray(event.tags) || event.tags.length
    || typeof event.content !== 'string' || event.content.length > 3000 || !Number.isSafeInteger(event.created_at)
    || event.created_at < 0 || event.created_at > now + 60 || !verifyEventUncached(event)) throw Error('Invalid request from the room keeper.')
  const data: unknown = JSON.parse(event.content)
  if (!Array.isArray(data) || data.length !== 9) throw Error('Invalid role request.')
  const [purpose, descriptor, call, epoch, revision, candidate, nonce, expiry, members] = data
  if (purpose !== 'kithmoot-moderator-endorsement-v1' || descriptor !== node.event.id
    || typeof call !== 'string' || !call.length || call.length > 128
    || !Number.isSafeInteger(epoch) || epoch < 0 || !Number.isSafeInteger(revision) || revision < 0
    || typeof candidate !== 'string' || !KEY.test(candidate) || typeof nonce !== 'string' || !KEY.test(nonce)
    || !Number.isSafeInteger(expiry) || expiry <= event.created_at || now >= expiry
    || expiry > Math.min(event.created_at + TTL, node.endsAt ?? Infinity)) throw Error('Use a current moderator request for this room.')
  const roster = allowedKeys(members)
  if (roster.includes(candidate)) throw Error('Use separate endorsement keys from the candidate’s account key.')
  return { call, epoch, revision, candidate, expiry, members: roster, id: event.id }
}

function seal(prefix: string, value: unknown, recipient: string): string {
  const secret = generateSecretKey()
  try { return prefix + getPublicKey(secret) + ':' + sealTo(JSON.stringify(value), secret, recipient) }
  finally { secret.fill(0) }
}

function open(prefix: string, input: string, key: Uint8Array): unknown {
  const text = input.trim()
  if (text.length <= MAX_ENDORSEMENT_ENVELOPE && text.startsWith(prefix)) {
    const [sender, ciphertext, extra] = text.slice(prefix.length).split(':')
    if (sender && KEY.test(sender) && ciphertext && extra === undefined) {
      try { return JSON.parse(openSealed(ciphertext, sender, key)) }
      catch { /* A mistyped or misaddressed envelope supplies no proof. */ }
    }
  }
  throw Error('Check that this sealed text is complete and intended for your key.')
}

function eventFor(node: NodeRoomRecord, role: RoleCall, candidate: string, members: string[], authority: Uint8Array, now: number): Event {
  const nonce = bytesToHex(randomBytes(32))
  const content = JSON.stringify(['kithmoot-moderator-endorsement-v1', node.event.id, role.call, role.epoch,
    role.revision, candidate, nonce, Math.min(now + TTL, node.endsAt ?? Infinity), members])
  const event = finalizeEvent({ kind: KIND, content, tags: [], created_at: now }, authority)
  readRequest(node, event, now)
  return event
}

// A new key-image scope for each role request, even when a keeper chooses
// the same ring again. The signed request id also binds the proof subject.
const circleFor = (request: RoleRequest) => createTrustCircle(request.members, { scope: request.id })

export function reviewModeratorRequest(node: NodeRoomRecord, envelope: string, key: Uint8Array, now: number): RoleRequest {
  const request = readRequest(node, open(REQUEST, envelope, key) as Event, now)
  if (!request.members.includes(getPublicKey(key))) throw Error('This key is outside the requested endorsement group.')
  return request
}

export function endorseModerator(node: NodeRoomRecord, envelope: string, key: Uint8Array, now: number): string {
  const request = reviewModeratorRequest(node, envelope, key, now)
  const circle = circleFor(request)
  const contribution = contributeAssertion(circle, request.id, { rank: 1 }, bytesToHex(key), circle.members.indexOf(getPublicKey(key)),
    { proofVersion: 'v2', kind: 30382 })
  return seal(RESPONSE, contribution, node.authority)
}

interface StoredRolePolicy { descriptor: string; members: string[]; event?: Event; replies: string[] }
export interface ModeratorProgress { candidate: string; expiry: number; count: number; members: string[] }
const slot = (owner: NodeIntroductionKeeper) => ROOM_ENDORSEMENTS_PREFIX + owner.participant + '.' + owner.node.room
const matches = (request: RoleRequest, role: RoleCall): boolean =>
  request.call === role.call && request.epoch === role.epoch && request.revision === role.revision

function load(store: DeviceStore, owner: NodeIntroductionKeeper): StoredRolePolicy | undefined {
  const raw = store.get(slot(owner))
  if (raw === null) return undefined
  if (raw.length > MAX_RING * MAX_ENDORSEMENT_ENVELOPE + 8192) throw Error('This moderator policy could not be read.')
  const data = JSON.parse(raw) as StoredRolePolicy | null
  if (!data || data.descriptor !== owner.node.event.id || !Array.isArray(data.replies) || data.replies.length > MAX_RING
    || data.replies.some(value => typeof value !== 'string' || value.length > MAX_ENDORSEMENT_ENVELOPE)
    || getPublicKey(owner.authoritySk) !== owner.node.authority) throw Error('This moderator policy could not be read.')
  return { ...data, members: allowedKeys(data.members) }
}

export function moderatorEndorsers(store: DeviceStore, owner: NodeIntroductionKeeper): string[] {
  return load(store, owner)?.members ?? []
}

export function setModeratorEndorsers(store: DeviceStore, owner: NodeIntroductionKeeper, text: string): void {
  const members = text.split(/\s+/).filter(Boolean).map(introductionAccountKey)
  if (!members.length) { store.remove(slot(owner)); return }
  const previous = load(store, owner)
  const keys = allowedKeys(members)
  if (previous?.members.join() === keys.join()) return
  store.set(slot(owner), JSON.stringify({ descriptor: owner.node.event.id, members: keys, replies: [] } satisfies StoredRolePolicy))
}

export function startModeratorRequest(store: DeviceStore, owner: NodeIntroductionKeeper, role: RoleCall, candidate: string, now: number): void {
  const policy = load(store, owner)
  if (!policy) throw Error('Save the approved endorsement keys first.')
  const event = eventFor(owner.node, role, candidate, policy.members, owner.authoritySk, now)
  store.set(slot(owner), JSON.stringify({ ...policy, event, replies: [] }))
}

function pending(policy: StoredRolePolicy, node: NodeRoomRecord, role: RoleCall, now: number): RoleRequest {
  if (!policy.event) throw Error('Start a moderator request for this call first.')
  const request = readRequest(node, policy.event, now)
  if (!matches(request, role) || request.members.join() !== policy.members.join()) throw Error('The call or roles changed. Start a new moderator request.')
  return request
}

export function sealModeratorRequest(store: DeviceStore, owner: NodeIntroductionKeeper, role: RoleCall, member: string, now: number): string {
  const policy = load(store, owner)
  if (!policy || !pending(policy, owner.node, role, now).members.includes(member)) throw Error('Choose an approved endorsement key.')
  return seal(REQUEST, policy.event, member)
}

function ballot(owner: NodeIntroductionKeeper, request: RoleRequest, envelope: string): Contribution {
  const proof = readPollBallot(open(RESPONSE, envelope, owner.authoritySk), request.members.length)
  if (!proof || proof.metrics.rank !== 1) throw Error('Invalid moderator endorsement.')
  return proof
}

function count(owner: NodeIntroductionKeeper, request: RoleRequest, replies: string[]): number {
  if (!replies.length) return 0
  const contributions = replies.map(envelope => ballot(owner, request, envelope))
  aggregateContributions(circleFor(request), request.id, contributions,
    { contributionBounds: bounds, aggregate: 'sum', proofVersion: 'v2' })
  return contributions.length
}

export function importModeratorEndorsement(store: DeviceStore, owner: NodeIntroductionKeeper, role: RoleCall, input: string, now: number): boolean {
  const policy = load(store, owner)
  if (!policy) throw Error('Save the approved endorsement keys first.')
  const request = pending(policy, owner.node, role, now)
  const envelope = input.trim(), proof = ballot(owner, request, envelope)
  const duplicate = policy.replies.some(previous => ballot(owner, request, previous).keyImage === proof.keyImage)
  if (duplicate) {
    count(owner, request, [envelope])
    return false
  }
  if (policy.replies.length >= request.members.length) throw Error('All eligible endorsements are already recorded.')
  const replies = [...policy.replies, envelope]
  count(owner, request, replies)
  store.set(slot(owner), JSON.stringify({ ...policy, replies }))
  return true
}

export function moderatorProgress(store: DeviceStore, owner: NodeIntroductionKeeper, role: RoleCall, now: number): ModeratorProgress | undefined {
  const policy = load(store, owner)
  if (!policy?.event) return undefined
  let request: RoleRequest
  try { request = pending(policy, owner.node, role, now) } catch { return undefined }
  return { candidate: request.candidate, expiry: request.expiry, count: count(owner, request, policy.replies), members: request.members }
}

export function requireModeratorEndorsements(store: DeviceStore, owner: NodeIntroductionKeeper, role: RoleCall, candidate: string, now: number): void {
  if (!moderatorEndorsers(store, owner).length) return
  const progress = moderatorProgress(store, owner, role, now)
  if (progress?.candidate !== candidate || progress.count < 2) {
    throw Error('Open Room details → Moderator endorsements to collect two endorsements for this person and call.')
  }
}
