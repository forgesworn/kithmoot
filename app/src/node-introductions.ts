import type { NodeRoomRecord } from '@forgesworn/fold-kit/node-room'
import { decode } from 'nostr-tools/nip19'
import { generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure'
import type { ParticipantIdentity } from '../../src/identity.js'
import { openSealed, sealTo } from '../../src/seal.js'
import { verifyEventUncached } from '../../src/verify.js'
import type { DeviceStore } from './device-store.js'

export interface NodeIntroductionKeeper {
  node: NodeRoomRecord
  participant: string
  authoritySk: Uint8Array
}

export interface NodeIntroduction {
  id: string
  sponsor: string
  applicant: string
  createdAt: number
  expiresAt: number
}

interface SealedIntroduction { envelope: string; introduction: NodeIntroduction }
interface SavedIntroductions { descriptor: string; sponsors: string[]; envelopes: string[] }

const KEY = /^[0-9a-f]{64}$/
const ENVELOPE = 'kithmoot-intro1:'
// An application event carried only inside the sealed introduction.
const KIND = 20479
const TTL = 24 * 60 * 60
const MAX_SPONSORS = 64, MAX_INTRODUCTIONS = 24
const MAX_NODE_INTRODUCTION_LENGTH = 4096
export const NODE_INTRODUCTIONS_PREFIX = 'kithmoot.node-introductions.v1.'

function accountKey(value: string): string {
  const input = value.trim()
  if (KEY.test(input.toLowerCase())) return input.toLowerCase()
  try {
    if (input.startsWith('npub1') && input.length === 63) {
      const key = decode(input)
      if (key.type === 'npub') return key.data
    }
  } catch { /* Invalid public key. */ }
  throw Error('Enter a KithMoot account public key as an npub or 64 hex characters.')
}

function readIntroduction(node: NodeRoomRecord, event: Event): NodeIntroduction | undefined {
  if (event?.kind !== KIND || !KEY.test(event.pubkey) || !Array.isArray(event.tags) || event.tags.length
    || typeof event.content !== 'string' || !Number.isSafeInteger(event.created_at) || event.created_at < 0) return
  const payload: unknown = JSON.parse(event.content)
  if (!Array.isArray(payload) || payload.length !== 4) return
  const [version, descriptor, applicant, expiresAt] = payload
  if (version !== 1 || descriptor !== node.event.id || typeof applicant !== 'string' || !KEY.test(applicant)
    || applicant === event.pubkey || !Number.isSafeInteger(expiresAt) || expiresAt <= event.created_at
    || expiresAt > Math.min(event.created_at + TTL, node.endsAt ?? Infinity) || !verifyEventUncached(event)) return
  return { id: event.id, sponsor: event.pubkey, applicant, expiresAt, createdAt: event.created_at }
}

export async function createNodeIntroduction(node: NodeRoomRecord, identity: ParticipantIdentity, guest: string, now: number): Promise<string> {
  const applicant = accountKey(guest)
  if (applicant === identity.pubkey) throw Error('Choose another person to introduce.')
  const expiresAt = Math.min(now + TTL, node.endsAt ?? Infinity)
  if (expiresAt <= now) throw Error('This room has ended.')
  const content = JSON.stringify([1, node.event.id, applicant, expiresAt])
  const event = await identity.signEvent({ kind: KIND, created_at: now, tags: [], content })
  if (event.pubkey !== identity.pubkey || event.content !== content || event.created_at !== now || !readIntroduction(node, event)) {
    throw Error('The signer returned an invalid introduction.')
  }
  const { kind, pubkey, created_at, tags, id, sig } = event
  const key = generateSecretKey()
  try {
    const sealed = sealTo(JSON.stringify({ kind, pubkey, created_at, tags, content, id, sig }), key, node.authority)
    return ENVELOPE + getPublicKey(key) + ':' + sealed
  } finally { key.fill(0) }
}

function openIntroduction(keeper: NodeIntroductionKeeper, envelope: string): NodeIntroduction | undefined {
  if (envelope.length > MAX_NODE_INTRODUCTION_LENGTH || !envelope.startsWith(ENVELOPE)) return
  const [sender, ciphertext, extra] = envelope.slice(ENVELOPE.length).split(':')
  if (!sender || !KEY.test(sender) || !ciphertext || extra !== undefined) return
  try {
    return readIntroduction(keeper.node, JSON.parse(openSealed(ciphertext, sender, keeper.authoritySk)) as Event)
  } catch { return }
}

function current(entry: NodeIntroduction, now: number): boolean {
  return entry.createdAt <= now + 60 && now < entry.expiresAt
}

const slot = (keeper: NodeIntroductionKeeper) => NODE_INTRODUCTIONS_PREFIX + keeper.participant + '.' + keeper.node.room

// Reuse verified envelopes on approval redraws, while reading the current
// storage value each time so a removed sponsor cannot remain visible.
const recent = new WeakMap<DeviceStore, { slot: string; descriptor: string; raw: string; sponsors: string[]; sealed: SealedIntroduction[] }>()

function readSaved(store: DeviceStore, keeper: NodeIntroductionKeeper): { sponsors: string[]; sealed: SealedIntroduction[] } {
  const key = slot(keeper), raw = store.get(key)
  if (raw === null) { recent.delete(store); return { sponsors: [], sealed: [] } }
  const cached = recent.get(store)
  const descriptor = keeper.node.event.id
  if (getPublicKey(keeper.authoritySk) !== keeper.node.authority) throw Error('Open the room you manage to read its introductions.')
  if (cached?.slot === key && cached.descriptor === descriptor && cached.raw === raw) return cached
  if (raw.length > MAX_INTRODUCTIONS * MAX_NODE_INTRODUCTION_LENGTH + 8192) throw Error('Saved introductions are too large.')
  const saved = JSON.parse(raw) as Partial<SavedIntroductions> | null
  if (typeof saved?.descriptor !== 'string' || !KEY.test(saved.descriptor)) throw Error('Saved introductions could not be read.')
  if (saved.descriptor !== descriptor) return { sponsors: [], sealed: [] }
  const { sponsors, envelopes } = saved
  if (!Array.isArray(sponsors) || sponsors.length > MAX_SPONSORS || sponsors.some(key => typeof key !== 'string' || !KEY.test(key))
    || !Array.isArray(envelopes) || envelopes.length > MAX_INTRODUCTIONS || envelopes.some(value => typeof value !== 'string')) {
    throw Error('Saved introductions could not be read.')
  }
  const sealed: SealedIntroduction[] = []
  for (const envelope of envelopes) {
    const introduction = openIntroduction(keeper, envelope)
    if (introduction && sponsors.includes(introduction.sponsor)) sealed.push({ envelope, introduction })
  }
  const result = { slot: key, descriptor, raw, sponsors, sealed }
  recent.set(store, result)
  return result
}

function save(store: DeviceStore, keeper: NodeIntroductionKeeper, sponsors: string[], sealed: SealedIntroduction[], now: number): void {
  const envelopes = sealed.filter(({ introduction }) => sponsors.includes(introduction.sponsor) && current(introduction, now))
    .map(({ envelope }) => envelope)
  store.set(slot(keeper), JSON.stringify({ descriptor: keeper.node.event.id, sponsors, envelopes } satisfies SavedIntroductions))
}

export function listNodeSponsors(store: DeviceStore, keeper: NodeIntroductionKeeper): string[] {
  return [...readSaved(store, keeper).sponsors]
}

export function saveNodeSponsors(store: DeviceStore, keeper: NodeIntroductionKeeper, text: string, now: number): void {
  const sponsors = [...new Set(text.split(/\s+/).filter(Boolean).map(accountKey))].sort()
  if (sponsors.length > MAX_SPONSORS) throw Error('Choose up to 64 sponsors for this room.')
  save(store, keeper, sponsors, readSaved(store, keeper).sealed, now)
}

export function importNodeIntroduction(store: DeviceStore, keeper: NodeIntroductionKeeper, input: string, now: number): boolean {
  const envelope = input.trim()
  const introduction = openIntroduction(keeper, envelope)
  if (!introduction || !current(introduction, now)) throw Error('Use a valid, unexpired introduction for the current room.')
  const { sponsors, sealed } = readSaved(store, keeper)
  if (!sponsors.includes(introduction.sponsor)) throw Error('This account is not an approved sponsor for this room.')
  if (sealed.some(entry => entry.introduction.id === introduction.id)) return false
  const pending = sealed.filter(entry => current(entry.introduction, now))
  if (pending.length >= MAX_INTRODUCTIONS) throw Error('Remove an introduction before adding another.')
  save(store, keeper, sponsors, [...pending, { envelope, introduction }], now)
  return true
}

export function listNodeIntroductions(store: DeviceStore, keeper: NodeIntroductionKeeper, now: number): NodeIntroduction[] {
  return readSaved(store, keeper).sealed.map(entry => entry.introduction)
    .filter(entry => current(entry, now)).map(entry => ({ ...entry }))
}

export function findNodeIntroduction(store: DeviceStore, keeper: NodeIntroductionKeeper, applicant: string, now: number,
  blocked: (sponsor: string) => boolean = () => false): NodeIntroduction | undefined {
  return listNodeIntroductions(store, keeper, now)
    .filter(entry => entry.applicant === applicant && !blocked(entry.sponsor))
    .sort((a, b) => b.expiresAt - a.expiresAt)[0]
}

export function removeNodeIntroduction(store: DeviceStore, keeper: NodeIntroductionKeeper, id: string, now: number): void {
  const { sponsors, sealed } = readSaved(store, keeper)
  save(store, keeper, sponsors, sealed.filter(entry => entry.introduction.id !== id), now)
}
