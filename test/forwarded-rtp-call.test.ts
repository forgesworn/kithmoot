import { readFileSync } from 'node:fs'
import { readNodeRoom, signNodeRoom } from '@forgesworn/fold-kit/node-room'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { expect, it, vi } from 'vitest'
import { readRtpPlan, rtpRoutingLabel, signRtpPlan, signRtpAnswer, verifyRtpAnswer, type RtpPlan } from '../src/realtime/rtp-admission.js'
import { SignedRtpCall } from '../app/src/forwarded-rtp-call.js'
import { initSync } from '../app/src/vendor/fleetwing/forgesworn_sframe.js'
import { RoomSession } from '../src/session.js'
import { localIdentity } from '../src/identity.js'
import { SimRelay, SimTransport } from './sim-relay.js'

initSync({ module: readFileSync('app/src/vendor/fleetwing/forgesworn_sframe_bg.wasm') })
const id = (n: number) => n.toString(16).padStart(32, '0')
const vector = JSON.parse(readFileSync('test/fixtures/forwarded-rtp-admission.json', 'utf8'))

it('agrees with the Android keeper proof regardless of roster or field order, with bounded validity', () => {
  const { event, plan, permit, renewal, digest, generation } = structuredClone(vector)
  const at = permit.issued, node = readNodeRoom(event, at)!
  const { label, offer, answer, proof } = vector.exchange
  const { device, join } = plan.members[0]
  expect(rtpRoutingLabel(digest, device, join)).toBe(label)
  expect(rtpRoutingLabel(plan.room, device, join)).not.toBe(label)
  expect(rtpRoutingLabel(digest, device, id(10))).not.toBe(label)
  expect(verifyRtpAnswer(plan.operator, digest, label, offer, answer, proof)).toBe(true)
  expect(verifyRtpAnswer(plan.operator, digest, plan.members[1].device, offer, answer, proof)).toBe(false)
  plan.members.reverse()
  const verified = readRtpPlan(node, plan, permit, at)
  expect(verified).toMatchObject({ digest, generation })
  expect(readRtpPlan(node, plan, renewal, renewal.issued).generation).toBe(generation)
  expect(() => readRtpPlan(node, plan, permit, permit.expires)).toThrow()
  expect(() => readRtpPlan(node, plan, renewal, at)).toThrow()
  expect(() => readRtpPlan(node, plan, { ...permit, expires: permit.expires + 1 }, at)).toThrow()
  expect(() => readRtpPlan({ ...node, authority: plan.operator }, plan, permit, at)).toThrow()
  expect(() => signRtpPlan(node, plan, generateSecretKey(), at, at + 10)).toThrow()
  expect(() => signRtpPlan(node, plan, new Uint8Array(32).fill(1), at, at + 301)).toThrow()
  for (const patch of [{ operator: plan.members[1].participant }, { serial: 9 }, { nonce: id(33) },
    { call: id(40) }, { epoch: 8 }]) {
    expect(() => readRtpPlan(node, { ...plan, ...patch }, permit, at)).toThrow()
  }
  for (const patch of [{ join: id(55) }, { sid: 'cafebabe' }, { profile: 'mesh' },
    { participant: plan.members[1].participant }, { tracks: { mic: id(29) } }]) {
    const copy = structuredClone(plan)
    Object.assign(copy.members[0], patch)
    expect(() => readRtpPlan(node, copy, permit, at)).toThrow()
  }
  const first = verified.members[0]
  plan.members.find((m: { device: string }) => m.device === first.device).tracks.mic = id(99)
  expect(first.tracks.mic).not.toBe(id(99))
})

it('admits 32 device joins, two presentations, and rejects invalid slot combinations before signing', () => {
  const { event, plan, permit } = structuredClone(vector)
  const at = permit.issued, node = readNodeRoom(event, at)!
  const issue = () => signRtpPlan(node, plan, new Uint8Array(32).fill(1), at, at + 300)
  const extra = (i: number) => ({ ...plan.members[0], device: getPublicKey(generateSecretKey()), join: id(200 + i),
    tracks: { mic: id(500 + i), camera: id(600 + i) } })
  for (let i = 3; i < 32; i++) plan.members.push(extra(i))
  expect(readRtpPlan(node, plan, issue(), at).members.length).toBe(32)
  plan.members.push(extra(32))
  expect(issue).toThrow()
  plan.members.pop()
  for (const tracks of [{ 'screen-audio': id(2) }, { screen: id(2) }, { speaker: id(2) },
    { mic: plan.members[1].tracks.mic }, {}]) {
    plan.members[0].tracks = tracks
    expect(issue).toThrow()
  }
})

it('renews active media and replaces the audience on departure, rejoin and an authorised removal', async () => {
  const relay = new SimRelay(), authoritySk = generateSecretKey()
  const keys = Array.from({ length: 3 }, () => generateSecretKey())
  const rooms = keys.map(deviceSk => new RoomSession({
    transport: new SimTransport(relay, { once: true }), deviceSk, secret: new Uint8Array(32).fill(72),
    identity: localIdentity(generateSecretKey()), announceJitterMs: 0,
    fleetwing: () => { throw Error('Unexpected mesh connection') },
  }))
  const at = Math.floor(Date.now() / 1000)
  const node = readNodeRoom(signNodeRoom({ authoritySk, room: rooms[0].roomId, serviceKey: getPublicKey(generateSecretKey()),
    origin: 'https://node.example', now: at }), at)!
  const link = new AbortController()
  const operator = generateSecretKey()
  const route = { policy: 'relay' as const, operator: getPublicKey(operator), signal: link.signal }
  const call = { id: id(1), since: at }
  let wall = at * 1000, elapsed = 0
  const time = { now: () => wall, monotonic: () => elapsed }
  const join = (room: RoomSession) => new SignedRtpCall(room, node, time)
  const plans = (serial: number, count: number): RtpPlan => ({
    room: node.room, operator: route.operator, epoch: 0, call: call.id, nonce: id(serial), serial,
    members: rooms.slice(0, count).map((room, i) => ({
      device: room.device, participant: room.participant, sid: room.sid, join: room.callJoin!,
      profile: 'signed-rtp-v1', tracks: { mic: id(10 + i), camera: id(20 + i) },
    })),
  })
  const wait = (n: number) => vi.waitFor(() => {
    for (const r of rooms) expect(r.participants().filter(v => v.call)).toHaveLength(n)
  })
  const issue = (plan: RtpPlan, ttl = 60) => signRtpPlan(node, plan, authoritySk, at, at + ttl)
  const calls: SignedRtpCall[] = []
  const candidate = 'a=candidate:1 1 udp 10 192.0.2.1 10000 typ relay\r\n'
  const description = (i: number, size: number, answer: boolean) => {
    const mids = Array.from({ length: size * 2 }, (_, j) => j)
    return 'v=0\r\na=group:BUNDLE ' + mids.join(' ') + '\r\n' + mids.map(j =>
      'm=' + (j % 2 ? 'video' : 'audio') + ' 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:' + j +
      '\r\na=' + ((Math.floor(j / 2) === i) !== answer ? 'sendonly' : 'recvonly') + '\r\n' + candidate).join('')
  }
  const request = (i: number, size = 3) => description(i, size, false)
  const response = (i: number, size = 3) => description(i, size, true)

  const open = (serial: number, size: number, connect = true) => {
    const plan = plans(serial, size), permit = issue(plan)
    const groups = calls.slice(0, size).map(c => c.open(plan, permit, route))
    expect(groups.every(g => g.grantedDigest() === undefined)).toBe(true)
    const grants = groups.map((g, i) => g.publish(keys[i]))
    for (const [i, g] of groups.entries()) {
      for (const [j, set] of grants.entries()) {
        if (i === j) continue
        expect(g.grantedDigest()).toBeUndefined()
        expect(g.receive(set.get(rooms[i].device)!, keys[i])).toBe(true)
      }
      expect(g.grantedDigest()).toBe(g.digest)
    }
    const send = groups[0].transform(rooms[0].device, 'mic')
    const receive = groups.slice(1).map(g => g.transform(rooms[0].device, 'mic'))
    expect(() => send(new ArrayBuffer(48))).toThrow()
    if (connect) for (const [i, g] of groups.entries()) {
      const offer = request(i, size), answer = response(i, size)
      const proof = signRtpAnswer(operator, g.digest, g.label, offer, answer)
      expect(g.authenticate(offer, answer, proof)).toBe(true)
    }
    return { plan, permit, groups, grants, send, receive }
  }
  try {
    for (const room of rooms) { await room.join([], {}); await room.setCall(call) }
    await wait(3)
    calls.push(...rooms.map(join))
    // A room with the same invitation on a generic relay is ineligible
    // for the authenticated node entry point.
    expect(() => rooms[0].assertNodeRtpTrial(node)).toThrow('Exclusive node')
    const a = open(1, 3)
    const listener = a.groups[0]
    const heard: string[][] = []
    listener.watchMediaRoles(roles => heard.push([...roles.audible]))
    await rooms[0].advertise([], { monitor: at })
    const mic = { role: 'mic' as const, trackId: 'ordinary-room-mic' }
    await rooms[1].advertise([mic], { mic: at })
    await vi.waitFor(() => expect(listener.mediaRoles()).toEqual({
      monitorOwner: true, microphoneOwner: false, audible: [id(11)], screens: [],
    }))
    expect(a.groups[1].mediaRoles().microphoneOwner).toBe(true)
    expect(heard.at(-1)).toEqual([id(11)])
    await rooms[1].advertise([{ ...mic, muted: true }], { mic: at })
    await vi.waitFor(() => expect(listener.mediaRoles().audible).toEqual([]))
    expect(heard.at(-1)).toEqual([])
    await rooms[0].advertise([], {})
    expect(listener.mediaRoles().monitorOwner).toBe(false)
    const voice = new Uint8Array(48).fill(38).buffer
    const first = a.send(voice)
    for (const hear of a.receive) expect(hear(first)).toEqual(voice)
    const renewed = issue(a.plan, 240)
    for (const g of a.groups) {
      expect(g.renew(renewed)).toBe(true)
      expect(g.renew(renewed)).toBe(false)
    }
    expect(() => calls[0].open(a.plan, a.permit, route)).toThrow()
    expect(() => calls[0].open({ ...a.plan, serial: 99 }, a.permit, route)).toThrow()
    expect(a.receive[0](a.send(voice))).toEqual(voice)
    const queued = a.send(voice)
    await rooms[2].setCall(null)
    await wait(2)
    expect(() => listener.mediaRoles()).toThrow()
    expect(() => listener.watchMediaRoles(() => {})).toThrow()
    expect(a.groups.every(g => g.signal.aborted && !g.grantedDigest())).toBe(true)
    expect(() => a.send(voice)).toThrow()
    const b = open(2, 2)
    expect(() => b.receive[0](queued)).toThrow()
    expect(b.groups[1].receive(a.grants[0].get(rooms[1].device)!, keys[1])).toBe(false)
    const privatePacket = b.send(voice)
    expect(b.receive[0](privatePacket)).toEqual(voice)
    expect(() => a.receive[1](privatePacket)).toThrow()
    await rooms[2].setCall(call)
    await wait(3)
    // A newcomer has no key, so the others carry on until the keeper decides.
    expect(b.groups.every(g => g.verify())).toBe(true)
    expect(b.receive[0](b.send(voice))).toEqual(voice)
    expect(() => calls[2].open(a.plan, a.permit, route)).toThrow()
    calls[2].close()
    calls[2] = join(rooms[2])
    const c = open(3, 3)
    expect(b.groups.every(g => g.signal.aborted)).toBe(true)
    expect(() => c.receive[1](privatePacket)).toThrow()
    const fresh = c.send(voice)
    for (const hear of c.receive) expect(hear(fresh)).toEqual(voice)
    // The keeper's decision is what counts, not a room view that still shows
    // the person it leaves out. They can no longer send or hear.
    const removal = plans(4, 2)
    for (const admission of calls.slice(0, 2)) expect(admission.open(removal, issue(removal), route).verify()).toBe(true)
    expect(() => calls[2].open(removal, issue(removal), route)).toThrow()
    expect(c.groups.every(g => g.signal.aborted)).toBe(true)
    expect(() => calls[0].open(c.plan, c.permit, route)).toThrow()
    const invalid = open(5, 3, false)
    for (const [i, answer] of [response(0), response(1).replace('a=sendonly', 'a=recvonly'), response(2) + candidate.replace('typ relay', 'typ host')].entries()) {
      const g = invalid.groups[i]
      const proof = signRtpAnswer(operator, g.digest, g.label, request(i), answer)
      // An incorrect signature, an authentic answer changing direction
      // and a signed non-relay candidate must all retire the group.
      expect(g.authenticate(i ? request(i) : request(i) + 'a=x-other\r\n', answer, proof)).toBe(false)
      expect(g.signal.aborted).toBe(true)
    }
    const d = open(6, 3)
    wall -= 10000
    elapsed = 61000
    expect(() => d.send(voice)).toThrow()
    expect(d.groups[0].signal.aborted).toBe(true)
    expect(d.groups[1].renew(issue(d.plan, 200))).toBe(false)
    link.abort()
    expect(d.groups.every(g => g.signal.aborted)).toBe(true)
  } finally {
    for (const admission of calls) admission.close()
    await Promise.all(rooms.map(s => s.leave()))
  }
}, 15000)

it('binds each signed answer to the approved operator, generation, device and exact SDP', () => {
  const operator = generateSecretKey(), pin = getPublicKey(operator)
  const { digest, plan, exchange: { label } } = vector
  const offer = 'v=0\r\na=setup:actpass\r\n', answer = 'v=0\r\na=setup:active\r\n'
  const proof = signRtpAnswer(operator, digest, label, offer, answer)
  expect(verifyRtpAnswer(pin, digest, label, offer, answer, proof)).toBe(true)
  for (const fields of [[plan.operator, digest, label, offer, answer], [pin, plan.room, label, offer, answer],
    [pin, digest, plan.members[1].device, offer, answer], [pin, digest, label, offer.trim(), answer],
    [pin, digest, label, offer, answer.trim()]]) {
    const [op, audience, member, request, response] = fields
    expect(verifyRtpAnswer(op, audience, member, request, response, proof)).toBe(false)
  }
})
