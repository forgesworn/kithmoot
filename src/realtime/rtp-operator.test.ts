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
function descriptions(call: RtpOperatorCall, index: number, retired: readonly string[] = []) {
  const lines = [
    ...retired.map(entry => ({ kind: entry.split(':')[0], mid: entry.split(':')[1], local: undefined })),
    ...call.slots.map((s, i) => ({ kind: s.video ? 'video' : 'audio', mid: 'n' + i, local: s.owner === index })),
  ]
  function build(answer: boolean) {
    return ['v=0', 'a=group:BUNDLE ' + lines.map(m => m.mid).join(' '),
      ...lines.flatMap(({ kind, mid, local }) => [
        'm=' + kind + ' 9 UDP/TLS/RTP/SAVPF 96', 'a=mid:' + mid,
        'a=' + (local === undefined ? 'inactive' : local !== answer ? 'sendonly' : 'recvonly'),
      ]), 'a=candidate:1 1 udp 10 192.0.2.1 10000 typ relay', ''].join('\r\n')
  }
  return { offer: build(false), answer: build(true) }
}

function fixture(size = 3) {
  const control = new AbortController(), retire = vi.fn()
  let wall = 100_000, elapsed = 0
  const time = { now: () => wall, monotonic: () => elapsed }
  const sources = projection(size)
  const call = new RtpOperatorCall(pin, lease, sources, control.signal, retire, time)
  const bind = (i: number, activate = true) => {
    const { offer, answer } = descriptions(call, i)
    const port = call.prepare(i, digest, label(i), offer)(answer)
    if (activate) expect(port.activate(digest, label(i))).toBe(true)
    return port
  }
  return { call, time, sources, bind, control, retire, set: (w: number, m: number) => { wall = w; elapsed = m } }
}

it('keeps a pending peer out of both directions while verified presenters exchange all roles', () => {
  const { call, bind, control } = fixture()
  try {
    const ports = [bind(0), bind(1), bind(2, false)]
    const pending = ports[2]
    expect(pending.activate(pin, label(2))).toBe(false)
    expect(pending.activate(digest, label(1))).toBe(false)
    expect(() => pending.restart(descriptions(call, 2).offer)).toThrow()
    for (const [i, port] of ports.entries()) {
      const cameras = call.slots.filter(s => s.owner !== i && s.video && !s.screen)
      expect(port.select(digest, label(i), 1, cameras.map(s => s.id))).toBe(true)
    }
    const check = (active: number[]) => {
      for (const [i, slot] of call.slots.entries()) {
        const viewers: number[] = []
        ports[slot.owner].forward(i, viewer => viewers.push(viewer))
        expect(viewers).toEqual(active.includes(slot.owner) ? active.filter(v => v !== slot.owner) : [])
        if (slot.owner !== 2) expect(pending.allows(slot.id)).toBe(active.includes(2))
      }
    }
    check([0, 1])
    expect(pending.activate(digest, label(2))).toBe(true)
    expect(pending.activate(digest, label(2))).toBe(false)
    check([0, 1, 2])
    control.abort()
    check([])
  } finally { call.close() }
})

it('withdraws only the approved generation, including pending answers and restarts', () => {
  const { call, bind, retire } = fixture(4)
  try {
    const publisher = bind(0), viewer = bind(1), ready = bind(2, false)
    const pending = descriptions(call, 3)
    const confirm = call.prepare(3, digest, label(3), pending.offer)
    const restart = publisher.restart(descriptions(call, 0).offer)
    expect(call.withdraw(pin)).toBe(false)
    expect(viewer.allows(call.slots[0].id)).toBe(true)
    expect(call.withdraw(digest)).toBe(true)
    expect(call.withdraw(digest)).toBe(false)
    expect(call.renew({ ...lease, expires: 120 })).toBe(false)
    expect(viewer.allows(call.slots[0].id)).toBe(false)
    expect(viewer.select(digest, label(1), 2, [])).toBe(false)
    expect(ready.activate(digest, label(2))).toBe(false)
    expect(() => confirm(pending.answer)).toThrow('Expired forwarding offer')
    expect(() => restart(descriptions(call, 0).answer)).toThrow('Expired forwarding restart')
    const write = vi.fn()
    publisher.forward(0, write)
    expect(write).not.toHaveBeenCalled()
    expect(retire).not.toHaveBeenCalled()
  } finally { call.close() }
})

it('stops delivery to subsequent listeners when the controller withdraws during a write', () => {
  const { call, bind } = fixture()
  try {
    const publisher = bind(0)
    bind(1)
    bind(2)
    const writes: number[] = []
    publisher.forward(0, viewer => {
      writes.push(viewer)
      expect(call.withdraw(digest)).toBe(true)
    })
    expect(writes).toEqual([1])
  } finally { call.close() }
})

it.each(['abort', 'expiry'])('discards an outstanding confirmation on %s', reason => {
  const { call, bind, control, set } = fixture()
  try {
    const pending = bind(2, false)
    if (reason === 'abort') control.abort()
    else set(110000, 10000)
    expect(pending.activate(digest, label(2))).toBe(false)
  } finally { call.close() }
})

it('ignores delayed suspension from a prior approval or another viewer without consuming its sequence', () => {
  const { call, bind } = fixture(3)
  try {
    const port = bind(2)
    const camera = call.slots[1].id
    expect(port.select(digest, label(2), 1, [camera])).toBe(true)
    expect(port.select(pin, label(2), 2, [])).toBe(false)
    expect(port.select(digest, label(1), 2, [])).toBe(false)
    expect(port.allows(camera)).toBe(true)
    expect(port.select(digest, label(2), 2, [])).toBe(true)
    expect(port.allows(camera)).toBe(false)
  } finally { call.close() }
})

it('starts each confirmed viewer with no camera egress until its own selection', () => {
  const { call, bind } = fixture()
  try {
    const ports = [bind(0), bind(1), bind(2)]
    const selected = (position: number) => {
      const viewers: number[] = []
      ports[call.slots[position].owner].forward(position, v => viewers.push(v))
      return viewers
    }
    expect(selected(0)).toEqual([1, 2])
    expect(selected(1)).toEqual([])
    expect(selected(2)).toEqual([1, 2])
    expect(selected(3)).toEqual([1, 2])
    expect(ports[2].select(digest, label(2), 1, [call.slots[1].id])).toBe(true)
    expect(selected(1)).toEqual([2])
    expect(ports[2].select(digest, label(2), 2, [])).toBe(true)
    expect(ports[2].select(digest, label(2), 1, [call.slots[1].id])).toBe(false)
    expect(selected(1)).toEqual([])
    expect(selected(3)).toEqual([1, 2])
  } finally { call.close() }
})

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
        expect(port.select(digest, label(viewer), page + 1, ids)).toBe(true)
        expect(port.select(digest, label(viewer), page + 1, [])).toBe(false)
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
    expect(() => call.prepare(1, digest, label(2), descriptions(call, 1).offer)).toThrow()
    expect(() => call.prepare(1, pin, label(1), descriptions(call, 1).offer)).toThrow()
    expect(() => bind(0)).toThrow()
    expect(() => bind(3)).toThrow()
    a.forward(0, writer)
    expect(writer).not.toHaveBeenCalled()
    sources[1][0].sender = label(2)
    const b = bind(1)
    b.forward(0, writer)
    a.forward(1, writer)
    expect(writer).not.toHaveBeenCalled()
    expect(b.select(digest, label(1), 1, [id(132)])).toBe(true)
    a.forward(1, writer)
    expect(writer).toHaveBeenCalledWith(1)
    control.abort()
    expect(retire).toHaveBeenCalledTimes(1)
    expect(() => bind(2)).toThrow()
    expect(b.select(digest, label(1), 2, [])).toBe(false)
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

it('checks offers before allocation and excludes a pending or cancelled port from delivery', () => {
  const { call, bind, control } = fixture()
  const write = vi.fn()
  try {
    const first = bind(0)
    const { offer, answer } = descriptions(call, 1)
    const start = (s: string) => call.prepare(1, digest, label(1), s)
    for (const bad of [offer.replace('typ relay', 'typ host'), offer.replace('m=audio', 'm=video'),
      offer.replace('recvonly', 'sendonly'), answer, offer.replace('BUNDLE n0 n1', 'BUNDLE n1 n0'),
      offer + 'a=candidate:2 1 udp 10 192.0.2.2 10000 typ host typ relay\r\n'])
      expect(() => start(bad)).toThrow()
    const firstAttempt = start(offer)
    expect(() => start(offer)).toThrow()
    first.forward(0, write)
    expect(() => firstAttempt(answer.replace('typ relay', 'typ host'))).toThrow()
    expect(() => firstAttempt(answer)).toThrow()
    first.forward(0, write)
    expect(write).not.toHaveBeenCalled()
    const pending = start(offer)
    control.abort()
    expect(() => pending(answer)).toThrow()
    expect(() => bind(2)).toThrow()
  } finally { call.close() }
})

it('binds an empty retained transport only with its exact inactive prefix and stable renewal layout', () => {
  const { call, retire } = fixture()
  try {
    const old = ['audio:0', 'video:1']
    const { offer, answer } = descriptions(call, 0, old)
    const start = (s: string) => call.prepare(0, digest, label(0), s, old)
    expect(() => start(offer.replace('inactive', 'recvonly'))).toThrow()
    expect(() => start(offer.replace('m=audio', 'm=video'))).toThrow()
    expect(() => start(offer.replace('BUNDLE 0', 'BUNDLE x').replace('mid:0', 'mid:x'))).toThrow()
    expect(() => start(descriptions(call, 0).offer)).toThrow()
    const finish = start(offer)
    old.length = 0
    const port = finish(answer)
    expect(port.activate(digest, label(0))).toBe(true)
    expect(() => finish(answer)).toThrow()
    expect(Object.isFrozen(port.layout)).toBe(true)
    expect(port.layout.slice(0, 2)).toEqual(['audio:0', 'video:1'])
    expect(() => port.restart(offer.replace('n0 n1', 'x n1').replace('mid:n0', 'mid:x'))).toThrow()
    const restart = port.restart(offer)
    expect(() => port.restart(offer)).toThrow()
    restart(answer)
    expect(() => restart(answer)).toThrow()
    expect(call.live).toBe(true)
    expect(() => port.restart(offer)(answer.replace('inactive', 'sendonly'))).toThrow()
    expect(retire).toHaveBeenCalledOnce()
    expect(call.live).toBe(false)
  } finally { call.close() }
})

it('refuses a restart answer if the lease expired during negotiation', () => {
  const { call, bind, set, retire } = fixture()
  try {
    const { offer, answer } = descriptions(call, 0)
    const finish = bind(0).restart(offer)
    set(110000, 10000)
    expect(() => finish(answer)).toThrow()
    expect(retire).toHaveBeenCalledOnce()
  } finally { call.close() }
})
