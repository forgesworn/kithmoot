import { readFileSync } from 'node:fs'
import { afterEach, expect, it, vi } from 'vitest'
import { generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure'
import { readNodeRoom, signNodeRoom } from '@forgesworn/fold-kit/node-room'
import { initSync } from '../app/src/vendor/fleetwing/forgesworn_sframe.js'
import { inviteRtpMeeting } from '../app/src/forwarded-rtp-meeting.js'
import type { RtpPermission } from '../src/realtime/rtp-readiness.js'
import { watchRtpRequests } from '../app/src/forwarded-rtp-keeper.js'
import { sealRtpChallenges, requestRtpSlots } from '../src/realtime/rtp-readiness.js'
import { publishRoomSignal, publishRtpBatch, rtpRoomTransport } from '../app/src/forwarded-rtp-node.js'
import { watchNodeRtp } from '../app/src/forwarded-rtp-inbox.js'
import { SignedRtpCall } from '../app/src/forwarded-rtp-call.js'
import { signRtpPlan, type RtpPlan } from '../src/realtime/rtp-admission.js'
import * as decisions from '../src/realtime/rtp-decision.js'
import * as invitations from '../src/realtime/rtp-readiness.js'
import { sealRtpDecisions } from '../src/realtime/rtp-decision.js'
import { localIdentity } from '../src/identity.js'
import { RoomSession } from '../src/session.js'
import { KINDS } from '../src/kinds.js'
import * as nodeApi from '../src/kithmoot-node.js'
import { nodeRoomTransport } from '../src/kithmoot-node.js'
import type { SubscriptionRelayPhase } from '../src/relay-pool.js'
import { deriveRoom } from '../src/room.js'
import { SimRelay, SimTransport } from './sim-relay.js'

initSync({ module: readFileSync('app/src/vendor/fleetwing/forgesworn_sframe_bg.wasm') })
const release: (() => Promise<void>)[] = []
afterEach(async () => {
  vi.useRealTimers()
  for (const cleanup of release.splice(0)) await cleanup()
})
const id = (n: number) => n.toString(16).padStart(32, '0')

async function fixture(agent = false, count = 2, lifetime?: number) {
  const secret = generateSecretKey(), authoritySk = generateSecretKey(), sim = new SimRelay()
  const now = Math.floor(Date.now() / 1000)
  const node = readNodeRoom(signNodeRoom({ authoritySk, room: deriveRoom(secret).roomId,
    serviceKey: getPublicKey(generateSecretKey()), origin: 'https://trial.example', now, endsAt: lifetime ? now + lifetime : undefined }), now)!
  const keys = Array.from({ length: count }, () => generateSecretKey())
  const relays = keys.map(key => rtpRoomTransport(node, localIdentity(key)))
  const rooms = keys.map((deviceSk, i) => {
    // Test the actual session pin and roster. Drive only the transport
    // callbacks here. The packaged trial uses authenticated sockets.
    const carrier = new SimTransport(sim, { once: true }), transport = relays[i]
    transport.publish = carrier.publish.bind(carrier)
    transport.subscribe = carrier.subscribe.bind(carrier)
    transport.subscribeMonitored = (filters, deliver) => ({
      unsubscribe: carrier.subscribe(filters, deliver), retry: () => {},
    })
    return new RoomSession({ transport, node, secret, deviceSk, authority: node.authority,
      agent: agent && i === 0, identity: localIdentity(generateSecretKey()), announceJitterMs: 0,
      epochSettleMs: 0, fleetwing: () => { throw Error('Unexpected mesh') } })
  })
  const [local, remote] = rooms
  const owner = new AbortController(), operator = getPublicKey(generateSecretKey())
  const route = { operator, signal: owner.signal, policy: 'relay' as const }
  const call = { id: id(101), since: now }
  release.push(async () => {
    owner.abort()
    await Promise.all(rooms.map(r => r.leave()))
    relays.forEach(r => r.close())
    sim.close()
  })
  for (const room of rooms) await room.join([], {})
  for (const room of rooms) await room.setCall(call)
  await vi.waitFor(() => {
    for (const room of rooms) expect(room.participants().filter(v => v.call)).toHaveLength(count)
  }, { timeout: 3000 })
  const plan = (serial: number): RtpPlan => ({
    operator, epoch: local.epoch, call: call.id, room: node.room, serial, nonce: id(serial),
    members: rooms.map((r, i) => ({ device: r.device, participant: r.participant, join: r.callJoin!, sid: r.sid,
      profile: 'signed-rtp-v1', tracks: { mic: id(serial * 20 + i), camera: id(serial * 20 + i + count) } })),
  })
  const sign = (p: RtpPlan, duration = 60) => signRtpPlan(node, p, authoritySk, now, now + duration)
  const decide = (p: RtpPlan, duration?: number) => sealRtpDecisions(node, p, sign(p, duration), authoritySk)[0]
  const relay = relays[0], unsubscribe = vi.fn()
  let push: (event: Event) => void, phase: (status: SubscriptionRelayPhase) => void
  const subscribeRoom = relay.subscribeMonitored
  relay.subscribeMonitored = (filters, deliver, monitor) => {
    if (!filters[0].kinds?.includes(KINDS.SIGNAL_WRAP)) return subscribeRoom(filters, deliver, monitor)
    expect([local.device, node.authority]).toContain(filters[0]['#p']?.[0])
    push = deliver
    phase = name => monitor.onRelay!({ url: node.relay, phase: name, eventsSeen: 0 })
    return { unsubscribe, retry: vi.fn() }
  }
  const opened: ReturnType<SignedRtpCall['open']>[] = []
  const options = { ...route, onOpen: (group: typeof opened[number]) => { opened.push(group) } }
  const start = (key = keys[0], socket = relay) => watchNodeRtp(local, node, socket, key, options)
  const complete = () => phase('complete')
  function invite(p: RtpPlan) {
    push(sealRtpChallenges(node, p, p.members.map(m => ({ ...m, roles: ['mic', 'camera'] })), authoritySk)[0])
  }
  function request(sub: Awaited<ReturnType<typeof watchNodeRtp>>, p: RtpPlan) {
    invite(p)
    return sub.request(p.members[0].tracks)
  }
  const collect = () => watchRtpRequests(local, node, relay, owner.signal)
  const proposal = (i: number) => requestRtpSlots(node, plan(1), plan(1).members[i], keys[i])
  const rekey = () => local.rekey({ authoritySk, scheduled: true })
  return { owner, route, keys, node, remote, opened, rooms, relays, sim, authoritySk, start, complete, plan, sign, decide, unsubscribe, rekey, relay,
    request, invite, collect, proposal, send: (event: Event) => push(event), phase: (name: SubscriptionRelayPhase) => phase(name) }
}

// Keep the room transport distinct from each generation's writer. Test
// the real node pin and guard without opening a network socket.
function generationWriters(f: Awaited<ReturnType<typeof fixture>>) {
  const open = nodeApi.nodeRoomTransport
  const writes = vi.fn(async (event: Event) => f.sim.publish(event))
  const stopped = vi.fn()
  const spy = vi.spyOn(nodeApi, 'nodeRoomTransport').mockImplementation((node, identity, mode, options) => {
    expect(node.event.id).toBe(f.node.event.id)
    expect(identity.pubkey).toBe(f.rooms[0].device)
    expect(mode).toBe('room')
    const carrier = open(node, identity, mode, options)
    carrier.publish = async event => {
      if (!options?.allowed?.() || carrier.closed) throw Error('Inactive test writer')
      await writes(event)
    }
    const close = carrier.close
    carrier.close = () => { stopped(); close() }
    return carrier
  })
  release.push(() => spy.mockRestore())
  return { writes, stopped, spy }
}

it('limits concurrent writes at 32 senders and stops scheduling after a refusal', async () => {
  const grants = new Map(Array.from({ length: 31 }, (_, i) => [id(i), { id: id(i) } as Event]))
  const releases: { accept: () => void; refuse: () => void }[] = []
  const write = vi.fn(() => new Promise<void>((accept, reject) => releases.push({ accept, refuse: () => reject(Error('Refused')) })))
  const done = publishRtpBatch(grants, write)
  expect(write).toHaveBeenCalledTimes(3)
  releases[1].accept()
  await Promise.resolve()
  expect(write).toHaveBeenCalledTimes(4)
  releases[2].refuse()
  await expect(done).rejects.toThrow('Refused')
  for (const row of releases) row.accept()
  await Promise.resolve()
  expect(write).toHaveBeenCalledTimes(4)
})

it('checks the exact pending signal at the last write and leaves other room traffic alone', async () => {
  const f = await fixture()
  const sent = vi.fn()
  class Socket { send(data: string) { sent(data) } }
  const open = nodeApi.nodeRoomTransport
  let raw!: WebSocket
  const spy = vi.spyOn(nodeApi, 'nodeRoomTransport').mockImplementation((node, identity, mode, options) => {
    const Guarded = options!.websocketImplementation!
    raw = new Guarded(node.relay)
    return open(node, identity, mode, options)
  })
  const relay = rtpRoomTransport(f.node, localIdentity(f.keys[0]), { websocketImplementation: Socket as unknown as typeof WebSocket })
  spy.mockRestore()
  release.push(() => relay.close())
  const event = f.proposal(0)
  const wire = (e: Event) => JSON.stringify(['EVENT', e])
  let allowed = true, finish!: () => void
  relay.publish = () => new Promise<void>(resolve => { finish = resolve })
  raw.send(wire(event))
  expect(sent).not.toHaveBeenCalled()
  const ack = publishRoomSignal(relay, event, () => allowed)
  await expect(publishRoomSignal(relay, event, () => true)).rejects.toThrow()
  raw.send(wire({ ...event, content: 'changed' }))
  raw.send(wire(event))
  expect(sent).toHaveBeenCalledOnce()
  expect(sent).toHaveBeenCalledWith(wire(event))
  allowed = false
  raw.send(wire(event))
  finish()
  await expect(ack).rejects.toThrow('Withdrawn')
  allowed = true
  raw.send(wire(event))
  expect(sent).toHaveBeenCalledOnce()
  raw.send('["REQ","room",{}]')
  expect(sent).toHaveBeenCalledTimes(2)
  await expect(publishRoomSignal(f.relay, { ...event, kind: KINDS.ROSTER }, () => true)).rejects.toThrow()
})

it('only keeps authentic invitations and decisions for this live device on the local path', async () => {
  const f = await fixture()
  const starting = f.start()
  f.complete()
  const sub = await starting
  const p = f.plan(1)
  const [own, other] = sealRtpChallenges(f.node, p, p.members.map(m => ({ ...m, roles: ['mic', 'camera'] })), f.authoritySk)
  const writer = generationWriters(f)
  const writes = vi.spyOn(f.relay, 'publish')
  await expect(sub.sendKeeperEnvelope({ ...own, content: 'damaged' })).rejects.toThrow()
  await expect(sub.sendKeeperEnvelope({ ...own, tags: [...own.tags, ['p', f.remote.device]] })).rejects.toThrow()
  expect(sub.status().invited).toBeUndefined()
  await sub.sendKeeperEnvelope(own)
  expect(sub.status().invited).toBe(1)
  await expect(sub.sendKeeperEnvelope(own)).rejects.toThrow()
  expect(writes).not.toHaveBeenCalled()
  await sub.sendKeeperEnvelope(other)
  expect(writer.writes).toHaveBeenCalledWith(structuredClone(other))
  expect(writes).not.toHaveBeenCalled()
  await sub.request(p.members[0].tracks)
  expect(writes).toHaveBeenCalledOnce()
  const [approval, delayed] = sealRtpDecisions(f.node, p, f.sign(p), f.authoritySk)
  await sub.sendKeeperEnvelope(approval)
  await sub.publish()
  expect(writer.stopped).not.toHaveBeenCalled()
  await sub.sendKeeperEnvelope(delayed)
  expect(writer.spy).toHaveBeenCalledOnce()
  expect(writer.writes).toHaveBeenCalledTimes(3)
  expect(writer.stopped).toHaveBeenCalledOnce()
  expect(f.opened[0].verify()).toBe(true)
  const renewal = sealRtpDecisions(f.node, p, f.sign(p, 90), f.authoritySk)
  await Promise.all(renewal.map(sub.sendKeeperEnvelope))
  expect(sub.status().renewals).toBe(1)
  expect(writes).toHaveBeenLastCalledWith(structuredClone(renewal[1]))
  f.phase('disconnected')
  expect(f.opened[0].signal.aborted).toBe(true)
  await expect(sub.sendKeeperEnvelope(f.decide(p))).rejects.toThrow()
  await expect(sub.sendKeeperEnvelope(other)).rejects.toThrow()
  expect(writes).toHaveBeenCalledTimes(2)
})

it.each(['recipient', 'failure', 'epoch', 'timeout', 'excess'])(
  'stops the generation writer without resending on the main room socket (%s)', async reason => {
    const f = await fixture()
    const writer = generationWriters(f)
    const waiting = f.start()
    f.complete()
    const sub = await waiting
    const p = f.plan(1)
    const invite = () => sealRtpChallenges(f.node, p, p.members.map(m => ({ ...m, roles: ['mic'] })), f.authoritySk)[1]
    const other = invite()
    if (reason === 'timeout') vi.useFakeTimers()
    if (reason === 'failure') writer.writes.mockRejectedValueOnce(Error('Refused'))
    if (reason === 'recipient') {
      p.members[1].device = getPublicKey(generateSecretKey())
      await expect(sub.sendKeeperEnvelope(invite())).rejects.toThrow()
      expect(writer.writes).not.toHaveBeenCalled()
    } else if (reason !== 'failure') {
      await sub.sendKeeperEnvelope(other)
      if (reason === 'timeout') await vi.advanceTimersByTimeAsync(20_001)
      if (reason === 'excess') await sub.sendKeeperEnvelope(invite())
      if (reason === 'epoch') await f.rekey()
    }
    const main = vi.spyOn(f.relay, 'publish')
    await expect(sub.sendKeeperEnvelope(other)).rejects.toThrow()
    await expect(sub.sendKeeperEnvelope(other)).rejects.toThrow()
    expect(main).not.toHaveBeenCalled()
    expect(writer.spy).toHaveBeenCalledOnce()
    expect(writer.stopped).toHaveBeenCalledOnce()
  })

it('holds early sealed grants until the keeper and monitored node both confirm the join', async () => {
  const f = await fixture()
  const plan = f.plan(1)
  const sender = new SignedRtpCall(f.remote, f.node).open(plan, f.sign(plan), f.route)
  const grant = sender.publish(f.keys[1]).get(plan.members[0].device)!
  const pending = f.start()
  f.send(grant)
  f.send(grant)
  expect(f.opened).toHaveLength(0)
  f.complete()
  const sub = await pending
  await f.request(sub, plan)
  f.send(f.decide(plan))
  expect(sub.status()).toMatchObject({ accepted: 1, rejected: 0, buffered: 0, serial: 1 })
  const [group] = f.opened
  expect(() => group.transform(f.remote.device, 'mic')).toThrow()
  group.publish(f.keys[0])
  expect(typeof group.transform(f.remote.device, 'mic')).toBe('function')
  f.send(grant)
  f.send(f.decide(plan, 90))
  f.send(f.decide(plan))
  expect(sub.status()).toMatchObject({ accepted: 1, rejected: 1, renewals: 1, stale: 1 })
  expect(() => sub.next()).toThrow()
  f.phase('disconnected')
  expect(group.signal.aborted).toBe(true)
  expect(sub.signal.aborted).toBe(true)
  expect(f.unsubscribe).toHaveBeenCalledOnce()
  f.send(f.decide(f.plan(2)))
  expect(f.opened).toHaveLength(1)
})

it('requires a higher serial and an explicit handover, retaining the serial after reconnect', async () => {
  const f = await fixture()
  const pending = f.start()
  f.complete()
  const sub = await pending
  await expect(f.start()).rejects.toThrow('Already')
  const one = f.plan(1), two = f.plan(2)
  await f.request(sub, one)
  f.send(f.decide(one))
  const unrelated = f.plan(5)
  unrelated.members[0].join = id(1234)
  f.send(f.decide(unrelated))
  expect(f.opened[0].verify()).toBe(true)
  await f.request(sub, two)
  f.send(f.decide(two))
  expect(f.opened[0].signal.aborted).toBe(true)
  expect(f.opened).toHaveLength(1)
  f.send(f.decide(one))
  sub.next()
  expect(f.opened).toHaveLength(2)
  expect(sub.status().serial).toBe(2)
  sub.close()
  expect(f.opened[1].signal.aborted).toBe(true)
  const resumed = f.start()
  f.complete()
  const again = await resumed
  f.send(f.decide(two))
  expect(f.opened).toHaveLength(2)
  await f.request(again, f.plan(3))
  f.send(f.decide(f.plan(3)))
  expect(f.opened).toHaveLength(3)
  f.owner.abort()
  expect(f.opened[2].signal.aborted).toBe(true)
})

it('refuses a swapped socket, another device key, and unapproved operator', async () => {
  const f = await fixture()
  const other = nodeRoomTransport(f.node, localIdentity(f.keys[0]), 'room')
  try { await expect(f.start(f.keys[0], other)).rejects.toThrow('Exclusive') }
  finally { other.close() }
  await expect(f.start(f.keys[1])).rejects.toThrow('Inactive')
  const pending = f.start()
  f.complete()
  const sub = await pending
  await f.request(sub, f.plan(1))
  f.send(f.decide({ ...f.plan(1), operator: getPublicKey(generateSecretKey()) }))
  expect(sub.signal.aborted).toBe(true)
  expect(f.opened).toHaveLength(0)
})

it.each(['timeout', 'refused', 'capped', 'disconnected'] as const)('withdraws on a %s before admission', async phase => {
  const f = await fixture()
  const pending = f.start()
  f.send(f.decide(f.plan(1)))
  f.phase(phase)
  await expect(pending).rejects.toThrow('subscription ended')
  expect(f.opened).toHaveLength(0)
  expect(f.unsubscribe).toHaveBeenCalledOnce()
})

it('limits startup even if the pinned socket never responds', async () => {
  const f = await fixture()
  vi.useFakeTimers()
  const pending = f.start()
  const rejected = expect(pending).rejects.toThrow('subscription ended')
  await vi.advanceTimersByTimeAsync(10_001)
  await rejected
  expect(f.unsubscribe).toHaveBeenCalledOnce()
})

it('keeps automated room entries outside the trial', async () => {
  const f = await fixture(true)
  await expect(f.start()).rejects.toThrow('Exclusive')
})

it('remembers a pending replacement across loss of the old subscription', async () => {
  const f = await fixture()
  const first = f.start()
  f.complete()
  const active = await first
  await f.request(active, f.plan(1))
  f.send(f.decide(f.plan(1)))
  await f.request(active, f.plan(3))
  f.send(f.decide(f.plan(3)))
  f.phase('disconnected')
  const second = f.start()
  f.complete()
  const sub = await second
  f.send(f.decide(f.plan(2)))
  expect(sub.status().serial).toBe(3)
  expect(f.opened).toHaveLength(1)
  expect(f.opened[0].signal.aborted).toBe(true)
  await f.request(sub, f.plan(4))
  f.send(f.decide(f.plan(4)))
  expect(f.opened).toHaveLength(2)
})

it.each(['invite', 'request', 'decision'])('drops a pending %s when the room changes epoch', async stage => {
  const f = await fixture()
  const pending = f.start()
  f.complete()
  const sub = await pending
  const one = f.plan(1)
  await f.request(sub, one)
  f.send(f.decide(one))
  const old = f.plan(2)
  if (stage === 'invite') f.invite(old)
  else await f.request(sub, old)
  if (stage === 'decision') f.send(f.decide(old))
  await f.rekey()
  expect(f.opened[0].signal.aborted).toBe(true)
  expect(sub.signal.aborted).toBe(false)
  expect(sub.status()).toMatchObject({ invited: undefined, buffered: 0, serial: 2 })
  sub.next()
  f.send(f.decide(old))
  await expect(f.request(sub, f.plan(2))).rejects.toThrow()
  const fresh = f.plan(3)
  expect(fresh.epoch).toBe(old.epoch + 1)
  await f.request(sub, fresh)
  f.send(f.decide(fresh))
  expect(f.opened).toHaveLength(2)
  expect(f.opened[1].verify()).toBe(true)
  expect(sub.status().serial).toBe(3)
})

it('discards old sealed grants and a late publish response without closing replacement media', async () => {
  const f = await fixture()
  const pending = f.start()
  f.complete()
  const sub = await pending
  const old = f.plan(1)
  const sender = new SignedRtpCall(f.remote, f.node).open(old, f.sign(old), f.route)
  f.send(sender.publish(f.keys[1]).get(old.members[0].device)!)
  expect(sub.status().buffered).toBe(1)
  let finish!: () => void
  const publish = f.relay.publish
  f.relay.publish = () => new Promise<void>(resolve => { finish = resolve })
  const previous = f.request(sub, old)
  f.relay.publish = publish
  await f.rekey()
  expect(sub.status()).toMatchObject({ serial: 1, buffered: 0 })
  const fresh = f.plan(2)
  await f.request(sub, fresh)
  f.send(f.decide(fresh))
  finish()
  await expect(previous).rejects.toThrow('interrupted')
  expect(sub.status()).toMatchObject({ accepted: 0, rejected: 0, serial: 2 })
  expect(f.opened).toHaveLength(1)
  expect(f.opened[0].verify()).toBe(true)
})

it.each(['nonce', 'extra track', 'changed id', 'missing role'])('refuses a signed approval with a different %s', async change => {
  const f = await fixture()
  const pending = f.start()
  f.complete()
  const sub = await pending
  const plan = f.plan(1)
  await f.request(sub, plan)
  await expect(f.request(sub, plan)).rejects.toThrow()
  if (change === 'nonce') plan.nonce = id(500)
  if (change === 'extra track') plan.members[0].tracks.screen = id(500)
  if (change === 'changed id') plan.members[0].tracks.camera = id(500)
  if (change === 'missing role') delete plan.members[0].tracks.camera
  f.send(f.decide(plan))
  expect(sub.signal.aborted).toBe(true)
  expect(f.opened).toHaveLength(0)
})

it('consumes unsolicited decisions without opening or resurrecting a sender', async () => {
  const f = await fixture()
  const pending = f.start()
  f.complete()
  const sub = await pending
  f.send(f.decide(f.plan(1)))
  await expect(f.request(sub, f.plan(1))).rejects.toThrow()
  expect(f.opened).toHaveLength(0)
  await f.request(sub, f.plan(2))
  f.send(f.decide(f.plan(2)))
  f.send(f.decide(f.plan(3)))
  expect(f.opened).toHaveLength(1)
  expect(f.opened[0].signal.aborted).toBe(true)
  sub.next()
  expect(f.opened).toHaveLength(1)
})

it('requires a private invitation before asking for any role and refuses an unapproved share', async () => {
  const f = await fixture()
  const first = f.start()
  f.complete()
  const sub = await first
  await expect(sub.request({ mic: id(7) })).rejects.toThrow()
  f.invite(f.plan(1))
  await expect(sub.request({ screen: id(7) })).rejects.toThrow()
  expect(f.opened).toHaveLength(0)
})

it('takes one sealed request per device through the admitted room listener', async () => {
  const f = await fixture()
  const pending = f.collect()
  f.complete()
  const window = await pending
  const before = window.take()
  const [a, b] = [f.proposal(0), f.proposal(1)]
  f.send(a)
  f.send(a)
  f.send(b)
  expect((await before).map(v => v.id)).toEqual([a.id, b.id])
  await expect(window.take()).rejects.toThrow()
  expect(f.unsubscribe).toHaveBeenCalledOnce()
})

it.each(['route', 'roster', 'subscription'])('drops pending keeper events on a %s change', async reason => {
  const f = await fixture()
  const pending = f.collect()
  f.complete()
  const window = await pending
  f.send(f.proposal(1))
  const rejected = expect(window.take()).rejects.toThrow()
  if (reason === 'route') f.owner.abort()
  if (reason === 'roster') await f.remote.setCall(null)
  if (reason === 'subscription') f.phase('disconnected')
  await rejected
  expect(f.unsubscribe).toHaveBeenCalledOnce()
})

it('validates each live grant once and still handles permit renewals and duplicate grants', async () => {
  const f = await fixture()
  const plan = f.plan(1)
  const sender = new SignedRtpCall(f.remote, f.node).open(plan, f.sign(plan), f.route)
  const grant = sender.publish(f.keys[1]).get(plan.members[0].device)!
  const pending = f.start()
  f.complete()
  const sub = await pending
  await f.request(sub, plan)
  f.send(f.decide(plan))
  const checkDecision = vi.spyOn(decisions, 'readRtpDecision')
  const checkInvitation = vi.spyOn(invitations, 'readRtpChallenge')
  try {
    f.send(grant)
    expect(sub.status()).toMatchObject({ accepted: 1, rejected: 0 })
    expect(checkDecision).not.toHaveBeenCalled()
    expect(checkInvitation).not.toHaveBeenCalled()
    f.send(f.decide(plan, 90))
    expect(checkDecision).toHaveBeenCalledOnce()
    f.send(grant)
    expect(sub.status()).toMatchObject({ accepted: 1, rejected: 1, renewals: 1 })
  } finally {
    checkDecision.mockRestore()
    checkInvitation.mockRestore()
    sender.close()
  }
})

// The room and the removal event are genuine. Complete each monitored
// subscription on the simulator using the same addressed delivery as a node.
async function threeJoins() {
  const f = await fixture(false, 3)
  generationWriters(f)
  const [keeper, peer, guest] = f.rooms
  const initial = f.plan(1)
  initial.members[0].tracks.screen = id(80)
  initial.members[0].tracks['screen-audio'] = id(81)
  const permit = f.sign(initial)
  const opened = [f.opened, [] as typeof f.opened]
  const subs = await Promise.all([keeper, peer].map((room, i) => {
    const socket = f.relays[i]
    socket.subscribeMonitored = (filters, deliver, monitor) => {
      const unsubscribe = f.sim.subscribe(filters, deliver)
      queueMicrotask(() => monitor.onRelay!({ url: f.node.relay, phase: 'complete', eventsSeen: 0 }))
      return { unsubscribe, retry: vi.fn() }
    }
    return watchNodeRtp(room, f.node, socket, f.keys[i], { ...f.route, onOpen: group => { opened[i].push(group) } })
  }))
  for (const event of sealRtpChallenges(f.node, initial, initial.members.map(m => ({
    ...m, roles: ['mic', 'camera', 'screen', 'screen-audio'],
  })), f.authoritySk)) f.sim.publish(event)
  await Promise.all(subs.map((s, i) => s.request(initial.members[i].tracks)))
  for (const event of sealRtpDecisions(f.node, initial, permit, f.authoritySk)) f.sim.publish(event)
  for (const groups of opened) expect(groups[0].verify()).toBe(true)
  async function remove() {
    await keeper.rekey({ authoritySk: f.authoritySk, removed: [guest.participant], by: keeper.participant })
    await vi.waitFor(() => {
      expect(peer.removed.has(guest.participant)).toBe(true)
      for (const groups of opened) expect(groups[0].signal.aborted).toBe(true)
    })
  }
  return { ...f, keeper, peer, guest, initial, permit, opened, subs, remove }
}

it('recovers only consenting sources on unchanged joins without extending the guest deadline', async () => {
  const f = await threeJoins()
  const [keeper, peer] = f.subs
  expect(() => keeper.afterRemoval(() => ['mic'])).toThrow()
  await f.remove()
  // Keeper stopped sharing and peer muted before the restart.
  const approve = keeper.afterRemoval(() => ['mic'])
  peer.afterRemoval(() => ['camera'])
  const events = f.sim.published.length
  const result = await approve(f.authoritySk, () => true)
  expect(Object.keys(result).sort()).toEqual(['digest', 'lease', 'sources'])
  expect(result.lease.expires).toBe(f.permit.expires)
  expect(result.sources.map(row => row.map(v => [!!v.audio, !!v.video]))).toEqual([[[true, false]], [[false, true]]])
  for (const member of f.initial.members) {
    for (const value of [member.join, member.device, member.participant, ...Object.values(member.tracks)])
      expect(JSON.stringify(result)).not.toContain(value)
  }
  for (const groups of f.opened) {
    expect(groups).toHaveLength(2)
    expect(groups[1].verify()).toBe(true)
    expect(groups[1].digest).toBe(result.digest)
    expect(groups[1].digest).not.toBe(groups[0].digest)
  }
  const sent = f.sim.published.slice(events).filter(e => e.kind === KINDS.SIGNAL_WRAP)
  // Two replies still go to the keeper through the authenticated relay.
  // Its own sealed challenge and decision stay inside the local reader.
  expect(sent).toHaveLength(4)
  expect(sent.filter(e => e.tags.some(t => t[1] === f.node.authority))).toHaveLength(2)
  expect(sent.some(e => e.tags.some(t => t[1] === f.keeper.device))).toBe(false)
  expect(sent.filter(e => e.tags.some(t => t[1] === f.peer.device))).toHaveLength(2)
  expect(sent.some(e => e.tags.some(t => t[1] === f.guest.device))).toBe(false)
  await expect(approve(f.authoritySk, () => true)).rejects.toThrow()
})

it.each(['delivered', 'refused', 'withdrawn', 'closed'])(
  'starts one replacement batch per approved device and requires its receipt (%s)', async result => {
    const f = await threeJoins()
    const [keeper, peer] = f.subs
    await f.remove()
    let consenting = true, writes = 0
    let finish!: () => void
    const held = new Promise<void>(resolve => { finish = resolve })
    const send = f.relays[1].publish
    f.relays[1].publish = async event => {
      await send(event)
      if (event.kind !== KINDS.SIGNAL_WRAP || !event.tags.some(t => t[0] === 'p' && t[1] === f.keeper.device)) return
      writes++
      await held
      if (result === 'refused') throw Error('Refused')
    }
    const options = { publishOnApproval: true }
    const approve = keeper.afterRemoval(() => ['mic'], options)
    peer.afterRemoval(() => consenting ? ['mic'] : [], options)
    expect(f.subs.some(sub => sub.status().automatic)).toBe(false)
    const routes = await approve(f.authoritySk, () => true)
    await vi.waitFor(() => expect(writes).toBe(1))
    await keeper.publish()
    expect(keeper.grantedDigest()).toBe(routes.digest)
    expect(peer.status()).toMatchObject({ automatic: true, accepted: 1, rejected: 0 })
    expect(peer.grantedDigest()).toBeUndefined()
    const receipt = peer.publish()
    if (result === 'withdrawn') consenting = false
    if (result === 'closed') peer.close()
    finish()
    if (result === 'delivered') {
      await receipt
      expect(peer.grantedDigest()).toBe(routes.digest)
      await peer.publish()
      expect(f.subs.every(sub => sub.status().automatic)).toBe(true)
      peer.close()
    } else await expect(receipt).rejects.toThrow()
    expect(f.opened[1][1].signal.aborted).toBe(true)
    expect(peer.grantedDigest()).toBeUndefined()
    expect(writes).toBe(1)
  })

it('does not turn a scheduled rekey into automatic publication permission', async () => {
  const f = await threeJoins()
  await f.rekey()
  expect(() => f.subs[0].afterRemoval(() => ['mic'])).toThrow()
})

it.each(['wrong key', 'no policy', 'role denied', 'consent revoked', 'epoch changed', 'other join'])(
  'withholds the replacement when a precondition fails (%s)', async reason => {
    const f = await threeJoins()
    await f.remove()
    let sharing = true
    const approve = f.subs[0].afterRemoval(() => sharing ? ['mic', 'screen', 'screen-audio'] : ['mic'])
    expect(() => f.subs[1].afterRemoval(() => ['screen'])).toThrow()
    f.subs[1].afterRemoval(() => ['camera'])
    if (reason === 'epoch changed') await f.rekey()
    if (reason === 'other join') {
      await f.peer.setCall(null)
      await f.peer.setCall({ id: f.initial.call, since: Math.floor(Date.now() / 1000) })
      await vi.waitFor(() => expect(f.keeper.participants().find(m =>
        m.participant === f.peer.participant)?.callJoins?.[f.peer.device]).toBe(f.peer.callJoin))
    }
    if (reason === 'consent revoked') sharing = false
    await expect(approve(reason === 'wrong key' ? generateSecretKey() : f.authoritySk,
      reason === 'no policy' ? undefined! : (_d, _p, role) => reason !== 'role denied' || role !== 'screen')).rejects.toThrow()
    for (const groups of f.opened) expect(groups).toHaveLength(1)
  })

it.each(['policy', 'consent'])('checks %s again after both continuing devices have replied', async reason => {
  const f = await threeJoins()
  await f.remove()
  let allowed = true
  const approve = f.subs[0].afterRemoval(() => reason === 'consent' && !allowed ? ['mic'] : ['mic', 'screen'])
  f.subs[1].afterRemoval(() => ['camera'])
  const start = f.sim.published.length
  const off = f.sim.subscribe([{ kinds: [KINDS.SIGNAL_WRAP], '#p': [f.node.authority] }], () => { allowed = false })
  await expect(approve(f.authoritySk, () => reason !== 'policy' || allowed)).rejects.toThrow(/withdrawn/)
  off()
  expect(f.sim.published.slice(start).filter(e => e.kind === KINDS.SIGNAL_WRAP)).toHaveLength(3)
  for (const groups of f.opened) expect(groups).toHaveLength(1)
})

it.each(['reused publication', 'new presenter', 'extended deadline', 'changed nonce'])(
  'rejects a signed replacement with a %s', async reason => {
    const f = await threeJoins()
    await f.remove()
    const [a, b] = f.initial.members
    const round = { ...f.initial, serial: 2, epoch: 1, nonce: id(77) }
    const roster = [a, b].map(m => ({ ...m, roles: ['mic'] as const }))
    const [challenge] = sealRtpChallenges(f.node, round, roster, f.authoritySk)
    // A valid challenge may arrive while this receiver is draining playout.
    f.sim.publish(challenge)
    expect(f.subs[0].status().invited).toBe(2)
    f.subs[0].afterRemoval(() => ['mic'])
    const request = f.sim.published.at(-1)!
    const other = requestRtpSlots(f.node, round, { ...b, tracks: { mic: id(95) } }, f.keys[1])
    const verified = invitations.collectRtpRequests(f.node, round, roster, [request, other], f.authoritySk)
    const changed = { ...verified, members: structuredClone(verified.members) }
    if (reason === 'reused publication') changed.members[1].tracks.mic = f.initial.members[2].tracks.mic
    if (reason === 'new presenter') changed.members[1].tracks.screen = id(99)
    if (reason === 'changed nonce') changed.nonce = id(78)
    f.sim.publish(f.decide(changed, reason === 'extended deadline' ? 120 : 60))
    expect(f.opened[0]).toHaveLength(1)
    expect(f.subs[0].signal.aborted).toBe(true)
  })

it('cancels the keeper round if a newer signed decision arrives during collection', async () => {
  const f = await threeJoins()
  await f.remove()
  const approve = f.subs[0].afterRemoval(() => ['mic'])
  f.subs[1].afterRemoval(() => ['camera'])
  const newer = f.plan(3)
  newer.members = newer.members.slice(0, 2)
  const superseded = f.decide(newer)
  const start = f.sim.published.length
  const off = f.sim.subscribe([{ kinds: [KINDS.SIGNAL_WRAP], '#p': [f.node.authority] }], () => {
    off()
    f.sim.publish(superseded)
  })
  await expect(approve(f.authoritySk, () => true)).rejects.toThrow()
  expect(f.subs[0].status().serial).toBe(3)
  expect(f.sim.published.slice(start).some(event =>
    decisions.readRtpDecision(f.node, event, f.keys[1])?.plan.serial === 2)).toBe(false)
  for (const groups of f.opened) expect(groups).toHaveLength(1)
})


// Real room joins and room keys, with only the physical sockets replaced.
async function meetingFixture(lifetime?: number) {
  const f = await fixture(false, 3, lifetime)
  const writer = generationWriters(f)
  const subs = await Promise.all(f.rooms.map((room, i) => {
    const relay = f.relays[i]
    relay.subscribeMonitored = (filters, deliver, monitor) => {
      const unsubscribe = f.sim.subscribe(filters, deliver)
      queueMicrotask(() => monitor.onRelay!({ url: f.node.relay, phase: 'complete', eventsSeen: 0 }))
      return { unsubscribe, retry: vi.fn() }
    }
    return watchNodeRtp(room, f.node, relay, f.keys[i], { ...f.route, onOpen: () => {} })
  }))
  const plan = f.plan(1)
  const permitted: RtpPermission[] = plan.members.map(({ device, participant, sid, join }) =>
    ({ device, participant, sid, join, roles: ['mic', 'camera'] }))
  const [keeper] = subs
  const policy = vi.fn(() => true)
  const invite = () => inviteRtpMeeting(f.rooms[0], f.node, f.relay, keeper, f.authoritySk, permitted, policy)
  const requestAll = () => Promise.all(subs.map((s, i) => s.request(plan.members[i].tracks)))
  const publishAll = () => Promise.all(subs.map(s => s.publish()))
  async function approve() {
    const finish = await invite()
    await requestAll()
    return finish(f.authoritySk)
  }
  return { ...f, subs, keeper, writer, permitted, policy, invite, requestAll, publishAll, approve }
}

it('lets the live keeper issue and renew a meeting without returning any private decision', async () => {
  const f = await meetingFixture(245)
  const confirm = await f.invite()
  await expect(f.invite()).rejects.toThrow()
  await f.requestAll()
  const routes = await confirm(f.authoritySk)
  await expect(confirm(f.authoritySk)).rejects.toThrow()
  expect(Object.keys(routes).sort()).toEqual(['digest', 'lease', 'sources'])
  for (const m of f.permitted) for (const id of [m.device, m.participant, m.join])
    expect(JSON.stringify(routes)).not.toContain(id)
  expect(routes.sources).toHaveLength(3)
  expect(routes.lease.expires).toBeLessThan(f.node.endsAt!)
  await expect(f.keeper.renewMeeting(f.authoritySk, f.policy)).rejects.toThrow()
  await f.publishAll()
  for (const sub of f.subs) expect(sub.grantedDigest()).toBe(routes.digest)
  const lease = await f.keeper.renewMeeting(f.authoritySk, f.policy)
  expect(lease).toEqual({ ...routes.lease, expires: f.node.endsAt })
  for (const sub of f.subs) {
    expect(sub.status().renewals).toBe(1)
    expect(sub.grantedDigest()).toBe(routes.digest)
  }
  await expect(f.keeper.renewMeeting(f.authoritySk, f.policy)).rejects.toThrow()
  expect(f.keeper.signal.aborted).toBe(false)
})

it.each(['missing', 'stale join', 'different signer', 'role withdrawn', 'epoch changed'])(
  'withholds the first operator layout on %s', async fault => {
    const f = await meetingFixture()
    if (fault === 'missing' || fault === 'stale join') {
      if (fault === 'missing') f.permitted.pop()
      else f.permitted[1].join = id(988)
      await expect(f.invite()).rejects.toThrow()
      expect(f.writer.writes).not.toHaveBeenCalled()
    } else {
      const confirm = await f.invite()
      await f.requestAll()
      if (fault === 'role withdrawn') f.policy.mockReturnValue(false)
      if (fault === 'epoch changed') await f.rekey()
      await expect(confirm(fault === 'different signer' ? generateSecretKey() : f.authoritySk)).rejects.toThrow()
      expect(f.writer.writes).toHaveBeenCalledTimes(2)
    }
    expect(f.keeper.signal.aborted).toBe(true)
    for (const sub of f.subs) expect(sub.grantedDigest()).toBeUndefined()
  })

it('rechecks permission at the keeper writer before a queued envelope can leave', async () => {
  const f = await meetingFixture()
  const confirm = await f.invite()
  const dispatch = f.writer.spy.mock.calls[0][3]!.allowed!
  expect(dispatch()).toBe(true)
  f.policy.mockReturnValue(false)
  expect(dispatch()).toBe(false)
  await expect(confirm(f.authoritySk)).rejects.toThrow()
  expect(f.keeper.signal.aborted).toBe(true)
})

it('times out an unfinished keeper invitation and cannot reuse it', async () => {
  const f = await meetingFixture()
  vi.useFakeTimers()
  const confirm = await f.invite()
  vi.advanceTimersByTime(20_001)
  expect(f.keeper.signal.aborted).toBe(true)
  await expect(confirm(f.authoritySk)).rejects.toThrow()
})

it('rechecks live permissions and retires a refused keeper renewal', async () => {
  const f = await meetingFixture()
  await f.approve()
  await f.publishAll()
  f.policy.mockReturnValue(false)
  await expect(f.keeper.renewMeeting(f.authoritySk, f.policy)).rejects.toThrow()
  expect(f.keeper.signal.aborted).toBe(true)
  expect(f.subs.every(s => s.status().renewals === 0)).toBe(true)
})

it('cannot extend a live call while a relay receipt is outstanding', async () => {
  const f = await meetingFixture()
  await f.approve()
  await f.publishAll()
  const barrier = Promise.withResolvers<void>()
  const original = f.relay.publish.bind(f.relay)
  f.relay.publish = async (event, ...args) => {
    if (event.kind === KINDS.SIGNAL_WRAP) await barrier.promise
    return original(event, ...args)
  }
  const renewal = f.keeper.renewMeeting(f.authoritySk, f.policy)
  await expect(f.keeper.renewMeeting(f.authoritySk, f.policy)).rejects.toThrow()
  expect(f.keeper.status().renewals).toBe(0)
  barrier.reject(Error('Room refused the write'))
  await expect(renewal).rejects.toThrow()
  expect(f.keeper.signal.aborted).toBe(true)
  expect(f.subs.every(s => s.status().renewals === 0)).toBe(true)
})
