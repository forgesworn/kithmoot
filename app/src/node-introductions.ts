import type { NodeRoomRecord } from '@forgesworn/fold-kit/node-room'
import { decode } from 'nostr-tools/nip19'
import { generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure'
import type { ParticipantIdentity } from '../../src/identity.js'
import { openSealed, sealTo } from '../../src/seal.js'
import { verifyEventUncached } from '../../src/verify.js'
import { loadNodeGroups, resolveNodeGroup, type NodeGroupScope } from './node-groups.js'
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
  bot?: true
}

interface SealedIntroduction { envelope: string; introduction: NodeIntroduction }
export interface RoomSponsorGroup { id: string; members: string[] }
interface SavedIntroductions { descriptor: string; sponsors: string[]; group?: RoomSponsorGroup; envelopes: string[] }
export const sponsorGroupScope = (keeper: NodeIntroductionKeeper): NodeGroupScope =>
  ({ owner: keeper.participant, serviceKey: keeper.node.serviceKey, purpose: 'sponsorship' })

export function previewRoomSponsorGroup(store: DeviceStore, keeper: NodeIntroductionKeeper, id: string): RoomSponsorGroup {
  return { id, members: resolveNodeGroup(loadNodeGroups(store, sponsorGroupScope(keeper)), id).map(member => member.key) }
}

const KEY = /^[0-9a-f]{64}$/
const ENVELOPE = 'kithmoot-intro1:'
// An application event carried only inside the sealed introduction.
const KIND = 20479
const TTL = 24 * 60 * 60
const MAX_SPONSORS = 64, MAX_INTRODUCTIONS = 24
const MAX_NODE_INTRODUCTION_LENGTH = 4096
export const NODE_INTRODUCTIONS_PREFIX = 'kithmoot.node-introductions.v1.'

export function introductionAccountKey(value: string): string {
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
  if (!Array.isArray(payload) || (payload.length !== 4 && payload.length !== 5)) return
  const [version, descriptor, applicant, expiresAt, purpose] = payload
  const bot = purpose === 'bot'
  if (payload.length === 5 && (!bot || expiresAt !== node.endsAt)) return
  if (version !== 1 || descriptor !== node.event.id || typeof applicant !== 'string' || !KEY.test(applicant)
    || applicant === event.pubkey || !Number.isSafeInteger(expiresAt) || expiresAt <= event.created_at
    || expiresAt > Math.min(event.created_at + TTL, node.endsAt ?? Infinity) || !verifyEventUncached(event)) return
  return { id: event.id, sponsor: event.pubkey, applicant, expiresAt, createdAt: event.created_at, ...(bot ? { bot: true } : {}) }
}

export function canSponsorBot(node: NodeRoomRecord, now: number): boolean {
  return node.endsAt !== undefined && node.endsAt > now && node.endsAt <= now + TTL
}

export async function createNodeIntroduction(node: NodeRoomRecord, identity: ParticipantIdentity, guest: string, now: number, bot = false): Promise<string> {
  const applicant = introductionAccountKey(guest)
  if (applicant === identity.pubkey) throw Error('Choose another person to introduce.')
  const expiresAt = Math.min(now + TTL, node.endsAt ?? Infinity)
  if (expiresAt <= now) throw Error('This room has ended.')
  if (bot && !canSponsorBot(node, now)) throw Error('Choose a hosted meeting ending within 24 hours to sponsor a bot.')
  const content = JSON.stringify([1, node.event.id, applicant, expiresAt, ...(bot ? ['bot'] : [])])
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

// Cache only verified envelopes. Group membership is read from current local
// storage on each decision, even when the envelopes themselves have not changed.
type HeldIntroductions = { sponsors: string[]; group?: RoomSponsorGroup; sealed: SealedIntroduction[] }
const recent = new WeakMap<DeviceStore, { key: string; raw: string; descriptor: string; value: HeldIntroductions }>()

function readSaved(store: DeviceStore, keeper: NodeIntroductionKeeper): HeldIntroductions {
  const key = slot(keeper), raw = store.get(key), descriptor = keeper.node.event.id
  if (getPublicKey(keeper.authoritySk) !== keeper.node.authority) throw Error('Open the room you manage to read its introductions.')
  if (raw === null) { recent.delete(store); return { sponsors: [], sealed: [] } }
  const cached = recent.get(store)
  if (cached?.key === key && cached.descriptor === descriptor && cached.raw === raw) return cached.value
  if (raw.length > MAX_INTRODUCTIONS * MAX_NODE_INTRODUCTION_LENGTH + 12288) throw Error('Saved introductions are too large.')
  const saved = JSON.parse(raw) as Partial<SavedIntroductions> | null
  if (typeof saved?.descriptor !== 'string' || !KEY.test(saved.descriptor)) throw Error('Saved introductions could not be read.')
  if (saved.descriptor !== descriptor) return { sponsors: [], sealed: [] }
  const { sponsors, group, envelopes } = saved
  const keys = (value: unknown): value is string[] => Array.isArray(value) && value.length <= MAX_SPONSORS
    && value.every(key => typeof key === 'string' && KEY.test(key))
  if (!keys(sponsors) || group !== undefined && (!group || typeof group.id !== 'string'
    || !/^[a-zA-Z0-9_-]{1,64}$/.test(group.id) || !keys(group.members))
    || !Array.isArray(envelopes) || envelopes.length > MAX_INTRODUCTIONS || envelopes.some(value => typeof value !== 'string')) {
    throw Error('Saved introductions could not be read.')
  }
  const sealed = envelopes.flatMap(envelope => {
    const introduction = openIntroduction(keeper, envelope)
    return introduction ? [{ envelope, introduction }] : []
  })
  const value = { sponsors, group, sealed }
  recent.set(store, { key, descriptor, raw, value })
  return value
}

function approvedSponsors(store: DeviceStore, keeper: NodeIntroductionKeeper, saved: HeldIntroductions): Set<string> {
  const keys = new Set(saved.sponsors)
  if (!saved.group) return keys
  try {
    const reviewed = new Set(saved.group.members)
    for (const key of previewRoomSponsorGroup(store, keeper, saved.group.id).members) if (reviewed.has(key)) keys.add(key)
  } catch { /* Missing or unreadable groups provide no authority. */ }
  return keys
}

function save(store: DeviceStore, keeper: NodeIntroductionKeeper, saved: HeldIntroductions, now: number): void {
  const { sponsors, group, sealed } = saved
  const approved = approvedSponsors(store, keeper, saved)
  const envelopes = sealed.filter(({ introduction }) => approved.has(introduction.sponsor) && current(introduction, now))
    .map(({ envelope }) => envelope)
  store.set(slot(keeper), JSON.stringify({ descriptor: keeper.node.event.id, sponsors, group, envelopes } satisfies SavedIntroductions))
}

export function listNodeSponsors(store: DeviceStore, keeper: NodeIntroductionKeeper): string[] {
  return [...readSaved(store, keeper).sponsors]
}

export function savedRoomSponsorGroup(store: DeviceStore, keeper: NodeIntroductionKeeper): RoomSponsorGroup | undefined {
  const group = readSaved(store, keeper).group
  return group && { id: group.id, members: [...group.members] }
}

export function saveNodeSponsors(store: DeviceStore, keeper: NodeIntroductionKeeper, text: string, now: number, group?: RoomSponsorGroup): void {
  const sponsors = [...new Set(text.split(/\s+/).filter(Boolean).map(introductionAccountKey))].sort()
  const existing = readSaved(store, keeper)
  if (group && previewRoomSponsorGroup(store, keeper, group.id).members.join() !== group.members.join()) {
    throw Error('The group changed. Review its accounts before saving.')
  }
  if (new Set([...sponsors, ...group?.members ?? []]).size > MAX_SPONSORS) throw Error('Choose up to 64 sponsors for this room.')
  const previous = approvedSponsors(store, keeper, existing)
  save(store, keeper, { sponsors, group, sealed: existing.sealed.filter(({ introduction }) => previous.has(introduction.sponsor)) }, now)
}

export function importNodeIntroduction(store: DeviceStore, keeper: NodeIntroductionKeeper, input: string, now: number): boolean {
  const envelope = input.trim()
  const introduction = openIntroduction(keeper, envelope)
  if (!introduction || !current(introduction, now)) throw Error('Use a valid, unexpired introduction for the current room.')
  const saved = readSaved(store, keeper), approved = approvedSponsors(store, keeper, saved)
  if (!approved.has(introduction.sponsor)) throw Error('This account is not an approved sponsor for this room.')
  if (saved.sealed.some(entry => entry.introduction.id === introduction.id)) return false
  const pending = saved.sealed.filter(entry => approved.has(entry.introduction.sponsor) && current(entry.introduction, now))
  if (pending.length >= MAX_INTRODUCTIONS) throw Error('Remove an introduction before adding another.')
  save(store, keeper, { ...saved, sealed: [...pending, { envelope, introduction }] }, now)
  return true
}

export function listNodeIntroductions(store: DeviceStore, keeper: NodeIntroductionKeeper, now: number): NodeIntroduction[] {
  const saved = readSaved(store, keeper), approved = approvedSponsors(store, keeper, saved)
  return saved.sealed.map(entry => entry.introduction)
    .filter(entry => approved.has(entry.sponsor) && current(entry, now)).map(entry => ({ ...entry }))
}

export function findNodeIntroduction(store: DeviceStore, keeper: NodeIntroductionKeeper, applicant: string, now: number,
  blocked: (sponsor: string) => boolean = () => false): NodeIntroduction | undefined {
  return listNodeIntroductions(store, keeper, now)
    .filter(entry => entry.applicant === applicant && !blocked(entry.sponsor))
    .sort((a, b) => b.expiresAt - a.expiresAt)[0]
}

export function removeNodeIntroduction(store: DeviceStore, keeper: NodeIntroductionKeeper, id: string, now: number): void {
  const saved = readSaved(store, keeper)
  save(store, keeper, { ...saved, sealed: saved.sealed.filter(entry => entry.introduction.id !== id) }, now)
}
