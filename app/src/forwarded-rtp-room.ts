import { getPublicKey, type Event } from 'nostr-tools/pure'
import type { RtpEndpoint } from '../../src/realtime/rtp-admission.js'
import type { RoomSession } from '../../src/session.js'
import type { TrackRole } from '../../src/types.js'
import { SLOT_ORDER } from '../../src/peer-slots.js'
import type { Publication } from '../../src/realtime/wire.js'
import { ForwardedFleetwing, type ForwardedAudience, type FrameKeys } from './forwarded-fleetwing.js'
import { forwardedRtp } from './forwarded-rtp.js'

/** Whether the room shows each of these people on this call, exactly as the
 * keeper approved them. Say nothing about anybody else who has since come. */
export function showsRtpMembers(room: Pick<RoomSession, 'participants'>, call: string, members: readonly RtpEndpoint[]): boolean {
  const remaining = new Map(members.map(m => [m.device, m]))
  for (const view of room.participants()) {
    if (view.call?.id !== call) continue
    for (const device of view.call.devices) {
      const member = remaining.get(device)
      // Somebody new holds no key and no place at the forwarder. Carry on
      // without them until the keeper approves an audience that has them.
      if (!member && !members.some(m => m.device === device)) continue
      if (view.agent || !member || !view.devices.includes(device) || view.participant !== member.participant ||
        view.sids?.[device] !== member.sid || view.callJoins?.[device] !== member.join ||
        view.callProfiles?.[device] !== 2 || !view.fleetwingDevices?.includes(device)) return false
      remaining.delete(device)
    }
  }
  return !remaining.size
}

export type RtpRoom = Pick<RoomSession, 'roomId' | 'device' | 'sid' | 'call' | 'callJoin' | 'epoch' | 'closed' |
  'awaitingEpoch' | 'credentialLapsed' | 'participants' | 'onChange'>

export interface RtpRoomApproval extends ForwardedAudience {
  /** The trusted room controller must revoke on a change to operator, route,
   * permissions or admission. A service advert or roster is insufficient. */
  readonly signal: AbortSignal
  readonly operator: string
  readonly members: readonly RtpEndpoint[]
}

const key = (v: string) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)

/** Lifetime guard for one independently authorised, relay-only trial.
 * Callers must close the connection and discard queued playout on abort.
 * Neither an operator nor a signal can add roles, devices or capabilities. */
export function openApprovedRtp(room: RtpRoom, approval: RtpRoomApproval,
  route: { operator: string; policy: 'relay'; signal: AbortSignal }, keys?: FrameKeys) {
  const { signal, operator, epoch, call, generation, room: roomId } = approval
  const routeLifetime = route.signal
  if (!key(operator) || route.policy !== 'relay' || route.operator !== operator || !routeLifetime || !signal)
    throw Error('Unapproved RTP route')
  const members = approval.members.map(m => ({ ...m, tracks: { ...m.tracks } }))
  const approved = new Map<string, Partial<Record<TrackRole, Publication>>>()
  const ids = new Set<string>()
  let presenters = 0
  for (const { device, participant, sid, profile, tracks } of members) {
    if (profile !== 'signed-rtp-v1' || device === operator || !key(participant) || !sid || !Object.keys(tracks).length)
      throw Error('Missing approved RTP endpoint')
    if ((tracks.screen || tracks['screen-audio']) && ++presenters > 2) throw Error('Too many presenters')
    const plan: Partial<Record<TrackRole, Publication>> = {}
    for (const [name, id] of Object.entries(tracks)) {
      const role = name as TrackRole
      if (!SLOT_ORDER.includes(role) || typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id) || ids.has(id))
        throw Error('Invalid RTP publication')
      ids.add(id)
      plan[role] = { sender: device, id }
    }
    approved.set(device, plan)
  }
  const local = room.device
  const group = new ForwardedFleetwing({ room: roomId, epoch, call, generation, members }, local, 'rtp', keys)
  const accepted = new Set<string>()
  const retire = () => group.close()
  const current = () => {
    if (group.signal.aborted || signal.aborted || routeLifetime.aborted || room.closed || room.credentialLapsed || room.awaitingEpoch ||
      room.roomId !== roomId || room.epoch !== epoch || room.device !== local || room.call?.id !== call) return false
    const self = members.find(m => m.device === local)
    return !!self && self.join === room.callJoin && self.sid === room.sid && showsRtpMembers(room, call, members)
  }
  const verify = () => {
    try { if (current()) return true } catch { /* No proof of continued admission. */ }
    retire()
    return false
  }
  const requireCurrent = () => { if (!verify()) throw Error('RTP admission withdrawn') }
  requireCurrent()
  const unsubscribe = room.onChange(verify)
  signal.addEventListener('abort', retire, { once: true })
  routeLifetime.addEventListener('abort', retire, { once: true })
  group.signal.addEventListener('abort', () => {
    accepted.clear()
    signal.removeEventListener('abort', retire)
    routeLifetime.removeEventListener('abort', retire)
    unsubscribe()
  }, { once: true })
  requireCurrent()
  return {
    signal: group.signal, close: retire, verify,
    grantsReady: () => verify() && accepted.size === members.length,
    /** This device's own keys are on their way to everybody else. */
    published: () => verify() && accepted.has(local),
    /** Whose media this device can open so far. */
    heard: () => [...accepted],
    publish(secret: Uint8Array, expiresAt?: number) {
      requireCurrent()
      const events = group.wrapGrants(approved.get(local)!, secret, expiresAt)
      accepted.add(local)
      return events
    },
    /** The same keys again for one of the others. */
    publishAgain(device: string, secret: Uint8Array, expiresAt?: number) {
      requireCurrent()
      return group.wrapAgain(device, secret, expiresAt)
    },
    receive(event: Event, secret: Uint8Array) {
      if (!verify() || getPublicKey(secret) !== local) return false
      let source: string | undefined
      const ok = group.acceptWrapped(event, secret, from => {
        source = from
        return approved.get(from)
      })
      if (!ok || !source) return false
      accepted.add(source)
      return true
    },
    transform(sender: string, role: TrackRole) {
      requireCurrent()
      const publication = approved.get(sender)?.[role]
      if (!publication || accepted.size !== members.length) throw Error('Missing approved RTP grants')
      return forwardedRtp(group, publication, role, sender === local)
    },
  }
}
