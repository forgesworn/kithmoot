import { getPublicKey, type Event } from 'nostr-tools/pure'
import { readNodeRoom, type NodeRoomRecord } from '@forgesworn/fold-kit/node-room'
import { SLOT_ORDER } from '../peer-slots.js'
import { unwrapRtpChallenge, unwrapRtpReady, wrapRtpChallenge, wrapRtpReady } from '../signal.js'
import type { TrackRole } from '../types.js'
import type { RtpEndpoint, RtpPlan } from './rtp-admission.js'

/** The controller chooses a fresh challenge for every proposed audience.
 * The room, operator and call must be independently pinned at both ends. */
export type RtpRound = Omit<RtpPlan, 'members'>
export type RtpPermission = Pick<RtpEndpoint, 'device' | 'participant' | 'sid' | 'join'> & {
  roles: readonly TrackRole[]
}

function hex(value: unknown, length: number) {
  return typeof value === 'string' && value.length === length && /^[0-9a-f]+$/.test(value)
}
function checkRound(node: NodeRoomRecord, round: RtpRound, now: number) {
  const record = readNodeRoom(node.event, now, node.authority)
  if (!record || record.event.id !== node.event.id || record.room !== node.room || round.room !== record.room ||
      !hex(round.call, 32) || !hex(round.operator, 64) || round.operator === node.authority ||
      !Number.isSafeInteger(round.epoch) || round.epoch < 0 || round.epoch > 0x7fffffff ||
      !Number.isSafeInteger(round.serial) || round.serial < 1 || !hex(round.nonce, 32)) throw Error('Inactive RTP request')
}

function clean(endpoint: RtpEndpoint, operator: string): RtpEndpoint {
  const { device, participant, sid, join, tracks, profile } = endpoint
  if (!hex(device, 64) || !hex(participant, 64) || device === operator || participant === operator ||
      !hex(sid, 8) || !hex(join, 32) || profile !== 'signed-rtp-v1' || typeof tracks !== 'object' || !tracks ||
      Array.isArray(tracks) || !Object.keys(tracks).length || (tracks['screen-audio'] && !tracks.screen))
    throw Error('Invalid RTP request')
  const approved: RtpEndpoint['tracks'] = {}
  const ids = new Set<string>()
  for (const [name, id] of Object.entries(tracks)) {
    const role = name as TrackRole
    if (!SLOT_ORDER.includes(role) || !hex(id, 32) || ids.has(id)) throw Error('Invalid RTP publication')
    ids.add(id)
    approved[role] = id
  }
  return Object.freeze({ device, participant, sid, join, profile, tracks: Object.freeze(approved) })
}

function checkInvite(m: RtpPermission, operator: string) {
  if (!hex(m.device, 64) || !hex(m.participant, 64) || operator === m.device || operator === m.participant ||
      !hex(m.sid, 8) || !hex(m.join, 32) || !Array.isArray(m.roles) || !m.roles.length ||
      m.roles.length > 4 || new Set(m.roles).size !== m.roles.length || m.roles.some(r => !SLOT_ORDER.includes(r)) ||
      (m.roles.includes('screen-audio') && !m.roles.includes('screen'))) throw Error('Invalid call invitation')
}

/** One invitation per current join. Do not include the other recipients,
 * call credentials or any media secret. A role is a ceiling on local choice. */
export function sealRtpChallenges(node: NodeRoomRecord, round: RtpRound, allowed: readonly RtpPermission[],
    authority: Uint8Array) {
  checkRound(node, round, Math.floor(Date.now() / 1000))
  if (getPublicKey(authority) !== node.authority || allowed.length < 2 || allowed.length > 32 ||
      new Set(allowed.map(m => m.device)).size !== allowed.length) throw Error('Invalid invitation roster')
  const { call, epoch, operator, serial, nonce } = round
  return allowed.map(m => {
    checkInvite(m, operator)
    const { participant, sid, join, roles } = m
    return wrapRtpChallenge({ type: 'fleetwing-challenge-v1', roomId: node.room, nodeId: node.event.id,
      call, epoch, operator, serial, nonce, participant, sid, join, roles },
    { senderSk: authority, recipientPubkey: m.device, expiresAt: node.endsAt })
  })
}

export function readRtpChallenge(node: NodeRoomRecord, event: Event, secret: Uint8Array,
    local: Omit<RtpPermission, 'roles'> & Pick<RtpRound, 'operator' | 'epoch' | 'call'>,
    previous: number, now = Math.floor(Date.now() / 1000)) {
  try {
    const inner = unwrapRtpChallenge(event, { recipientSk: secret, roomId: node.room, now })
    if (!inner || inner.from !== node.authority || local.device !== getPublicKey(secret)) return null
    const { roomId, nodeId, call, epoch, operator, participant, sid, join, roles, serial, nonce } = inner.body
    if (nodeId !== node.event.id || call !== local.call || epoch !== local.epoch || operator !== local.operator ||
        participant !== local.participant || sid !== local.sid || join !== local.join ||
        !Number.isSafeInteger(previous) || previous < 0 || serial <= previous) return null
    checkRound(node, { room: roomId, call, epoch, operator, serial, nonce }, now)
    checkInvite({ device: local.device, participant, sid, join, roles }, operator)
    return Object.freeze({ serial, nonce, roles: Object.freeze(roles), epoch, createdAt: inner.createdAt })
  } catch { return null }
}

/** No capture rights are implied. Only a keeper-issued decision may
 * authorise a later negotiation. Send on the room's pinned socket only.
 *
 * Repeating an approved request says that something was lost. The keeper
 * answers with its decision, and `recipient`, another member of that approval,
 * with its media keys. Neither changes what was approved. */
export function requestRtpSlots(node: NodeRoomRecord, round: RtpRound, endpoint: RtpEndpoint, secret: Uint8Array, recipient = node.authority) {
  checkRound(node, round, Math.floor(Date.now() / 1000))
  const { call, epoch, operator, serial, nonce } = round
  if (getPublicKey(secret) !== endpoint.device) throw Error('Wrong requesting device')
  return wrapRtpReady({ type: 'fleetwing-ready-v1', roomId: node.room, nodeId: node.event.id,
    call, epoch, operator, serial, nonce, endpoint: clean(endpoint, operator) }, {
    senderSk: secret, recipientPubkey: recipient, expiresAt: node.endsAt,
  })
}

/** Keeper only. Take one snapshot of independently authenticated joins
 * and permissions. A missing device or unsupported profile stops the
 * round. A caller cannot lower the required roster by omitting an event. */
export function collectRtpRequests(node: NodeRoomRecord, round: RtpRound, allowed: readonly RtpPermission[],
    requests: readonly Event[], authority: Uint8Array, now = Math.floor(Date.now() / 1000)): RtpPlan {
  checkRound(node, round, now)
  const { call, epoch, operator, serial, nonce } = round
  if (allowed.length < 2 || allowed.length > 32 || allowed.length !== requests.length ||
      new Set(allowed.map(m => m.device)).size !== allowed.length || getPublicKey(authority) !== node.authority)
    throw Error('Incomplete RTP roster')
  const ready = new Map<string, RtpEndpoint>()
  const publications = new Set<string>()
  let presenters = 0
  for (const wrap of requests) {
    const inner = unwrapRtpReady(wrap, { recipientSk: authority, roomId: node.room, now })
    if (!inner || ready.has(inner.from)) throw Error('Missing device request')
    const body = inner.body
    if (body.nodeId !== node.event.id || body.roomId !== node.room || body.call !== call || body.epoch !== epoch ||
        body.serial !== serial || body.nonce !== nonce || body.operator !== operator ||
        body.endpoint.device !== inner.from) throw Error('Unexpected RTP round')
    const endpoint = clean(body.endpoint, operator)
    if (endpoint.tracks.screen && ++presenters > 2) throw Error('Too many presentations')
    for (const id of Object.values(endpoint.tracks)) {
      if (publications.has(id)) throw Error('Repeated RTP publication')
      publications.add(id)
    }
    ready.set(inner.from, endpoint)
  }
  const members = allowed.map(row => {
    checkInvite(row, operator)
    const { device, participant, sid, join, roles } = row
    const m = ready.get(device)
    if (!m || m.participant !== participant || m.sid !== sid || m.join !== join ||
        Object.keys(m.tracks).some(role => !roles.includes(role as TrackRole))) throw Error('RTP request not permitted')
    return m
  })
  return Object.freeze({ room: node.room, call, epoch, operator, serial, nonce, members: Object.freeze(members) })
}
