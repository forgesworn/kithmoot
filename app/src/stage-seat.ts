/**
 * Where somebody's seat on an invited stage is, and what to say when it is
 * not where they are (#1281).
 *
 * A seat belongs to one device and one call join. A rejoin, or the same
 * person on another device, has no seat, so their app keeps them off the
 * stage and everybody else's app keeps them off too. That is the stage
 * working. Saying nothing about it is not: the speaker was told to raise a
 * hand they could not usefully raise, and the host's list said they had
 * left. Everything here is worked out from the signed stage and the call
 * joins the roster already shows, so nothing new is sent or stored.
 */
import { hasSeat, stageEndpoint, type InvitedStage } from '../../src/invited-stage.js'

/**
 * `none`: no seat, or only an offer. `here`: one of `joins` holds it.
 * `elsewhere`: the seat is taken, every device listed has a known call join
 * and none of them holds it. `unknown`: a join is still missing, as it is
 * for a moment after a rejoin or an accept, so nothing can be said yet.
 */
export type SeatPlace = 'none' | 'here' | 'elsewhere' | 'unknown'

/** `joins` lists the devices to judge, each with the call join the roster
 *  (or this device itself) shows for it. */
export function seatPlace(stage: InvitedStage, participant: string, joins: ReadonlyArray<readonly [device: string, join: string | undefined]>): SeatPlace {
  if (!hasSeat(stage, participant)) return 'none'
  let missing = joins.length === 0
  for (const [device, join] of joins) {
    if (!join) { missing = true; continue }
    if (hasSeat(stage, participant, stageEndpoint(device, join))) return 'here'
  }
  return missing ? 'unknown' : 'elsewhere'
}

/**
 * This device's own seat. `other-device`: another of their devices in the
 * call holds it, so nothing is lost and they speak from that one.
 * `elsewhere`: a connection no longer in the call holds it, such as the one
 * they left, so they need it back. `mine` is this connection's own device
 * and call join; `others` their other devices in the call, from the roster.
 */
export type MySeat = 'none' | 'here' | 'other-device' | 'elsewhere'
export function mySeat(stage: InvitedStage, participant: string, mine: readonly [string, string | undefined], others: ReadonlyArray<readonly [string, string | undefined]>): MySeat {
  const place = seatPlace(stage, participant, [mine])
  if (place !== 'elsewhere') return place === 'here' ? 'here' : 'none'
  if (others.length === 0) return 'elsewhere'
  // Another device whose join the roster does not show yet may be the one
  // seated: say nothing about where until it does.
  const there = seatPlace(stage, participant, others)
  return there === 'here' ? 'other-device' : there === 'elsewhere' ? 'elsewhere' : 'none'
}

/** How a seat left with an earlier connection comes back: a guest is
 *  invited again, the host's seat moves with Resume hosting, and a host
 *  device that cannot offer that leaves it to the one that runs the room. */
export type SeatFix = 'hand' | 'resume' | 'host-device'
const fixes: Record<SeatFix, string> = {
  hand: 'Raise your hand to be invited again.',
  resume: 'Resume hosting to take it back.',
  'host-device': 'The device that runs the room can take it back with Resume hosting.',
}

/** The call's notice, for somebody whose seat is on another connection. */
export function seatElsewhereNotice(seat: 'other-device' | 'elsewhere', fix: SeatFix): string {
  return seat === 'other-device' ? 'Watching · Your seat is with your other device in this call.' : `Watching · Your seat is with an earlier connection. ${fixes[fix]}`
}

/** Why the microphone, camera and share stay locked for them. */
export function seatElsewhereLocked(seat: 'other-device' | 'elsewhere', fix: SeatFix): string {
  return seat === 'other-device'
    ? 'Your stage seat is with your other device in this call, so this one cannot use a microphone, camera or screen share. Speak from that device.'
    : `Your stage seat is with an earlier connection, such as a call you left, so this one cannot use a microphone, camera or screen share. ${fixes[fix]}`
}

/** What the host is told, once, when a seated speaker comes back without
 *  their seat. The device that runs the room can offer it again in one step;
 *  a moderator asks for the two changes that do the same. */
export function seatElsewhereNews(name: string, oneStep: boolean): string {
  return `${name} is in the call again, but their seat is still with an earlier connection. ${oneStep
    ? 'Choose Invite again to offer it to them here.' : 'Move them to the audience, then invite them again.'}`
}

/** The few words after their name in the host's list. */
export function seatRowNote(inCall: boolean, place: SeatPlace): string | undefined {
  if (!inCall) return ' (left the call)'
  return place === 'elsewhere' ? ' (seat is with an earlier connection)' : undefined
}
