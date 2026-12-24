import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ASK_AFTER, GIVE_UP_AFTER, watchRtpArrival } from '../app/src/forwarded-rtp-arrival.js'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })
function watched() {
  const state = { packets: 100, expected: true }, control = new AbortController()
  const ask = vi.fn(async () => {}), lost = vi.fn(), received = vi.fn(async () => state.packets)
  watchRtpArrival({ signal: control.signal, received, expected: () => state.expected, ask, lost })
  return { state, control, ask, lost, received, looks: (n: number) => vi.advanceTimersByTimeAsync(n * 1000) }
}

it('asks the node when nothing arrives, then gives the connection up', async () => {
  const { ask, lost, received, looks } = watched()
  await looks(1 + ASK_AFTER - 1)
  expect(ask).not.toHaveBeenCalled()
  await looks(1)
  expect(ask).toHaveBeenCalledOnce()
  await looks(GIVE_UP_AFTER - ASK_AFTER - 1)
  expect(ask).toHaveBeenCalledTimes(2)
  expect(lost).not.toHaveBeenCalled()
  await looks(1)
  expect(lost).toHaveBeenCalledOnce()
  const looked = received.mock.calls.length
  await looks(20)
  expect(received).toHaveBeenCalledTimes(looked)
})

it('starts again with every packet, and expects nothing while nobody sends', async () => {
  const { state, ask, lost, looks } = watched()
  for (let i = 0; i < 10; i++) { await looks(ASK_AFTER - 1); state.packets++ }
  await looks(1)
  state.expected = false
  await looks(60)
  expect(ask).not.toHaveBeenCalled()
  state.expected = true
  await looks(ASK_AFTER)
  expect(ask).toHaveBeenCalledOnce()
  expect(lost).not.toHaveBeenCalled()
})

it('keeps the call when it cannot tell, waits for an answer, and stops with the audience', async () => {
  const { control, ask, lost, received, looks } = watched()
  received.mockRejectedValue(Error('no statistics'))
  await looks(60)
  expect(ask).not.toHaveBeenCalled()
  received.mockResolvedValue(5)
  let answer = () => {}
  ask.mockImplementation(() => new Promise<void>(resolve => { answer = resolve }))
  await looks(1 + ASK_AFTER + 30)
  expect(ask).toHaveBeenCalledOnce()
  expect(lost).not.toHaveBeenCalled()
  answer()
  control.abort()
  await looks(60)
  expect(ask).toHaveBeenCalledOnce()
  expect(lost).not.toHaveBeenCalled()
})
