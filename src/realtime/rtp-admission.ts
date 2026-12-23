// Experimental private control data. Pass only over an already private,
// authenticated channel. Never advertise this roster to a relay or operator.
import { readNodeRoom, type NodeRoomRecord } from '@forgesworn/fold-kit/node-room'
import { schnorr } from '@noble/curves/secp256k1.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils'
import { sha256 } from '@noble/hashes/sha2'
import { SLOT_ORDER } from '../peer-slots.js'
import type { TrackRole } from '../types.js'

export interface RtpEndpoint {
  device: string
  participant: string
  sid: string
  join: string
  profile: 'signed-rtp-v1'
  tracks: Partial<Record<TrackRole, string>>
}

export interface RtpPlan {
  room: string
  call: string
  epoch: number
  operator: string
  /** Increasing within this call, including after an interruption. */
  serial: number
  nonce: string
  members: readonly RtpEndpoint[]
}

export interface RtpPermit {
  issued: number
  expires: number
  signature: string
}

const key = (v: string) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)
const nonce = (v: string) => typeof v === 'string' && /^[0-9a-f]{32}$/.test(v)
const seconds = (n: number) => Number.isSafeInteger(n) && n >= 0
const hash = (v: unknown) => sha256(new TextEncoder().encode(JSON.stringify(v)))
const invalid = (): never => { throw Error('Invalid signed RTP admission') }

function prepare(node: NodeRoomRecord, plan: RtpPlan, issued: number, expires: number, now: number) {
  // The pin comes from the local room. Never take it from the permit.
  if (!seconds(issued) || !seconds(expires) || !seconds(now) || issued > now + 30 ||
    expires <= issued || expires - issued > 300 || expires <= now) invalid()
  const record = readNodeRoom(node.event, now, node.authority)
  if (!record || record.authority !== node.authority || record.room !== node.room || record.room !== plan.room || record.event.id !== node.event.id ||
    (record.endsAt !== undefined && expires > record.endsAt) || issued < record.event.created_at - 30 ||
    !key(plan.operator) || plan.operator === record.authority || !nonce(plan.call) ||
    !seconds(plan.epoch) || plan.epoch > 0x7fffffff || !seconds(plan.serial) || !plan.serial || !nonce(plan.nonce) ||
    !Array.isArray(plan.members) || plan.members.length < 2 || plan.members.length > 32) return invalid()
  const devices = new Set<string>(), publications = new Set<string>()
  let presenters = 0
  const ordered = plan.members.map(({ device, participant, sid, join, profile, tracks }) => {
    if (!key(device) || devices.has(device) || device === plan.operator || !key(participant) ||
      participant === plan.operator || typeof sid !== 'string' || !/^[0-9a-f]{8}$/.test(sid) ||
      !nonce(join) || profile !== 'signed-rtp-v1') invalid()
    devices.add(device)
    const approved: RtpEndpoint['tracks'] = {}
    for (const [name, id] of Object.entries(tracks)) {
      const role = name as TrackRole
      if (!SLOT_ORDER.includes(role) || typeof id !== 'string' || !nonce(id) || publications.has(id)) return invalid()
      publications.add(id)
      approved[role] = id
    }
    if (!Object.keys(approved).length || (approved['screen-audio'] && !approved.screen) ||
      (approved.screen && ++presenters > 2)) invalid()
    return Object.freeze({ device, participant, sid, join, profile, tracks: Object.freeze(approved) })
  })
  // Only the digest uses identifier order. The addressed decision and
  // both media endpoints use the same immutable publication order.
  const members = [...ordered].sort((a, b) => a.device < b.device ? -1 : a.device > b.device ? 1 : 0)
  const rows = members.map(m => [m.device, m.participant, m.sid, m.join, m.profile,
    ...SLOT_ORDER.map(role => m.tracks[role] ?? '')])
  const digest = bytesToHex(hash(['kithmoot/rtp/plan/v1', record.event.id, record.room, plan.call, plan.epoch,
    plan.operator, 'relay', plan.serial, plan.nonce, rows]))
  const signed = hash(['kithmoot/rtp/permit/v1', digest, issued, expires])
  return { digest, signed, members: Object.freeze(members), ordered: Object.freeze(ordered) }
}

/** Only the keeper can authorise this plan. The caller must first establish
 * the members' admission, capabilities and track permissions independently. */
export function signRtpPlan(node: NodeRoomRecord, plan: RtpPlan, authority: Uint8Array,
  issued: number, expires: number): RtpPermit {
  const { signed } = prepare(node, plan, issued, expires, issued)
  if (bytesToHex(schnorr.getPublicKey(authority)) !== node.authority) invalid()
  return { issued, expires, signature: bytesToHex(schnorr.sign(signed, authority)) }
}

/** Validate against a locally pinned room record. Returning a snapshot
 * prevents a later edit to the caller's member list from changing a grant. */
export function readRtpPlan(node: NodeRoomRecord, plan: RtpPlan, permit: RtpPermit, now: number) {
  const { issued, expires, signature } = permit
  if (typeof signature !== 'string' || !/^[0-9a-f]{128}$/.test(signature)) return invalid()
  const { signed, digest, members, ordered } = prepare(node, plan, issued, expires, now)
  if (!schnorr.verify(hexToBytes(signature), signed, hexToBytes(node.authority))) return invalid()
  return Object.freeze({ room: plan.room, call: plan.call, epoch: plan.epoch, operator: plan.operator, serial: plan.serial,
    generation: digest.slice(0, 32), digest, issued, expires, members, ordered })
}

/** Private joins never leave the clients. This public routing label lasts
 * one approval generation. It is neither an access token nor an identity. */
export function rtpRoutingLabel(digest: string, device: string, join: string) {
  if (!key(digest) || !key(device) || !nonce(join)) return invalid()
  return bytesToHex(hash(['kithmoot/rtp/route/v1', digest, device, join]))
}

/** Bind an answer to the offer actually created on this device. The
 * operator sees only an opaque plan digest, never the private roster.
 * Preserve SDP line endings. A new offer needs a new proof. */
function answerMessage(digest: string, label: string, offer: string, answer: string) {
  if (!key(digest) || !key(label)) return invalid()
  const fingerprint = (sdp: string) => {
    if (typeof sdp !== 'string' || !sdp.length || sdp.length > 1_048_576) return invalid()
    return bytesToHex(sha256(new TextEncoder().encode(sdp)))
  }
  return hash(['kithmoot/rtp/answer/v1', digest, label, fingerprint(offer), fingerprint(answer)])
}

export function signRtpAnswer(secret: Uint8Array, digest: string, label: string, offer: string, answer: string) {
  return bytesToHex(schnorr.sign(answerMessage(digest, label, offer, answer), secret))
}

export function verifyRtpAnswer(operator: string, digest: string, label: string,
  offer: string, answer: string, proof: string): boolean {
  try {
    return key(operator) && typeof proof === 'string' && /^[0-9a-f]{128}$/.test(proof) &&
      schnorr.verify(hexToBytes(proof), answerMessage(digest, label, offer, answer), hexToBytes(operator))
  } catch { return false }
}
