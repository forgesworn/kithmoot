import { afterEach, expect, it, vi } from 'vitest'
import type { RTCPeerConnectionLike } from '../../src/peer.js'
import { ROTATION_PROOF_MAX_MS } from '../../src/node-call-rotation.js'
import { relayLoginDelayMs, SpryRenewals } from './spry-renewal.js'

function fixture() {
  vi.useFakeTimers()
  const renewals = new SpryRenewals()
  const selected = { id: 'local', type: 'local-candidate', candidateType: 'relay', usernameFragment: 'old' }
  const pc = Object.assign(new EventTarget(), {
    localDescription: { sdp: 'a=ice-ufrag:old' },
    currentRemoteDescription: {},
    signalingState: 'stable', connectionState: 'connected',
    getStats: async () => [
      { id: 'transport', type: 'transport', selectedCandidatePairId: 'pair' },
      { id: 'pair', type: 'candidate-pair', localCandidateId: selected.id },
      selected,
    ],
  })
  const restart = vi.fn(), settled = vi.fn(), rebuild = vi.fn()
  renewals.register(pc as unknown as RTCPeerConnectionLike, restart, settled, rebuild, true)
  const renewAfter = (wait: number, relayOnly = true, previous?: RTCIceServer[]) =>
    renewals.renew(pc as unknown as RTCPeerConnection, wait, relayOnly, previous)
  const renew = (defer = false, relayOnly = true) => renewAfter(defer ? 2000 : 0, relayOnly)
  const signal = (state: string) => {
    pc.signalingState = state
    pc.dispatchEvent(new Event('signalingstatechange'))
  }
  const cancel = () => renewals.cancel(pc as unknown as RTCPeerConnection)
  return { pc, selected, restart, settled, rebuild, signal, renew, renewAfter, cancel }
}

afterEach(() => { vi.useRealTimers() })

it('separates connected restart offers even when the two logins arrive two seconds apart', () => {
  const first = '0123'.padEnd(64, '0'), second = 'abce'.padEnd(64, '0')
  // Shared examples with Android, including the wrap to the next cycle.
  expect(relayLoginDelayMs(first, second, true, 5_500)).toBe(6_773)
  expect(relayLoginDelayMs(second, first, true, 5_500)).toBe(2_773)
  for (const split of [-5_000, -2_000, 0, 2_000, 3_500, 8_000]) {
    const a = 10_000, b = a + split
    const left = relayLoginDelayMs(first, second, true, a), right = relayLoginDelayMs(second, first, true, b)
    expect(Math.abs((a + left) - (b + right))).toBeGreaterThanOrEqual(4_000)
    expect(ROTATION_PROOF_MAX_MS - Math.max(left, right)).toBeGreaterThan(6_000)
  }
  expect(relayLoginDelayMs(first, second, false, 5_500)).toBe(2_000)
  expect(relayLoginDelayMs(second, first, false, 5_500)).toBe(0)
})

it('lets a restart from a later login move both ends before offering again', async () => {
  const f = fixture()
  f.renewAfter(6_773)
  await vi.advanceTimersByTimeAsync(4_100)
  expect(f.restart).not.toHaveBeenCalled()
  f.pc.localDescription.sdp = 'a=ice-ufrag:remote'
  f.signal('stable')
  f.selected.usernameFragment = 'remote'
  await vi.advanceTimersByTimeAsync(ROTATION_PROOF_MAX_MS)
  expect(f.settled).toHaveBeenCalledOnce()
  expect(f.restart).not.toHaveBeenCalled()
  expect(f.rebuild).not.toHaveBeenCalled()
})

it('waits for stable signalling, then rearms recovery only on the new selected relay', async () => {
  const f = fixture()
  f.signal('have-local-offer')
  expect(f.renew()).toBe(true)
  await vi.advanceTimersByTimeAsync(1500)
  expect(f.restart).not.toHaveBeenCalled()
  f.signal('stable')
  await vi.advanceTimersByTimeAsync(1000)
  expect(f.restart).toHaveBeenCalledOnce()
  f.pc.localDescription.sdp = 'a=ice-ufrag:new'
  f.signal('stable')
  await vi.advanceTimersByTimeAsync(1000)
  expect(f.settled).not.toHaveBeenCalled()
  f.selected.usernameFragment = 'new'
  await vi.advanceTimersByTimeAsync(ROTATION_PROOF_MAX_MS)
  expect(f.settled).toHaveBeenCalledOnce()
  expect(f.rebuild).not.toHaveBeenCalled()
})

it('accepts a proven remote restart during the stagger without sending a second offer', async () => {
  const f = fixture()
  f.renew(true)
  f.pc.localDescription.sdp = 'a=ice-ufrag:new'
  f.signal('stable')
  f.selected.usernameFragment = 'new'
  await vi.advanceTimersByTimeAsync(ROTATION_PROOF_MAX_MS)
  expect(f.restart).not.toHaveBeenCalled()
  expect(f.settled).toHaveBeenCalledOnce()
  expect(f.rebuild).not.toHaveBeenCalled()
})

function previousLogin(seconds: number): RTCIceServer {
  return { urls: 'turns:relay.example:443?transport=tcp',
    username: String(Math.floor(Date.now() / 1000) + seconds) + ':' + 'a'.repeat(24) }
}

it('gives a late staggered restart time to prove a selected relay while the previous login remains valid', async () => {
  // In a six-way TLS call one side offered 7.7 s into the 14 s window.
  // A healthy pair still waiting for proof was replaced 6.3 s later.
  const f = fixture()
  f.renewAfter(7_700, true, [previousLogin(80)])
  await vi.advanceTimersByTimeAsync(7_700)
  expect(f.restart).toHaveBeenCalledOnce()
  f.pc.localDescription.sdp = 'a=ice-ufrag:fresh'
  f.signal('stable')
  await vi.advanceTimersByTimeAsync(7_000)
  expect(f.rebuild).not.toHaveBeenCalled()
  expect(f.settled).not.toHaveBeenCalled()
  f.selected.usernameFragment = 'fresh'
  await vi.advanceTimersByTimeAsync(7_000)
  expect(f.settled).toHaveBeenCalledOnce()
  expect(f.rebuild).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

it.each(['unknown', 'short', 'stuck', 'disconnected'])('retains a hard fallback for a staggered restart with a %s route', async reason => {
  const f = fixture()
  const previous = [previousLogin(80)]
  if (reason === 'short') previous.push(previousLogin(35))
  if (reason === 'unknown') previous.push({ urls: 'turn:relay.example', username: 'manual' })
  if (reason === 'disconnected') f.pc.connectionState = 'disconnected'
  f.renewAfter(7_700, true, previous)
  const wait = ROTATION_PROOF_MAX_MS + (reason === 'stuck' ? 7_700 + 2 * ROTATION_PROOF_MAX_MS : 0)
  await vi.advanceTimersByTimeAsync(wait - 1)
  expect(f.rebuild).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(f.rebuild).toHaveBeenCalledOnce()
  expect(f.settled).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

it('keeps a working relay while several delayed answers arrive and still requires proof', async () => {
  const f = fixture()
  f.renewAfter(2_000, true, [previousLogin(80)])
  await vi.advanceTimersByTimeAsync(2_000)
  f.pc.localDescription.sdp = 'a=ice-ufrag:fresh'
  f.signal('have-local-offer')
  await vi.advanceTimersByTimeAsync(26_000)
  expect(f.rebuild).not.toHaveBeenCalled()
  f.signal('stable')
  await vi.advanceTimersByTimeAsync(2_000)
  expect(f.settled).not.toHaveBeenCalled()
  f.selected.usernameFragment = 'fresh'
  await vi.advanceTimersByTimeAsync(1_000)
  expect(f.settled).toHaveBeenCalledOnce()
  expect(f.rebuild).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

it('leaves the handover margin on the earliest old login even during a slow renewal', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1_000_000)
  const f = fixture()
  f.renewAfter(6_000, true, [previousLogin(80), previousLogin(55)])
  await vi.advanceTimersByTimeAsync(29_999)
  expect(f.rebuild).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(f.rebuild).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it('stops extending a renewal if the old connection is no longer carrying the call', async () => {
  const f = fixture()
  f.renewAfter(1_000, true, [previousLogin(80)])
  await vi.advanceTimersByTimeAsync(23_000)
  expect(f.rebuild).not.toHaveBeenCalled()
  f.pc.connectionState = 'disconnected'
  f.pc.dispatchEvent(new Event('connectionstatechange'))
  expect(f.rebuild).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it('does not accept a rollback to the old current description as proof of a new login', async () => {
  const f = fixture()
  Object.assign(f.pc, { currentLocalDescription: { sdp: 'a=ice-ufrag:old' } })
  f.pc.localDescription.sdp = 'a=ice-ufrag:pending'
  f.signal('have-local-offer')
  f.renew()
  f.pc.localDescription.sdp = 'a=ice-ufrag:old'
  f.signal('stable')
  await vi.advanceTimersByTimeAsync(ROTATION_PROOF_MAX_MS)
  expect(f.settled).not.toHaveBeenCalled()
  expect(f.restart).toHaveBeenCalledOnce()
  expect(f.rebuild).toHaveBeenCalledOnce()
})

it('cancels a queued restart and a pending replacement on relay withdrawal', async () => {
  const f = fixture()
  f.renewAfter(7_700, true, [previousLogin(80)])
  f.cancel()
  await vi.advanceTimersByTimeAsync(30_000)
  expect(f.restart).not.toHaveBeenCalled()
  f.renew()
  await vi.advanceTimersByTimeAsync(1_000)
  expect(f.restart).toHaveBeenCalledOnce()
  f.cancel()
  await vi.advanceTimersByTimeAsync(30_000)
  expect(f.rebuild).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

it('replaces a stranded connection once and cancels superseded or closed work', async () => {
  const f = fixture()
  f.renew()
  f.renew()
  f.selected.candidateType = 'host'
  f.pc.localDescription.sdp = 'a=ice-ufrag:new'
  f.selected.usernameFragment = 'new'
  await vi.advanceTimersByTimeAsync(ROTATION_PROOF_MAX_MS)
  expect(f.settled).not.toHaveBeenCalled()
  expect(f.rebuild).toHaveBeenCalledOnce()
  f.renew()
  f.signal('closed')
  await vi.advanceTimersByTimeAsync(ROTATION_PROOF_MAX_MS)
  expect(f.rebuild).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it('moves a relayed call that may also go direct', async () => {
  const f = fixture()
  expect(f.renew(false, false)).toBe(true)
  await vi.advanceTimersByTimeAsync(0)
  expect(f.restart).toHaveBeenCalledOnce()
  f.pc.localDescription.sdp = 'a=ice-ufrag:new'
  f.signal('stable')
  f.selected.usernameFragment = 'new'
  await vi.advanceTimersByTimeAsync(ROTATION_PROOF_MAX_MS)
  expect(f.settled).toHaveBeenCalledOnce()
  expect(f.rebuild).not.toHaveBeenCalled()
})

it('leaves a direct call alone', async () => {
  const f = fixture()
  f.selected.candidateType = 'host'
  f.renew(false, false)
  await vi.advanceTimersByTimeAsync(ROTATION_PROOF_MAX_MS)
  expect(f.restart).not.toHaveBeenCalled()
  expect(f.settled).not.toHaveBeenCalled()
  expect(f.rebuild).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

it('accepts a move from the relay to a direct route, and never rebuilds on a route it cannot see', async () => {
  const f = fixture()
  f.renew(false, false)
  await vi.advanceTimersByTimeAsync(0)
  expect(f.restart).toHaveBeenCalledOnce()
  f.selected.candidateType = 'srflx'
  await vi.advanceTimersByTimeAsync(ROTATION_PROOF_MAX_MS)
  expect(f.settled).toHaveBeenCalledOnce()
  expect(f.rebuild).not.toHaveBeenCalled()

  const blind = fixture()
  blind.pc.getStats = async () => []
  blind.renew(false, false)
  await vi.advanceTimersByTimeAsync(ROTATION_PROOF_MAX_MS)
  expect(blind.restart).toHaveBeenCalledOnce()
  expect(blind.rebuild).not.toHaveBeenCalled()
})

it('rebuilds a call still on the old login when it may also go direct', async () => {
  const f = fixture()
  f.renew(false, false)
  await vi.advanceTimersByTimeAsync(ROTATION_PROOF_MAX_MS)
  expect(f.restart).toHaveBeenCalledOnce()
  expect(f.rebuild).toHaveBeenCalledOnce()
})

it('leaves an ordinary connection to offer by itself', () => {
  const renewals = new SpryRenewals()
  const pc = new EventTarget()
  renewals.register(pc as unknown as RTCPeerConnectionLike, vi.fn(), vi.fn(), vi.fn())
  expect(renewals.renew(pc as unknown as RTCPeerConnection, 0, false)).toBe(false)
})
