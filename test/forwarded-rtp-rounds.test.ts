import { readFileSync } from 'node:fs'
import { afterEach, expect, it, vi } from 'vitest'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { readNodeRoom, signNodeRoom } from '@forgesworn/fold-kit/node-room'
import { initSync } from '../app/src/vendor/fleetwing/forgesworn_sframe.js'
import { takePartInRtpCall, type RtpAudience } from '../app/src/forwarded-rtp-member.js'
import { rtpRoomTransport } from '../app/src/forwarded-rtp-node.js'
import { keepRtpCall, type RtpKeeperState } from '../app/src/forwarded-rtp-rounds.js'
import { localIdentity } from '../src/identity.js'
import { KithmootNodeError } from '../src/kithmoot-node.js'
import { KINDS } from '../src/kinds.js'
import { deriveRoom } from '../src/room.js'
import { RoomSession } from '../src/session.js'
import type { TrackRole } from '../src/types.js'
import { SimRelay, SimTransport } from './sim-relay.js'

initSync({ module: readFileSync('app/src/vendor/fleetwing/forgesworn_sframe_bg.wasm') })
const release: (() => unknown)[] = []
afterEach(async () => { for (const stop of release.splice(0).reverse()) await stop() })
const hex = (n: number) => n.toString(16).padStart(32, '0')
const seconds = () => Math.floor(Date.now() / 1000)

/** A room whose first device keeps the call, and a node that only remembers
 * what it was told. */
async function room(size: number, joined = size) {
  const secret = generateSecretKey(), authority = generateSecretKey(), operator = getPublicKey(generateSecretKey()), sim = new SimRelay()
  const node = readNodeRoom(signNodeRoom({ authoritySk: authority, room: deriveRoom(secret).roomId, serviceKey: getPublicKey(generateSecretKey()),
    origin: 'https://trial.example', now: seconds(), endsAt: seconds() + 3600 }), seconds())!
  const call = { id: hex(101), since: seconds() }, stopped = new AbortController()
  const connect = (key: Uint8Array) => {
    const carrier = new SimTransport(sim), relay = rtpRoomTransport(node, localIdentity(key))
    relay.publish = vi.fn(carrier.publish.bind(carrier))
    relay.subscribe = carrier.subscribe.bind(carrier)
    release.push(() => relay.close())
    return relay
  }
  const people = Array.from({ length: size }, () => {
    const key = generateSecretKey(), relay = connect(key)
    const session = new RoomSession({ transport: relay, node, secret, deviceSk: key, authority: node.authority, identity: localIdentity(generateSecretKey()),
      announceJitterMs: 0, epochSettleMs: 0, fleetwing: () => { throw Error('Unexpected mesh') } })
    const audiences: RtpAudience[] = [], wants: TrackRole[] = ['mic', 'camera']
    let member: ReturnType<typeof takePartInRtpCall> | undefined
    return { key, relay, session, audiences, wants, get member() { return member! },
      async join({ silent = false } = {}) {
        await session.setCall(call)
        if (!silent) member = takePartInRtpCall(session, node, relay, key, { operator, signal: stopped.signal, wants: () => wants, onAudience: a => { audiences.push(a) } })
      },
      async leave() { member?.close(); await session.setCall(null) } }
  })
  release.push(async () => { stopped.abort(); await Promise.all(people.map(p => p.session.leave())); sim.close() })
  for (const p of people) await p.session.join([], {})
  for (const p of people.slice(0, joined)) await p.join()
  const access = new Map(people.map(p => [p.session.device, seconds() + 3600])), states: RtpKeeperState[] = []
  const at = { open: vi.fn(async (_routes: { digest: string; lease: { expires: number } }, _devices: readonly string[]) => {}),
    renew: vi.fn(async (_digest: string, _expires: number) => {}), withdraw: vi.fn(async (_digest: string) => {}) }
  const refused = new Set<string>()
  const [own] = people
  const keep = () => {
    const keeper = keepRtpCall(own.session, node, own.relay, own.key, { call: call.id, operator, authority, node: at as never, signal: stopped.signal,
      permits: (device, _person, role) => !refused.has(device + role), access: device => access.get(device), onState: s => { states.push(s) },
      local: { device: own.session.device, deliver: e => own.member.deliver(e) }, connect: () => connect(own.key) })
    return keeper
  }
  /** Everyone given here is in one audience with keys from all the others. */
  const together = (who: typeof people, ms = 6000) => vi.waitFor(() => {
    const digests = who.map(p => p.member.audience()?.digest)
    expect(digests[0]).toBeTruthy()
    expect(new Set(digests).size).toBe(1)
    for (const p of who) expect(p.member.audience()!.heard().sort()).toEqual(who.map(q => q.session.device).sort())
    return digests[0]!
  }, { timeout: ms, interval: 10 })
  return { people, node, call, authority, at, access, states, refused, keep, together, sim, connect, operator }
}
const refusal = (code?: string) => new KithmootNodeError(code ? 409 : 0, code ? 'refused' : 'unavailable', code)

it('brings people into the call as they come, go and come back', async () => {
  const r = await room(4, 2), [a, b, c] = r.people
  const keeper = r.keep()
  const first = await r.together([a, b])
  expect(keeper.digest()).toBe(first)
  expect(r.at.open).toHaveBeenCalledOnce()
  // The node has the routes before anybody is told, and in the plan's order.
  expect(r.at.open.mock.calls[0][1]).toEqual([a, b].map(p => p.session.device).sort())
  await c.join()
  const running = a.member.audience()!
  await vi.waitFor(() => expect(a.session.participants().filter(p => p.call)).toHaveLength(3))
  expect(running.verify()).toBe(true)
  const second = await r.together([a, b, c])
  expect(second).not.toBe(first)
  expect(running.signal.aborted).toBe(true)
  await c.leave()
  const third = await r.together([a, b])
  await c.join()
  const fourth = await r.together([a, b, c])
  expect(new Set([first, second, third, fourth]).size).toBe(4)
  const { serial } = a.member.status()
  expect(serial).toBeGreaterThanOrEqual(seconds() - 30)
  // Nobody is left to talk to.
  await c.leave(); await b.leave()
  await vi.waitFor(() => expect(r.at.withdraw).toHaveBeenCalled(), 3000)
  expect(keeper.digest()).toBeUndefined()
  expect(r.states.at(-1)).toMatchObject({ phase: 'waiting', members: [] })
}, 20000)

it('leaves the running call alone while somebody new does not answer', async () => {
  const r = await room(3, 2), [a, b, c] = r.people
  r.keep()
  const first = await r.together([a, b]), running = a.member.audience()!
  await c.join({ silent: true })
  await vi.waitFor(() => expect(r.states.at(-1)!.outside.get(c.session.device)).toBe('no-answer'), { timeout: 8000 })
  expect(r.at.open).toHaveBeenCalledOnce()
  expect(running.verify()).toBe(true)
  expect(await r.together([a, b])).toBe(first)
}, 15000)

it('carries on without a present member who has stopped answering, after asking twice', async () => {
  const r = await room(4, 3), [a, b, c, d] = r.people
  r.keep()
  const first = await r.together([a, b, c])
  // Its page has gone but the room has not noticed yet.
  c.member.close()
  await d.join()
  expect(a.member.audience()!.digest).toBe(first)
  await r.together([a, b, d], 15000)
  expect(r.at.open).toHaveBeenCalledTimes(2)
}, 20000)

it('invites nobody whose access is missing or ending, and approves nothing beyond it', async () => {
  const r = await room(4, 4), [a, b, c, d] = r.people
  r.access.delete(c.session.device)
  r.access.set(d.session.device, seconds() + 30)
  r.access.set(b.session.device, seconds() + 100)
  const keeper = r.keep()
  await r.together([a, b])
  expect(r.at.open.mock.calls[0][0].lease.expires).toBeLessThanOrEqual(seconds() + 100)
  expect(Object.fromEntries(r.states.at(-1)!.outside)).toEqual({ [c.session.device]: 'no-access', [d.session.device]: 'no-access' })
  // A member's access is about to end. The others go on without them.
  r.access.set(c.session.device, seconds() + 3600)
  r.access.set(b.session.device, seconds() + 20)
  keeper.refresh()
  await r.together([a, c])
}, 15000)

it('takes a refusal before the change as no change, and an uncertain one as the end of both', async () => {
  const r = await room(4, 2), [a, b, c, d] = r.people
  r.keep()
  const first = await r.together([a, b])
  r.at.open.mockRejectedValueOnce(refusal('call-access-changed'))
  await c.join()
  await vi.waitFor(() => expect(r.states.at(-1)!.outside.get(c.session.device)).toBe('no-answer'), { timeout: 6000 })
  expect(a.member.audience()!.digest).toBe(first)
  expect(r.at.open).toHaveBeenCalledTimes(2)
  r.at.open.mockRejectedValueOnce(refusal())
  await d.join()
  const started = performance.now()
  const next = await r.together([a, b, d], 9000)
  expect(next).not.toBe(first)
  expect(r.at.open).toHaveBeenCalledTimes(4)
  expect(performance.now() - started).toBeLessThan(8000)
}, 25000)

it('gives a presenter a place for a screen, and only to two at once', async () => {
  const r = await room(4, 4), [a, b, c, d] = r.people
  r.keep()
  await r.together(r.people)
  const presenting = () => a.member.audience()!.members.filter(m => m.tracks.screen).map(m => m.device).sort()
  expect(presenting()).toEqual([])
  for (const p of [b, c]) { p.wants.push('screen', 'screen-audio'); await p.session.advertise([{ role: 'screen', trackId: hex(p === b ? 7 : 8), muted: true }], {}) }
  await vi.waitFor(() => expect(presenting()).toEqual([b, c].map(p => p.session.device).sort()), { timeout: 9000 })
  await r.together(r.people)
  const { digest } = a.member.audience()!
  d.wants.push('screen')
  await d.session.advertise([{ role: 'screen', trackId: hex(9), muted: true }], {})
  await new Promise(resolve => setTimeout(resolve, 600))
  expect(a.member.audience()!.digest).toBe(digest)
  await b.session.advertise([], {})
  b.wants.length = 2
  await vi.waitFor(() => expect(presenting()).toEqual([c, d].map(p => p.session.device).sort()), { timeout: 9000 })
}, 30000)

it('gives a member whose connection was lost a new place, but not for asking the same thing twice', async () => {
  const r = await room(2), [a, b] = r.people
  r.keep()
  const first = await r.together([a, b])
  await new Promise(resolve => setTimeout(resolve, 300))
  expect(r.at.open).toHaveBeenCalledOnce()
  expect(b.member.again()).toBe(true)
  expect(b.member.again()).toBe(true)
  await vi.waitFor(() => expect(a.member.audience()?.digest).not.toBe(first), { timeout: 6000 })
  await r.together([a, b])
  expect(r.at.open).toHaveBeenCalledTimes(2)
}, 15000)

it('renews an approval, tries again if the node does not answer, and starts afresh if the node has lost the call', async () => {
  const r = await room(2), [a, b] = r.people
  r.access.set(b.session.device, seconds() + 100)
  const keeper = r.keep()
  const first = await r.together([a, b]), group = b.member.audience()!, renewed = vi.spyOn(group, 'renew')
  await new Promise(resolve => setTimeout(resolve, 200))
  expect(r.at.renew).not.toHaveBeenCalled()
  r.access.set(b.session.device, seconds() + 3600)
  r.at.renew.mockRejectedValueOnce(refusal())
  keeper.refresh()
  await vi.waitFor(() => expect(r.states.at(-1)!.trouble).toBe('unavailable'))
  expect(renewed).not.toHaveBeenCalled()
  await vi.waitFor(() => expect(renewed).toHaveReturnedWith(true), { timeout: 8000 })
  expect(r.at.renew.mock.calls[1][0]).toBe(first)
  expect(r.at.renew.mock.calls[1][1]).toBeGreaterThan(seconds() + 250)
  expect(r.states.at(-1)!.trouble).toBeUndefined()
  expect(a.member.audience()!.digest).toBe(first)
  await a.session.rekey({ authoritySk: r.authority, scheduled: true })
  const second = await r.together([a, b])
  expect(second).not.toBe(first)
}, 20000)

it('brings everybody back when the node has lost the call', async () => {
  const r = await room(2), [a, b] = r.people
  r.access.set(b.session.device, seconds() + 100)
  const keeper = r.keep(), first = await r.together([a, b])
  await new Promise(resolve => setTimeout(resolve, 200))
  r.access.set(b.session.device, seconds() + 3600)
  r.at.renew.mockRejectedValueOnce(refusal('call-not-open'))
  keeper.refresh()
  await vi.waitFor(() => expect(a.member.audience()?.digest).not.toBe(first), { timeout: 3000 })
  await r.together([a, b])
  expect(r.at.open).toHaveBeenCalledTimes(2)
}, 10000)

it('withdraws a source that is no longer permitted, and stops when the room moves on', async () => {
  const r = await room(3), [a, b, c] = r.people
  const keeper = r.keep()
  await r.together(r.people)
  r.refused.add(b.session.device + 'camera')
  keeper.refresh()
  await vi.waitFor(() => {
    const b1 = a.member.audience()?.members.find(m => m.device === b.session.device)
    expect(b1).toBeTruthy()
    expect(Object.keys(b1!.tracks)).toEqual(['mic'])
  }, { timeout: 5000 })
  await r.together(r.people)
  const last = a.member.audience()!, thirds = c.member.audience()!
  // Remove the third person. The room moves to a key they do not have.
  await a.session.rekey({ authoritySk: r.authority, removed: [c.session.participant] })
  await vi.waitFor(() => expect(last.signal.aborted).toBe(true))
  await r.together([a, b])
  expect(a.member.audience()!.members.map(m => m.device)).not.toContain(c.session.device)
  await vi.waitFor(() => expect(thirds.signal.aborted).toBe(true))
  expect(c.member.signal.aborted).toBe(true)
  expect(b.member.signal.aborted).toBe(false)
}, 20000)
