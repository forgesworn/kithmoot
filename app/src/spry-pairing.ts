import { claimSpryPairing, parseSpryPairingLink, parseSpryOffer, spryEndpoint, type SpryPairing, type SpryOffer } from '../../src/spry.js'

const KEY = 'kithmoot.spry-pairing.v1'
/** Accept a pasted app/web pairing link without navigating or contacting it. */
export function parseSpryPairingInput(text: string): string {
  const value = text.trim()
  if (value.length > 4096) throw new Error('This Spry pairing link could not be read.')
  const url = new URL(value)
  const app = url.protocol === 'kithmoot:' && url.host === 'join' && ['', '/'].includes(url.pathname)
  const web = url.protocol === 'https:' && url.host && ['/j', '/j/'].includes(url.pathname)
  if ((!app && !web) || url.username || url.password || url.search) throw new Error('This Spry pairing link could not be read.')
  parseSpryPairingLink(url.hash)
  return url.hash
}
export function parseAccountSpryPairing(value: unknown): SpryPairing {
  if (!value || typeof value !== 'object') throw new Error('Invalid Spry pairing')
  const raw = value as Partial<SpryPairing>
  if (raw.v !== 1 || typeof raw.id !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(raw.id) ||
      typeof raw.secretKey !== 'string' || !/^[a-f0-9]{64}$/.test(raw.secretKey)) throw new Error('Invalid Spry pairing')
  return { v: 1, endpoint: spryEndpoint(raw.endpoint), id: raw.id, secretKey: raw.secretKey }
}
export function saveSpryPairing(store: Pick<Storage, 'setItem'>, pair: SpryPairing, participant: string): void {
  store.setItem(KEY, JSON.stringify({ ...parseAccountSpryPairing(pair), participant }))
}
export function loadSpryPairing(store: Pick<Storage, 'getItem'>, participant: string): SpryPairing | undefined {
  const text = store.getItem(KEY)
  if (!text) return undefined
  try {
    if (text.length > 4096) throw new Error()
    const raw = JSON.parse(text)
    if (raw.participant !== participant) return undefined
    if (raw.v !== 1 || !/^[A-Za-z0-9_-]{43}$/.test(raw.id) || !/^[a-f0-9]{64}$/.test(raw.secretKey)) throw new Error()
    return { v: 1, endpoint: spryEndpoint(raw.endpoint), id: raw.id, secretKey: raw.secretKey }
  } catch { throw new Error("The Spry pairing can't be read. Unpair it in Settings › Calls › Your Spry node, then pair again.") }
}
export function removeSpryPairing(store: Pick<Storage, 'removeItem'>): void { store.removeItem(KEY) }

const ROOMS_KEY = 'kithmoot.spry-rooms.v1'
/**
 * A saved room offer and where it came from. `pairing` is the id of the
 * pairing whose own `/v1/grants` answer gave it, or undefined for anything
 * else (another member's offer, or one saved before this was kept): only an
 * offer with this pairing's id is ever treated as this device's own grant.
 * `shared` marks a grant this device offered to the room as its own.
 */
export interface SavedSpryOffer { offer: SpryOffer; pairing?: string; shared: boolean }
const PAIRING_ID = /^[A-Za-z0-9_-]{43}$/
function savedOffers(store: Pick<Storage, 'getItem'>): Record<string, SavedSpryOffer> {
  try {
    const value = store.getItem(ROOMS_KEY)
    if (!value || value.length > 262144) return {}
    const entries = Object.entries(JSON.parse(value)).slice(0, 64).flatMap(([key, value]) => {
      // Stored as `{v:2,offer,pairing}`; an older bare offer reads as no pairing.
      const raw = value as { v?: unknown; offer?: unknown; pairing?: unknown; shared?: unknown } | null
      const v2 = !!raw && typeof raw === 'object' && raw.v === 2
      const offer = parseSpryOffer(v2 ? raw!.offer : value)
      if (!offer || offer.expiresAt <= Date.now() / 1000) return []
      const pairing = v2 && typeof raw!.pairing === 'string' && PAIRING_ID.test(raw!.pairing) ? raw!.pairing : undefined
      return [[key, { offer, ...(pairing ? { pairing } : {}), shared: v2 && raw!.shared === true }]]
    })
    return Object.fromEntries(entries)
  } catch { return {} }
}
function writeOffers(store: Pick<Storage, 'setItem'>, offers: Record<string, SavedSpryOffer>): void {
  const entries = Object.entries(offers).sort((a, b) => b[1].offer.expiresAt - a[1].offer.expiresAt).slice(0, 64)
    .map(([key, saved]) => [key, { v: 2, offer: saved.offer, pairing: saved.pairing ?? null, ...(saved.shared ? { shared: true } : {}) }])
  store.setItem(ROOMS_KEY, JSON.stringify(Object.fromEntries(entries)))
}
export function loadSpryOffer(store: Pick<Storage, 'getItem'>, participant: string, room: string): SpryOffer | undefined {
  return savedOffers(store)[`${participant}:${room}`]?.offer
}
export function loadSavedSpryOffer(store: Pick<Storage, 'getItem'>, participant: string, room: string): SavedSpryOffer | undefined {
  return savedOffers(store)[`${participant}:${room}`]
}
/** Keep `offer` for the room. `pairing` names the pairing whose own grant it
 *  is; an offer with the same token keeps the pairing and the shared mark it
 *  already had, since it is the same grant. */
export function saveSpryOffer(store: Pick<Storage, 'getItem' | 'setItem'>, participant: string, room: string, offer: SpryOffer,
  pairing?: string, shared = false): void {
  const offers = savedOffers(store), key = `${participant}:${room}`
  const old = offers[key]?.offer.token === offer.token && offers[key]?.offer.endpoint === offer.endpoint ? offers[key] : undefined
  const id = pairing ?? old?.pairing
  offers[key] = { offer, ...(id ? { pairing: id } : {}), shared: shared || !!old?.shared }
  writeOffers(store, offers)
}
/** Forget the room's saved offer if it holds one of `tokens`. */
export function removeSpryOffer(store: Pick<Storage, 'getItem' | 'setItem'>, participant: string, room: string, tokens: readonly string[]): void {
  const offers = savedOffers(store), key = `${participant}:${room}`
  if (!offers[key] || !tokens.includes(offers[key]!.offer.token)) return
  delete offers[key]
  writeOffers(store, offers)
}

/**
 * Requests to end sharing this device's call relay in a room, kept until the
 * node confirms (spry withdrawal design, section 1). One per participant,
 * room and pairing; never synced, published or put in a link. A record
 * holds a copy of the pairing secret, so it outlives the pairing changing.
 *
 * `pending` and `withheld` records are retried. `expired` is what a record
 * becomes at 30 days while its pairing is still the one in use: its secret and
 * keys are gone and nothing asks the node again, but the room still never asks
 * for, publishes or registers on that grant.
 */
export const SPRY_WITHDRAWALS_KEY = 'kithmoot.spry-withdrawals.v1'
/** The most room-device keys a record keeps for an old node's seal-out. */
export const SPRY_WITHDRAWAL_KEYS = 256
/** The most live (pending or withheld) records; the next is refused. */
export const SPRY_WITHDRAWAL_LIMIT = 64
/** The most expired records; the oldest goes first. */
export const SPRY_WITHDRAWAL_EXPIRED_LIMIT = 256
export const SPRY_WITHDRAWAL_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000
export type SpryWithdrawalState = 'pending' | 'withheld' | 'expired'
export interface SpryWithdrawal {
  v: 1
  participant: string
  room: string
  endpoint: string
  pairing: string
  /** The pairing secret; absent only once expired. */
  secret?: string
  offer: SpryOffer | null
  reason: 'stop' | 'leave'
  share: boolean
  state: SpryWithdrawalState
  /** Room devices' keys to remove from an old `spry:` node's grant. */
  keys: string[]
  revision: number
  createdAt: number
  attempts: number
  nextAt: number
}
export interface SpryWithdrawalId { participant: string; room: string; pairing: string }
export class SpryWithdrawalsFull extends Error {
  constructor() { super('Too many requests to stop sharing are waiting.'); this.name = 'SpryWithdrawalsFull' }
}
const HEX = /^[0-9a-f]{64}$/
const sameWithdrawal = (a: SpryWithdrawalId, b: SpryWithdrawalId): boolean => a.participant === b.participant && a.room === b.room && a.pairing === b.pairing
function parseWithdrawal(value: unknown): SpryWithdrawal | undefined {
  try {
    if (!value || typeof value !== 'object') return undefined
    const raw = value as Partial<SpryWithdrawal>
    const state = raw.state
    if (raw.v !== 1 || typeof raw.participant !== 'string' || !HEX.test(raw.participant) || typeof raw.room !== 'string' || !HEX.test(raw.room) ||
      typeof raw.pairing !== 'string' || !PAIRING_ID.test(raw.pairing) || (state !== 'pending' && state !== 'withheld' && state !== 'expired') ||
      (state === 'expired' ? raw.secret !== undefined : typeof raw.secret !== 'string' || !HEX.test(raw.secret)) ||
      (raw.reason !== 'stop' && raw.reason !== 'leave') || typeof raw.share !== 'boolean' || !Array.isArray(raw.keys) || raw.keys.length > SPRY_WITHDRAWAL_KEYS ||
      raw.keys.some(key => typeof key !== 'string' || !HEX.test(key)) || (state === 'expired' && raw.keys.length) ||
      ![raw.revision, raw.createdAt, raw.attempts, raw.nextAt].every(n => Number.isSafeInteger(n) && n! >= 0)) return undefined
    const endpoint = spryEndpoint(raw.endpoint)
    const offer = raw.offer === null ? null : parseSpryOffer(raw.offer)
    if (offer === undefined || offer && offer.endpoint !== endpoint) return undefined
    return { v: 1, participant: raw.participant, room: raw.room, endpoint, pairing: raw.pairing, ...(state === 'expired' ? {} : { secret: raw.secret }),
      offer, reason: raw.reason, share: raw.share, state, keys: [...raw.keys], revision: raw.revision!, createdAt: raw.createdAt!, attempts: raw.attempts!, nextAt: raw.nextAt! }
  } catch { return undefined }
}
/**
 * An entry this version cannot read: kept byte for byte, and a gate. When
 * its participant, room and pairing can be read it gates that room's own
 * endpoint; when not, the own endpoint in every room.
 */
export interface DamagedSpryWithdrawal { raw: string; participant?: string; room?: string; pairing?: string }
export interface SpryWithdrawalStore {
  records: SpryWithdrawal[]
  damaged: DamagedSpryWithdrawal[]
  /** The whole value cannot be read: nothing is written over it. */
  unreadable: boolean
}
export class SpryWithdrawalsUnreadable extends Error {
  constructor() { super('Requests to stop sharing cannot be read.'); this.name = 'SpryWithdrawalsUnreadable' }
}
const STORE_MOST = 2_097_152
/** The top-level items of a JSON array, each as its own exact text. */
function arrayItems(text: string): string[] {
  const body = text.trim()
  const items: string[] = []
  let depth = 0, quoted = false, escaped = false, start = 1
  for (let i = 1; i < body.length - 1; i++) {
    const c = body[i]
    if (quoted) { if (escaped) escaped = false; else if (c === '\\') escaped = true; else if (c === '"') quoted = false; continue }
    if (c === '"') quoted = true
    else if (c === '[' || c === '{') depth++
    else if (c === ']' || c === '}') depth--
    else if (c === ',' && depth === 0) { items.push(body.slice(start, i).trim()); start = i + 1 }
  }
  const last = body.slice(start, body.length - 1).trim()
  if (last || items.length) items.push(last)
  return items
}
export function readSpryWithdrawalStore(store: Pick<Storage, 'getItem'>): SpryWithdrawalStore {
  let value: string | null
  try { value = store.getItem(SPRY_WITHDRAWALS_KEY) } catch { return { records: [], damaged: [], unreadable: true } }
  if (!value) return { records: [], damaged: [], unreadable: false }
  try {
    if (value.length > STORE_MOST || !Array.isArray(JSON.parse(value))) throw new Error()
  } catch { return { records: [], damaged: [], unreadable: true } }
  const records: SpryWithdrawal[] = [], damaged: DamagedSpryWithdrawal[] = []
  for (const raw of arrayItems(value)) {
    let item: unknown
    try { item = JSON.parse(raw) } catch { item = undefined }
    const record = parseWithdrawal(item)
    // A readable duplicate is dropped, as before: only the first is kept.
    if (record) { if (!records.some(other => sameWithdrawal(other, record))) records.push(record); continue }
    const fields = item && typeof item === 'object' ? item as Partial<SpryWithdrawal> : {}
    const readable = typeof fields.participant === 'string' && HEX.test(fields.participant) && typeof fields.room === 'string' && HEX.test(fields.room) &&
      typeof fields.pairing === 'string' && PAIRING_ID.test(fields.pairing)
    damaged.push(readable ? { raw, participant: fields.participant, room: fields.room, pairing: fields.pairing } : { raw })
  }
  return { records, damaged, unreadable: false }
}
export function loadSpryWithdrawals(store: Pick<Storage, 'getItem'>): SpryWithdrawal[] {
  return readSpryWithdrawalStore(store).records
}
export function findSpryWithdrawal(store: Pick<Storage, 'getItem'>, id: SpryWithdrawalId): SpryWithdrawal | undefined {
  return loadSpryWithdrawals(store).find(record => sameWithdrawal(record, id))
}
/** Write the records, with every damaged entry as it was. Refused over a
 *  value that cannot be read. */
function writeWithdrawals(store: Pick<Storage, 'setItem' | 'removeItem'>, state: SpryWithdrawalStore, list: SpryWithdrawal[], damaged = state.damaged): void {
  if (state.unreadable) throw new SpryWithdrawalsUnreadable()
  const items = [...list.map(record => JSON.stringify(record)), ...damaged.map(entry => entry.raw)]
  if (items.length) store.setItem(SPRY_WITHDRAWALS_KEY, '[' + items.join(',') + ']')
  else store.removeItem(SPRY_WITHDRAWALS_KEY)
}
/**
 * Write `record`, replacing the one with its participant, room and pairing.
 * Throws `SpryWithdrawalsFull` for a new live record past the limit (nothing
 * is evicted), `SpryWithdrawalsUnreadable` over a value that cannot be read,
 * and whatever the store throws: a caller that gets a throw has kept nothing.
 * Expired and damaged entries share their own limit: the oldest expired
 * record drops first, then the oldest damaged entry.
 */
export function putSpryWithdrawal(store: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>, record: SpryWithdrawal): void {
  const checked = parseWithdrawal(record)
  if (!checked) throw new Error('Invalid Spry withdrawal.')
  const state = readSpryWithdrawalStore(store)
  if (state.unreadable) throw new SpryWithdrawalsUnreadable()
  const list = [...state.records]
  const index = list.findIndex(other => sameWithdrawal(other, checked))
  const live = (r: SpryWithdrawal) => r.state !== 'expired'
  if (live(checked) && !(index >= 0 && live(list[index]!)) && list.filter(live).length >= SPRY_WITHDRAWAL_LIMIT) throw new SpryWithdrawalsFull()
  if (index >= 0) list[index] = checked
  else list.push(checked)
  const expired = list.filter(r => !live(r)).sort((a, b) => a.createdAt - b.createdAt)
  let over = Math.max(0, expired.length + state.damaged.length - SPRY_WITHDRAWAL_EXPIRED_LIMIT)
  const dropped = new Set(expired.slice(0, over))
  over -= dropped.size
  writeWithdrawals(store, state, list.filter(r => !dropped.has(r)), state.damaged.slice(over))
}
export function removeSpryWithdrawal(store: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>, id: SpryWithdrawalId): void {
  const state = readSpryWithdrawalStore(store)
  const kept = state.records.filter(record => !sameWithdrawal(record, id))
  if (kept.length !== state.records.length) writeWithdrawals(store, state, kept)
}
/** Delete every record of one pairing: on a confirmed unpair, on Forget, or
 *  when another device clears the synced pairing. */
export function removeSpryWithdrawalsOf(store: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>, pairing: string): void {
  const state = readSpryWithdrawalStore(store)
  const kept = state.records.filter(record => record.pairing !== pairing)
  if (kept.length !== state.records.length) writeWithdrawals(store, state, kept)
}
/** Whether damaged entries gate the own endpoint of `pairing` in this
 *  participant's room: like an expired record that holds no token. */
export function spryWithdrawalDamage(state: SpryWithdrawalStore, participant: string, room: string, pairing: string): boolean {
  return state.unreadable || state.damaged.some(entry => entry.participant === undefined ||
    entry.participant === participant && entry.room === room && entry.pairing === pairing)
}
/** Drop the readable damaged entries of pairings no longer in use. */
export function dropSpryWithdrawalDamage(store: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>, gone: (entry: Required<DamagedSpryWithdrawal>) => boolean): boolean {
  const state = readSpryWithdrawalStore(store)
  const kept = state.damaged.filter(entry => entry.participant === undefined || !gone(entry as Required<DamagedSpryWithdrawal>))
  if (kept.length === state.damaged.length) return false
  writeWithdrawals(store, state, state.records, kept)
  return true
}
/**
 * Lift damaged gates. With a room: that room's readable entries, when share
 * is turned on there. Without: every damaged entry, and an unreadable value
 * is reset, on a confirmed unpair or Forget of the current pairing or when
 * the current pairing changes.
 */
export function clearSpryWithdrawalDamage(store: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>, room?: { participant: string; room: string }): void {
  const state = readSpryWithdrawalStore(store)
  if (!room) {
    if (state.unreadable) { store.removeItem(SPRY_WITHDRAWALS_KEY); return }
    if (state.damaged.length) writeWithdrawals(store, state, state.records, [])
    return
  }
  const kept = state.damaged.filter(entry => !(entry.participant === room.participant && entry.room === room.room))
  if (kept.length !== state.damaged.length) writeWithdrawals(store, state, state.records, kept)
}

/**
 * Pairings this device unpaired with the node's confirmation. Account sync
 * may still offer one back (its removal not yet published): it is refused.
 */
export const SPRY_REVOKED_KEY = 'kithmoot.spry-revoked.v1'
export function isSpryPairingRevoked(store: Pick<Storage, 'getItem'>, id: string): boolean {
  try {
    const list: unknown = JSON.parse(store.getItem(SPRY_REVOKED_KEY) ?? '[]')
    return Array.isArray(list) && list.includes(id)
  } catch { return false }
}
/**
 * Account sync's adoption check: false refuses a pairing this device
 * unpaired with the node's confirmation. The account is then told again,
 * unless this device holds another pairing (telling it would clear that).
 */
export function adoptAccountSpryPairing(store: Pick<Storage, 'getItem'>, participant: string, pair: SpryPairing | null, tellAgain: () => void): boolean {
  let revoked: boolean
  try { revoked = !!pair && isSpryPairingRevoked(store, pair.id) } catch { revoked = false }
  if (!revoked) return true
  let local: SpryPairing | undefined
  try { local = loadSpryPairing(store, participant) } catch { return false }
  if (!local) tellAgain()
  return false
}
export function markSpryPairingRevoked(store: Pick<Storage, 'getItem' | 'setItem'>, id: string): void {
  if (!PAIRING_ID.test(id)) throw new Error('Invalid Spry pairing')
  let list: string[] = []
  try { const raw: unknown = JSON.parse(store.getItem(SPRY_REVOKED_KEY) ?? '[]'); if (Array.isArray(raw)) list = raw.filter((v): v is string => typeof v === 'string' && PAIRING_ID.test(v)) } catch { list = [] }
  store.setItem(SPRY_REVOKED_KEY, JSON.stringify([...list.filter(v => v !== id), id].slice(-32)))
}

const SHARE_KEY = 'kithmoot.spry-share.v1'
const SHARE_LIMIT = 256
const SHARE_ENTRY = /^[0-9a-f]{64}:[0-9a-f]{64}$/
function shareEntries(store: Pick<Storage, 'getItem'>): string[] { return storedEntries(store, SHARE_KEY) }
function storedEntries(store: Pick<Storage, 'getItem'>, key: string): string[] {
  try {
    const value = store.getItem(key)
    if (!value || value.length > SHARE_LIMIT * 140) return []
    const list: unknown = JSON.parse(value)
    return Array.isArray(list) ? [...new Set(list.filter((entry): entry is string => typeof entry === 'string' && SHARE_ENTRY.test(entry)))].slice(-SHARE_LIMIT) : []
  } catch { return [] }
}
/** Whether this person chose, on this device, to share their call relay in
 *  a room they did not make. Rooms they made share without asking. */
export function loadSpryShare(store: Pick<Storage, 'getItem'>, participant: string, room: string): boolean {
  return shareEntries(store).includes(`${participant}:${room}`)
}
/** Kept on this device only: never synced, published or put in a link. */
export function saveSpryShare(store: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>, participant: string, room: string, on: boolean): void {
  const entry = `${participant}:${room}`
  if (!SHARE_ENTRY.test(entry)) throw new Error('Invalid room.')
  const entries = shareEntries(store).filter(value => value !== entry)
  if (on) entries.push(entry)
  const kept = entries.slice(-SHARE_LIMIT)
  if (kept.length) store.setItem(SHARE_KEY, JSON.stringify(kept))
  else store.removeItem(SHARE_KEY)
}

const CONSENT_KEY = 'kithmoot.spry-consent.v1'
/**
 * The members whose own call relay (a built-in relay, reached over `spry:`)
 * this person chose to use with Hide my IP address on, each entry
 * `<own participant>:<host participant>`. The choice is once per host and
 * kept on this device only: never synced, published or put in a link.
 */
export function loadSpryConsent(store: Pick<Storage, 'getItem'>, participant: string, host: string): boolean {
  return storedEntries(store, CONSENT_KEY).includes(`${participant}:${host}`)
}
export function saveSpryConsent(store: Pick<Storage, 'getItem' | 'setItem'>, participant: string, host: string): void {
  const entry = `${participant}:${host}`
  if (!SHARE_ENTRY.test(entry)) throw new Error('Invalid participant.')
  const kept = [...storedEntries(store, CONSENT_KEY).filter(value => value !== entry), entry].slice(-SHARE_LIMIT)
  store.setItem(CONSENT_KEY, JSON.stringify(kept))
}

export async function completeSpryPairing(hash: string, store: Pick<Storage, 'setItem'>, participant: string,
  confirm: (host: string) => Promise<boolean>, fetcher: typeof fetch = fetch, isCurrent: () => boolean = () => true): Promise<boolean> {
  const link = parseSpryPairingLink(hash)
  if (!await confirm(link.endpoint.startsWith('spry:') ? 'Your Spry node' : new URL(link.endpoint).hostname)) return false
  if (!isCurrent()) return false
  const pair = await claimSpryPairing(link, fetcher)
  if (!isCurrent()) return false
  saveSpryPairing(store, pair, participant)
  return true
}

/**
 * What the worker writes when the node confirms: which record (by its
 * participant, room, pairing and `createdAt`) settled, the tokens it ended,
 * and the record's own share flag. A room takes a fresh grant only on one of
 * these; a record that vanished any other way keeps the room's gate.
 */
export const SPRY_SETTLED_KEY = 'kithmoot.spry-settled.v1'
const SETTLED_LIMIT = 64
export interface SpryWithdrawalSettled { participant: string; room: string; pairing: string; createdAt: number; tokens: string[]; share: boolean }
function parseSettled(value: unknown): SpryWithdrawalSettled | undefined {
  if (!value || typeof value !== 'object') return undefined
  const raw = value as Partial<SpryWithdrawalSettled>
  if (typeof raw.participant !== 'string' || !HEX.test(raw.participant) || typeof raw.room !== 'string' || !HEX.test(raw.room) ||
    typeof raw.pairing !== 'string' || !PAIRING_ID.test(raw.pairing) || !Number.isSafeInteger(raw.createdAt) || typeof raw.share !== 'boolean' ||
    !Array.isArray(raw.tokens) || raw.tokens.length > 8 || raw.tokens.some(token => typeof token !== 'string' || !PAIRING_ID.test(token))) return undefined
  return { participant: raw.participant, room: raw.room, pairing: raw.pairing, createdAt: raw.createdAt!, tokens: [...raw.tokens], share: raw.share }
}
export function loadSpryWithdrawalsSettled(store: Pick<Storage, 'getItem'>): SpryWithdrawalSettled[] {
  try {
    const value = store.getItem(SPRY_SETTLED_KEY)
    if (!value || value.length > 65536) return []
    const list: unknown = JSON.parse(value)
    return Array.isArray(list) ? list.slice(-SETTLED_LIMIT).flatMap(item => { const entry = parseSettled(item); return entry ? [entry] : [] }) : []
  } catch { return [] }
}
export function noteSpryWithdrawalSettled(store: Pick<Storage, 'getItem' | 'setItem'>, entry: SpryWithdrawalSettled): void {
  const checked = parseSettled(entry)
  if (!checked) throw new Error('Invalid Spry withdrawal.')
  store.setItem(SPRY_SETTLED_KEY, JSON.stringify([...loadSpryWithdrawalsSettled(store), checked].slice(-SETTLED_LIMIT)))
}
/** The confirmation for exactly this record, if the node gave one. */
export function findSpryWithdrawalSettled(store: Pick<Storage, 'getItem'>, record: SpryWithdrawalId & { createdAt: number }): SpryWithdrawalSettled | undefined {
  return loadSpryWithdrawalsSettled(store).find(entry => sameWithdrawal(entry, record) && entry.createdAt === record.createdAt)
}
