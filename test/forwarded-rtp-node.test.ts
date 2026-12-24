import { afterEach, expect, it, vi } from 'vitest'
import { readNodeRoom, signNodeRoom } from '@forgesworn/fold-kit/node-room'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { buildGrant, parseGroupEvent } from '../src/group-grants.js'
import { localIdentity } from '../src/identity.js'
import { signRtpAnswer } from '../src/realtime/rtp-admission.js'
import { MEND_MS, openNodeRtpPeer, prepareNodeRtpPeer, type RtpRotation } from '../app/src/forwarded-rtp-node.js'

afterEach(() => vi.useRealTimers())

const sdp = (ufrag: string) => 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:0\r\na=sendonly\r\n' +
  'a=fingerprint:sha-256 AA:BB\r\na=ice-ufrag:' + ufrag + '\r\na=candidate:1 1 udp 10 192.0.2.1 10000 typ relay\r\n'

function fixture(delayCandidates = false) {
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
  const configured = vi.fn(), applied = vi.fn()
  let selected = 'new1', candidate = 'relay'
  class TestPeer extends EventTarget {
    iceGatheringState = 'complete'
    localDescription = { type: 'offer', sdp: sdp('old1') }
    remoteDescription = { type: 'answer', sdp: sdp('old2') }
    setConfiguration(next: RTCConfiguration) { configured(next); this.config = next }
    async createOffer(options: RTCOfferOptions) {
      if (!options.iceRestart || !configured.mock.calls.length) throw Error('Missing fresh login')
      return { type: 'offer', sdp: sdp('new1') }
    }
    async setLocalDescription(desc: typeof this.localDescription) {
      this.localDescription = desc
      this.signalingState = 'have-local-offer'
      if (delayCandidates) {
        this.localDescription = { ...desc, sdp: desc.sdp.split('a=candidate:')[0] }
        setTimeout(() => {
          this.localDescription = desc
          this.dispatchEvent(new Event('icegatheringstatechange'))
        }, 50)
      }
    }
    async setRemoteDescription(desc: typeof this.remoteDescription) {
      this.remoteDescription = desc
      this.signalingState = 'stable'
      applied(desc)
    }
    async getStats() {
      return new Map(Object.entries({ t: { type: 'transport', selectedCandidatePairId: 'p' },
        p: { type: 'candidate-pair', state: 'succeeded', selected: true, localCandidateId: 'l', remoteCandidateId: 'r' },
        l: { type: 'local-candidate', candidateType: candidate, usernameFragment: selected },
        r: { type: 'remote-candidate', candidateType: 'relay' } }).map(([id, row]) => [id, { id, ...row }]))
    }
    signalingState = 'stable'
    connectionState = 'connected'
    constructor(public config: RTCConfiguration) { super(); opened(config) }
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
  const open = (fetcher: typeof fetch = async () => login(), rotation?: RtpRotation) =>
    openNodeRtpPeer(node, identity, access, lifetime, {
      rotation, now, monotonic: Date.now, PeerConnection: TestPeer as unknown as typeof RTCPeerConnection, fetcher,
    })
  const signer = generateSecretKey(), digest = 'ed'.repeat(32), label = 'e3'.repeat(32)
  const signed = (offer: string, answer = sdp('new2'), scope = { digest, label }) => ({
    answer, proof: signRtpAnswer(signer, scope.digest, scope.label, offer, answer),
  })
  const rotation = { digest, label, operator: getPublicKey(signer), proven: vi.fn(),
    exchange: vi.fn(async (offer: string) => signed(offer)) }
  const prepare = (fetcher: typeof fetch = async () => login(), occupied = false) =>
    prepareNodeRtpPeer(node, identity, access, lifetime, digest, {
      now, monotonic: Date.now, fetcher,
      PeerConnection: class extends TestPeer {
        constructor(config: RTCConfiguration) {
          super(config)
          Object.assign(this, { localDescription: null, remoteDescription: null })
        }
        getTransceivers() { return occupied ? [{}] : [] }
      } as unknown as typeof RTCPeerConnection,
    })
  return { open, prepare, lifetime, controller, opened, disposed, login, node, rotation, signed, configured, applied,
    select: (value: string) => { selected = value }, through: (value: string) => { candidate = value },
    become: (peer: RTCPeerConnection, state: string) => { (peer as unknown as { connectionState: string }).connectionState = state; peer.dispatchEvent(new Event('connectionstatechange')) } }
}

it('uses only the pinned TURN route and closes it when the signed generation is withdrawn', async () => {
  const f = fixture()
  const peer = await f.open()
  expect(peer.getConfiguration().iceCandidatePoolSize).toBeUndefined()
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

it('proves a scheduled restart and keeps the approved peer past the old login deadline', async () => {
  const f = fixture()
  await f.open(undefined, f.rotation)
  await vi.advanceTimersByTimeAsync(301_000)
  expect(f.configured).toHaveBeenCalledTimes(1)
  expect(f.applied).toHaveBeenCalledWith({ type: 'answer', sdp: sdp('new2') })
  expect(f.rotation.proven).toHaveBeenCalledTimes(1)
  expect(f.lifetime.signal.aborted).toBe(false)
  expect(f.opened).toHaveBeenCalledTimes(1)
  f.controller.abort()
  expect(vi.getTimerCount()).toBe(0)
})

it.each(['old offer', 'old answer', 'different label', 'direct path', 'new certificate', 'changed slot', 'changed packet duration', 'late'])(
  'withdraws before applying a signed restart with %s', async reason => {
    const f = fixture()
    if (reason === 'different label') f.rotation.label = '9a'.repeat(32)
    f.rotation.exchange.mockImplementationOnce(async offer => {
      if (reason === 'late') f.controller.abort()
      const answer = sdp('new2')
      return f.signed(reason === 'old offer' ? sdp('old1') : offer,
        reason === 'old answer' ? sdp('old2') : reason === 'direct path' ? answer.replace('typ relay', 'typ host') :
        reason === 'new certificate' ? answer.replace('AA:BB', 'EE:DD') :
        reason === 'changed packet duration' ? answer + 'a=ptime:40\r\n' :
        reason === 'changed slot' ? answer.replace('sendonly', 'recvonly') : answer)
    })
    await f.open(undefined, f.rotation)
    await vi.advanceTimersByTimeAsync(241_000)
    expect(f.rotation.exchange).toHaveBeenCalledTimes(1)
    expect(f.lifetime.signal.aborted).toBe(true)
    expect(f.applied).not.toHaveBeenCalled()
    expect(f.rotation.proven).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  },
)

it.each(['before', 'after'])('stops if the previous allocation is selected %s proof', async when => {
  const f = fixture()
  await f.open(undefined, f.rotation)
  if (when === 'after') await vi.advanceTimersByTimeAsync(242_000)
  f.select('old1')
  await vi.advanceTimersByTimeAsync(when === 'after' ? 40_000 : 260_000)
  expect(f.applied).toHaveBeenCalledTimes(1)
  expect(f.rotation.proven).toHaveBeenCalledTimes(when === 'after' ? 1 : 0)
  expect(f.lifetime.signal.aborted).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
})

it('waits for new candidates after stale gathering completion and compares attributes within each slot', async () => {
  const f = fixture(true)
  f.rotation.exchange.mockImplementationOnce(async offer => f.signed(offer,
    sdp('new2').replace('a=mid:0\r\na=sendonly', 'a=sendonly\r\na=mid:0')))
  await f.open(undefined, f.rotation)
  await vi.advanceTimersByTimeAsync(240_040)
  expect(f.rotation.exchange).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(2000)
  expect(f.applied).toHaveBeenCalledTimes(1)
  expect(f.rotation.proven).toHaveBeenCalledTimes(1)
  f.controller.abort()
  expect(vi.getTimerCount()).toBe(0)
})

it.each(['fresh', 'old proof', 'retired', 'operator changed', 'changed while waiting', 'detached'])(
  'binds scheduled restart to the live audience after handoff, %s', async mode => {
    const f = fixture()
    const next = { digest: 'a4'.repeat(32), label: 'c3'.repeat(32), operator: f.rotation.operator }
    let live: typeof next | undefined = f.rotation
    f.rotation.exchange.mockImplementationOnce(async offer => {
      if (mode === 'retired') live = undefined
      if (mode === 'changed while waiting') live = f.rotation
      return f.signed(offer, undefined, mode === 'old proof' ? f.rotation : next)
    })
    await f.open(undefined, { ...f.rotation, current: () => live })
    live = mode === 'detached' ? undefined : mode === 'operator changed' ? { ...next, operator: 'cf'.repeat(32) } : next
    await vi.advanceTimersByTimeAsync(241_000)
    expect(f.rotation.exchange).toHaveBeenCalledTimes(['detached', 'operator changed'].includes(mode) ? 0 : 1)
    expect(f.applied).toHaveBeenCalledTimes(mode === 'fresh' ? 1 : 0)
    expect(f.rotation.proven).toHaveBeenCalledTimes(mode === 'fresh' ? 1 : 0)
    expect(f.lifetime.signal.aborted).toBe(mode !== 'fresh')
    f.controller.abort()
    expect(vi.getTimerCount()).toBe(0)
  },
)

it('prepares one private relay with no media and hands it to the approved successor only once', async () => {
  const f = fixture()
  const take = f.prepare()
  await vi.advanceTimersByTimeAsync(20)
  expect(f.opened).toHaveBeenCalledOnce()
  expect(f.opened.mock.calls[0][0]).toMatchObject({ iceCandidatePoolSize: 1, iceTransportPolicy: 'relay',
    bundlePolicy: 'max-bundle', iceServers: [{ urls: [f.node.turnUrls.find(url => url.endsWith('transport=udp'))] }] })
  const peer = await take(async () => f.rotation.digest)
  expect(peer.getTransceivers()).toEqual([])
  await vi.advanceTimersByTimeAsync(10_001)
  expect(f.controller.signal.aborted).toBe(false)
  await expect(take(async () => f.rotation.digest)).rejects.toThrow()
  expect(f.disposed).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it.each(['missing', 'changed', 'timeout', 'occupied', 'withdrawn', 'refused'])(
  'closes a pending private relay on %s before any media offer', async mode => {
    const f = fixture()
    const take = f.prepare(mode === 'refused' ? async () => new Response('', { status: 403 }) : undefined,
      mode === 'occupied')
    await vi.advanceTimersByTimeAsync(mode === 'timeout' ? 10_001 : 10)
    if (mode === 'withdrawn') f.controller.abort()
    if (mode === 'timeout') expect(f.controller.signal.aborted).toBe(true)
    await expect(take(async () => mode === 'missing' ? undefined : mode === 'changed' ? 'dc'.repeat(32) : f.rotation.digest))
      .rejects.toThrow()
    expect(f.controller.signal.aborted).toBe(true)
    expect(f.disposed).toHaveBeenCalledTimes(mode === 'refused' ? 0 : 1)
    expect(vi.getTimerCount()).toBe(0)
  })

it.each(['login', 'grants'])('bounds a stalled %s even if the operation never settles', async stage => {
  const f = fixture()
  const take = f.prepare(stage === 'login' ? () => new Promise<Response>(() => {}) : undefined)
  const granted = vi.fn(() => new Promise<string>(() => {}))
  const done = expect(take(granted)).rejects.toThrow()
  await vi.advanceTimersByTimeAsync(10_001)
  await done
  expect(granted).toHaveBeenCalledTimes(stage === 'login' ? 0 : 1)
  expect(f.controller.signal.aborted).toBe(true)
  expect(f.disposed).toHaveBeenCalledTimes(stage === 'login' ? 0 : 1)
  expect(vi.getTimerCount()).toBe(0)
})

it('mends a broken connection where it is, with a new login and the signed answer', async () => {
  const f = fixture()
  const peer = await f.open(undefined, f.rotation)
  f.become(peer, 'connected')
  f.become(peer, 'disconnected')
  await vi.advanceTimersByTimeAsync(1000)
  f.become(peer, 'failed')
  expect(f.rotation.exchange).toHaveBeenCalledTimes(1)
  expect(f.applied).toHaveBeenCalledWith({ type: 'answer', sdp: sdp('new2') })
  f.become(peer, 'connected')
  await vi.advanceTimersByTimeAsync(MEND_MS + 5000)
  expect(f.lifetime.retire).not.toHaveBeenCalled()
  expect(f.opened).toHaveBeenCalledTimes(1)
  f.controller.abort()
})

it('does not mend the connection of somebody who may no longer take part', async () => {
  const f = fixture()
  const peer = await f.open(undefined, f.rotation)
  f.become(peer, 'connected')
  f.rotation.exchange.mockRejectedValue(Error('call-not-open'))
  f.become(peer, 'disconnected')
  await vi.advanceTimersByTimeAsync(1000)
  expect(f.rotation.exchange).toHaveBeenCalledTimes(1)
  expect(f.applied).not.toHaveBeenCalled()
  expect(f.lifetime.retire).toHaveBeenCalledTimes(1)
  expect(peer.signalingState).toBe('closed')
})

it('gives a connection up that is not mended in time', async () => {
  const f = fixture()
  let reachable = true
  const peer = await f.open(async () => { if (!reachable) throw TypeError('offline'); return f.login() }, f.rotation)
  f.become(peer, 'connected')
  reachable = false
  f.become(peer, 'disconnected')
  await vi.advanceTimersByTimeAsync(MEND_MS - 100)
  expect(f.lifetime.retire).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(200)
  expect(f.lifetime.retire).toHaveBeenCalledTimes(1)
  expect(f.rotation.exchange).not.toHaveBeenCalled()
  expect(peer.signalingState).toBe('closed')
})

it('gives a mended connection up unless both ends of its route are relays', async () => {
  const f = fixture()
  const peer = await f.open(undefined, f.rotation)
  f.become(peer, 'connected')
  f.become(peer, 'disconnected')
  await vi.advanceTimersByTimeAsync(1000)
  f.through('srflx')
  f.become(peer, 'connected')
  await vi.advanceTimersByTimeAsync(4000)
  expect(f.lifetime.retire).toHaveBeenCalledTimes(1)
})

it('does not wait for a connection that never worked', async () => {
  const f = fixture()
  const peer = await f.open(undefined, f.rotation)
  f.become(peer, 'failed')
  expect(f.lifetime.retire).toHaveBeenCalledTimes(1)
})
