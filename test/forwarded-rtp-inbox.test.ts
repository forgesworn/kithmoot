import { readFileSync } from 'node:fs'
import { afterEach, expect, it, vi } from 'vitest'
import { generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure'
import { readNodeRoom, signNodeRoom } from '@forgesworn/fold-kit/node-room'
import { initSync } from '../app/src/vendor/fleetwing/forgesworn_sframe.js'
import { watchRtpRequests } from '../app/src/forwarded-rtp-keeper.js'
import { sealRtpChallenges, requestRtpSlots } from '../src/realtime/rtp-readiness.js'
import { watchNodeRtp } from '../app/src/forwarded-rtp-inbox.js'
import { SignedRtpCall } from '../app/src/forwarded-rtp-call.js'
import { signRtpPlan, type RtpPlan } from '../src/realtime/rtp-admission.js'
import * as decisions from '../src/realtime/rtp-decision.js'
import * as invitations from '../src/realtime/rtp-readiness.js'
import { sealRtpDecisions } from '../src/realtime/rtp-decision.js'
import { localIdentity } from '../src/identity.js'
import { RoomSession } from '../src/session.js'
import { KINDS } from '../src/kinds.js'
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

async function fixture(agent = false) {
  const secret = generateSecretKey(), authoritySk = generateSecretKey(), sim = new SimRelay()
  const now = Math.floor(Date.now() / 1000)
  const node = readNodeRoom(signNodeRoom({ authoritySk, room: deriveRoom(secret).roomId,
    serviceKey: getPublicKey(generateSecretKey()), origin: 'https://trial.example', now }), now)!
  const keys = [generateSecretKey(), generateSecretKey()]
  const relays = keys.map(key => nodeRoomTransport(node, localIdentity(key), 'room'))
  const rooms = keys.map((deviceSk, i) => {
    // Test the actual session pin and roster. Drive only the transport
    // callbacks here. The packaged trial uses authenticated sockets.
    const carrier = new SimTransport(sim), transport = relays[i]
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
    for (const room of rooms) expect(room.participants().filter(v => v.call)).toHaveLength(2)
  }, { timeout: 3000 })
  const plan = (serial: number): RtpPlan => ({
    operator, epoch: local.epoch, call: call.id, room: node.room, serial, nonce: id(serial),
    members: rooms.map((r, i) => ({ device: r.device, participant: r.participant, join: r.callJoin!, sid: r.sid,
      profile: 'signed-rtp-v1', tracks: { mic: id(serial * 20 + i), camera: id(serial * 20 + i + 2) } })),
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
  return { owner, route, keys, node, remote, opened, start, complete, plan, sign, decide, unsubscribe, rekey, relay,
    request, invite, collect, proposal, send: (event: Event) => push(event), phase: (name: SubscriptionRelayPhase) => phase(name) }
}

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
