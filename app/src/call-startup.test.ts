import { afterEach, expect, it, vi } from 'vitest'
import type { RoomSession } from '../../src/session.js'
import { JOIN_SLOW_MS, JOIN_WAIT_LIMIT_MS, JoinProgress, joinOutcomeMessage, joinStopped, waitForExistingCall } from './call-startup.js'

afterEach(() => vi.useRealTimers())

it('lets a returning guest join the call announced after room admission', async () => {
  vi.useFakeTimers()
  const stop = vi.fn()
  let notify = () => {}, present = false
  const session = { closed: false, calls: () => present ? [{}] : [], onChange: (cb: () => void) => { notify = cb; return stop } } as unknown as RoomSession
  let ready = false
  const opening = waitForExistingCall(session, Date.now() + 2500).then(() => { ready = true })
  await vi.advanceTimersByTimeAsync(200)
  expect(ready).toBe(false)
  present = true; notify()
  await opening
  expect(ready).toBe(true)
  expect(stop).toHaveBeenCalledTimes(1)
  expect(vi.getTimerCount()).toBe(0)
})

it('bounds the wait for a first caller and releases the presence listener', async () => {
  vi.useFakeTimers()
  const stop = vi.fn()
  const session = { closed: false, calls: () => [], onChange: () => stop } as unknown as RoomSession
  const opening = waitForExistingCall(session, Date.now() + 2500)
  await vi.advanceTimersByTimeAsync(2500)
  await opening
  expect(stop).toHaveBeenCalledTimes(1)
})

const progress = () => {
  const slow: string[] = []
  return { slow, join: new JoinProgress({ slow: message => { slow.push(message) }, stalled: message => new Error(message) }) }
}

it('says nothing about a join that waits no longer than an ordinary one', async () => {
  vi.useFakeTimers()
  const { slow, join } = progress()
  const work = join.wait('servers', new Promise<string>(resolve => setTimeout(() => resolve('ready'), 2500)))
  await vi.advanceTimersByTimeAsync(2500)
  await expect(work).resolves.toBe('ready')
  await vi.advanceTimersByTimeAsync(JOIN_WAIT_LIMIT_MS)
  expect(slow).toEqual([])
  expect(vi.getTimerCount()).toBe(0)
})

it('counts the waits of one join together before calling it slow, and nothing between them', async () => {
  vi.useFakeTimers()
  const { slow, join } = progress()
  const after = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
  const first = join.wait('servers', after(2000))
  await vi.advanceTimersByTimeAsync(2000); await first
  // The person takes a minute over a question.
  await vi.advanceTimersByTimeAsync(60_000)
  expect(slow).toEqual([])
  const second = join.wait('announce', after(5000), { bounded: true })
  await vi.advanceTimersByTimeAsync(JOIN_SLOW_MS - 2000 - 1)
  expect(slow).toEqual([])
  await vi.advanceTimersByTimeAsync(1)
  expect(slow).toEqual(["Still joining the call. Waiting for the room's relay to confirm…"])
  await vi.advanceTimersByTimeAsync(5000); await second
})

it('ends a wait that never answers, and says what it was waiting for', async () => {
  vi.useFakeTimers()
  const { join } = progress()
  const stuck = expect(join.wait('relay', new Promise<void>(() => {}))).rejects.toThrow('no answer from the call relay')
  await vi.advanceTimersByTimeAsync(JOIN_WAIT_LIMIT_MS)
  await stuck
  expect(join.stage).toBe('relay')
  expect(vi.getTimerCount()).toBe(0)
})

it('never abandons the announcement, which has a limit of its own', async () => {
  vi.useFakeTimers()
  const { join } = progress()
  let ended = false
  void join.wait('announce', new Promise<void>(() => {}), { bounded: true }).finally(() => { ended = true })
  await vi.advanceTimersByTimeAsync(JOIN_WAIT_LIMIT_MS * 2)
  expect(ended).toBe(false)
})

it('stays quiet about a join that has already ended', async () => {
  vi.useFakeTimers()
  const { slow, join } = progress()
  void join.wait('relay', new Promise<void>(() => {})).catch(() => {})
  join.end()
  await vi.advanceTimersByTimeAsync(JOIN_SLOW_MS)
  expect(slow).toEqual([])
})

it('speaks only where the person did not stop the join and nothing else says so', () => {
  for (const quiet of ['joined', 'already-on', 'declined', 'signer', 'left', 'share-ended'] as const) expect(joinOutcomeMessage(quiet)).toBeUndefined()
  for (const said of ['docked', 'updating', 'interrupted'] as const) expect(joinOutcomeMessage(said)).toBeTruthy()
})

it('tells a person leaving from a room that reconnected underneath them', () => {
  expect(joinStopped({ sameRoom: true, sameSession: true, left: true })).toBe('left')
  expect(joinStopped({ sameRoom: false, sameSession: false, left: true })).toBe('left')
  // Reopening the same room ends the old session, which also ends its call.
  expect(joinStopped({ sameRoom: true, sameSession: false, left: true })).toBe('interrupted')
  expect(joinStopped({ sameRoom: true, sameSession: false, left: false })).toBe('interrupted')
})
