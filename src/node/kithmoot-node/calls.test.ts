import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { verifyRtpAnswer } from '../../realtime/rtp-admission.js'
import { NodeCalls, type ForwarderCall, type ForwardingRoute, type OpenForwarder } from './calls.js'

const hex = (n: number, size = 64) => n.toString(16).padStart(size, '0')
const room = hex(1), other = hex(2), authority = hex(10), devices = [hex(21), hex(22), hex(23)]
const labels = [hex(31), hex(32), hex(33)], digest = hex(41), service = new Uint8Array(32).fill(7)
const sources = labels.map((sender, i) => [{ sender, role: 'camera' as const, audio: { sender, id: hex(100 + i, 32) }, video: { sender, id: hex(200 + i, 32) } }])

beforeEach(() => { vi.useFakeTimers({ now: 1_800_000_000_000 }) })
afterEach(() => { vi.useRealTimers() })

function fixture(launch?: OpenForwarder) {
  const now = () => Math.floor(Date.now() / 1000), ends = now() + 3600
  const rooms = new Map([room, other].map(id => [id, { room: id, authority, inviter: authority, ends, state: 'active' }]))
  const forwarders: { route: ForwardingRoute; room: string; lost: () => void; call: { [K in keyof ForwarderCall]: ReturnType<typeof vi.fn> } }[] = []
  const pins = new Map<string, string>()
  const access = new Map<string, number>()
  const ledger = {
    room: (id: string) => rooms.get(id), forwarder: (id: string) => pins.has(id) ? { device: pins.get(id)! } : undefined,
    devices: () => [...access].map(([key, expires]) => ({ room: key.slice(0, 64), device: key.slice(64), expires, turn: true, read: true, write: true })),
  }
  const calls = new NodeCalls(ledger, service, launch ?? (async (id, route, lost) => {
    const call = { answer: vi.fn(async (_: number, offer: string) => 'answer to ' + offer), select: vi.fn(async () => true), renew: vi.fn(async () => true), close: vi.fn() }
    forwarders.push({ room: id, route, lost, call })
    return call as unknown as ForwarderCall
  }))
  for (const id of [room, other]) {
    pins.set(id, calls.identity(id).relayDevice)
    for (const device of [...devices, pins.get(id)!]) access.set(id + device, ends)
  }
  const request = (extra: object = {}) => ({ room, digest, sequence: 1, expires: now() + 270, devices, sources, ...extra })
  const member = (i = 0, extra: object = {}) => ({ room, digest, label: labels[i], ...extra })
  return { calls, forwarders, rooms, access, pins, now, ends, request, member }
}
const refused = (code: string) => expect.objectContaining({ code })

it('opens only for the room authority, with every device and the reserved forwarder still admitted', async () => {
  const { calls, forwarders, access, pins, rooms, now, ends, request } = fixture()
  await expect(calls.open(devices[0], request())).rejects.toEqual(refused('room-authority-required'))
  for (const [change, code] of [
    [{ expires: now() + 301 }, 'invalid-call-lease'], [{ expires: now() }, 'invalid-call-lease'], [{ sequence: 0 }, 'invalid-request'],
    [{ devices: devices.slice(1) }, 'invalid-call'], [{ devices: [devices[0], devices[0], devices[1]] }, 'invalid-call'],
    [{ devices: [...devices.slice(1), pins.get(room)!] }, 'invalid-call'], [{ sources: sources.slice(1), devices: devices.slice(1).concat(hex(99)) }, 'invalid-call'],
    [{ devices: [...devices.slice(1), hex(99)] }, 'call-access-changed'], [{ digest: 'x' }, 'invalid-call'],
  ] as const) await expect(calls.open(authority, request(change))).rejects.toEqual(refused(code))
  access.set(room + devices[2], now() + 100)
  await expect(calls.open(authority, request())).rejects.toEqual(refused('call-access-changed'))
  access.set(room + devices[2], ends)
  const pin = pins.get(room)!
  pins.set(room, hex(98))
  await expect(calls.open(authority, request())).rejects.toEqual(refused('forwarder-not-reserved'))
  pins.set(room, pin)
  rooms.get(room)!.state = 'closing'
  await expect(calls.open(authority, request())).rejects.toEqual(refused('room-closed'))
  rooms.get(room)!.state = 'active'
  expect(forwarders).toHaveLength(0)
  await expect(calls.open(authority, request())).resolves.toEqual({ opened: true })
  // The forwarder learns positions, labels and publications. Nothing else.
  expect(JSON.stringify(forwarders[0].route)).not.toMatch(new RegExp([room, authority, ...devices, pin].join('|')))
  expect(forwarders[0].route).toMatchObject({ digest, operator: calls.identity(room).operator, sources })
  expect(calls.identity(room)).not.toEqual(calls.identity(other))
})

it('signs an answer only for the device that holds the position', async () => {
  const { calls, forwarders, request, member } = fixture()
  await calls.open(authority, request())
  const { answer, proof } = await calls.offer(devices[1], member(1, { offer: 'offer' }))
  expect(forwarders[0].call.answer).toHaveBeenCalledWith(1, 'offer')
  expect(verifyRtpAnswer(calls.identity(room).operator, digest, labels[1], 'offer', answer, proof)).toBe(true)
  expect(verifyRtpAnswer(calls.identity(room).operator, digest, labels[0], 'offer', answer, proof)).toBe(false)
  await expect(calls.offer(devices[0], member(1, { offer: 'offer' }))).rejects.toEqual(refused('call-not-admitted'))
  await expect(calls.offer(hex(99), member(1, { offer: 'offer' }))).rejects.toEqual(refused('access-required'))
  await expect(calls.offer(devices[0], member(0, { offer: 'offer', digest: hex(42) }))).rejects.toEqual(refused('call-not-open'))
  await expect(calls.select(devices[0], member(1, { sequence: 1, ids: [] }))).rejects.toEqual(refused('call-not-admitted'))
  await expect(calls.select(devices[0], member(0, { sequence: 1, ids: ['x'] }))).rejects.toEqual(refused('invalid-request'))
  await expect(calls.select(devices[0], member(0, { sequence: 1, ids: [hex(201, 32)] }))).resolves.toEqual({ selected: true })
  expect(forwarders[0].call.answer).toHaveBeenCalledOnce()
})

it('takes one offer at a time from each position and hides the forwarder error', async () => {
  const { calls, forwarders, request, member } = fixture()
  await calls.open(authority, request())
  let finish!: (answer: string) => void
  forwarders[0].call.answer.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const first = calls.offer(devices[0], member(0, { offer: 'one' }))
  await expect(calls.offer(devices[0], member(0, { offer: 'two' }))).rejects.toEqual(refused('call-busy'))
  await expect(calls.offer(devices[1], member(1, { offer: 'other' }))).resolves.toHaveProperty('proof')
  finish('done')
  await expect(first).resolves.toHaveProperty('answer', 'done')
  forwarders[0].call.answer.mockRejectedValueOnce(Error('private detail'))
  await expect(calls.offer(devices[0], member(0, { offer: 'three' }))).rejects.toEqual(refused('call-offer-refused'))
})

it('ends the call at once when a device, the forwarder or the room loses access', async () => {
  for (const mode of ['device', 'forwarder', 'room', 'closing', 'gone']) {
    const { calls, forwarders, access, rooms, pins, request, member } = fixture()
    await calls.open(authority, request())
    await calls.open(authority, request({ room: other }))
    calls.sweep()
    expect(forwarders[0].call.close).not.toHaveBeenCalled()
    let finish!: (answer: string) => void
    forwarders[0].call.answer.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const waiting = calls.offer(devices[0], member(0, { offer: 'late' }))
    if (mode === 'device') access.delete(room + devices[2])
    if (mode === 'forwarder') access.delete(room + pins.get(room)!)
    if (mode === 'room') rooms.get(room)!.ends = Math.floor(Date.now() / 1000)
    if (mode === 'closing') rooms.get(room)!.state = 'closing'
    if (mode === 'gone') rooms.delete(room)
    calls.sweep()
    expect(forwarders[0].call.close).toHaveBeenCalledOnce()
    finish('too late')
    await expect(waiting).rejects.toEqual(refused('call-not-open'))
    // A removal in one room never reaches a call in another.
    expect(forwarders[1].call.close).not.toHaveBeenCalled()
    await expect(calls.offer(devices[0], member(0, { room: other, offer: 'still here' }))).resolves.toHaveProperty('proof')
  }
})

it('expires without a renewal and accepts only a later one for the same call', async () => {
  const { calls, forwarders, now, request, member } = fixture()
  await calls.open(authority, request({ expires: now() + 100 }))
  await expect(calls.renew(authority, { room, digest, sequence: 1, expires: now() + 200 })).rejects.toEqual(refused('stale-call-instruction'))
  await expect(calls.renew(authority, { room, digest, sequence: 2, expires: now() + 90 })).rejects.toEqual(refused('stale-call-instruction'))
  await expect(calls.renew(authority, { room, digest: hex(42), sequence: 2, expires: now() + 200 })).rejects.toEqual(refused('call-not-open'))
  await expect(calls.renew(devices[0], { room, digest, sequence: 2, expires: now() + 200 })).rejects.toEqual(refused('room-authority-required'))
  await expect(calls.renew(authority, { room, digest, sequence: 2, expires: now() + 200 })).resolves.toEqual({ renewed: true })
  await vi.advanceTimersByTimeAsync(150_000)
  await expect(calls.offer(devices[0], member(0, { offer: 'offer' }))).resolves.toHaveProperty('proof')
  await vi.advanceTimersByTimeAsync(50_000)
  expect(forwarders[0].call.close).toHaveBeenCalledOnce()
  await expect(calls.offer(devices[0], member(0, { offer: 'offer' }))).rejects.toEqual(refused('call-not-open'))
  await expect(calls.renew(authority, { room, digest, sequence: 3, expires: now() + 200 })).rejects.toEqual(refused('call-not-open'))
})

it('never lets a delayed keeper instruction undo a later one', async () => {
  const { calls, forwarders, request, member } = fixture(), next = hex(42)
  await calls.open(authority, request({ sequence: 5 }))
  await calls.open(authority, request({ sequence: 6, digest: next }))
  // The earlier audience stops before the new one can start.
  expect(forwarders[0].call.close).toHaveBeenCalledOnce()
  await expect(calls.open(authority, request({ sequence: 5 }))).rejects.toEqual(refused('stale-call-instruction'))
  expect(() => calls.withdraw(authority, { room, digest: next, sequence: 5 })).toThrow('stale-call-instruction')
  await expect(calls.offer(devices[0], member(0, { digest: next, offer: 'offer' }))).resolves.toHaveProperty('proof')
  expect(calls.withdraw(authority, { room, digest: next, sequence: 7 })).toEqual({ withdrawn: true })
  expect(forwarders[1].call.close).toHaveBeenCalledOnce()
  await expect(calls.open(authority, request({ sequence: 7 }))).rejects.toEqual(refused('stale-call-instruction'))
})

it('asks an early member to wait and discards a forwarder that starts after withdrawal', async () => {
  let ready!: (call: ForwarderCall) => void
  const { calls, request, member } = fixture(() => new Promise(resolve => { ready = resolve }))
  const forwarder = { answer: vi.fn(), select: vi.fn(), renew: vi.fn(), close: vi.fn() } as unknown as ForwarderCall
  const opening = expect(calls.open(authority, request())).rejects.toEqual(refused('call-withdrawn'))
  await expect(calls.offer(devices[0], member(0, { offer: 'offer' }))).rejects.toEqual(refused('call-opening'))
  calls.withdraw(authority, { room, digest, sequence: 2 })
  ready(forwarder)
  await opening
  expect(forwarder.close).toHaveBeenCalledOnce()
  await expect(calls.offer(devices[0], member(0, { offer: 'offer' }))).rejects.toEqual(refused('call-not-open'))
})

it('forgets a call whose forwarder is lost or cannot start, and stops everything on close', async () => {
  const { calls, forwarders, request, member } = fixture()
  await calls.open(authority, request())
  forwarders[0].lost()
  await expect(calls.offer(devices[0], member(0, { offer: 'offer' }))).rejects.toEqual(refused('call-not-open'))
  await calls.open(authority, request({ sequence: 2 }))
  calls.close()
  expect(forwarders[1].call.close).toHaveBeenCalledOnce()
  expect(() => calls.identity(room)).toThrow('forwarder-unavailable')
  await expect(calls.offer(devices[0], member(0, { offer: 'offer' }))).rejects.toEqual(refused('access-required'))
  const broken = fixture(async () => { throw Error('private detail') })
  await expect(broken.calls.open(authority, broken.request())).rejects.toEqual(refused('forwarder-unavailable'))
  await expect(broken.calls.offer(devices[0], broken.member(0, { offer: 'offer' }))).rejects.toEqual(refused('call-not-open'))
  expect(vi.getTimerCount()).toBe(0)
})
