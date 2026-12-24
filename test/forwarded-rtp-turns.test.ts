import { afterEach, expect, it, vi } from 'vitest'
import { generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure'
import { readNodeRoom, signNodeRoom } from '@forgesworn/fold-kit/node-room'
import { rtpRoomTransport } from '../app/src/forwarded-rtp-node.js'
import { takeTurnsKeeping } from '../app/src/forwarded-rtp-turns.js'
import { localIdentity } from '../src/identity.js'
import { unwrapRtpKeeping, wrapRtpKeeping } from '../src/signal.js'
import { SimRelay, SimTransport } from './sim-relay.js'

const release: (() => unknown)[] = []
afterEach(() => { vi.useRealTimers(); for (const stop of release.splice(0).reverse()) stop() })
const call = '1'.repeat(32)

function owner() {
  const authority = generateSecretKey(), sim = new SimRelay(), at = Math.floor(Date.now() / 1000)
  const node = readNodeRoom(signNodeRoom({ authoritySk: authority, room: 'a'.repeat(64), serviceKey: getPublicKey(generateSecretKey()),
    origin: 'https://trial.example', now: at, endsAt: at + 3600 }), at)!
  const devices: { keeping: number; most: number } = { keeping: 0, most: 0 }
  function device(patience: number, lose: (event: Event) => boolean = () => false, present?: () => boolean) {
    const key = generateSecretKey(), carrier = new SimTransport(sim, { once: true }), relay = rtpRoomTransport(node, localIdentity(key)), control = new AbortController()
    relay.publish = async event => { if (!lose(event)) await carrier.publish(event) }
    relay.subscribe = carrier.subscribe.bind(carrier)
    const keep = vi.fn((signal: AbortSignal) => {
      devices.most = Math.max(devices.most, ++devices.keeping)
      signal.addEventListener('abort', () => { devices.keeping-- }, { once: true })
    })
    const turns = takeTurnsKeeping(node, relay, { call, authority, device: getPublicKey(key), signal: control.signal, patience: () => patience, keep, ...(present && { present }) })
    release.push(() => { control.abort(); relay.close() })
    return { turns, keep, leave: () => control.abort(), relay, device: getPublicKey(key) }
  }
  return { node, authority, devices, device }
}

it('has one of the owner\'s devices keep the call, and another take over when it leaves', async () => {
  const { device, devices } = owner(), a = device(0), b = device(600)
  await vi.waitFor(() => expect(a.turns.keeping()).toBe(true))
  await new Promise(resolve => setTimeout(resolve, 1200))
  expect(b.keep).not.toHaveBeenCalled()
  expect(b.turns.kept()).toBe(true)
  a.leave()
  await vi.waitFor(() => expect(b.turns.keeping()).toBe(true), { timeout: 3000 })
  expect(devices.most).toBe(1)
})

it('asks who keeps the call before it takes a turn', async () => {
  const { device, devices } = owner(), a = device(0)
  await vi.waitFor(() => expect(a.turns.keeping()).toBe(true))
  // It hears nothing by itself for eight seconds, and would not wait at all.
  const b = device(0)
  await new Promise(resolve => setTimeout(resolve, 1200))
  expect([b.keep.mock.calls.length, b.turns.kept(), devices.most]).toEqual([0, true, 1])
})

it('settles on whoever kept it first if two begin at once', async () => {
  let cut = true
  const { device, devices } = owner(), a = device(0, () => cut), b = device(300)
  await vi.waitFor(() => expect(devices.keeping).toBe(2), { timeout: 3000 })
  cut = false
  // `b` hears nothing of the first until it speaks, which is in answer to `c`.
  const c = device(60_000)
  await vi.waitFor(() => expect(a.turns.keeping() && !b.turns.keeping()).toBe(true), { timeout: 12_000 })
  expect(c.keep).not.toHaveBeenCalled()
}, 20_000)

it('takes over from a device that falls silent', async () => {
  vi.useFakeTimers()
  let cut = false
  const { device } = owner(), a = device(0, () => cut), b = device(500)
  await vi.advanceTimersByTimeAsync(1000)
  expect(a.turns.keeping()).toBe(true)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(b.keep).not.toHaveBeenCalled()
  cut = true
  await vi.advanceTimersByTimeAsync(35_000)
  expect(b.turns.keeping()).toBe(true)
  // The first hears that it was replaced, but it began earlier. Whoever can be
  // heard keeps the call: once it is back, the others give way.
  cut = false
  await vi.advanceTimersByTimeAsync(10_000)
  expect([a.turns.keeping(), b.turns.keeping()]).toEqual([true, false])
})

it('does not take the call back after sleeping, or after the relay stopped taking its word', async () => {
  vi.useFakeTimers()
  for (const asleep of [true, false]) {
    let cut = false
    const { device } = owner(), a = device(0, () => cut), b = device(500)
    await vi.advanceTimersByTimeAsync(1000)
    expect(a.turns.keeping()).toBe(true)
    const publish = a.relay.publish.bind(a.relay)
    cut = true
    if (!asleep) a.relay.publish = async () => { throw Error('Not confirmed') }
    await vi.advanceTimersByTimeAsync(35_000)
    expect(b.turns.keeping()).toBe(true)
    // Both clocks here jump, and only the first device was away for it.
    if (asleep) { vi.setSystemTime(Date.now() + 60_000); await vi.advanceTimersByTimeAsync(250) }
    a.relay.publish = publish
    cut = false
    await vi.advanceTimersByTimeAsync(30_000)
    expect([a.turns.keeping(), b.turns.keeping()].filter(Boolean)).toHaveLength(1)
    if (!asleep) expect(b.turns.keeping()).toBe(true)
    a.leave(); b.leave()
  }
})

it('does not take a turn because it was cut off itself', async () => {
  vi.useFakeTimers()
  let cut = false
  const { device, devices } = owner(), a = device(0, () => cut), b = device(500), publish = b.relay.publish.bind(b.relay)
  await vi.advanceTimersByTimeAsync(1000)
  expect(a.turns.keeping()).toBe(true)
  let asked = 0
  cut = true
  b.relay.publish = async () => { asked++; throw Error('No connection') }
  await vi.advanceTimersByTimeAsync(60_000)
  expect(b.turns.kept()).toBe(false)
  // It keeps trying, and leaves room for everything else that the relay takes.
  expect(asked).toBeGreaterThan(10); expect(asked).toBeLessThan(45)
  b.relay.publish = publish
  cut = false
  await vi.advanceTimersByTimeAsync(20_000)
  expect([a.turns.keeping(), b.keep.mock.calls.length, b.turns.kept(), devices.most]).toEqual([true, 0, true, 1])
})

it('does not wait for a device that has left the room', async () => {
  vi.useFakeTimers()
  let here = true
  const { device } = owner(), a = device(0, () => !here), b = device(500, undefined, () => here)
  await vi.advanceTimersByTimeAsync(20_000)
  expect([a.turns.keeping(), b.turns.keeping()]).toEqual([true, false])
  here = false
  await vi.advanceTimersByTimeAsync(9500)
  expect(b.turns.keeping()).toBe(true)
})

it('takes nobody\'s word for it but the room\'s own key', async () => {
  const { node, authority } = owner(), body = { roomId: node.room, nodeId: node.event.id, call, device: 'b'.repeat(64), since: 1, done: false }
  const read = (event: Event) => unwrapRtpKeeping(event, { recipientSk: authority, roomId: node.room })
  expect(read(wrapRtpKeeping(body, { senderSk: authority, recipientPubkey: node.authority }))?.body).toMatchObject(body)
  expect(read(wrapRtpKeeping(body, { senderSk: generateSecretKey(), recipientPubkey: node.authority }))).toBeNull()
  expect(read(wrapRtpKeeping({ ...body, since: -1 }, { senderSk: authority, recipientPubkey: node.authority }))).toBeNull()
})
