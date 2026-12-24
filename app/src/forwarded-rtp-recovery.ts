import type { Event } from 'nostr-tools/pure'
import { bytesToHex } from '@noble/hashes/utils'
import type { NodeRoomRecord } from '@forgesworn/fold-kit/node-room'
import type { RoomSession } from '../../src/session.js'
import type { RelayPoolClient } from '../../src/relay-pool.js'
import type { TrackRole } from '../../src/types.js'
import { SLOT_ORDER } from '../../src/peer-slots.js'
import { readRtpPlan, signRtpPlan, type RtpPlan, type RtpPermit } from '../../src/realtime/rtp-admission.js'
import { sealRtpDecisions } from '../../src/realtime/rtp-decision.js'
import { collectRtpRequests, sealRtpChallenges } from '../../src/realtime/rtp-readiness.js'
import { projectRtpRoutes, rtpRouteDevices, type RtpAnnounce } from '../../src/realtime/rtp-routing.js'
import { newPublication } from '../../src/realtime/wire.js'
import { rtpRoster, watchRtpRequests } from './forwarded-rtp-keeper.js'

const now = () => Math.floor(Date.now() / 1000)
export type RtpRecoveryPolicy = (device: string, participant: string, role: TrackRole) => boolean

/** A narrowly scoped successor to a drained approval. A scheduled rekey,
 * extra join, replacement device or expired approval requires a new call
 * decision. Neither a keeper invitation nor a prior grant is local consent. */
export function removalRound(room: RoomSession, node: NodeRoomRecord, relay: RelayPoolClient, signal: AbortSignal,
    previous: { plan: RtpPlan; permit: RtpPermit; deadline: number }, consent: () => readonly TrackRole[],
    sendKeeperEnvelope: (event: Event) => Promise<void>) {
  const old = readRtpPlan(node, previous.plan, previous.permit, now())
  const serial = old.serial + 1, epoch = old.epoch + 1
  const survivors = old.ordered.filter(m => !room.removed.has(m.participant))
  const me = survivors.find(m => m.device === room.device)
  const used = new Set(old.ordered.flatMap(m => Object.values(m.tracks)))
  const deadline = Math.min(previous.deadline, performance.now() + 20_000)
  if (!me || survivors.length < 2 || survivors.length === old.ordered.length || !Number.isSafeInteger(serial))
    throw Error('Expected a smaller call after removal')
  const tracks: Partial<Record<TrackRole, string>> = {}
  for (const role of consent()) {
    if (!SLOT_ORDER.includes(role) || !me.tracks[role] || tracks[role]) throw Error('Unexpected recovery role')
    tracks[role] = newPublication(room.device).id
  }
  if (!Object.keys(tracks).length || (tracks['screen-audio'] && !tracks.screen)) throw Error('Missing recovery consent')
  const roster = survivors.map(({ device, participant, sid, join, tracks }) => ({
    device, participant, sid, join, roles: SLOT_ORDER.filter(r => !!tracks[r]),
  }))
  function check(policy?: RtpRecoveryPolicy) {
    signal.throwIfAborted()
    room.assertNodeRtpTrial(node, relay)
    if (relay.closed || room.call?.id !== old.call || room.callJoin !== me!.join || room.epoch !== epoch ||
        old.expires <= now() || performance.now() >= deadline) throw Error('Inactive removal round')
    const current = rtpRoster(room, old.call, me!.join)
    if (current.length !== roster.length || roster.some(m => room.removed.has(m.participant) || !current.some(
      v => v.device === m.device && v.participant === m.participant && v.join === m.join && v.sid === m.sid)))
      throw Error('Changed removal audience')
    const active = consent()
    if (SLOT_ORDER.some(r => tracks[r] && !active.includes(r))) throw Error('Recovery consent withdrawn')
    if (policy && roster.some(m => m.roles.some(r => policy(m.device, m.participant, r) !== true)))
      throw Error('Recovery permission withdrawn')
  }
  function validate(plan: RtpPlan, expires: number) {
    check()
    if (plan.epoch !== epoch || plan.serial !== serial || plan.operator !== old.operator || plan.call !== old.call ||
        plan.room !== old.room || plan.nonce === previous.plan.nonce || expires > old.expires ||
        plan.members.length !== roster.length || plan.members.some((m, i) => {
          const row = roster[i]
          return m.device !== row.device || m.participant !== row.participant || m.join !== row.join || m.sid !== row.sid ||
            SLOT_ORDER.some(r => m.tracks[r] && (!row.roles.includes(r) || used.has(m.tracks[r]!)))
        })) throw Error('Unexpected removal decision')
  }
  check()
  let started = false
  return {
    serial, epoch, tracks: Object.freeze(tracks), check, validate,
    async approve(authority: Uint8Array, policy: RtpRecoveryPolicy, announce?: RtpAnnounce) {
      if (started || typeof policy !== 'function') throw Error('Unavailable removal approval')
      started = true
      check(policy)
      const pending = await watchRtpRequests(room, node, relay, signal)
      try {
        check(policy)
        const round = { room: old.room, operator: old.operator, call: old.call, serial, epoch,
          nonce: bytesToHex(crypto.getRandomValues(new Uint8Array(16))) }
        const invites = sealRtpChallenges(node, round, roster, authority)
        await Promise.all(invites.map(async event => {
          signal.throwIfAborted()
          return sendKeeperEnvelope(event)
        }))
        const requests = await pending.take()
        check(policy)
        const plan = collectRtpRequests(node, round, roster, requests, authority)
        const issued = now(), expires = Math.min(issued + 210, old.expires)
        validate(plan, expires)
        const permit = signRtpPlan(node, plan, authority, issued, expires)
        const decisions = sealRtpDecisions(node, plan, permit, authority)
        const routes = projectRtpRoutes(node, plan, permit, now())
        await announce?.(routes, rtpRouteDevices(node, plan, permit, now()))
        await Promise.all(decisions.map(async event => {
          check(policy)
          return sendKeeperEnvelope(event)
        }))
        check(policy)
        return routes
      } finally { pending.close() }
    },
  }
}
