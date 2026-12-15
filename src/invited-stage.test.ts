import { expect, it } from 'vitest'
import { getPublicKey } from 'nostr-tools/pure'
import { decodeControl, encodeControl } from './control.js'
import { meetingAllows, signMeetingPolicy } from './meeting.js'
import { advanceStage, hasSeat, readStage, signStage, stageEndpoint, OFFER_MS, type InvitedStage } from './invited-stage.js'
import { CallStudioState, studioMessage } from './call-studio.js'

const id = (n: number) => n.toString(16).padStart(64, '0')
const key = new Uint8Array(32).fill(1), authority = getPublicKey(key), room = id(90)
const scope = { call: 'ab'.repeat(16), epoch: 2 }
const stage = (count = 1): InvitedStage => ({
  ...scope, started: 100, waiting: [],
  seats: Array.from({ length: count }, (_, i) => ({ participant: id(i), endpoint: id(50 + i) })),
})
const invite = (s: InvitedStage, participant: number, at: number) => advanceStage(s, { action: 'invite', participant: id(participant) }, at)

it('reserves the last seat once, queues in order and replaces expired offers with new one-use offers', () => {
  const full = invite(stage(15), 15, 101)
  const queued = invite(invite(full, 16, 102), 17, 103)
  expect(queued.seats).toHaveLength(16)
  expect(queued.waiting).toEqual([id(16), id(17)])
  expect(invite(queued, 18, 104)).toBe(queued)
  expect(hasSeat(queued, id(15))).toBe(false)
  const answer = { action: 'accept' as const, participant: id(15), endpoint: id(75), offered: 101 }
  const expired = advanceStage(queued, answer, 101 + OFFER_MS)
  expect(expired.seats[15]).toEqual({ participant: id(16), offered: 101 + OFFER_MS })
  expect(expired.waiting).toEqual([id(17)])
  const declined = advanceStage(queued, { ...answer, action: 'decline' }, 105)
  expect(declined.seats[15]).toEqual({ participant: id(16), offered: 105 })
  expect(advanceStage(declined, answer, 106)).toBe(declined)
})

it('requires a fresh answer from one device and protects the host', () => {
  const offered = invite(stage(), 1, 101)
  const answer = { action: 'accept' as const, participant: id(1), endpoint: stageEndpoint(id(51), scope.call), offered: 101 }
  const accepted = advanceStage(offered, answer, 102)
  expect(hasSeat(accepted, id(1), stageEndpoint(id(51), scope.call))).toBe(true)
  expect(hasSeat(accepted, id(1), stageEndpoint(id(51), 'fe'.repeat(16)))).toBe(false)
  expect(hasSeat(accepted, id(1), id(52))).toBe(false)
  expect(advanceStage(accepted, { ...answer, endpoint: id(52) }, 103)).toBe(accepted)
  expect(advanceStage(accepted, { action: 'remove', participant: id(0) }, 104)).toBe(accepted)
  const again = invite(advanceStage(accepted, { action: 'remove', participant: id(1) }, 105), 1, 106)
  expect(advanceStage(again, answer, 107)).toBe(again)
})

it('fits all seats and both queued invites in a signed control and fails closed on stripping, substitution or replay', () => {
  const version = Number.MAX_SAFE_INTEGER
  const policy = { on: true, speakers: [], version }
  const base = { ...policy, sig: signMeetingPolicy({ roomId: room, policy, authoritySk: key }) }
  const roster = { ...stage(16), epoch: version, started: version, waiting: [id(16), id(17)] }
  const wire = signStage(room, base, roster, key)
  const control = { op: 'meeting' as const, ...base, stage: wire }
  expect(decodeControl(encodeControl(control))).toEqual(control)
  expect(readStage(room, base, wire, authority)).toEqual(roster)
  expect(meetingAllows(base, id(0), 'audio')).toBe(false)
  expect(readStage(id(91), base, wire, authority)).toBeUndefined()
  expect(readStage(room, { ...base, version: 1 }, wire, authority)).toBeUndefined()
  expect(readStage(room, base, '0' + wire.slice(1), authority)).toBeUndefined()
  expect(readStage(room, { ...base, sig: 'a'.repeat(128) }, wire, authority)).toBeUndefined()
  expect(() => signStage(room, base, stage(17), key)).toThrow()
  expect(() => signStage(room, base, { ...roster, waiting: [id(0)] }, key)).toThrow()
  const pending = invite(stage(), 1, 101)
  expect(readStage(room, base, signStage(room, base, pending, key), authority)).toEqual(pending)
})

it('accepts only scoped fresh replies with no supplied identity', () => {
  const payload = { ...scope, op: 'studio-seat', join: scope.call, action: 'accept', offered: 101 }
  expect(studioMessage(JSON.stringify({ ...payload, device: id(10) }))).toBeUndefined()
  const state = new CallStudioState(room, scope, authority)
  const message = { id: 'm', participant: id(3), device: id(4), sentAt: 10, text: JSON.stringify(payload) }
  expect(state.ingest([message], 'moderated', 11)).toEqual([{ message, payload }])
  expect(state.ingest([message], 'moderated', 26)).toEqual([])
  expect(state.ingest([{ ...message, text: JSON.stringify({ ...payload, epoch: 3 }) }], 'moderated', 10)).toEqual([])
})

it('moves only the host seat to a fresh join and keeps a full stage and queue signed', () => {
  const full = { ...stage(16), waiting: [id(16), id(17)] }
  const resume = { action: 'resume' as const, participant: id(0), endpoint: stageEndpoint(id(10), scope.call) }
  for (const invalid of [{ participant: id(1) }, { participant: id(18) }, { endpoint: id(50) }, { endpoint: id(51) }]) {
    expect(advanceStage(full, { ...resume, ...invalid }, 102)).toBe(full)
  }
  const next = advanceStage(full, resume, 102)
  expect(hasSeat(next, id(0), id(50))).toBe(false)
  expect(hasSeat(next, id(0), resume.endpoint)).toBe(true)
  expect(hasSeat(full, id(0), id(50))).toBe(true)
  expect(next.seats.slice(1)).toEqual(full.seats.slice(1))
  expect(next.waiting).toEqual(full.waiting)
  const policy = { on: true, speakers: [], version: 102 }
  const base = { ...policy, sig: signMeetingPolicy({ roomId: room, policy, authoritySk: key }) }
  expect(readStage(room, base, signStage(room, base, next, key), authority)).toEqual(next)
})

it('resuming expires overdue offers and promotes the queue without extending outstanding invitations', () => {
  const pending = invite(invite(invite(stage(14), 14, 101), 15, 105), 16, 108)
  const resume = { action: 'resume' as const, participant: id(0), endpoint: id(99) }
  const next = advanceStage(pending, resume, 101 + OFFER_MS)
  expect(next.seats.slice(-2)).toEqual([{ participant: id(15), offered: 105 }, { participant: id(16), offered: 101 + OFFER_MS }])
  expect(next.waiting).toEqual([])
  expect(advanceStage(next, { action: 'accept', participant: id(14), endpoint: id(100), offered: 101 }, 102 + OFFER_MS)).toBe(next)
})

it('offers a seat left with an earlier connection to the same person in place, without promoting the queue', () => {
  const full = { ...stage(16), waiting: [id(16), id(17)] }
  const reoffer = (s: InvitedStage, participant: number, at: number) => advanceStage(s, { action: 'reoffer', participant: id(participant) }, at)
  const next = reoffer(full, 3, 102)
  expect(next.seats[3]).toEqual({ participant: id(3), offered: 102 })
  expect(next.seats.filter((_, i) => i !== 3)).toEqual(full.seats.filter((_, i) => i !== 3))
  expect(next.waiting).toEqual(full.waiting)
  expect(hasSeat(next, id(3))).toBe(false)
  // Never the host's seat, which has Resume hosting; never a pending offer,
  // whose clock would restart; never somebody without a seat or only queued.
  expect(reoffer(full, 0, 102)).toBe(full)
  expect(reoffer(next, 3, 103)).toBe(next)
  expect(reoffer(full, 16, 102)).toBe(full)
  expect(reoffer(full, 18, 102)).toBe(full)
  // Only their own fresh answer binds it, to the connection that answers.
  const endpoint = stageEndpoint(id(53), 'cd'.repeat(16))
  expect(advanceStage(next, { action: 'accept', participant: id(4), endpoint, offered: 102 }, 103)).toBe(next)
  expect(advanceStage(next, { action: 'accept', participant: id(3), endpoint, offered: 101 }, 103)).toBe(next)
  expect(advanceStage(next, { action: 'accept', participant: id(3), endpoint: id(54), offered: 102 }, 103)).toBe(next)
  const accepted = advanceStage(next, { action: 'accept', participant: id(3), endpoint, offered: 102 }, 103)
  expect(hasSeat(accepted, id(3), endpoint)).toBe(true)
  expect(hasSeat(accepted, id(3), id(53))).toBe(false)
  expect(accepted.waiting).toEqual(full.waiting)
  // Unanswered, it lapses like any offer, and then the queue moves up.
  const lapsed = advanceStage(next, { action: 'expire' }, 102 + OFFER_MS)
  expect(lapsed.seats.some(s => s.participant === id(3))).toBe(false)
  expect(lapsed.seats[15]).toEqual({ participant: id(16), offered: 102 + OFFER_MS })
  // Signed, it reads back as it was: an offer may sit anywhere after the host.
  const policy = { on: true, speakers: [], version: 102 }
  const base = { ...policy, sig: signMeetingPolicy({ roomId: room, policy, authoritySk: key }) }
  expect(readStage(room, base, signStage(room, base, next, key), authority)).toEqual(next)
})
