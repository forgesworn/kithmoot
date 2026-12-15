import { base64urlnopad } from '@scure/base'
import { sha256 } from '@noble/hashes/sha2'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils'
import { schnorr } from '@noble/curves/secp256k1.js'
import type { MeetingPolicy } from './meeting.js'

export const INVITED_STAGE_LABELS = ['kithmoot/v1/invited-stage:'] as const
export const STAGE_LIMIT = 16
export const QUEUE_LIMIT = 2
export const OFFER_MS = 60_000
type Seat = { participant: string; endpoint: string } | { participant: string; offered: number }
export interface InvitedStage {
  call: string
  epoch: number
  started: number
  seats: Seat[]
  waiting: string[]
}
type Base = MeetingPolicy & { sig: string }
type Action =
  | { action: 'resume'; participant: string; endpoint: string }
  | { action: 'invite'; participant: string }
  | { action: 'remove'; participant: string }
  | { action: 'reoffer'; participant: string }
  | { action: 'accept' | 'decline'; participant: string; endpoint: string; offered: number }
  | { action: 'expire' }

// A new call join on the same device must not inherit publication rights.
// Commit to both keys in the space previously needed for a device alone.
export function stageEndpoint(device: string, join: string): string {
  if (!/^[0-9a-f]{64}$/.test(device) || !/^[0-9a-f]{32}$/.test(join)) throw new Error('Invalid call endpoint')
  return bytesToHex(sha256(hexToBytes(device + join)))
}

export function hasSeat(stage: InvitedStage, participant: string, endpoint?: string): boolean {
  return stage.seats.some(s => s.participant === participant && 'endpoint' in s && (endpoint === undefined || endpoint === s.endpoint))
}

/** The host serialises changes. Each offer uses the publishing policy's
 * monotonic version, so an old answer cannot claim a replacement offer. */
export function advanceStage(stage: InvitedStage, change: Action, version: number): InvitedStage {
  const seats = stage.seats.filter(s => 'endpoint' in s || version - s.offered < OFFER_MS)
  const waiting = [...stage.waiting]
  if (change.action === 'resume') {
    // Only the original host may move the first seat. Replace its binding
    // in the same signed revision that expires any unanswered offers.
    const host = seats[0]
    if (!host || !('endpoint' in host) || host.participant !== change.participant ||
        seats.some(s => 'endpoint' in s && s.endpoint === change.endpoint)) return stage
    seats[0] = { participant: host.participant, endpoint: change.endpoint }
  } else if (change.action !== 'expire') {
    const participant = change.participant
    const queued = waiting.indexOf(participant)
    const index = seats.findIndex(s => s.participant === participant)
    const seat = seats[index]
    if (change.action === 'invite') {
      if (index < 0 && queued < 0 && (seats.length < STAGE_LIMIT || waiting.length < QUEUE_LIMIT)) waiting.push(participant)
    } else if (change.action === 'remove') {
      if (index > 0) seats.splice(index, 1)
      if (queued >= 0) waiting.splice(queued, 1)
    } else if (change.action === 'reoffer') {
      // A seat left with a connection that has gone, such as a call they
      // rejoined. Offer the same place to the same person, so nobody queued
      // takes it meanwhile. Only their own answer binds it again.
      if (index > 0 && seat && 'endpoint' in seat) seats[index] = { participant, offered: version }
    } else if (seat && 'offered' in seat && seat.offered === change.offered) {
      if (change.action === 'decline') seats.splice(index, 1)
      else if (!seats.some(s => 'endpoint' in s && s.endpoint === change.endpoint)) seats[index] = { participant, endpoint: change.endpoint }
    }
  }
  while (waiting.length && seats.length < STAGE_LIMIT) seats.push({ participant: waiting.shift()!, offered: version })
  if (seats.length === stage.seats.length && seats.every((s, i) => s === stage.seats[i]) &&
      waiting.length === stage.waiting.length && waiting.every((p, i) => p === stage.waiting[i])) return stage
  return { ...stage, seats, waiting }
}

// Keep even a full roster inside the control channel's 2,000 character
// limit. Keys are fixed-width. A live seat packs both keys together.
// The ordinary signed policy grants nobody access if the extension is lost.
function digest(room: string, base: Base, body: string): Uint8Array {
  return sha256(new TextEncoder().encode(INVITED_STAGE_LABELS[0] + JSON.stringify([room, base.version, base.sig, body])))
}
const pack = (hex: string) => base64urlnopad.encode(hexToBytes(hex))
const unpack = (text: string) => bytesToHex(base64urlnopad.decode(text))
function number(text: string): number {
  const n = Number(text)
  if (!Number.isSafeInteger(n) || n < 0 || String(n) !== text) throw new Error('Invalid stage time or epoch')
  return n
}

function parse(base: Base, body: string): InvitedStage {
  const [call, epochText, start, ...items] = body.split('.')
  const epoch = number(epochText), started = number(start)
  if (!base.on || base.speakers.length || !/^[a-f0-9]{32}$/.test(call) || started > base.version ||
      !items.length || items.length > STAGE_LIMIT + QUEUE_LIMIT) throw new Error('Invalid stage')
  const seats: Seat[] = [], waiting: string[] = []
  const people = new Set<string>(), endpoints = new Set<string>()
  for (const item of items) {
    if (item.length === 86 && seats.length < STAGE_LIMIT) {
      const pair = unpack(item), endpoint = pair.slice(64)
      if (endpoints.has(endpoint)) throw new Error('Duplicate endpoint')
      endpoints.add(endpoint)
      seats.push({ participant: pair.slice(0, 64), endpoint })
    } else if (item.length === 43 && seats.length === STAGE_LIMIT) {
      waiting.push(unpack(item))
    } else {
      const offered = number(item.slice(44))
      if (!seats.length || seats.length >= STAGE_LIMIT || item[43] !== '~' ||
          offered < started || offered > base.version) throw new Error('Invalid offer')
      seats.push({ participant: unpack(item.slice(0, 43)), offered })
    }
  }
  for (const p of [...seats.map(s => s.participant), ...waiting]) {
    if (people.has(p)) throw new Error('Duplicate participant')
    people.add(p)
  }
  return { call, epoch, started, seats, waiting }
}

export function signStage(room: string, base: Base, stage: InvitedStage, key: Uint8Array): string {
  const body = [stage.call, stage.epoch, stage.started, ...stage.seats.map(s =>
    'endpoint' in s ? pack(s.participant + s.endpoint) : pack(s.participant) + '~' + s.offered), ...stage.waiting.map(pack)].join('.')
  parse(base, body)
  return body + '.' + base64urlnopad.encode(schnorr.sign(digest(room, base, body), key))
}

/** The caller has already verified the base meeting signature. */
export function readStage(room: string, base: Base, wire: string, authority: string): InvitedStage | undefined {
  try {
    const end = wire.lastIndexOf('.'), body = wire.slice(0, end)
    if (wire.length > 1800 || end < 0 || !schnorr.verify(base64urlnopad.decode(wire.slice(end + 1)), digest(room, base, body), hexToBytes(authority))) return
    return parse(base, body)
  } catch { return }
}
