import { afterEach, expect, it, vi } from 'vitest'
import { SavedRelayFallback } from './saved-relay-fallback.js'

afterEach(() => vi.useRealTimers())

const login = [{ urls: 'turns:room.example:443', username: 'temporary', credential: 'guest' }]
const renewed = [{ ...login[0]!, username: 'renewed' }]
function setup(tryStandby?: (pc: RTCPeerConnection) => boolean) {
  vi.useFakeTimers()
  const apply = vi.fn(), request = vi.fn(async () => true)
  const connections: RTCPeerConnection[] = []
  const fallback = new SavedRelayFallback(request, apply, () => connections, tryStandby)
  fallback.setJoin('active')
  const peer = (device?: string) => {
    const pc = Object.assign(new EventTarget(), {
      signalingState: 'stable', connectionState: 'new',
      currentLocalDescription: {}, currentRemoteDescription: {},
      localDescription: { sdp: 'a=ice-ufrag:primary' },
    }) as unknown as RTCPeerConnection
    connections.push(pc)
    fallback.watch(pc, device)
    return pc
  }
  return { peer, fallback, apply, request }
}

it.each([true, false])('waits for the standby to negotiate before offering a room login (connected %s)', async connected => {
  const standby = vi.fn().mockReturnValueOnce(true).mockReturnValue(false)
  const { peer, fallback, apply, request } = setup(standby)
  fallback.update(login)
  fallback.setJoin(undefined)
  const pc = peer('visitor')
  await vi.advanceTimersByTimeAsync(5000)
  expect(standby).not.toHaveBeenCalled()
  fallback.setJoin('here')
  expect(standby).toHaveBeenCalledExactlyOnceWith(pc)
  // The primary's old state is still visible before the restart.
  pc.dispatchEvent(new Event('icegatheringstatechange'))
  await vi.advanceTimersByTimeAsync(5000)
  expect(request).not.toHaveBeenCalled()
  Object.assign(pc, { signalingState: 'have-local-offer', localDescription: { sdp: 'a=ice-ufrag:standby' } })
  pc.dispatchEvent(new Event('signalingstatechange'))
  await vi.advanceTimersByTimeAsync(5000)
  expect(request).not.toHaveBeenCalled()
  Object.assign(pc, { signalingState: 'stable', iceGatheringState: 'complete' })
  pc.dispatchEvent(new Event('signalingstatechange'))
  await vi.advanceTimersByTimeAsync(2999)
  expect(request).not.toHaveBeenCalled()
  if (connected) {
    Object.assign(pc, { connectionState: 'connected' })
    pc.dispatchEvent(new Event('connectionstatechange'))
  }
  await vi.advanceTimersByTimeAsync(1)
  expect(request).toHaveBeenCalledTimes(connected ? 0 : 1)
  expect(apply).toHaveBeenCalledTimes(connected ? 0 : 1)
})

it('keeps a working saved server and upgrades only the stalled pair, including at renewal', async () => {
  const { peer, fallback, apply, request } = setup()
  const good = peer(), stuck = peer()
  fallback.update(login)
  Object.assign(good, { connectionState: 'connected' })
  good.dispatchEvent(new Event('connectionstatechange'))
  await vi.advanceTimersByTimeAsync(2999)
  expect(apply).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(request).toHaveBeenCalledTimes(1)
  expect(apply).toHaveBeenCalledExactlyOnceWith(stuck, login)
  fallback.update(renewed)
  expect(apply).toHaveBeenLastCalledWith(stuck, renewed)
  Object.assign(stuck, { signalingState: 'closed' })
  fallback.update([])
  expect(apply).toHaveBeenCalledTimes(2)
})

it('restarts a failed transport when the room login arrives before its replacement', async () => {
  const { peer, fallback, apply } = setup()
  const failed = peer('rowan')
  Object.assign(failed, { connectionState: 'failed' })
  failed.dispatchEvent(new Event('connectionstatechange'))
  await vi.advanceTimersByTimeAsync(3000)
  fallback.update(login)
  expect(apply).toHaveBeenCalledExactlyOnceWith(failed, login)
  expect(fallback.forPeer('active', 'rowan')).toBe(login)
})

it('uses the room relay promptly when gathering finished without a single candidate', async () => {
  const { peer, fallback, request, apply } = setup()
  const pc = peer()
  fallback.update(login)
  Object.assign(pc, { iceGatheringState: 'complete', currentLocalDescription: { sdp: 'v=0\\r\\n' } })
  pc.dispatchEvent(new Event('icegatheringstatechange'))
  await vi.advanceTimersByTimeAsync(10)
  expect(request).toHaveBeenCalledTimes(1)
  expect(apply).toHaveBeenCalledExactlyOnceWith(pc, login)
  await vi.advanceTimersByTimeAsync(5000)
  expect(request).toHaveBeenCalledTimes(1)
})

it('waits for an answer and a login and does not replace a saved route that connected in the meantime', async () => {
  const { peer, fallback, apply, request } = setup()
  const answered = peer(), closed = peer()
  Object.assign(answered, { signalingState: 'have-local-offer', currentRemoteDescription: null })
  Object.assign(closed, { signalingState: 'closed' })
  await vi.advanceTimersByTimeAsync(5000)
  expect(request).not.toHaveBeenCalled()
  Object.assign(answered, { signalingState: 'stable', currentRemoteDescription: {} })
  answered.dispatchEvent(new Event('signalingstatechange'))
  await vi.advanceTimersByTimeAsync(3000)
  expect(request).toHaveBeenCalledTimes(1)
  Object.assign(answered, { connectionState: 'connected' })
  fallback.update(login)
  expect(apply).not.toHaveBeenCalled()
})

it('keeps a replacement on the working fallback only within the same call and device', async () => {
  const { peer, fallback } = setup()
  fallback.update(login)
  expect(fallback.forPeer('first', 'guest')).toBeUndefined()
  peer('guest')
  await vi.advanceTimersByTimeAsync(3000)
  expect(fallback.forPeer('first', 'guest')).toBe(login)
  expect(fallback.forPeer('first', 'someone-else')).toBeUndefined()
  expect(fallback.forPeer('next', 'guest')).toBeUndefined()
})

it('carries an incoming offer across the Join button without using the room server before the press', async () => {
  const { peer, fallback, request, apply } = setup()
  fallback.setJoin(undefined)
  const waiting = peer('visitor')
  await vi.advanceTimersByTimeAsync(3000)
  expect(request).not.toHaveBeenCalled()
  fallback.setJoin('joined')
  await vi.advanceTimersByTimeAsync(0)
  expect(request).toHaveBeenCalledExactlyOnceWith('joined')
  fallback.update(login)
  expect(apply).toHaveBeenCalledExactlyOnceWith(waiting, login)
})

it('does not install a held login ahead of a decision or carry a late approval to the next call', async () => {
  const { peer, fallback, request, apply } = setup()
  let approve!: (yes: boolean) => void
  request.mockImplementationOnce(() => new Promise(resolve => { approve = resolve }))
  fallback.update(login)
  const waiting = peer('visitor')
  peer('other')
  await vi.advanceTimersByTimeAsync(3000)
  expect(request).toHaveBeenCalledTimes(1)
  expect(apply).not.toHaveBeenCalled()
  fallback.update(renewed)
  expect(apply).not.toHaveBeenCalled()
  request.mockResolvedValue(false)
  fallback.setJoin('different')
  approve(true)
  await vi.advanceTimersByTimeAsync(0)
  expect(apply).not.toHaveBeenCalled()
  expect(fallback.forPeer('different', 'visitor')).toBeUndefined()
  expect(waiting.connectionState).toBe('new')
})

it('rechecks a late named offer for a waiting pair, once and only in the requesting call', async () => {
  const { peer, fallback, apply, request } = setup()
  const stalled = peer()
  await vi.advanceTimersByTimeAsync(3000)
  expect(request).toHaveBeenCalledTimes(1)
  fallback.offerArrived('previous')
  expect(request).toHaveBeenCalledTimes(1)
  request.mockResolvedValueOnce(false)
  fallback.offerArrived('active')
  fallback.offerArrived('active')
  await vi.advanceTimersByTimeAsync(0)
  expect(request).toHaveBeenCalledTimes(2)
  // An explicit refusal is final for this call.
  fallback.offerArrived('active')
  fallback.update(login)
  expect(request).toHaveBeenCalledTimes(2)
  expect(apply).not.toHaveBeenCalled()
  fallback.setJoin('next')
  await vi.advanceTimersByTimeAsync(0)
  expect(apply).toHaveBeenCalledExactlyOnceWith(stalled, login)
})

it('asks on the next attempt when a named offer arrives between attempts', async () => {
  const { peer, fallback, request } = setup()
  const gaveUp = peer()
  await vi.advanceTimersByTimeAsync(3000)
  expect(request).toHaveBeenCalledTimes(1)
  // Nothing was on offer, and the pair ran out of routes and closed.
  Object.assign(gaveUp, { signalingState: 'closed' })
  expect(fallback.offerArrived('active')).toBe(true)
  // A repeated announcement starts no further attempt.
  expect(fallback.offerArrived('active')).toBe(false)
  expect(request).toHaveBeenCalledTimes(1)
  peer()
  await vi.advanceTimersByTimeAsync(3000)
  expect(request).toHaveBeenCalledTimes(2)
})

it('does not ask about a late host if the saved route started working', async () => {
  const { peer, fallback, request } = setup()
  const recovered = peer()
  await vi.advanceTimersByTimeAsync(3000)
  Object.assign(recovered, { connectionState: 'connected' })
  fallback.offerArrived('active')
  expect(request).toHaveBeenCalledTimes(1)
})

it('takes a late room login, then drops it when the room withdraws it', async () => {
  const { peer, fallback, apply } = setup()
  const pc = peer()
  await vi.advanceTimersByTimeAsync(3000)
  expect(apply).not.toHaveBeenCalled()
  fallback.update(login)
  expect(apply).toHaveBeenCalledExactlyOnceWith(pc, login)
  Object.assign(pc, { connectionState: 'connected' })
  fallback.update([])
  expect(apply).toHaveBeenLastCalledWith(pc, [])
})
