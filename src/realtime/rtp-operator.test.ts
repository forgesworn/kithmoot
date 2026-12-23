import { expect, it, vi } from 'vitest'
import { RtpOperatorCall } from './rtp-operator.js'
import type { SourceBinding } from './adapter.js'

const pin = 'ab'.repeat(32), digest = 'bc'.repeat(32)
const id = (i: number) => i.toString(16).padStart(32, '0')
const label = (i: number) => id(i) + id(i)
const lease = { operator: pin, digest, expires: 110 }
function projection(size = 32) {
  return Array.from({ length: size }, (_, i) => {
    const sender = label(i)
    function source(role: SourceBinding['role'], base: number) {
      return { sender, role, audio: { sender, id: id(i + base) }, video: { sender, id: id(i + base + 32) } }
    }
    return [source('camera', 100), ...(i < 2 ? [source('screen', 200)] : [])]
  })
}
function fixture(size = 3) {
  const control = new AbortController(), retire = vi.fn()
  let wall = 100_000, elapsed = 0
  const time = { now: () => wall, monotonic: () => elapsed }
  const sources = projection(size)
  const call = new RtpOperatorCall(pin, lease, sources, control.signal, retire, time)
  const bind = (i: number) => call.bind(i, digest, label(i))
  return { call, time, sources, bind, control, retire, set: (w: number, m: number) => { wall = w; elapsed = m } }
}

it('binds 32 independent ports and forwards only approved publications across four camera pages', () => {
  const { call, bind } = fixture(32)
  try {
    const ports = Array.from({ length: 32 }, (_, i) => bind(i))
    expect(call.slots.length).toBe(68)
    let mics = 0, pictures = 0, sounds = 0, cameras = 0
    for (let page = 0; page < 4; page++) {
      const visible = ports.map((port, viewer) => {
        const ids = call.slots.filter(s => s.owner !== viewer && s.video && !s.screen)
          .slice(page * 9, (page + 1) * 9).map(s => s.id)
        expect(port.select(page + 1, ids)).toBe(true)
        expect(port.select(page + 1, [])).toBe(false)
        return ids
      })
      for (const [position, slot] of call.slots.entries()) {
        const wrote: number[] = []
        ports[slot.owner].forward(position, viewer => wrote.push(viewer))
        expect(wrote).toEqual(visible.flatMap((ids, viewer) =>
          viewer !== slot.owner && (!slot.video || slot.screen || ids.includes(slot.id)) ? [viewer] : []))
        if (slot.video && !slot.screen) cameras += wrote.length
        else if (page === 0) {
          if (!slot.screen) mics += wrote.length
          else if (slot.video) pictures += wrote.length
          else sounds += wrote.length
        }
      }
    }
    expect({ mics, pictures, sounds, cameras }).toEqual({ mics: 992, pictures: 62, sounds: 62, cameras: 992 })
  } finally { call.close() }
})

it('accepts no label substitution, duplicate, unauthorised upload, late join or post-revocation write', () => {
  const { call, sources, bind, control, retire } = fixture()
  const writer = vi.fn()
  try {
    const a = bind(0)
    expect(() => call.bind(1, digest, label(2))).toThrow()
    expect(() => call.bind(1, pin, label(1))).toThrow()
    expect(() => bind(0)).toThrow()
    expect(() => bind(3)).toThrow()
    a.forward(0, writer)
    expect(writer).not.toHaveBeenCalled()
    sources[1][0].sender = label(2)
    const b = bind(1)
    b.forward(0, writer)
    a.forward(1, writer)
    expect(writer).not.toHaveBeenCalled()
    expect(b.select(1, [id(132)])).toBe(true)
    a.forward(1, writer)
    expect(writer).toHaveBeenCalledWith(1)
    control.abort()
    expect(retire).toHaveBeenCalledTimes(1)
    expect(() => bind(2)).toThrow()
    expect(b.select(2, [])).toBe(false)
    a.forward(0, writer)
    expect(writer).toHaveBeenCalledTimes(1)
  } finally { call.close() }
})

it('checks wall time and monotonic expiry on every delivery including within one fan-out', () => {
  for (const rollback of [false, true]) {
    const { call, bind, retire, set } = fixture()
    const sender = bind(0), other = bind(1)
    bind(2)
    expect(call.renew(lease)).toBe(false)
    const renewal = { ...lease, expires: 120 }
    for (const changed of [{ digest: pin }, { operator: digest }, { expires: 401 }, { extras: true }])
      expect(call.renew({ ...renewal, ...changed })).toBe(false)
    expect(call.renew(renewal)).toBe(true)
    const heard: number[] = []
    set(111000, 11000)
    sender.forward(0, viewer => {
      heard.push(viewer)
      if (rollback) set(91000, 20000)
      else set(120000, 12000)
    })
    expect(heard).toEqual([1])
    expect(retire).toHaveBeenCalledTimes(1)
    expect(other.allows(id(100))).toBe(false)
    expect(call.renew({ ...lease, expires: 130 })).toBe(false)
  }
})

it('retires an idle audience on the deadline, including after a renewal', () => {
  vi.useFakeTimers()
  try {
    const { call, retire, set } = fixture()
    vi.advanceTimersByTime(9000)
    set(109000, 9000)
    expect(call.renew({ ...lease, expires: 120 })).toBe(true)
    vi.advanceTimersByTime(10999)
    expect(retire).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(call.live).toBe(false)
    expect(retire).toHaveBeenCalledTimes(1)
  } finally { vi.useRealTimers() }
})
