import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { assertWerift, keepRoute, replaceLogin, type IceConnection, type IceProtocol } from './ice.js'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

const packet = Buffer.from('packet')
function pair(type = 'relay', remote = 'relay', port = 1000) {
  const protocol = { turn: {}, localCandidate: { type, port }, sendData: vi.fn(async () => {}), close: vi.fn(async () => {}) }
  return { protocol, localCandidate: protocol.localCandidate, remoteCandidate: { type: remote, port: 2000 }, remoteAddr: ['relay', 2000] }
}
/** Werift's own behaviour at a restart: forget the pair at once. */
function connection() {
  const sent = vi.fn(async (_: Buffer) => {}), checked = vi.fn()
  const value = {
    nominated: undefined as ReturnType<typeof pair> | undefined, consent: true, state: 'connected', localUsername: 'one', remoteUsername: 'far',
    localCandidates: [] as unknown[], protocols: [] as IceProtocol[], options: { forceTurn: true, turnTransport: 'udp', turnUsername: '100:a', turnPassword: 'x' },
    async restart() { this.nominated = undefined; this.localUsername = 'two' },
    resetNominatedPair() { this.nominated = undefined },
    send: sent, checkIncoming: checked, canSendApplicationData() { return !!this.nominated && this.consent },
  }
  const refuse = vi.fn(), kept = keepRoute(value as unknown as IceConnection, refuse)
  const send = () => (value as unknown as IceConnection).send(packet)
  return { value, sent, checked, refuse, kept, send }
}
const check = (name: string) => ({ getAttributeValue: () => name + ':far' })

it('runs on the one library version it was written for', () => { expect(assertWerift).not.toThrow() })

it('sends nothing before there is a relay at both ends', async () => {
  for (const [local, remote] of [['host', 'relay'], ['relay', 'host'], ['srflx', 'relay'], ['relay', 'prflx']]) {
    const { value, sent, refuse, send } = connection()
    await send()
    value.nominated = pair(local, remote)
    await send(); await send()
    expect(sent).not.toHaveBeenCalled()
    expect(refuse).toHaveBeenCalledOnce()
  }
})

it('keeps sending on the pair in use until its replacement has consent, and never longer than five seconds', async () => {
  const { value, sent, kept, send } = connection(), first = value.nominated = pair()
  await send()
  await value.restart()
  await send()
  expect(first.protocol.sendData).toHaveBeenCalledExactlyOnceWith(packet, first.remoteAddr)
  // A new pair without consent does not take over.
  const second = value.nominated = pair('relay', 'relay', 1001)
  value.consent = false
  await send()
  expect(first.protocol.sendData).toHaveBeenCalledTimes(2)
  value.consent = true
  await send()
  expect(sent).toHaveBeenCalledTimes(2)
  expect(kept.holding).toBe(false)
  await value.restart()
  await vi.advanceTimersByTimeAsync(4999)
  await send()
  expect(second.protocol.sendData).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(1)
  await send()
  expect(second.protocol.sendData).toHaveBeenCalledOnce()
  expect(kept.counts).toEqual({ held: 3, stale: 0 })
})

it('holds only a pair that has already been checked and used', async () => {
  const { value, kept, send } = connection(), first = value.nominated = pair('host')
  await value.restart()
  await send()
  expect(kept.holding).toBe(false)
  expect(first.protocol.sendData).not.toHaveBeenCalled()
  // Nor does a closed connection keep an old route.
  const next = connection(), used = next.value.nominated = pair()
  await next.send()
  await next.value.restart()
  next.value.state = 'closed'
  await next.send()
  expect(used.protocol.sendData).not.toHaveBeenCalled()
  expect(next.kept.holding).toBe(false)
})

it('refuses a replacement pair that is not a relay even while the old one is held', async () => {
  const { value, sent, refuse, kept, send } = connection()
  value.nominated = pair()
  await send()
  await value.restart()
  value.nominated = pair('relay', 'srflx')
  await send()
  expect(refuse).toHaveBeenCalledOnce()
  expect(kept.holding).toBe(false)
  expect(sent).toHaveBeenCalledOnce()
})

it('selects nothing from a check that used the previous credentials', async () => {
  const { value, checked, kept } = connection(), c = value as unknown as IceConnection
  c.checkIncoming(check('one'), 'address', 'protocol')
  await value.restart()
  c.checkIncoming(check('one'), 'address', 'protocol')
  c.checkIncoming(check('two'), 'address', 'protocol')
  expect(checked).toHaveBeenCalledTimes(2)
  expect(kept.counts.stale).toBe(1)
})

it('takes a new login without closing the allocation still in use, and proves the new one is on offer', async () => {
  const { value, kept, send } = connection(), old = value.nominated = pair(), c = value as unknown as IceConnection
  value.protocols = [old.protocol]
  await send()
  const login = { username: '200:b', credential: 'y' }
  const replaced = await replaceLogin(() => { void value.restart() }, c, kept, login)
  expect(value.options).toMatchObject({ turnUsername: '200:b', turnPassword: 'y' })
  expect(old.protocol.close).not.toHaveBeenCalled()
  expect(replaced).toThrow('Missing replacement relay')
  const fresh = pair('relay', 'relay', 1001)
  Object.assign(fresh.localCandidate, { ufrag: 'two' })
  value.protocols.push(fresh.protocol)
  value.localCandidates = [fresh.localCandidate]
  expect(replaced).not.toThrow()
  value.nominated = fresh
  await send()
  expect(old.protocol.close).toHaveBeenCalledOnce()
})

it('refuses the same login, an older one, or an allocation it did not expect', async () => {
  for (const mode of ['same', 'older', 'none', 'direct', 'policy']) {
    const { value, kept } = connection(), old = pair(), restart = vi.fn()
    value.protocols = mode === 'none' ? [] : [old.protocol]
    if (mode === 'direct') old.localCandidate.type = 'host'
    if (mode === 'policy') value.options.forceTurn = false
    const username = mode === 'same' ? '100:a' : mode === 'older' ? '99:b' : '200:b'
    await expect(replaceLogin(restart, value as unknown as IceConnection, kept, { username, credential: 'y' })).rejects.toThrow('Unexpected relay login')
    expect(restart).not.toHaveBeenCalled()
    expect(value.options.turnUsername).toBe('100:a')
  }
})
