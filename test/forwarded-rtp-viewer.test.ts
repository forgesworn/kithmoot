import { expect, it } from 'vitest'
import { RtpViewer, type RtpViewSlot } from '../app/src/forwarded-rtp-viewer.js'

const id = (n: number) => n.toString(16).padStart(32, '0')
function setup() {
  const slots: RtpViewSlot[] = []
  for (let i = 0; i < 32; i++) for (const screen of i < 2 ? [false, true] : [false]) {
    for (const video of [false, true]) slots.push({ id: id(slots.length), sender: 'device ' + i, local: i === 31, sibling: i === 0, screen, video })
  }
  const links = slots.map((s, i) => ({ mid: String(i), currentDirection: s.local ? 'sendonly' : 'recvonly',
    receiver: { transform: {}, track: { kind: s.video ? 'video' : 'audio' } } })) as unknown as RTCRtpTransceiver[]
  const life = new AbortController()
  const cameras = slots.filter(s => !s.local && s.video && !s.screen).map(s => s.id)
  const gains = new Map(slots.filter(s => !s.video).map(s => [s.id, .5]))
  const open = () => new RtpViewer(slots, links, 9, life.signal)
  return { open, slots, links, life, cameras, gains }
}

it('pages approved cameras in signed order with a local pin and two independent presenters', () => {
  const { open, cameras, life } = setup()
  const view = open()
  view.presentations([3, 7].map(n => ({ id: id(n), reference: 'ref-' + n })), () => {})
  for (const size of [1, 4, 9]) {
    const count = view.cameraPage(0, size).count
    expect(count).toBe(Math.ceil(31 / size))
    expect(Array.from({ length: count }, (_, i) => view.cameraPage(i, size).ids).flat()).toEqual(cameras)
    const pin = cameras.at(-1)!
    const pages = view.cameraPage(0, size, pin).count
    const rest = Array.from({ length: pages }, (_, i) => {
      const page = view.cameraPage(i, size, pin)
      expect(page.ids[0]).toBe(pin)
      expect(page.ids.length).toBeLessThanOrEqual(size)
      const update = view.page(page.ids)
      expect(Object.keys(update).sort()).toEqual(['ids', 'sequence'])
      expect(view.visible(id(3)) && view.visible(id(7))).toBe(true)
      return update.ids.slice(1)
    })
    expect(rest.flat()).toEqual(size === 1 ? [] : cameras.slice(0, -1))
    expect(() => view.cameraPage(pages, size, pin)).toThrow()
  }
  for (const pin of [id(0), id(3), id(6), id(67), id(100)]) expect(() => view.cameraPage(0, 4, pin)).toThrow()
  for (const size of [0, 1.5, 10, NaN]) expect(() => view.cameraPage(0, size)).toThrow()
  for (const index of [-1, .5, Infinity, 4]) expect(() => view.cameraPage(index)).toThrow()
  life.abort()
  expect(() => view.cameraPage(0)).toThrow()
})

it('plays only explicitly monitored audio outside this account and keeps both shares across every gallery page', () => {
  const { open, gains, cameras, life } = setup()
  const view = open()
  expect(view.gain(id(4))).toBe(0)
  view.presentations([3, 7].map(n => ({ id: id(n), reference: 'ref-' + n })), () => {})
  const active = view.monitor(true, gains)
  expect(active.size).toBe(31)
  active.clear()
  expect(view.gain(id(4))).toBe(.5)
  for (const own of [0, 2, 66]) expect(view.gain(id(own))).toBe(0)
  for (let p = 0; p < 4; p++) {
    const ids = cameras.slice(p * 9, (p + 1) * 9)
    const update = view.page(ids)
    expect(update).toEqual({ sequence: p + 1, ids })
    update.ids.length = 0
    expect(cameras.filter(v => view.visible(v))).toEqual(ids)
    expect(view.visible(id(3)) && view.visible(id(7))).toBe(true)
    expect(view.gain(id(6))).toBe(.5)
  }
  for (const ids of [cameras.slice(0, 10), [id(3)], [id(0)], [id(1), id(1)], [id(67)]])
    expect(() => view.page(ids)).toThrow()
  view.monitor(false, gains)
  expect(view.gain(id(4))).toBe(0)
  view.monitor(true, gains)
  expect(() => view.monitor(true, new Map([[id(6), 2]]))).toThrow()
  expect(view.gain(id(4))).toBe(0)
  life.abort()
  expect(view.visible(id(3))).toBe(false)
  expect(() => view.page([])).toThrow()
  expect(view.monitor(true, gains).size).toBe(0)
})

it('uses only current audible MIDs, preserves pins, and never restores cameras on persistently missing or duplicate reports', () => {
  const { open, cameras } = setup()
  const view = open()
  view.monitor(true, new Map([[id(0), 1], [id(4), 1], [id(6), 1]]))
  const [pin, a, b, c] = cameras
  view.page([pin, a, b])
  let n = 0, lost = 0
  function sample(missed = 0, rows = ['4', '6']) {
    n++
    lost += missed
    const stats = [...rows, '0', '34', 'obsolete'].map((mid, i) => [String(i),
      { mid, kind: 'audio', type: 'inbound-rtp', totalSamplesReceived: n * 48000,
        concealedSamples: (['4', '6'].includes(mid) ? lost : n * 15) * 960 }])
    return view.sample(new Map(stats as [string, unknown][]) as unknown as RTCStatsReport)
  }
  for (let i = 0; i < 6; i++) expect(sample()).toBeUndefined()
  sample(8)
  expect(sample(8)).toEqual({ sequence: 2, ids: [pin] })
  expect(view.page([c, b])).toEqual({ sequence: 3, ids: [c] })
  sample(10)
  expect(sample(10)).toEqual({ sequence: 4, ids: [] })
  for (const rows of [['4'], ['4', '6', '6']])
    for (let i = 0; i < 10; i++) expect(sample(0, rows)).toBeUndefined()
  const updates = Array.from({ length: 12 }, () => sample()).filter(Boolean)
  expect(updates).toEqual([{ sequence: 5, ids: [c] }, { sequence: 6, ids: [c, b] }])
})

it('requires unique live mappings and a transform for each incoming track', () => {
  const { open, links, slots } = setup()
  Object.assign(links[1], { mid: '0' })
  expect(open).toThrow()
  Object.assign(links[1], { mid: '1' })
  Object.assign(links[2].receiver, { transform: null })
  expect(open).toThrow()
  Object.assign(links[2].receiver, { transform: {} })
  slots[3] = { ...slots[3], id: slots[1].id }
  expect(open).toThrow()
})

it('disables all off-page receivers locally without waiting for operator feedback', () => {
  const { open, slots, links, cameras, life } = setup()
  const view = open()
  const enabled = () => slots.filter((s, i) => !s.local && s.video && !s.screen &&
    links[i].receiver.track.enabled).map(s => s.id)
  expect(enabled()).toEqual([])
  for (let p = 0; p < 4; p++) {
    const page = view.cameraPage(p, 9, cameras[0])
    view.page(page.ids)
    expect(enabled()).toEqual(page.ids)
  }
  view.page([])
  expect(enabled()).toEqual([])
  view.page([cameras[3]])
  expect(enabled()).toEqual([cameras[3]])
  life.abort()
  expect(enabled()).toEqual([])
})

it('releases hidden cameras before attaching replacements and clears every sink on withdrawal', () => {
  const { slots, links, cameras, life } = setup()
  const active = new Set<string>()
  const attached: string[] = []
  const order: string[] = []
  const view = new RtpViewer(slots, links, 9, life.signal, (i, track, signal) => {
    expect(track).toBe(links[i].receiver.track)
    expect(track.enabled).toBe(true)
    const name = slots[i].id
    order.push('+' + name)
    active.add(name)
    attached.push(name)
    signal.addEventListener('abort', () => {
      order.push((track.enabled ? 'still-enabled-' : '-') + name)
      active.delete(name)
    })
  })
  const [pin, first, next] = cameras
  view.page([pin, first])
  view.page([next, pin])
  expect(order).toEqual(['+' + pin, '+' + first, '-' + first, '+' + next])
  view.page([pin, first])
  expect(attached).toEqual([pin, first, next, first])
  view.page([])
  expect(active.size).toBe(0)
  expect(view.visible(id(3)) || view.visible(id(7))).toBe(false)
  for (let i = 0; i < cameras.length; i += 9) {
    const ids = cameras.slice(i, i + 9)
    view.page(ids)
    expect(active).toEqual(new Set(ids))
  }
  life.abort()
  expect(active.size).toBe(0)
  expect(() => view.page([pin])).toThrow()
})

it('clears a partially attached page if rendering fails or approval is lost during attachment', () => {
  for (const abort of [false, true]) {
    const { slots, links, cameras, life } = setup()
    const mounted: AbortSignal[] = []
    const view = new RtpViewer(slots, links, 9, life.signal, (_, __, signal) => {
      mounted.push(signal)
      if (mounted.length === 2) {
        if (abort) life.abort()
        else throw Error('Sink unavailable')
      }
    })
    expect(() => view.page(cameras.slice(0, 3))).toThrow()
    expect(mounted).toHaveLength(2)
    expect(mounted.every(s => s.aborted)).toBe(true)
    expect(slots.every((s, i) => s.local || !links[i].receiver.track.enabled)).toBe(true)
    expect(view.visible(cameras[0])).toBe(false)
    expect(() => view.page([])).toThrow()
  }
})

it('ignores stopped sound in camera feedback and still reduces the page when the only speaker is impaired', () => {
  const { open, gains, cameras } = setup()
  const view = open()
  const roles = { microphoneOwner: false, monitorOwner: true, audible: [id(4), id(6)] }
  view.page(cameras.slice(0, 4))
  const sample = (step: number, missed: number) => view.sample(new Map(['4', '6'].map(mid => [mid, {
    type: 'inbound-rtp', kind: 'audio', mid, totalSamplesReceived: step * 48000,
    concealedSamples: mid === '6' ? step * 48000 : missed * 960,
  }])) as unknown as RTCStatsReport)
  view.monitorRoom(roles, gains)
  sample(0, 0)
  expect([...view.monitorRoom({ ...roles, audible: [id(4)] }, gains)]).toEqual([[id(4), .5]])
  for (let n = 1; n <= 5; n++) expect(sample(n, 0)).toBeUndefined()
  expect(sample(6, 6)).toBeUndefined()
  expect(sample(7, 12)?.ids).toEqual([cameras[0]])
  expect(view.monitorRoom({ ...roles, monitorOwner: false }, gains).size).toBe(0)
})

it('keeps the cameras for a listener whose own connection is well, whoever else has a bad one', () => {
  const listen = (audible: number[], lost: (index: number) => number) => {
    const { open, slots, cameras, gains } = setup(), view = open(), update = []
    view.page(cameras.slice(0, 4))
    view.monitorRoom({ microphoneOwner: false, monitorOwner: true, audible: audible.map(id) }, gains)
    for (let n = 0; n < 8; n++) update.push(view.sample(new Map(slots.flatMap((slot, i) => slot.local || slot.video && !view.visible(slot.id) ? [] : [[slot.id, {
      type: 'inbound-rtp', kind: slot.video ? 'video' : 'audio', id: slot.id, mid: String(i), packetsReceived: n * (50 - lost(i)), packetsLost: n * lost(i),
      ...!slot.video && { totalSamplesReceived: n * 48000, concealedSamples: n * lost(i) * 960 },
    }]])) as unknown as RTCStatsReport)?.ids.length)
    return update.filter(size => size !== undefined)
  }
  const [their, screen] = [4, 5]
  // One bad upload: heard among many, beside one other, and alone with everybody else muted.
  for (const audible of [[4, 6, 8, 10], [4, 6], [4]]) expect(listen(audible, i => [their, screen].includes(i) ? 8 : 0)).toEqual([])
  // The same loss everywhere is ours.
  for (const audible of [[4, 6, 8, 10], [4, 6], [4]]) expect(listen(audible, () => 8)).toEqual([1, 0])
})

it('disables the actual receiver when the monitor moves, a gain is invalid or the group ends', () => {
  const { open, gains, links, life } = setup()
  const view = open()
  const enabled = (index: number) => links[index].receiver.track.enabled
  const roles = { microphoneOwner: true, monitorOwner: true, audible: [id(0), id(4), id(6)] }
  expect(enabled(4)).toBe(false)
  view.monitorRoom(roles, gains)
  expect([enabled(0), enabled(4), enabled(6)]).toEqual([false, true, true])
  view.monitorRoom({ ...roles, monitorOwner: false }, gains)
  expect([enabled(4), enabled(6)]).toEqual([false, false])
  view.monitorRoom(roles, gains)
  expect(() => view.monitorRoom(roles, new Map([[id(4), 1], [id(6), NaN]]))).toThrow()
  expect([enabled(4), enabled(6)]).toEqual([false, false])
  view.monitorRoom(roles, gains)
  life.abort()
  expect([enabled(4), enabled(6)]).toEqual([false, false])
})

it('withdraws a stopped share before attaching a new reference and keeps the other share on every page', () => {
  const { open, cameras, links, life } = setup()
  const view = open()
  const first = { id: id(3), reference: 'a' }, second = { id: id(7), reference: 'b' }
  const events: string[] = []
  function mount(index: number, track: MediaStreamTrack, signal: AbortSignal) {
    expect(track.enabled).toBe(true)
    events.push('start ' + index)
    signal.addEventListener('abort', () => events.push('stop ' + index))
  }
  expect(view.visible(first.id)).toBe(false)
  expect(links[3].receiver.track.enabled).toBe(false)
  view.presentations([first, second], mount)
  view.page(cameras.slice(0, 4))
  view.page([])
  view.monitor(false, new Map())
  view.presentations([second, first], mount)
  expect(events).toEqual(['start 3', 'start 7'])
  view.presentations([second], mount)
  expect(view.visible(first.id)).toBe(false)
  expect(links[3].receiver.track.enabled).toBe(false)
  expect(view.visible(second.id)).toBe(true)
  view.presentations([first, second], mount)
  view.presentations([{ ...first, reference: 'new' }, second], mount)
  expect(events.slice(2)).toEqual(['stop 3', 'start 3', 'stop 3', 'start 3'])
  life.abort()
  expect(events.slice(-2).sort()).toEqual(['stop 3', 'stop 7'])
  expect(links[3].receiver.track.enabled || links[7].receiver.track.enabled).toBe(false)
  expect(() => view.presentations([second], mount)).toThrow()
})

it('withdraws both pictures when a presentation references a camera or the renderer fails', () => {
  for (const invalid of [true, false]) {
    const { open, cameras, links } = setup()
    const view = open()
    const refs = [3, 7].map(n => ({ id: id(n), reference: 'ref-' + n }))
    const mounted: AbortSignal[] = []
    view.presentations([refs[0]], (_i, _track, signal) => mounted.push(signal))
    if (invalid) refs[1].id = cameras[0]
    expect(() => view.presentations(refs, (_i, _track, signal) => {
      mounted.push(signal)
      throw Error('Cannot render')
    })).toThrow()
    expect(mounted).toHaveLength(invalid ? 1 : 2)
    expect(mounted.every(s => s.aborted)).toBe(true)
    expect(links[3].receiver.track.enabled || links[7].receiver.track.enabled).toBe(false)
  }
})
