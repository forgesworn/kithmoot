import { afterEach, expect, it, vi } from 'vitest'
import { schnorr } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { readNodeRoom, signNodeRoom, encodeNodeJoinRequest, decodeNodeJoinAnswer, verifyNodeRoomGrant } from '@forgesworn/fold-kit/node-room'
import { buildGrant, buildRevocation, parseGroupEvent } from '../../src/group-grants.js'
import { deriveRoom } from '../../src/room.js'
import { localIdentity } from '../../src/identity.js'
import { createDeviceCredential } from '../../src/credential.js'
import { beginNodeJoin, openNodeKeeperAdmissions } from '../../src/node-admission.js'
import { memoryDeviceStore } from './device-store.js'
import { admitOwnBrowserNodeDevice, askBrowserNodeRoom, createBrowserNodeRoom, openBrowserNodeRoom, resumeBrowserNodeCreation } from './node-room-runtime.js'
import { NODE_ROOM_PREFIX, adoptExistingNodeDeviceKey, clearNodeRoomModeration, loadNodeRoom, readNodeKeeperLists, storeNodeRoom, type BrowserNodeRoom } from './node-rooms.js'

vi.mock('../../src/kithmoot-node.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/kithmoot-node.js')>(),
  nodeRoomTransport: () => ({ close: vi.fn(), probe: vi.fn(async () => {}), reconnect: vi.fn() }),
}))
vi.mock('../../src/node-admission.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/node-admission.js')>(),
  beginNodeJoin: vi.fn(),
}))
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

async function retainedPass(existing = true) {
  const at = 1_900_000_000, secret = generateSecretKey(), authoritySk = generateSecretKey(), deviceSk = generateSecretKey()
  const account = localIdentity(generateSecretKey()), room = deriveRoom(secret).roomId
  const node = readNodeRoom(signNodeRoom({ authoritySk, room, origin: 'https://node.example',
    serviceKey: getPublicKey(generateSecretKey()), now: at, ...(existing ? { existing: { destruct: false } } : { endsAt: at + 7200 }) }), at)!
  const credential = await createDeviceCredential({ identity: account, devicePubkey: getPublicKey(deviceSk), roomId: room,
    now: () => at, expiresAt: at + 3600 })
  const grant = buildGrant({ authoritySk, roomId: room, device: getPublicKey(deviceSk), server: 'node.example',
    scopes: ['turn', 'relay-read', 'relay-write'], grantId: '02'.repeat(16), createdAt: at, expiration: at + 7200 })
  const store = memoryDeviceStore()
  if (existing) adoptExistingNodeDeviceKey(store, node, account.pubkey, deviceSk)
  const signer = { pubkey: account.pubkey, signEvent: vi.fn(async () => { throw Error('nip46-sign_event-timeout') }) }
  const answer = { secret: secret.slice(), grant, epochHint: 0, persistent: true as const, epoch: 0 as const,
    destruct: false, relays: [node.relay], storage: [] as [], node }
  vi.mocked(beginNodeJoin).mockReset().mockReturnValue({ requestId: '03'.repeat(16), expiresAt: at + 600,
    result: Promise.resolve(answer), cancel: vi.fn() })
  return { at, account, room, node, store, deviceSk, credential, signer, grant, answer, authoritySk, secret }
}

it('moves an existing member using its current signed room pass while the account signer is unavailable', async () => {
  const f = await retainedPass()
  // Replace only the transport: exercise the real request/answer crypto,
  // membership inspection and keeper-signed grant with the retained pass.
  vi.mocked(beginNodeJoin).mockImplementation(options => {
    const request = encodeNodeJoinRequest({ ...options, now: f.at })
    const result = (async () => {
      const keeper = await openNodeKeeperAdmissions({ node: f.node, authoritySk: f.authoritySk, roomSecret: f.secret,
        keeperParticipant: getPublicKey(generateSecretKey()), initialMembers: [f.account.pubkey], epochHint: () => 0,
        store: { load: async () => undefined, save: async () => {} }, now: () => f.at,
        fetcher: async () => new Response(JSON.stringify({ accepted: true }), { headers: { 'content-type': 'application/json' } }) })
      try {
        const inspected = keeper.inspect(request.event)
        expect(inspected?.known).toBe(true)
        expect(inspected?.request.credential).toEqual(JSON.parse(JSON.stringify(f.credential)))
        const event = await keeper.admit(request.event)
        const answer = decodeNodeJoinAnswer({ node: f.node, deviceSk: f.deviceSk, event,
          requestId: request.requestId, requestExpiresAt: request.expiresAt, now: f.at })
        if (!answer || answer === 'denied') throw Error('Existing membership was not admitted')
        return answer
      } finally { keeper.close() }
    })()
    return { requestId: request.requestId, expiresAt: request.expiresAt, result, cancel: vi.fn() }
  })
  const options = { now: () => f.at, existing: { deviceSk: f.deviceSk, credential: f.credential } }
  const state = await askBrowserNodeRoom(f.store, f.node, f.signer, options)
  expect(f.signer.signEvent).not.toHaveBeenCalled()
  expect(beginNodeJoin).toHaveBeenCalledWith(expect.objectContaining({ credential: f.credential, deviceSk: f.deviceSk }))
  expect(state.deviceSk).toEqual(f.deviceSk)
  expect(state.participant).toBe(f.account.pubkey)
  expect(verifyNodeRoomGrant(state.grant, f.node, getPublicKey(f.deviceSk), f.at)).toBe(true)
  expect(loadNodeRoom(f.store, f.account.pubkey, f.room, f.at)?.deviceSk).toEqual(f.deviceSk)
})

it.each(['expired', 'participant', 'room', 'device', 'signature', 'new node'] as const)('refuses a retained pass with a mismatched %s', async mismatch => {
  const f = await retainedPass(mismatch !== 'new node')
  let credential = f.credential
  if (mismatch === 'signature') credential = { ...credential, content: 'changed after signing' }
  else if (mismatch !== 'new node') credential = await createDeviceCredential({
    identity: mismatch === 'participant' ? localIdentity(generateSecretKey()) : f.account,
    devicePubkey: mismatch === 'device' ? getPublicKey(generateSecretKey()) : getPublicKey(f.deviceSk),
    roomId: mismatch === 'room' ? getPublicKey(generateSecretKey()) : f.room,
    now: () => mismatch === 'expired' ? f.at - 7200 : f.at,
    expiresAt: mismatch === 'expired' ? f.at - 1 : f.at + 3600,
  })
  const before = f.store.keys().map(key => [key, f.store.get(key)])
  await expect(askBrowserNodeRoom(f.store, f.node, f.signer, {
    now: () => f.at, existing: { deviceSk: f.deviceSk, credential },
  })).rejects.toThrow('This room pass does not authorise')
  expect(f.signer.signEvent).not.toHaveBeenCalled()
  expect(beginNodeJoin).not.toHaveBeenCalled()
  expect(f.store.keys().map(key => [key, f.store.get(key)])).toEqual(before)
})

it('still requires the account signer for a new node invitation', async () => {
  const f = await retainedPass(false)
  await expect(askBrowserNodeRoom(f.store, f.node, f.signer, { now: () => f.at })).rejects.toThrow('nip46-sign_event-timeout')
  expect(f.signer.signEvent).toHaveBeenCalledOnce()
  expect(beginNodeJoin).not.toHaveBeenCalled()
})

it('does not save retained admission after the original room changes', async () => {
  const f = await retainedPass()
  let current = true
  vi.mocked(beginNodeJoin).mockReturnValue({ requestId: '04'.repeat(16), expiresAt: f.at + 600, cancel: vi.fn(),
    result: Promise.resolve().then(() => { current = false; return f.answer }) })
  await expect(askBrowserNodeRoom(f.store, f.node, f.signer, {
    now: () => f.at, allowed: () => current, existing: { deviceSk: f.deviceSk, credential: f.credential },
  })).rejects.toThrow('The room changed before admission')
  expect(loadNodeRoom(f.store, f.account.pubkey, f.room, f.at)).toBeUndefined()
  expect(f.answer.secret.every(byte => byte === 0)).toBe(true)
  expect(f.signer.signEvent).not.toHaveBeenCalled()
})

function admitted() {
  vi.useFakeTimers()
  const at = 1_900_000_000, secret = generateSecretKey(), authoritySk = generateSecretKey(), deviceSk = generateSecretKey()
  const room = deriveRoom(secret).roomId, node = readNodeRoom(signNodeRoom({ authoritySk, room, origin: 'https://node.example', serviceKey: getPublicKey(generateSecretKey()), now: at }), at)!
  const grant = buildGrant({ authoritySk, roomId: room, device: getPublicKey(deviceSk), server: 'node.example', scopes: ['turn', 'relay-read', 'relay-write'], grantId: '01'.repeat(16), createdAt: at, expiration: at + 7200 })
  const state: BrowserNodeRoom = { node, secret, deviceSk, grant, participant: getPublicKey(generateSecretKey()), phase: 'active', epochHint: 0, startsAt: at }
  const reply = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } })
  const fetcher = vi.fn(async (url: string | URL | Request) => String(url).endsWith('/credentials')
    ? reply({ urls: node.turnUrls, username: `${at + 300}:${'01'.repeat(12)}`, credential: 'A'.repeat(27) + '=', expiresAt: at + 300, accessExpiresAt: at + 7200 })
    : reply({ state: 'active', event: grant, offer: { v: 1, endpoint: node.origin, token: 'A'.repeat(43), expiresAt: at + 7200 } })) as unknown as typeof fetch
  vi.stubGlobal('RTCPeerConnection', class {})
  const options = { fetcher, now: () => at, ask: async () => false, settled: vi.fn(), blocked: () => false, withdrawn: vi.fn(), unavailable: vi.fn(), available: vi.fn() }
  return { store: memoryDeviceStore(), state, authoritySk, options, fetcher: vi.mocked(fetcher) }
}

it('finishes an admitted browser join after one temporary initial access failure', async () => {
  const f = admitted()
  f.fetcher.mockResolvedValueOnce(new Response('{}', { status: 503 }))
  const joining = openBrowserNodeRoom(f.store, f.state, f.options)
  const checked = expect(joining).resolves.toMatchObject({ state: f.state })
  await vi.advanceTimersByTimeAsync(1000)
  await checked
  const runtime = await joining
  try {
    expect(runtime.allowed()).toBe(true)
    expect(f.options.unavailable).toHaveBeenCalledTimes(1)
    expect(f.options.available).toHaveBeenCalledTimes(1)
    expect(f.options.withdrawn).not.toHaveBeenCalled()
  } finally { runtime.close() }
})

it('retries a transport timeout with a new signed proof', async () => {
  const f = admitted()
  f.fetcher.mockRejectedValueOnce(new DOMException('Timed out', 'TimeoutError'))
  const joining = openBrowserNodeRoom(f.store, f.state, f.options)
  await vi.advanceTimersByTimeAsync(500)
  const runtime = await joining
  try {
    const proofs = f.fetcher.mock.calls.map(([, init]) => new Headers(init?.headers).get('authorization'))
    expect(proofs[0]).not.toBe(proofs[1])
    expect(runtime.allowed()).toBe(true)
  } finally { runtime.close() }
})

it('recovers a temporary first TURN login failure after admission was checked', async () => {
  const f = admitted(), normal = f.fetcher.getMockImplementation()!
  let logins = 0
  f.fetcher.mockImplementation(async (...args) => String(args[0]).endsWith('/credentials') && logins++ === 0
    ? new Response('{}', { status: 503 }) : normal(...args))
  const joining = openBrowserNodeRoom(f.store, f.state, f.options)
  await vi.advanceTimersByTimeAsync(500)
  const runtime = await joining
  try { expect(logins).toBe(2); expect(runtime.allowed()).toBe(true) } finally { runtime.close() }
})

it('automatically rebuilds a retained call after node access returns past TURN expiry', async () => {
  const f = admitted(), normal = f.fetcher.getMockImplementation()!
  const start = f.options.now()
  vi.setSystemTime(start * 1000)
  f.options.now = () => Math.floor(Date.now() / 1000)
  let online = true
  class Connection extends EventTarget {
    signalingState = 'stable'
    constructor(readonly configuration: RTCConfiguration) { super() }
    close() { this.signalingState = 'closed' }
  }
  vi.stubGlobal('RTCPeerConnection', Connection)
  f.fetcher.mockImplementation(async (...args) => {
    if (!online) return new Response(null, { status: 503 })
    if (!String(args[0]).endsWith('/credentials')) return normal(...args)
    const expiresAt = f.options.now() + 20
    return Response.json({ urls: f.state.node.turnUrls, username: `${expiresAt}:${'01'.repeat(12)}`,
      credential: 'A'.repeat(27) + '=', expiresAt, accessExpiresAt: start + 7200 })
  })
  const runtime = await openBrowserNodeRoom(f.store, f.state, f.options)
  try {
    const old = runtime.factory!() as unknown as Connection
    const rebuild = vi.fn(() => true)
    runtime.attach({ refreshNodeCallConnections: rebuild } as unknown as Parameters<typeof runtime.attach>[0])
    online = false
    await vi.advanceTimersByTimeAsync(21_000)
    expect(old.signalingState).toBe('closed')
    expect(() => runtime.factory!()).toThrow('expired')
    online = true
    await vi.advanceTimersByTimeAsync(5_000)
    expect(rebuild).toHaveBeenCalledExactlyOnceWith(undefined, { rearmExhausted: true })
    const current = runtime.factory!() as unknown as Connection
    expect(current.configuration.iceServers?.[0]?.username).not.toBe(old.configuration.iceServers?.[0]?.username)
    expect(runtime.allowed()).toBe(true)
    expect(f.options.withdrawn).not.toHaveBeenCalled()
  } finally { runtime.close() }
})

class CallConnection extends EventTarget {
  signalingState = 'stable'; connectionState = 'new'
  state(value: string) { this.connectionState = value; this.dispatchEvent(new Event('connectionstatechange')) }
  close() { this.signalingState = 'closed' }
}

it('distinguishes a dropped access stream after HTTP 200 from complete malformed JSON', async () => {
  const f = admitted()
  vi.stubGlobal('RTCPeerConnection', CallConnection)
  const runtime = await openBrowserNodeRoom(f.store, f.state, f.options)
  try {
    const old = runtime.factory!() as unknown as CallConnection
    const headers = { 'content-type': 'application/json' }
    f.fetcher.mockResolvedValueOnce(new Response(new ReadableStream({
      start(controller) { controller.error(new TypeError('network interrupted')) },
    }), { headers }))
    await vi.advanceTimersByTimeAsync(5000)
    expect(f.options.unavailable).toHaveBeenCalled()
    // A new offer arriving between polls must not permanently close the
    // call factory while the last verified permission is still current.
    expect(runtime.factory!()).toBeDefined()
    expect(old.signalingState).not.toBe('closed')
    expect(runtime.currentIceServers()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(5000)
    expect(f.options.available).toHaveBeenCalled()
    expect(runtime.diagnostics().calls?.stopped).toBe(false)
    expect(old.signalingState).not.toBe('closed')
    f.fetcher.mockResolvedValueOnce(new Response('{', { headers }))
    await vi.advanceTimersByTimeAsync(5000)
    expect(old.signalingState).toBe('closed')
    expect(runtime.currentIceServers()).toEqual([])
  } finally { runtime.close() }
})

it.each(['active', 'refused', 'closed'] as const)('suspends on an invalid access poll and checks fresh permission before recovery (%s)', async next => {
  const f = admitted(), normal = f.fetcher.getMockImplementation()!
  vi.stubGlobal('RTCPeerConnection', CallConnection)
  const runtime = await openBrowserNodeRoom(f.store, f.state, f.options)
  try {
    const old = runtime.factory!() as unknown as CallConnection
    const rebuild = vi.fn(() => true)
    runtime.attach({ refreshNodeCallConnections: rebuild } as unknown as Parameters<typeof runtime.attach>[0])
    f.fetcher.mockResolvedValueOnce(Response.json({ state: 'active' }))
    await vi.advanceTimersByTimeAsync(5000)
    expect(old.signalingState).toBe('closed')
    expect(runtime.currentIceServers()).toEqual([])
    expect(() => runtime.factory!()).toThrow('expired')
    expect(rebuild).not.toHaveBeenCalled()
    if (next === 'closed') runtime.close()
    if (next === 'refused') f.fetcher.mockResolvedValueOnce(new Response(null, { status: 403 }))
    f.fetcher.mockImplementation(async (...args) => {
      if (!String(args[0]).endsWith('/credentials')) return normal(...args)
      const expiresAt = f.options.now() + 300
      return Response.json({ urls: f.state.node.turnUrls, username: `${expiresAt}:${'02'.repeat(12)}`,
        credential: 'A'.repeat(27) + '=', expiresAt, accessExpiresAt: f.options.now() + 7200 })
    })
    await vi.advanceTimersByTimeAsync(10_000)
    if (next === 'active') {
      expect(rebuild).toHaveBeenCalledExactlyOnceWith(undefined, { rearmExhausted: true })
      expect(runtime.currentIceServers()[0]?.username).toContain('02'.repeat(12))
      expect(runtime.factory!()).toBeDefined()
    } else {
      expect(rebuild).not.toHaveBeenCalled()
      expect(runtime.currentIceServers()).toEqual([])
    }
  } finally { runtime.close() }
})

it.each(['access', 'credentials'] as const)('honours the right retry when %s failed before the access poll', async endpoint => {
  const f = admitted(), normal = f.fetcher.getMockImplementation()!
  const start = f.options.now()
  vi.setSystemTime(start * 1000)
  f.options.now = () => Math.floor(Date.now() / 1000)
  vi.stubGlobal('RTCPeerConnection', CallConnection)
  let reachable = true
  f.fetcher.mockImplementation(async (...args) => {
    if (!reachable && String(args[0]).endsWith('/' + endpoint)) {
      if (endpoint === 'access') throw new TypeError('Network unavailable')
      return new Response(null, { status: 429 })
    }
    return normal(...args)
  })
  const runtime = await openBrowserNodeRoom(f.store, f.state, f.options)
  try {
    const context = { tier: 'turn' as const, remoteDevice: 'ab'.repeat(32) }
    const failed = runtime.factory!(context) as unknown as CallConnection
    const healthy = runtime.factory!({ tier: 'turn', remoteDevice: 'cd'.repeat(32) }) as unknown as CallConnection
    const rebuild = vi.fn(() => true)
    runtime.attach({ refreshNodeCallConnections: rebuild } as unknown as Parameters<typeof runtime.attach>[0])
    failed.state('connected'); healthy.state('connected')
    await vi.advanceTimersByTimeAsync(1000)
    reachable = false
    failed.state('disconnected')
    await vi.advanceTimersByTimeAsync(0)
    expect(rebuild).not.toHaveBeenCalled()

    reachable = true
    // The signed access poll succeeds one second before the five-second retry.
    // A TURN refusal still gets its original delay because the access poll
    // does not establish that the credential endpoint can take more requests.
    await vi.advanceTimersByTimeAsync(4000)
    expect(rebuild).toHaveBeenCalledTimes(endpoint === 'access' ? 1 : 0)
    await vi.advanceTimersByTimeAsync(1000)
    expect(rebuild).toHaveBeenCalledExactlyOnceWith(context.remoteDevice, undefined)
    expect(healthy.signalingState).toBe('stable')
    expect(runtime.pool.reconnect).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(4000)
    expect(rebuild).toHaveBeenCalledTimes(1)
    expect(f.fetcher.mock.calls.filter(([url]) => String(url).endsWith('/credentials')))
      .toHaveLength(endpoint === 'access' ? 2 : 3)
  } finally { runtime.close() }
})

it('probes shared signalling for one lost peer and reopens it when the last connected peer fails', async () => {
  const f = admitted()
  vi.stubGlobal('RTCPeerConnection', CallConnection)
  const runtime = await openBrowserNodeRoom(f.store, f.state, f.options)
  try {
    const makePeer = (device: string) => runtime.factory!({ tier: 'turn', remoteDevice: device.repeat(32) }) as unknown as CallConnection
    const first = makePeer('ab'), second = makePeer('cd')
    const rebuild = vi.fn(() => true)
    runtime.attach({ refreshNodeCallConnections: rebuild } as unknown as Parameters<typeof runtime.attach>[0])
    first.state('connected'); second.state('connected')
    first.state('disconnected')
    expect(runtime.pool.reconnect).not.toHaveBeenCalled()
    expect(runtime.pool.probe).toHaveBeenCalledTimes(1)
    // The second path fails before the first credential request settles.
    second.state('disconnected'); second.state('failed')
    expect(runtime.pool.reconnect).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(0)
    expect(f.fetcher.mock.calls.filter(([url]) => String(url).endsWith('/credentials'))).toHaveLength(2)
    expect(rebuild.mock.calls).toEqual([['ab'.repeat(32), undefined], ['cd'.repeat(32), undefined]])
  } finally { runtime.close() }
})

it.each(['active', 'removed'] as const)('checks signed access before a physical-network restart (%s response)', async state => {
  const f = admitted()
  const connection = Object.assign(new EventTarget(), { type: 'wifi' })
  vi.stubGlobal('navigator', { connection })
  vi.stubGlobal('RTCPeerConnection', CallConnection)
  const runtime = await openBrowserNodeRoom(f.store, f.state, f.options)
  try {
    for (const device of ['ab', 'cd']) {
      const peer = runtime.factory!({ tier: 'turn', remoteDevice: device.repeat(32) }) as unknown as CallConnection
      peer.state('connected')
    }
    const rebuild = vi.fn(() => true)
    runtime.attach({ refreshNodeCallConnections: rebuild } as unknown as Parameters<typeof runtime.attach>[0])
    const active = await f.fetcher.getMockImplementation()!(`${f.state.node.origin}/node/v1/access`)
    const grant = parseGroupEvent(f.state.grant)
    if (!grant.ok || grant.parsed.type !== 'grant') throw Error('Expected a signed room grant')
    const at = f.options.now() + 1
    f.options.now = () => at
    const removed = Response.json({ state: 'removed', event: buildRevocation(grant.parsed, f.authoritySk, at) })
    let reply!: (response: Response) => void
    f.fetcher.mockClear().mockReturnValueOnce(new Promise(resolve => { reply = resolve }))

    // Browsers may report the network change before either peer leaves connected.
    connection.type = 'cellular'
    connection.dispatchEvent(new Event('change'))
    await vi.advanceTimersByTimeAsync(0)
    expect(f.fetcher).toHaveBeenCalledTimes(1)
    const [[url, request]] = f.fetcher.mock.calls
    expect(url).toBe(`${f.state.node.origin}/node/v1/access`)
    expect(new Headers(request?.headers).get('authorization')).toMatch(/^Nostr /)
    expect(runtime.pool.reconnect).not.toHaveBeenCalled()
    expect(rebuild).not.toHaveBeenCalled()

    reply(state === 'active' ? active : removed)
    await vi.advanceTimersByTimeAsync(0)
    if (state === 'active') {
      expect(runtime.pool.reconnect).toHaveBeenCalledTimes(1)
      expect(rebuild).toHaveBeenCalledExactlyOnceWith(undefined, undefined)
      expect(f.options.withdrawn).not.toHaveBeenCalled()
    } else {
      expect(f.options.withdrawn).toHaveBeenCalledExactlyOnceWith('removed')
      expect(runtime.allowed()).toBe(false)
      expect(f.fetcher).toHaveBeenCalledTimes(1)
      expect(runtime.pool.reconnect).not.toHaveBeenCalled()
      expect(rebuild).not.toHaveBeenCalled()
    }
  } finally { runtime.close() }
})

it.each([401, 403, 400])('does not retry an initial HTTP %s refusal', async status => {
  const f = admitted()
  f.fetcher.mockResolvedValue(new Response('{}', { status }))
  await expect(openBrowserNodeRoom(f.store, f.state, f.options)).rejects.toMatchObject({ reason: 'refused', status })
  await vi.advanceTimersByTimeAsync(10000)
  expect(f.fetcher).toHaveBeenCalledTimes(1)
  expect(f.options.withdrawn).not.toHaveBeenCalled()
})

it('does not retry invalid access data', async () => {
  const f = admitted()
  f.fetcher.mockResolvedValue(new Response('{}'))
  await expect(openBrowserNodeRoom(f.store, f.state, f.options)).rejects.toMatchObject({ reason: 'invalid' })
  expect(f.fetcher).toHaveBeenCalledTimes(1)
})

it('bounds startup retries when the node stays unavailable', async () => {
  const f = admitted()
  f.fetcher.mockImplementation(async () => new Response('{}', { status: 503 }))
  const checked = expect(openBrowserNodeRoom(f.store, f.state, f.options)).rejects.toMatchObject({ reason: 'unavailable' })
  await vi.advanceTimersByTimeAsync(2000)
  await checked
  expect(f.fetcher).toHaveBeenCalledTimes(3)
})

it('cancels a delayed startup retry immediately on abort', async () => {
  const f = admitted(), controller = new AbortController()
  f.fetcher.mockResolvedValueOnce(new Response('{}', { status: 503 }))
  const checked = expect(openBrowserNodeRoom(f.store, f.state, { ...f.options, signal: controller.signal })).rejects.toMatchObject({ reason: 'refused' })
  await vi.advanceTimersByTimeAsync(0)
  controller.abort()
  await checked
  await vi.advanceTimersByTimeAsync(2000)
  expect(f.fetcher).toHaveBeenCalledTimes(1)
})

it('cannot resume a join after navigation changes its allowed guard', async () => {
  const f = admitted(); let allowed = true
  f.fetcher.mockResolvedValueOnce(new Response('{}', { status: 503 }))
  const checked = expect(openBrowserNodeRoom(f.store, f.state, { ...f.options, allowed: () => allowed })).rejects.toMatchObject({ reason: 'refused' })
  await vi.advanceTimersByTimeAsync(0)
  allowed = false
  await vi.advanceTimersByTimeAsync(1000)
  await checked
  expect(f.fetcher).toHaveBeenCalledTimes(1)
})

it.each([
  { admission: 'ordinary', veilMembers: undefined },
  { admission: 'Veil', veilMembers: ['1'.repeat(64), '2'.repeat(64)] },
])('saves $admission keeper custody and moderation before enrolment and resumes after a lost response', async ({ veilMembers }) => {
  const store = memoryDeviceStore(), owner = localIdentity(generateSecretKey()), at = Math.floor(Date.now() / 1000)
  const pendingModerationAt = at * 1000
  const veil = veilMembers && { startsAt: at, members: veilMembers }
  const authoriseVeil = vi.fn(async () => {})
  const pair = { v: 1 as const, origin: 'https://node.example', serviceKey: getPublicKey(generateSecretKey()), owner: owner.pubkey }
  let room = '', prepared = false
  const fetcher = vi.fn(async () => {
    expect(prepared).toBe(true)
    const key = store.keys().find(key => key.startsWith(NODE_ROOM_PREFIX))!
    room = key.split('.').at(-1)!
    expect(loadNodeRoom(store, owner.pubkey, room, at)).toMatchObject({ phase: 'creating', participant: owner.pubkey, pendingModerationAt })
    return new Response('{}', { status: 503 })
  }) as unknown as typeof fetch
  await expect(createBrowserNodeRoom(store, pair, owner, { now: () => at, fetcher, pendingModerationAt, veilMembers,
    endsAt: veil ? at + 7200 : undefined, authoriseVeil, prepared: state => {
    expect(loadNodeRoom(store, owner.pubkey, state.node.room, at)?.secret).toEqual(state.secret); prepared = true
  } })).rejects.toThrow()
  expect(fetcher).toHaveBeenCalledTimes(1)
  const held = loadNodeRoom(store, owner.pubkey, room, at)!
  expect(held.phase).toBe('creating'); expect(held.authoritySk).toHaveLength(32); expect(held.grant).toBeUndefined()
  expect(held.veil).toEqual(veil)

  const retry: typeof fetch = async url => new Response(JSON.stringify(
    String(url).endsWith('/node/v1/enrol') ? { enrolled: true } : { accepted: true }),
  { headers: { 'content-type': 'application/json' } })
  await resumeBrowserNodeCreation(store, held, pair, owner, { now: () => at, fetcher: retry, authoriseVeil })
  expect(authoriseVeil).toHaveBeenCalledTimes(veil ? 1 : 0)
  const admitted = loadNodeRoom(store, owner.pubkey, room, at)!
  expect(admitted).toMatchObject({ node: { event: { id: held.node.event.id } }, phase: 'active', pendingModerationAt })

  storeNodeRoom(store, { ...admitted, name: 'Updated room name' }, at)
  clearNodeRoomModeration(store, held)
  const confirmed = loadNodeRoom(store, owner.pubkey, room, at)!
  expect(confirmed).toMatchObject({ name: 'Updated room name', grant: admitted.grant })
  expect(confirmed.veil).toEqual(veil)
  expect(confirmed.pendingModerationAt).toBeUndefined()
  expect(held.pendingModerationAt).toBeUndefined()
})

/** A room made directly on a node, and the account's shared owner key and secret for it. */
function madeOnNode(at = 1_900_000_000, existing = false) {
  const secret = generateSecretKey(), authoritySk = generateSecretKey(), account = localIdentity(generateSecretKey())
  const room = deriveRoom(secret).roomId
  const node = readNodeRoom(signNodeRoom({ authoritySk, room, origin: 'https://node.example', serviceKey: getPublicKey(generateSecretKey()), now: at,
    ...(existing ? { existing: { destruct: false } } : { endsAt: at + 7200 }) }), at)!
  const fetcher = vi.fn(async () => new Response(JSON.stringify({ accepted: true }), { headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch
  return { at, secret, authoritySk, account, room, node, fetcher, store: memoryDeviceStore() }
}

it('lets a device of the account that made a node room admit itself with the shared owner key and secret', async () => {
  const { at, secret, authoritySk, account, room, node, fetcher, store } = madeOnNode()
  const member = getPublicKey(generateSecretKey())
  const held = await admitOwnBrowserNodeDevice(store, node, account, { authoritySk, secret, members: [member], removed: [] }, { now: () => at, fetcher })
  expect(held).toMatchObject({ phase: 'active', participant: account.pubkey, epochHint: 0 })
  expect(verifyNodeRoomGrant(held.grant!, node, getPublicKey(held.deviceSk), at)).toBe(true)
  const saved = loadNodeRoom(store, account.pubkey, room, at)!
  expect(saved.phase).toBe('active'); expect(saved.secret).toEqual(secret); expect(saved.authoritySk).toEqual(authoritySk)
  // One grant posted, for this device, and the members the account shared are known here.
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(readNodeKeeperLists(store, account.pubkey, room)?.members).toEqual(expect.arrayContaining([account.pubkey, member]))
})

it('leaves the room to its keeper after a removal, for a moved room, or when the key or secret is not the room\'s', async () => {
  const cases: Array<(c: ReturnType<typeof madeOnNode>) => Parameters<typeof admitOwnBrowserNodeDevice>[3]> = [
    c => ({ authoritySk: c.authoritySk, secret: c.secret, members: [], removed: [getPublicKey(generateSecretKey())] }),
    c => ({ authoritySk: generateSecretKey(), secret: c.secret, members: [], removed: [] }),
    c => ({ authoritySk: c.authoritySk, secret: generateSecretKey(), members: [], removed: [] }),
  ]
  for (const owner of cases) {
    const c = madeOnNode()
    await expect(admitOwnBrowserNodeDevice(c.store, c.node, c.account, owner(c), { now: () => c.at, fetcher: c.fetcher })).rejects.toThrow()
    expect(c.fetcher).not.toHaveBeenCalled(); expect(loadNodeRoom(c.store, c.account.pubkey, c.room, c.at)).toBeUndefined()
  }
  const moved = madeOnNode(1_900_000_000, true)
  await expect(admitOwnBrowserNodeDevice(moved.store, moved.node, moved.account, { authoritySk: moved.authoritySk, secret: moved.secret, members: [], removed: [] },
    { now: () => moved.at, fetcher: moved.fetcher })).rejects.toThrow()
  expect(moved.fetcher).not.toHaveBeenCalled()
})

/** A node that offers to forward calls, and what it was sent. */
function forwardingNode(offers = true) {
  const at = Math.floor(Date.now() / 1000), service = generateSecretKey(), owner = localIdentity(generateSecretKey())
  const operator = getPublicKey(generateSecretKey()), relayDevice = getPublicKey(generateSecretKey())
  const pair = { v: 1 as const, origin: 'https://node.example', serviceKey: getPublicKey(service), owner: owner.pubkey }
  const sent: { path: string; body: any }[] = []
  const lost = new Set<string>()
  const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname, body = init?.body ? JSON.parse(String(init.body)) : undefined
    sent.push({ path, body })
    if (lost.delete(path)) return new Response('{}', { status: 503 })
    if (path === '/node/v1/enrol') return Response.json({ enrolled: true, ...(body.forwarderDevice && { forwarderReserved: true }) })
    if (path === '/groups/v1/events') return Response.json({ accepted: true })
    if (path === '/node/v1/call/identity') return Response.json({ v: 1, operator, relayDevice,
      sig: bytesToHex(schnorr.sign(sha256(utf8ToBytes(JSON.stringify(['kithmoot-node-call-v1', pair.origin, body.room, operator, relayDevice]))), service)) })
    return Response.json({ v: 1, profile: 'kithmoot-node/1', origin: pair.origin, serviceKey: pair.serviceKey, ...(offers && { callForwarding: 1 }) })
  }) as unknown as typeof fetch
  return { at, owner, pair, relayDevice, sent, lost, fetcher, store: memoryDeviceStore(), paths: () => sent.map(({ path }) => path) }
}

it('reserves the node\'s forwarder for a new timed room, and repeats the same reservation after a lost reply', async () => {
  const f = forwardingNode()
  let made: BrowserNodeRoom | undefined
  f.lost.add('/groups/v1/events')
  const options = { now: () => f.at, fetcher: f.fetcher }
  await expect(createBrowserNodeRoom(f.store, f.pair, f.owner, { ...options, endsAt: f.at + 7200, forwardCalls: true, prepared: state => {
    // Saved before the node hears of the room.
    expect(f.paths()).not.toContain('/node/v1/enrol')
    made = loadNodeRoom(f.store, f.owner.pubkey, state.node.room, f.at)
  } })).rejects.toThrow()
  expect(made).toMatchObject({ phase: 'creating', callForwarding: true })
  expect(parseGroupEvent(made!.forwarderGrant!, { now: f.at, keepers: [made!.node.authority], servers: ['node.example'] })).toMatchObject({ ok: true,
    parsed: { type: 'grant', roomId: made!.node.room, device: f.relayDevice, scopes: ['turn'], expiration: f.at + 7200 } })

  const held = loadNodeRoom(f.store, f.owner.pubkey, made!.node.room, f.at)!
  await resumeBrowserNodeCreation(f.store, held, f.pair, f.owner, options)
  const enrolled = f.sent.filter(({ path }) => path === '/node/v1/enrol').map(({ body }) => body)
  expect(enrolled).toHaveLength(2)
  expect(enrolled[1]).toEqual(enrolled[0])
  expect(enrolled[0].forwarderDevice).toBe(f.relayDevice)
  const grants = f.sent.filter(({ path }) => path === '/groups/v1/events').map(({ body }) => body)
  expect(grants.slice(0, 2)).toEqual([made!.forwarderGrant, made!.forwarderGrant])
  const active = loadNodeRoom(f.store, f.owner.pubkey, held.node.room, f.at)!
  expect(active).toMatchObject({ phase: 'active', callForwarding: true })
  expect(active.forwarderGrant).toBeUndefined()
})

it.each([
  { why: 'nobody asked for it', offers: true, options: { endsAt: 7200 } },
  { why: 'the node does not offer it', offers: false, options: { endsAt: 7200, forwardCalls: true } },
  { why: 'the room has no end', offers: true, options: { forwardCalls: true } },
])('makes an ordinary room when $why', async ({ offers, options }) => {
  const f = forwardingNode(offers)
  const state = await createBrowserNodeRoom(f.store, f.pair, f.owner, { ...options, ...(options.endsAt && { endsAt: f.at + options.endsAt }), now: () => f.at, fetcher: f.fetcher })
  expect(state.callForwarding).toBeUndefined()
  expect(f.paths()).not.toContain('/node/v1/call/identity')
  expect(f.sent.find(({ path }) => path === '/node/v1/enrol')!.body.forwarderDevice).toBeUndefined()
  expect(loadNodeRoom(f.store, f.owner.pubkey, state.node.room, f.at)?.callForwarding).toBeUndefined()
})

it('learns that the node forwards a room\'s calls, and from then on opens no other way to carry them', async () => {
  const f = admitted(), at = f.options.now(), made = madeOnNode(at)
  f.store = made.store
  vi.setSystemTime(at * 1000)
  f.state = await admitOwnBrowserNodeDevice(made.store, made.node, made.account, { authoritySk: made.authoritySk, secret: made.secret, members: [], removed: [] },
    { now: () => at, fetcher: made.fetcher })
  const normal = f.fetcher.getMockImplementation()!
  let says = true
  f.fetcher.mockImplementation(async (...args) => {
    const path = new URL(String(args[0])).pathname, answer = await (await normal(...args)).json()
    if (path === '/groups/v1/events') return Response.json({ accepted: true })
    return Response.json(path === '/node/v1/access' ? { ...answer, event: f.state.grant, ...(says && { callForwarding: 1 }) } : answer)
  })
  for (const told of [true, false]) {
    says = told
    f.fetcher.mockClear()
    f.state = loadNodeRoom(f.store, f.state.participant, f.state.node.room, at)!
    const runtime = await openBrowserNodeRoom(f.store, f.state, f.options)
    try {
      expect(runtime.factory).toBeUndefined()
      expect(runtime.currentIceServers()).toEqual([])
      expect(runtime.forwarding).toMatchObject({ node: { room: f.state.node.room }, relay: runtime.pool })
      expect(f.fetcher.mock.calls.some(([url]) => String(url).endsWith('/credentials'))).toBe(false)
      expect(loadNodeRoom(f.store, f.state.participant, f.state.node.room, at)?.callForwarding).toBe(true)
    } finally { runtime.close() }
  }
})
