import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { REMOVAL_CONFIRM_MS, RemovalRequests } from './removal-requests.js'

const bob = 'b'.repeat(64), carol = 'c'.repeat(64)

function rig() {
  const removed = new Set<string>()
  const room = { keeperHere: true, open: true }
  const onUnconfirmed = vi.fn()
  const requests = new RemovalRequests({ removed: (p) => removed.has(p), keeperHere: () => room.keeperHere, open: () => room.open, onUnconfirmed })
  return { removed, room, onUnconfirmed, requests }
}

describe('removals asked of a keeper', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('says nothing about a removal the room confirms in time', () => {
    const { removed, onUnconfirmed, requests } = rig()
    requests.asked(bob, 'Bob')
    expect(requests.state(bob)).toBe('waiting')
    removed.add(bob)
    expect(requests.settle()).toEqual([{ label: 'Bob', told: false }])
    vi.advanceTimersByTime(REMOVAL_CONFIRM_MS * 2)
    expect(onUnconfirmed).not.toHaveBeenCalled()
    expect(requests.pending()).toEqual([])
  })

  it('counts a removal nobody reported as done when the time is up', () => {
    const { removed, onUnconfirmed, requests } = rig()
    requests.asked(bob, 'Bob')
    removed.add(bob)
    vi.advanceTimersByTime(REMOVAL_CONFIRM_MS)
    expect(onUnconfirmed).not.toHaveBeenCalled()
    expect(requests.state(bob)).toBeUndefined()
  })

  it('says once that a removal was not confirmed, and settles it if it lands late', () => {
    const { removed, onUnconfirmed, requests } = rig()
    requests.asked(bob, 'Bob')
    vi.advanceTimersByTime(REMOVAL_CONFIRM_MS - 1)
    expect(onUnconfirmed).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(onUnconfirmed).toHaveBeenCalledOnce()
    expect(requests.untold()).toEqual(['Bob'])
    expect(requests.untold()).toEqual([])
    expect(requests.pending()).toEqual([{ participant: bob, label: 'Bob', state: 'unconfirmed' }])
    removed.add(bob)
    expect(requests.settle()).toEqual([{ label: 'Bob', told: true }])
    expect(requests.pending()).toEqual([])
  })

  it('waits afresh when asked again, and says it again if that fails too', () => {
    const { onUnconfirmed, requests } = rig()
    requests.asked(bob, 'Bob')
    vi.advanceTimersByTime(REMOVAL_CONFIRM_MS)
    requests.untold()
    requests.asked(bob, 'Bob')
    expect(requests.state(bob)).toBe('waiting')
    vi.advanceTimersByTime(REMOVAL_CONFIRM_MS)
    expect(onUnconfirmed).toHaveBeenCalledTimes(2)
    expect(requests.untold()).toEqual(['Bob'])
  })

  it('restarts the one wait when asked twice before the time is up', () => {
    const { onUnconfirmed, requests } = rig()
    requests.asked(bob, 'Bob')
    vi.advanceTimersByTime(REMOVAL_CONFIRM_MS / 2)
    requests.asked(bob, 'Bob')
    vi.advanceTimersByTime(REMOVAL_CONFIRM_MS - 1)
    expect(onUnconfirmed).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(onUnconfirmed).toHaveBeenCalledOnce()
  })

  it('gives a keeper that was away its full time once it is back', () => {
    const { room, onUnconfirmed, requests } = rig()
    room.keeperHere = false
    requests.asked(bob, 'Bob')
    vi.advanceTimersByTime(REMOVAL_CONFIRM_MS * 5.5)
    expect(onUnconfirmed).not.toHaveBeenCalled()
    room.keeperHere = true
    vi.advanceTimersByTime(REMOVAL_CONFIRM_MS / 2)
    expect(onUnconfirmed).not.toHaveBeenCalled()
    vi.advanceTimersByTime(REMOVAL_CONFIRM_MS)
    expect(onUnconfirmed).toHaveBeenCalledOnce()
  })

  it('does not excuse a keeper that heard the request and then left', () => {
    const { room, onUnconfirmed, requests } = rig()
    requests.asked(bob, 'Bob')
    room.keeperHere = false
    vi.advanceTimersByTime(REMOVAL_CONFIRM_MS)
    expect(onUnconfirmed).toHaveBeenCalledOnce()
  })

  it('keeps two people apart', () => {
    const { removed, requests } = rig()
    requests.asked(bob, 'Bob')
    requests.asked(carol, 'Carol')
    removed.add(carol)
    expect(requests.settle()).toEqual([{ label: 'Carol', told: false }])
    vi.advanceTimersByTime(REMOVAL_CONFIRM_MS)
    expect(requests.untold()).toEqual(['Bob'])
  })

  it('says nothing for somebody already removed', () => {
    const { removed, requests } = rig()
    removed.add(bob)
    requests.asked(bob, 'Bob')
    expect(requests.pending()).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([['here', true], ['away', false]])('stops once the room is left, with its keeper %s', (_, keeperHere) => {
    const { room, onUnconfirmed, requests } = rig()
    room.keeperHere = keeperHere
    requests.asked(bob, 'Bob')
    room.open = false
    vi.advanceTimersByTime(REMOVAL_CONFIRM_MS)
    expect(onUnconfirmed).not.toHaveBeenCalled()
    expect(requests.pending()).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })
})
