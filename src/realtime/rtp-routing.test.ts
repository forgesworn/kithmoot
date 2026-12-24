import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { readNodeRoom } from '@forgesworn/fold-kit/node-room'
import { signRtpPlan, type RtpPlan } from './rtp-admission.js'
import { projectRtpRoutes, rtpReceiverLayout, rtpRouteDevices } from './rtp-routing.js'

const vector = JSON.parse(readFileSync('test/fixtures/forwarded-rtp-admission.json', 'utf8'))
const id = (n: number, length = 32) => n.toString(16).padStart(length, 'f')
function fixture() {
  const { issued, expires } = vector.permit
  const node = readNodeRoom(vector.event, issued)!
  const plan: RtpPlan = { ...vector.plan, members: Array.from({ length: 32 }, (_, i) => ({
    device: id(i, 64), join: id(i + 200), participant: id(100 + i, 64), sid: id(i + 300, 8),
    profile: 'signed-rtp-v1' as const, tracks: {
      mic: id(i + 400), camera: id(i + 500),
      ...(i < 2 && { screen: id(i + 600), 'screen-audio': id(i + 700) }),
    },
  })).reverse() }
  const permit = signRtpPlan(node, plan, new Uint8Array(32).fill(1), issued, expires)
  return { plan, permit, node, issued, ...projectRtpRoutes(node, plan, permit, issued) }
}

it('projects only opaque routes in keeper order and never accepts an expired or changed grant', () => {
  const { node, plan, permit, issued, sources } = fixture()
  const wire = JSON.stringify(sources)
  for (const field of [plan.nonce, plan.room, plan.call, node.authority, node.event.id, permit.signature]) {
    expect(wire.includes(field)).toBe(false)
  }
  for (const [i, m] of plan.members.entries()) {
    for (const key of [m.participant, m.device, m.join]) expect(wire.includes(key)).toBe(false)
    expect(sources[i][0].audio?.id).toBe(m.tracks.mic)
    expect(sources[i][0].video?.id).toBe(m.tracks.camera)
  }
  expect(() => projectRtpRoutes(node, plan, permit, permit.expires)).toThrow()
  plan.members[0].tracks.mic = id(909)
  expect(() => projectRtpRoutes(node, plan, permit, issued)).toThrow()
  expect(sources[0][0].audio?.id).toBe(id(431))
})

it('tells the node what the fixture that the native keeper is checked against says', () => {
  const native = JSON.parse(readFileSync('test/fixtures/forwarded-rtp-keeper.json', 'utf8')), at = vector.permit.issued, node = readNodeRoom(vector.event, at)!
  expect(projectRtpRoutes(node, vector.plan, vector.permit, at)).toEqual(native.routes)
  expect(rtpRouteDevices(node, vector.plan, vector.permit, at)).toEqual(native.devices)
})

it('routes 992 microphones, both presentations and only the selected pages with 32 publishers', () => {
  const { sources } = fixture()
  const { slots, subscriptions } = rtpReceiverLayout(sources)
  expect(slots.length).toBe(68)
  let microphones = 0, pictures = 0, sounds = 0, shown = 0
  for (const [viewer, gate] of subscriptions.entries()) {
    const cameras: string[] = []
    for (const s of slots) {
      if (viewer === s.owner) expect(gate.allows(s.id)).toBe(false)
      else if (s.video && !s.screen) {
        expect(gate.allows(s.id)).toBe(false)
        cameras.push(s.id)
      } else {
        expect(gate.allows(s.id)).toBe(true)
        if (!s.screen) microphones++
        else if (s.video) pictures++
        else sounds++
      }
    }
    expect(gate.select(1, cameras.slice(0, 10))).toBe(false)
    for (let page = 0; page < 4; page++) {
      const ids = cameras.slice(9 * page, 9 * (page + 1))
      expect(gate.select(page + 1, ids)).toBe(true)
      expect(cameras.filter(id => gate.allows(id))).toEqual(ids)
      shown += ids.length
    }
    expect(gate.select(5, [])).toBe(true)
    for (const s of slots) expect(gate.allows(s.id)).toBe(viewer !== s.owner && (s.screen || !s.video))
    gate.close()
    expect(slots.some(s => gate.allows(s.id))).toBe(false)
  }
  expect({ microphones, pictures, sounds, shown }).toEqual({ microphones: 992, pictures: 62, sounds: 62, shown: 992 })
})

it('allows microphone-only seats and screens without sound, and refuses cross-seat and excess data', () => {
  const { sources } = fixture()
  const seats = sources.slice(-3)
  delete seats[0][0].video
  delete seats[1][1].audio
  expect(rtpReceiverLayout(seats, 1).slots).toHaveLength(8)
  expect(() => rtpReceiverLayout(seats, 10)).toThrow()
  for (const edit of [
    (s: typeof seats) => { s[1][0].audio!.id = s[0][0].audio!.id },
    (s: typeof seats) => { s[1][1].video!.sender = s[0][0].sender },
    (s: typeof seats) => { delete s[2][1].video },
    (s: typeof seats) => { s[1].reverse() },
    (s: typeof seats) => { Object.assign(s[1][0], { device: id(0, 64) }) },
    (s: typeof seats) => { Object.assign(s[2][1].video!, { participant: id(1, 64) }) },
    (s: typeof seats) => { s[0].push({ role: 'screen', sender: s[0][0].sender,
      video: { sender: s[0][0].sender, id: id(994) } }) },
    (s: typeof seats) => { s[1] = s[2] },
  ]) {
    const changed = structuredClone(seats)
    edit(changed)
    expect(() => rtpReceiverLayout(changed)).toThrow()
  }
})
