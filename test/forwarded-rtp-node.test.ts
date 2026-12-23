import { afterEach, expect, it, vi } from 'vitest'
import { readNodeRoom, signNodeRoom } from '@forgesworn/fold-kit/node-room'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { buildGrant, parseGroupEvent } from '../src/group-grants.js'
import { localIdentity } from '../src/identity.js'
import { openNodeRtpPeer } from '../app/src/forwarded-rtp-node.js'

afterEach(() => vi.useRealTimers())

function fixture() {
  vi.useFakeTimers()
  const now = () => Math.floor(Date.now() / 1000)
  const at = now(), authoritySk = generateSecretKey(), identity = localIdentity(generateSecretKey())
  const node = readNodeRoom(signNodeRoom({ authoritySk, room: '83'.repeat(32),
    serviceKey: getPublicKey(generateSecretKey()), origin: 'https://trial.example', now: at }), at)!
  const parsed = parseGroupEvent(buildGrant({ authoritySk, roomId: node.room, device: identity.pubkey,
    server: 'trial.example', scopes: ['turn', 'relay-read', 'relay-write'], grantId: '24'.repeat(16),
    createdAt: at, expiration: at + 3600 }))
  if (!parsed.ok || parsed.parsed.type !== 'grant') throw Error('Missing test admission')
  const grant = parsed.parsed
  const access = async () => ({ state: 'active' as const, grant,
    offer: { v: 1 as const, endpoint: node.origin, token: 'A'.repeat(43), expiresAt: at + 3600 } })
  const opened = vi.fn(), disposed = vi.fn()
  class TestPeer extends EventTarget {
    signalingState = 'stable'
    connectionState = 'connected'
    constructor(readonly config: RTCConfiguration) { super(); opened(config) }
    getConfiguration() { return this.config }
    close() { this.signalingState = 'closed'; disposed() }
  }
  const controller = new AbortController()
  const lifetime = { signal: controller.signal, retire: vi.fn(() => controller.abort()) }
  const login = (urls = node.turnUrls) => {
    const expiresAt = now() + 300
    return Response.json({ urls, username: expiresAt + ':' + 'ab'.repeat(12),
      credential: 'A'.repeat(27) + '=', expiresAt, accessExpiresAt: at + 3600 })
  }
  const open = (fetcher: typeof fetch = async () => login()) =>
    openNodeRtpPeer(node, identity, access, lifetime, {
      now, monotonic: Date.now, PeerConnection: TestPeer as unknown as typeof RTCPeerConnection, fetcher,
    })
  return { open, lifetime, controller, opened, disposed, login, node }
}

it('uses only the pinned TURN route and closes it when the signed generation is withdrawn', async () => {
  const f = fixture()
  const peer = await f.open()
  expect(peer.getConfiguration()).toMatchObject({ bundlePolicy: 'max-bundle', iceTransportPolicy: 'relay',
    iceServers: [{ urls: [f.node.turnUrls.find(url => url.endsWith('transport=udp'))] }] })
  f.controller.abort()
  expect(f.disposed).toHaveBeenCalledTimes(1)
  expect(f.opened).toHaveBeenCalledTimes(1)
  expect(vi.getTimerCount()).toBe(0)
})

it('refuses an alternative TURN address before creating the transport', async () => {
  const f = fixture()
  await expect(f.open(async () => f.login(['turn:other.example:3478?transport=udp']))).rejects.toThrow()
  expect(f.opened).not.toHaveBeenCalled()
  expect(f.lifetime.signal.aborted).toBe(true)
})

it('refuses a late credential response after withdrawal', async () => {
  const f = fixture()
  await expect(f.open(async () => { f.controller.abort(); return f.login() })).rejects.toThrow()
  expect(f.opened).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

it('retires before an unsigned restart when a fresh TURN login arrives', async () => {
  const f = fixture()
  const fetcher = vi.fn(async () => f.login())
  await f.open(fetcher)
  await vi.advanceTimersByTimeAsync(240_000)
  expect(fetcher).toHaveBeenCalledTimes(2)
  expect(f.lifetime.retire).toHaveBeenCalledTimes(1)
  expect(f.opened).toHaveBeenCalledTimes(1)
  expect(f.disposed).toHaveBeenCalledTimes(1)
  expect(vi.getTimerCount()).toBe(0)
})

it('keeps no retry after the owner retires on a failed login refresh', async () => {
  const f = fixture()
  let logins = 0
  await f.open(async () => ++logins === 1 ? f.login() : new Response('', { status: 503 }))
  await vi.advanceTimersByTimeAsync(240_000)
  expect(logins).toBe(2)
  expect(f.lifetime.signal.aborted).toBe(true)
  expect(f.disposed).toHaveBeenCalledTimes(1)
  expect(vi.getTimerCount()).toBe(0)
})
