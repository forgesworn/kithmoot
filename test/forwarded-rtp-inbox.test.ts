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

async function fixture(agent = false, count = 2) {
  const secret = generateSecretKey(), authoritySk = generateSecretKey(), sim = new SimRelay()
  const now = Math.floor(Date.now() / 1000)
  const node = readNodeRoom(signNodeRoom({ authoritySk, room: deriveRoom(secret).roomId,
    serviceKey: getPublicKey(generateSecretKey()), origin: 'https://trial.example', now }), now)!
  const keys = Array.from({ length: count }, () => generateSecretKey())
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

it('only keeps authentic invitations and decisions for this live device on the local path', async () => {
  const f = await fixture()
  const starting = f.start()
  f.complete()
  const sub = await starting
  const p = f.plan(1)
  const [own, other] = sealRtpChallenges(f.node, p, p.members.map(m => ({ ...m, roles: ['mic', 'camera'] })), f.authoritySk)
  const writes = vi.spyOn(f.relay, 'publish')
  await expect(sub.sendKeeperEnvelope({ ...own, content: 'damaged' })).rejects.toThrow()
  await expect(sub.sendKeeperEnvelope({ ...own, tags: [...own.tags, ['p', f.remote.device]] })).rejects.toThrow()
  expect(sub.status().invited).toBeUndefined()
  await sub.sendKeeperEnvelope(own)
  expect(sub.status().invited).toBe(1)
  await expect(sub.sendKeeperEnvelope(own)).rejects.toThrow()
  expect(writes).not.toHaveBeenCalled()
  await sub.sendKeeperEnvelope(other)
  expect(writes).toHaveBeenCalledWith(other)
  await sub.request(p.members[0].tracks)
  expect(writes).toHaveBeenCalledTimes(2)
  await sub.sendKeeperEnvelope(f.decide(p))
  expect(f.opened[0].verify()).toBe(true)
  f.phase('disconnected')
  expect(f.opened[0].signal.aborted).toBe(true)
  await expect(sub.sendKeeperEnvelope(f.decide(p))).rejects.toThrow()
  await expect(sub.sendKeeperEnvelope(other)).rejects.toThrow()
  expect(writes).toHaveBeenCalledTimes(2)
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
