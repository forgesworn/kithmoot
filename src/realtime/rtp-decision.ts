import type { NodeRoomRecord } from '@forgesworn/fold-kit/node-room'
import { getPublicKey, type Event } from 'nostr-tools/pure'
import { unwrapRtpDecision, wrapRtpDecision } from '../signal.js'
import { readRtpPlan, type RtpPlan, type RtpPermit } from './rtp-admission.js'

/** Keep only the validated fields. Slot order in the signed inner event is
 * the keeper's order, while the media generation uses sorted device rows. */
function decision(node: NodeRoomRecord, plan: RtpPlan, permit: RtpPermit, now: number) {
  const { room, call, epoch, serial, operator, members, digest } = readRtpPlan(node, plan, permit, now)
  const byDevice = new Map(members.map(m => [m.device, m]))
  const ordered = plan.members.map(m => byDevice.get(m.device)!)
  return { plan: { room, call, epoch, serial, operator, members: ordered, nonce: plan.nonce },
    permit: { issued: permit.issued, expires: permit.expires, signature: permit.signature }, digest }
}

/** The keeper wraps the approval for each approved join. No roster, call
 * or signing key goes into the outer event. The relay sees the recipient. */
export function sealRtpDecisions(node: NodeRoomRecord, plan: RtpPlan, permit: RtpPermit, authority: Uint8Array) {
  if (getPublicKey(authority) !== node.authority) throw Error('Keeper required')
  const clean = decision(node, plan, permit, Math.floor(Date.now() / 1000))
  return clean.plan.members.map(({ device }) => wrapRtpDecision(clean.plan, clean.permit, {
    senderSk: authority, recipientPubkey: device, expiresAt: permit.expires,
  }))
}

/** A decision still needs local roster, join, serial and route checks.
 * Invalid or unrelated signals cannot revoke the working generation. */
export function readRtpDecision(node: NodeRoomRecord, wrap: Event, recipientSk: Uint8Array,
  now = Math.floor(Date.now() / 1000)) {
  try {
    const inner = unwrapRtpDecision(wrap, { recipientSk, roomId: node.room, now })
    if (!inner || inner.from !== node.authority) return null
    const { plan, permit } = inner.body
    if (Object.keys(plan).length !== 7 || Object.keys(permit).length !== 3 ||
      !Array.isArray(plan.members) || plan.members.length > 32 ||
      plan.members.some(m => Object.keys(m).length !== 6)) return null
    const approved = decision(node, plan, permit, now)
    const device = getPublicKey(recipientSk)
    return approved.plan.members.some(m => m.device === device) ? approved : null
  } catch { return null }
}
