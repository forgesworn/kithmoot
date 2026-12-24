import { bytesToHex } from '@noble/hashes/utils'
import { readNodeRoom, type NodeRoomRecord } from '@forgesworn/fold-kit/node-room'
import type { RelayPoolClient } from '../../src/relay-pool.js'
import type { RoomSession } from '../../src/session.js'
import { signRtpPlan } from '../../src/realtime/rtp-admission.js'
import { sealRtpDecisions } from '../../src/realtime/rtp-decision.js'
import { collectRtpRequests, sealRtpChallenges, type RtpPermission } from '../../src/realtime/rtp-readiness.js'
import { projectRtpRoutes, rtpRouteDevices, type RtpAnnounce } from '../../src/realtime/rtp-routing.js'
import type { watchNodeRtp } from './forwarded-rtp-inbox.js'
import { rtpRoster, watchRtpRequests } from './forwarded-rtp-keeper.js'
import type { RtpRecoveryPolicy } from './forwarded-rtp-recovery.js'

type KeeperInbox = Pick<Awaited<ReturnType<typeof watchNodeRtp>>,
  'signal' | 'close' | 'keeperStart' | 'sendKeeperEnvelope'>
const now = () => Math.floor(Date.now() / 1000)

/** The keeper chooses the order and permissions of an exact set of
 * current joins. Ask each device for its own choices. No media, operator
 * credentials or private decision is returned to the transport caller.
 * The authority key is supplied separately at each signing point. */
export async function inviteRtpMeeting(room: RoomSession, record: NodeRoomRecord, relay: RelayPoolClient,
    inbox: KeeperInbox, authority: Uint8Array, permissions: readonly RtpPermission[], policy: RtpRecoveryPolicy) {
  const pinned = readNodeRoom(structuredClone(record.event), now(), record.authority)
  if (!pinned) throw Error('Missing signed room')
  const node = pinned
  const roster = structuredClone(permissions)
  const allowed = () => roster.every(m => !room.removed.has(m.participant) &&
    m.roles.every(role => policy(m.device, m.participant, role) === true))
  const { operator, serial, call, epoch, join, accepted } = inbox.keeperStart(room, node, relay, allowed)
  const deadline = performance.now() + 20_000
  const round = { room: room.roomId, call, epoch, serial, operator,
    nonce: bytesToHex(crypto.getRandomValues(new Uint8Array(16))) }
  function check() {
    inbox.signal.throwIfAborted()
    room.assertNodeRtpTrial(node, relay)
    if (relay.closed || room.call?.id !== call || room.callJoin !== join || room.epoch !== epoch ||
        performance.now() >= deadline || (node.endsAt !== undefined && now() >= node.endsAt))
      throw Error('Inactive meeting invitation')
    const present = rtpRoster(room, call, join)
    if (!allowed() || present.length !== roster.length || roster.some(m =>
        !present.some(v => v.device === m.device && v.participant === m.participant && v.sid === m.sid && v.join === m.join)))
      throw Error('Meeting permission changed')
  }
  let pending: Awaited<ReturnType<typeof watchRtpRequests>> | undefined
  let taken = false
  const timer = setTimeout(inbox.close, Math.max(0, deadline - performance.now()))
  const release = () => {
    clearTimeout(timer)
    inbox.signal.removeEventListener('abort', release)
    pending?.close()
  }
  inbox.signal.addEventListener('abort', release, { once: true })
  try {
    check()
    const envelopes = sealRtpChallenges(node, round, roster, authority)
    pending = await watchRtpRequests(room, node, relay, inbox.signal)
    check()
    await Promise.all(envelopes.map(inbox.sendKeeperEnvelope))
    check()
  } catch (error) { release(); inbox.close(); throw error }
  return async (signer: Uint8Array, announce?: RtpAnnounce) => {
    if (taken) throw Error('Meeting invitation already consumed')
    taken = true
    try {
      check()
      const requests = await pending!.take()
      check()
      const plan = collectRtpRequests(node, round, roster, requests, signer)
      const issued = now(), expires = Math.min(issued + 210, node.endsAt ?? Infinity)
      const permit = signRtpPlan(node, plan, signer, issued, expires)
      const decisions = sealRtpDecisions(node, plan, permit, signer)
      const routes = projectRtpRoutes(node, plan, permit, now())
      check()
      await announce?.(routes, rtpRouteDevices(node, plan, permit, now()))
      check()
      await Promise.all(decisions.map(inbox.sendKeeperEnvelope))
      check()
      if (!accepted(routes.digest)) throw Error('Local keeper approval missing')
      return routes
    } catch (error) { inbox.close(); throw error }
    finally { release() }
  }
}
