import { afterEach, expect, it, vi } from 'vitest'
import { followRtpGallery } from '../app/src/forwarded-rtp-gallery.js'
import { RtpViewer } from '../app/src/forwarded-rtp-viewer.js'

afterEach(() => vi.useRealTimers())
function gallery() {
  vi.useFakeTimers()
  const life = new AbortController()
  const [mic, ...cameras] = ['a', 'b', 'c', 'd', 'e'].map(c => c.repeat(32))
  const slots = [mic, ...cameras].map(id => ({ id, sender: id, screen: false, local: false, sibling: false, video: id !== mic }))
  const links = slots.map((slot, i) => ({ mid: String(i), currentDirection: 'recvonly',
    receiver: { transform: {}, track: { kind: slot.video ? 'video' : 'audio' } } })) as unknown as RTCRtpTransceiver[]
  const view = new RtpViewer(slots, links, 4, life.signal)
  view.monitor(true, new Map([[mic, 1]]))
  let total = 0, concealed = 0, bad = true
  function report() {
    total += 48000
    if (bad) concealed += 4800
    return new Map([['sound', { id: 'sound', type: 'inbound-rtp', kind: 'audio', mid: '0',
      totalSamplesReceived: total, concealedSamples: concealed }]]) as unknown as RTCStatsReport
  }
  const stats = vi.fn(async () => report())
  const select = vi.fn(async (_update: ReturnType<typeof view.page>, _until?: AbortSignal) => {})
  const retire = vi.fn(() => life.abort())
  const control = followRtpGallery(view, { signal: life.signal, stats, select, retire, selectMs: 2000 })
  return { control, select, stats, retire, life, view, cameras, report, clean: () => { bad = false } }
}

it('automatically protects speech and restores the current page only after clean observations', async () => {
  const { control, select, stats, cameras, clean, life } = gallery()
  control.page(cameras)
  await vi.advanceTimersByTimeAsync(3000)
  expect(select.mock.lastCall![0]).toEqual({ sequence: 2, ids: [cameras[0]] })
  control.page(cameras.slice(2))
  expect(select.mock.lastCall![0]).toEqual({ sequence: 3, ids: [cameras[2]] })
  await vi.advanceTimersByTimeAsync(2000)
  expect(select.mock.lastCall![0]).toEqual({ sequence: 4, ids: [] })
  clean()
  await vi.advanceTimersByTimeAsync(4000)
  stats.mockRejectedValueOnce(Error('No report'))
  await vi.advanceTimersByTimeAsync(6000)
  expect(select).toHaveBeenCalledTimes(4)
  await vi.advanceTimersByTimeAsync(6000)
  expect(select.mock.lastCall![0]).toEqual({ sequence: 6, ids: cameras.slice(2) })
  life.abort()
  expect(vi.getTimerCount()).toBe(0)
})

it('coalesces busy page changes, clears old tiles immediately and sends no private counters', async () => {
  const { control, select, view, cameras } = gallery()
  let finish!: () => void
  select.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  control.page(cameras)
  control.page([cameras[1]])
  control.page([cameras[2]])
  expect(select).toHaveBeenCalledTimes(1)
  expect(view.visible(cameras[0])).toBe(false)
  expect(view.visible(cameras[2])).toBe(true)
  finish()
  await vi.advanceTimersByTimeAsync(0)
  expect(select.mock.calls.map(([update]) => update)).toEqual([{ sequence: 1, ids: cameras }, { sequence: 3, ids: [cameras[2]] }])
  expect(select.mock.calls[0]![1]!.aborted).toBe(false)
  control.stop()
  expect(vi.getTimerCount()).toBe(0)
})

it('takes a camera back without waiting for the answer about it, and forgets the older request', async () => {
  const { control, select, cameras, retire, life } = gallery()
  let fail!: (error: Error) => void, finish!: () => void
  select.mockImplementationOnce((_update, until) => new Promise((_, reject) => { fail = reject; until!.addEventListener('abort', () => reject(Error('Overtaken'))) }))
  control.page(cameras)
  const older = select.mock.calls[0]![1]!
  await vi.advanceTimersByTimeAsync(400)
  select.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  control.page(cameras.slice(0, 2))
  control.page(cameras.slice(0, 1))
  // The answer may be on its way.
  await vi.advanceTimersByTimeAsync(500)
  expect([select.mock.calls.length, older.aborted]).toEqual([1, false])
  await vi.advanceTimersByTimeAsync(150)
  expect(select.mock.calls.map(([update]) => update)).toEqual([{ sequence: 1, ids: cameras }, { sequence: 3, ids: [cameras[0]] }])
  expect([older.aborted, select.mock.calls[1]![1]!.aborted]).toEqual([true, false])
  fail(Error('Too late'))
  await vi.advanceTimersByTimeAsync(0)
  expect(retire).not.toHaveBeenCalled()
  finish()
  await vi.advanceTimersByTimeAsync(0)
  // Answered: the next one goes at once.
  control.page([])
  expect(select).toHaveBeenCalledTimes(3)
  life.abort()
  expect(vi.getTimerCount()).toBe(0)
})

it('prevents overlap, ignores old statistics and discards queued choices on retirement', async () => {
  const { control, select, view, cameras, stats, report, life, retire } = gallery()
  let done!: (r: RTCStatsReport) => void, finish!: () => void
  stats.mockImplementationOnce(() => new Promise(resolve => { done = resolve }))
  await vi.advanceTimersByTimeAsync(3500)
  expect(stats).toHaveBeenCalledTimes(1)
  const consume = vi.spyOn(view, 'sample')
  select.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  control.page(cameras)
  control.page([])
  life.abort()
  done(report())
  finish()
  await vi.advanceTimersByTimeAsync(5000)
  expect(select).toHaveBeenCalledTimes(1)
  expect(consume).not.toHaveBeenCalled()
  expect(retire).not.toHaveBeenCalled()
  expect(() => control.page(cameras)).toThrow()
  expect(vi.getTimerCount()).toBe(0)
})

it('goes on when a newer choice is answered and the older never was', async () => {
  const { control, select, retire, cameras } = gallery()
  select.mockImplementationOnce(() => new Promise(() => {}))
  control.page(cameras)
  control.page([])
  await vi.advanceTimersByTimeAsync(4000)
  expect(select).toHaveBeenCalledTimes(2)
  expect(retire).not.toHaveBeenCalled()
  control.stop()
  expect(vi.getTimerCount()).toBe(0)
})

it.each(['rejection', 'timeout'])('retires the generation on a selection %s', async failure => {
  const { control, select, retire, cameras, life } = gallery()
  if (failure === 'timeout') select.mockImplementation(() => new Promise(() => {}))
  else select.mockRejectedValueOnce(Error('No route'))
  control.page(cameras)
  control.page([])
  await vi.advanceTimersByTimeAsync(4000)
  expect(retire).toHaveBeenCalledTimes(1)
  expect(life.signal.aborted).toBe(true)
  // A newer choice does not wait for an answer that never comes, and does not
  // begin the time again.
  expect(select).toHaveBeenCalledTimes(failure === 'timeout' ? 2 : 1)
  expect(vi.getTimerCount()).toBe(0)
})
