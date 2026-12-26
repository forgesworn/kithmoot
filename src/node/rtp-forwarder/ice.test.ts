import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import { networkInterfaces } from 'node:os'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Connection } from 'werift'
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
    localCandidates: [] as unknown[], protocols: [] as IceProtocol[], checkList: [], checkStart() { throw Error('Not expected') }, options: { forceTurn: true, turnTransport: 'udp', turnUsername: '100:a', turnPassword: 'x' },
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

it('keeps sending on the pair in use until its replacement has consent, and never longer than twenty seconds', async () => {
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
  await vi.advanceTimersByTimeAsync(19_999)
  await send()
  expect(second.protocol.sendData).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(1)
  await send()
  expect(second.protocol.sendData).toHaveBeenCalledOnce()
  expect(kept.counts).toEqual({ held: 3, stale: 0, again: 0, early: 0 })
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

it('answers only a check between two descriptions that were exchanged', async () => {
  const { value, kept } = connection(), c = value as unknown as IceConnection
  const answers = (names: string) => c.options.filterStunResponse!({ getAttributeValue: () => names }, 'address', 'protocol')
  expect(answers('one:far')).toBe(true)
  // The member has begun a renewal, and its offer is not here yet.
  expect(answers('one:new')).toBe(false)
  await value.restart()
  value.remoteUsername = ''
  expect(answers('two:')).toBe(false)
  value.remoteUsername = 'new'
  // The route in use, and the new one. Never one end of each.
  expect(['one:far', 'two:new', 'one:new', 'two:far'].map(answers)).toEqual([true, true, false, false])
  expect(kept.counts.early).toBe(4)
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

/** Answers every address question with the same address, so that gathering
 * does not wait for a server that is not there. */
async function addressServer() {
  const socket = createSocket('udp4')
  socket.on('message', (message, from) => {
    const answer = Buffer.concat([Buffer.from([1, 1, 0, 12]), message.subarray(4, 20), Buffer.from([0, 0x20, 0, 8, 0, 1, 0, 9, 1, 2, 3, 4])])
    socket.send(answer, from.port, from.address)
  })
  socket.bind(0, '127.0.0.1')
  await once(socket, 'listening')
  return socket
}

/** Two of werift's own agents over one path, as a relay-only call has. The
 * member hears nothing until it applies the answer, `late` ms into a renewal. */
async function renewal(late: number, stun: number) {
  const address = Object.values(networkInterfaces()).flat().find(a => a?.family === 'IPv4' && !a.internal)!.address
  let applied = true
  const options = { useIpv4: true, useIpv6: false, stunServer: ['127.0.0.1', stun] as [string, number], interfaceAddresses: { udp4: address } }
  const member = new Connection(true, { ...options, filterStunResponse: () => applied }), node = new Connection(false, options)
  const kept = keepRoute(node as unknown as IceConnection, () => {})
  const give = async (from: Connection, to: Connection) => {
    for (const candidate of from.localCandidates.filter(c => c.type === 'host')) await to.addRemoteCandidate(candidate)
    await to.addRemoteCandidate(undefined)
    to.setRemoteParams({ iceLite: false, usernameFragment: from.localUsername, password: from.localPassword })
  }
  const gather = () => Promise.all([member.gatherCandidates(), node.gatherCandidates()])
  try {
    await gather(); await give(member, node); await give(node, member)
    await Promise.all([member.connect(), node.connect()])
    applied = false
    await Promise.all([member.restart(), node.restart()])
    await gather(); await give(member, node)
    void node.connect().catch(() => {})
    await new Promise(r => setTimeout(r, late))
    applied = true
    await give(node, member)
    void member.connect().catch(() => {})
    const began = performance.now()
    while (!node.nominated && performance.now() - began < 3000) await new Promise(r => setTimeout(r, 10))
    return { selected: !!node.nominated, took: performance.now() - began, again: kept.counts.again }
  } finally { await Promise.all([member.close(), node.close()]) }
}

interface Asking {
  buildRequest(of: object): object
  protocols: { localCandidate: { host: string; port: number }; request(message: object, to: [string, number], password: Buffer, tries: number): Promise<unknown> }[]
}
it('keeps answering for the route in use through a renewal, and says nothing to a new one before it is agreed', async () => {
  vi.useRealTimers()
  const server = await addressServer(), stun = server.address().port
  const address = Object.values(networkInterfaces()).flat().find(a => a?.family === 'IPv4' && !a.internal)!.address
  const options = { useIpv4: true, useIpv6: false, stunServer: ['127.0.0.1', stun] as [string, number], interfaceAddresses: { udp4: address } }
  const member = new Connection(true, options), node = new Connection(false, options), kept = keepRoute(node as unknown as IceConnection, () => {})
  const give = async (from: Connection, to: Connection) => {
    for (const candidate of from.localCandidates.filter(c => c.type === 'host')) await to.addRemoteCandidate(candidate)
    await to.addRemoteCandidate(undefined)
    to.setRemoteParams({ iceLite: false, usernameFragment: from.localUsername, password: from.localPassword })
  }
  /** One question to the forwarder, by these names, from the member's own socket. */
  const ask = (names: { local: string; remote: string; password: string }) => {
    const { buildRequest, protocols: [from] } = member as unknown as Asking, { host, port } = (node as unknown as Asking).protocols[0]!.localCandidate
    const request = buildRequest.call(member, { nominate: false, localUsername: names.local, remoteUsername: names.remote, iceControlling: true, localCandidate: from!.localCandidate })
    return from!.request(request, [host, port], Buffer.from(names.password, 'utf8'), 2).then(() => 'answered', () => 'nothing')
  }
  try {
    await Promise.all([member.gatherCandidates(), node.gatherCandidates()]); await give(member, node); await give(node, member)
    await Promise.all([member.connect(), node.connect()])
    const old = { local: member.localUsername, remote: node.localUsername, password: node.localPassword }
    expect(await ask({ ...old, local: 'new' })).toBe('nothing')
    expect(await ask(old)).toBe('answered')
    await node.restart()
    expect(await ask(old)).toBe('answered')
    expect(await ask({ ...old, local: 'new' })).toBe('nothing')
    expect(kept.counts.early).toBeGreaterThan(1)
  } finally { await Promise.all([member.close(), node.close()]); server.close() }
})

it('selects the new route soon after a late answer, whenever that answer comes', async () => {
  vi.useRealTimers()
  // Werift asks at 0, 50, 150, 350 and 750 ms and gives up at 1550.
  const server = await addressServer(), { port } = server.address()
  const [prompt, between, after] = await Promise.all([20, 1000, 2000].map(late => renewal(late, port))).finally(() => server.close())
  expect(prompt).toMatchObject({ selected: true, again: 0 })
  expect(between).toMatchObject({ selected: true, again: 1 })
  expect(between!.took).toBeLessThan(1500)
  expect(after).toMatchObject({ selected: true, again: 0 })
})
