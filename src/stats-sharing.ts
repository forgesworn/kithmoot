/**
 * Detailed statistics, shared in a room while its owner says so.
 *
 * Off by default. The room's authority (the key pinned in its link, held by
 * whoever made the room or by its keeper) signs a notice that turns sharing
 * on for everybody in the room, and every app shows that it is on. While it
 * is on, a member who presses Copy diagnostics asks the room, and each
 * device on a current app answers with a short report of its own connection
 * facts. The asking device puts them together, so one paste holds both ends
 * of a call that will not connect.
 *
 * **The notice fails towards off.** A signed "on" carries its own end
 * (`until`), at most `STATS_ON_SECONDS` after it was signed, and the
 * authority signs a fresh one while it is present. So an old "on" replayed
 * after a newer "off" has left the control channel's history lasts at most
 * that long. A missing, expired, forged or unreadable notice is off. A
 * device answers only from the notice it verified itself; an ask carries no
 * authority of its own.
 *
 * **A report is not a paste.** It is sent to every member, not chosen by one
 * person on one press, so it carries less: this room only, no problem text,
 * no call relay the person set up themselves, no checks. Every field is
 * short, typed and bounded, and a report that does not fit one message drops
 * its least useful parts and says so. The reader validates all of it again:
 * a report is another member's words, and the paste it joins may be given to
 * an agent.
 */
import { sha256 } from '@noble/hashes/sha2'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils'
import { schnorr } from '@noble/curves/secp256k1.js'
import { MAX_CHAT_TEXT_LENGTH } from './chat.js'

/** The room channel asks and reports travel on. Short-lived: see session.ts. */
export const STATS_CHANNEL = 'diagnostics'
/** How long the channel's messages are kept by relays (NIP-40). */
export const STATS_CHANNEL_SECONDS = 10 * 60
/** The longest one signed "on" may last. */
export const STATS_ON_SECONDS = 8 * 60 * 60
/** How often the authority signs a fresh "on" while it is in the room. */
export const STATS_RENEW_SECONDS = 60 * 60
/** How long an asking device waits for reports. */
export const STATS_ASK_WAIT_MS = 4000
/** A device gathers a fresh report at most this often; asks in between get
 *  the same one. */
export const STATS_ANSWER_SPACING_MS = 10_000
/** And sends at most this many reports a minute, however many ask. */
export const STATS_ANSWERS_PER_MINUTE = 6

const HEX64 = /^[0-9a-f]{64}$/

export interface StatsNotice {
  on: boolean
  /** Newest wins: Unix milliseconds of the change. */
  version: number
  /** Unix seconds after which an "on" counts as off. */
  until: number
}

function message(roomId: string, notice: StatsNotice): Uint8Array {
  if (!HEX64.test(roomId.toLowerCase())) throw new Error('room id must be 64 hex characters')
  if (!Number.isSafeInteger(notice.version) || notice.version < 0) throw new Error('version must be a non-negative integer')
  if (!Number.isSafeInteger(notice.until) || notice.until < 0) throw new Error('until must be a non-negative integer')
  if (notice.until > Math.floor(notice.version / 1000) + STATS_ON_SECONDS) throw new Error(`an "on" lasts at most ${STATS_ON_SECONDS} s`)
  return sha256(new TextEncoder().encode(`kithmoot/v1/stats-sharing:${roomId.toLowerCase()}:${notice.version}:${notice.on ? 1 : 0}:${notice.until}`))
}

export function signStatsNotice(opts: { roomId: string; notice: StatsNotice; authoritySk: Uint8Array }): string {
  if (opts.authoritySk.length !== 32) throw new Error('authority secret key must be 32 bytes')
  return bytesToHex(schnorr.sign(message(opts.roomId, opts.notice), opts.authoritySk))
}

/** Never throws. */
export function verifyStatsNotice(opts: { roomId: string; notice: StatsNotice; sig: string; authority: string }): boolean {
  try {
    const sig = hexToBytes(opts.sig)
    if (sig.length !== 64 || !HEX64.test(opts.authority.toLowerCase())) return false
    return schnorr.verify(sig, message(opts.roomId, opts.notice), hexToBytes(opts.authority.toLowerCase()))
  } catch {
    return false
  }
}

/** Every wire-format literal this module owns, frozen for `src/labels.test.ts`. */
export const STATS_SHARING_LABELS = [
  'kithmoot/v1/stats-sharing:',
] as const

/** A fresh notice from the authority: on until `STATS_ON_SECONDS` from now, or off. */
export function nextStatsNotice(on: boolean, before: StatsNotice | undefined, nowMs: number): StatsNotice {
  const version = Math.max(Math.floor(nowMs), (before?.version ?? 0) + 1)
  return { on, version, until: on ? Math.floor(version / 1000) + STATS_ON_SECONDS : Math.floor(version / 1000) }
}

/** Whether sharing is on now, by a notice this device has verified. */
export function statsSharingOn(notice: StatsNotice | undefined, nowSeconds: number): boolean {
  return !!notice?.on && nowSeconds < notice.until
}

/** Of two verified notices, the one to keep. */
export function newerStatsNotice<T extends StatsNotice>(held: T | undefined, heard: T): T {
  return !held || heard.version > held.version ? heard : held
}

// ---------------------------------------------------------------------------
// Asks and reports, on `STATS_CHANNEL`
// ---------------------------------------------------------------------------

export type StatsScope = 'room' | 'call'

/** One relay as a report gives it: host, state and a refusal word. */
export type SharedRelay = [host: string, state: string, error: string | null]
/** One device on the call, as the reporting device sees its route. */
export type SharedPeer = [device: string, inCall: boolean, tier: string | null, connected: boolean, exhausted: boolean]
/** One connection: to whom, how far it got, and what moved on it. */
export type SharedConnection = [
  to: string, tier: string | null, connection: string, ice: string, signalling: string, relayOnly: boolean,
  relayCandidates: number, errors: number[], roundTripMs: number | null, inAudioBytes: number, inVideoBytes: number, outBytes: number, ageSeconds: number,
]

/** What one device tells the room about itself. Short keys: it must fit
 *  one message. */
export interface SharedFacts {
  /** App version. */ v: string
  /** Platform words, e.g. "Desktop on macOS". */ p: string
  /** Browser and major version. */ b?: string
  /** Seconds the app has been running. */ up: number
  /** The browser says it is online. */ on?: boolean
  /** How this device reaches the room. */ rt: 'node' | 'relays' | 'bothy' | 'unknown'
  rel: SharedRelay[]
  /** The room node: access state, lost, full, and this device's call relay login. */
  nd?: {
    acc?: string; lost?: boolean; full?: boolean
    lg?: { x: boolean; ea?: number; left?: number; rn?: number; busy: boolean; lf?: [reason: string, status: number, at: number] }
  }
  /** The call, as this device sees it. */
  cl?: { on: boolean; id?: string; j?: number; rr?: boolean; d: SharedPeer[] }
  /** Connections, for a call's ask only. */
  cx?: SharedConnection[]
  /** Something was left out to fit. */
  tr?: true
}

export type StatsMessage =
  | { t: 'ask'; id: string; scope: StatsScope }
  | { t: 'rep'; id: string; scope: StatsScope; r: SharedFacts }

const ASK_ID = /^[0-9a-f]{16}$/
const HEX8 = /^[0-9a-f]{8}$/
const HOST = /^[a-z0-9]([a-z0-9.-]{0,62}[a-z0-9])?(:\d{1,5})?$/
const VERSION = /^[\w.+-]{1,40}$/
const PLATFORM = /^(Desktop|Web)( on (macOS|Windows|Linux|Android))?$/
const BROWSER = /^((Electron|Firefox|Edg|Chrome|Safari)( \d{1,4})?|other)$/

/** Every state a report may name, so no field carries words of the sender's
 *  choosing to the reader's agent. A sender says "other" for anything else. */
export const SHARED_WORDS = {
  relay: ['idle', 'connecting', 'connected', 'disconnected', 'closed', 'other'],
  relayError: ['auth-required', 'restricted', 'rate-limited', 'blocked', 'invalid', 'duplicate', 'pow', 'error', 'mute', 'other'],
  tier: ['direct', 'assist', 'forwarder', 'turn'],
  connection: ['new', 'connecting', 'connected', 'disconnected', 'failed', 'closed', 'gone', 'other'],
  ice: ['new', 'checking', 'connected', 'completed', 'disconnected', 'failed', 'closed', 'gone', 'other'],
  signalling: ['stable', 'have-local-offer', 'have-remote-offer', 'have-local-pranswer', 'have-remote-pranswer', 'closed', 'gone', 'other'],
  access: ['active', 'pending', 'waiting', 'removed', 'closed', 'ended', 'none', 'expired', 'other'],
  failure: ['unavailable', 'refused', 'invalid', 'expired', 'other'],
} as const satisfies Record<string, readonly string[]>
export type SharedWordSet = keyof typeof SHARED_WORDS
const one = (set: SharedWordSet) => (value: unknown): value is string => typeof value === 'string' && (SHARED_WORDS[set] as readonly string[]).includes(value)
const oneOrNull = (set: SharedWordSet) => (value: unknown): value is string | null => value === null || one(set)(value)
const MAX_RELAYS = 6, MAX_PEERS = 12, MAX_CONNECTIONS = 8, MAX_ERRORS = 4
/** Ten years of seconds, or a byte count no call reaches: anything past it is not a reading. */
const MAX_INT = 2 ** 40

const int = (value: unknown, max = MAX_INT): value is number => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= max
const bool = (value: unknown): value is boolean => typeof value === 'boolean'
const optional = <T>(value: unknown, check: (v: unknown) => v is T): boolean => value === undefined || check(value)
const only = (value: object, keys: readonly string[]): boolean => Object.keys(value).every(key => keys.includes(key))
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** An address, not a name: a relay at one may be someone's own machine. */
const IPV4_HOST = /^\d{1,3}(\.\d{1,3}){3}(:\d{1,5})?$/

function validRelay(value: unknown): value is SharedRelay {
  return Array.isArray(value) && value.length === 3 && typeof value[0] === 'string' && HOST.test(value[0]) && !IPV4_HOST.test(value[0]) && one('relay')(value[1]) && oneOrNull('relayError')(value[2])
}
function validPeer(value: unknown): value is SharedPeer {
  return Array.isArray(value) && value.length === 5 && typeof value[0] === 'string' && HEX8.test(value[0]) && bool(value[1])
    && oneOrNull('tier')(value[2]) && bool(value[3]) && bool(value[4])
}
function validConnection(value: unknown): value is SharedConnection {
  return Array.isArray(value) && value.length === 13 && typeof value[0] === 'string' && HEX8.test(value[0]) && oneOrNull('tier')(value[1])
    && one('connection')(value[2]) && one('ice')(value[3]) && one('signalling')(value[4]) && bool(value[5]) && int(value[6], 64)
    && Array.isArray(value[7]) && value[7].length <= MAX_ERRORS && value[7].every(code => int(code, 999))
    && (value[8] === null || int(value[8], 600_000)) && int(value[9]) && int(value[10]) && int(value[11]) && int(value[12])
}

function validLogin(value: unknown): boolean {
  if (!isObject(value) || !only(value, ['x', 'ea', 'left', 'rn', 'busy', 'lf'])) return false
  const lf = value.lf
  return bool(value.x) && bool(value.busy) && optional(value.ea, int) && optional(value.left, int) && optional(value.rn, int)
    && (lf === undefined || (Array.isArray(lf) && lf.length === 3 && one('failure')(lf[0]) && int(lf[1], 999) && int(lf[2])))
}

/** Strict: anything unexpected, too long or of the wrong type is refused. */
export function validSharedFacts(value: unknown): value is SharedFacts {
  if (!isObject(value) || !only(value, ['v', 'p', 'b', 'up', 'on', 'rt', 'rel', 'nd', 'cl', 'cx', 'tr'])) return false
  if (typeof value.v !== 'string' || !VERSION.test(value.v) || typeof value.p !== 'string' || !PLATFORM.test(value.p)) return false
  if (!(value.b === undefined || (typeof value.b === 'string' && BROWSER.test(value.b))) || !int(value.up) || !optional(value.on, bool)) return false
  if (!['node', 'relays', 'bothy', 'unknown'].includes(value.rt as string)) return false
  if (!Array.isArray(value.rel) || value.rel.length > MAX_RELAYS || !value.rel.every(validRelay)) return false
  if (value.nd !== undefined) {
    const nd = value.nd
    if (!isObject(nd) || !only(nd, ['acc', 'lost', 'full', 'lg']) || !optional(nd.acc, one('access')) || !optional(nd.lost, bool) || !optional(nd.full, bool)) return false
    if (nd.lg !== undefined && !validLogin(nd.lg)) return false
  }
  if (value.cl !== undefined) {
    const cl = value.cl
    if (!isObject(cl) || !only(cl, ['on', 'id', 'j', 'rr', 'd']) || !bool(cl.on) || !optional(cl.j, int) || !optional(cl.rr, bool)) return false
    if (!(cl.id === undefined || (typeof cl.id === 'string' && HEX8.test(cl.id)))) return false
    if (!Array.isArray(cl.d) || cl.d.length > MAX_PEERS || !cl.d.every(validPeer)) return false
  }
  if (value.cx !== undefined && (!Array.isArray(value.cx) || value.cx.length > MAX_CONNECTIONS || !value.cx.every(validConnection))) return false
  return value.tr === undefined || value.tr === true
}

/** A new ask's id: 8 random bytes, as hex. */
export function newAskId(random: (n: number) => Uint8Array): string {
  return bytesToHex(random(8))
}

export function encodeStatsAsk(id: string, scope: StatsScope): string {
  if (!ASK_ID.test(id)) throw new Error('an ask id is 16 lower-case hex characters')
  return JSON.stringify({ t: 'ask', id, scope })
}

/** Fits the report to one message: connections go first, then peers, then
 *  relays, and `tr` says so. Throws only if even the bare report is invalid. */
export function encodeStatsReport(id: string, scope: StatsScope, facts: SharedFacts, limit = MAX_CHAT_TEXT_LENGTH): string {
  if (!ASK_ID.test(id)) throw new Error('an ask id is 16 lower-case hex characters')
  let r: SharedFacts = { ...facts, rel: facts.rel.slice(0, MAX_RELAYS), ...(facts.cl && { cl: { ...facts.cl, d: facts.cl.d.slice(0, MAX_PEERS) } }), ...(facts.cx && { cx: facts.cx.slice(0, MAX_CONNECTIONS) }) }
  if (scope === 'room') delete r.cx
  if (!validSharedFacts(r)) throw new Error('a report holds something it may not')
  const text = () => JSON.stringify({ t: 'rep', id, scope, r })
  const trim = () => {
    if (r.cx?.length) { r = { ...r, cx: r.cx.slice(0, -1), tr: true }; return true }
    if (r.cl?.d.length) { r = { ...r, cl: { ...r.cl, d: r.cl.d.slice(0, -1) }, tr: true }; return true }
    if (r.rel.length) { r = { ...r, rel: r.rel.slice(0, -1), tr: true }; return true }
    return false
  }
  if (facts.tr || r.rel.length < facts.rel.length || (r.cl?.d.length ?? 0) < (facts.cl?.d.length ?? 0) || (r.cx?.length ?? 0) < (facts.cx?.length ?? 0)) r.tr = true
  while (text().length > limit) if (!trim()) throw new Error('a report does not fit one message')
  return text()
}

/** Never throws; anything but a well-formed ask or report is undefined. */
export function decodeStatsMessage(text: string): StatsMessage | undefined {
  if (typeof text !== 'string' || text.length > MAX_CHAT_TEXT_LENGTH) return undefined
  let value: unknown
  try { value = JSON.parse(text) } catch { return undefined }
  if (!isObject(value) || typeof value.id !== 'string' || !ASK_ID.test(value.id) || (value.scope !== 'room' && value.scope !== 'call')) return undefined
  if (value.t === 'ask' && only(value, ['t', 'id', 'scope'])) return { t: 'ask', id: value.id, scope: value.scope }
  if (value.t === 'rep' && only(value, ['t', 'id', 'scope', 'r']) && validSharedFacts(value.r)) {
    if (value.scope === 'room' && value.r.cx !== undefined) return undefined
    return { t: 'rep', id: value.id, scope: value.scope, r: value.r }
  }
  return undefined
}
