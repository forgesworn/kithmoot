import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchTurnCredential, gainsRelay, hasRelay, liveIceServers, resolveIceServers } from './ice-resolve.js'
import { relayOnlyIceConfiguration } from './relay-only.js'
import { withDeviceStun } from './call-stun.js'

const profile = { urls: ['turns:relay.example:443?transport=tcp'], username: 'temporary-device', credential: 'temporary-password', ttl: 3600 }
const response = (body: unknown = profile) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json; charset=utf-8' } })
afterEach(() => vi.restoreAllMocks())

describe('independent issuer boundary', () => {
  for (const urls of [[], ['stun:stun.l.google.com:19302']]) {
    for (const failure of ['missing endpoint', 'refused', 'malformed', 'network error'] as const) {
      it(`uses only Cloudflare after ${failure}, including retired default links (${urls.length})`, async () => {
        const send = vi.fn(async () => {
          if (failure === 'network error') throw new Error('offline')
          if (failure === 'malformed') return response({ urls: [] })
          return new Response('', { status: 404 })
        })
        const servers = await resolveIceServers(urls, {
          endpoint: failure === 'missing endpoint' ? undefined : '/turn',
          location: { protocol: 'https:', hostname: 'caller.example' }, fetch: send,
        })
        expect(servers).toEqual([{ urls: 'stun:stun.cloudflare.com:3478' }])
        expect(send).toHaveBeenCalledTimes(failure === 'missing endpoint' ? 0 : 1)
      })
    }
  }

  it('requests extended TURN URLs only when the deployment explicitly opts in', async () => {
    const send = vi.fn(async () => response())
    expect(await fetchTurnCredential('/turn', { fetch: send, extendedUrls: true })).toBeDefined()
    const init = (send.mock.calls[0] as unknown as [string, RequestInit])[1]
    expect(init.headers).toEqual({ 'X-KithMoot-Turn-Urls': 'extended-v1' })
  })
  it('refuses a standby route supplied by an issuer instead of the device', async () => {
    const standby = { urls: ['turns:standby.example:443?transport=tcp'], username: 'standby-device', credential: 'standby-password' }
    expect(await fetchTurnCredential('/turn', { fetch: async () => response({ ...profile, standby }) })).toBeUndefined()
  })
  it('sends no cookies, authorisation, referrer, body or room information and refuses redirects', async () => {
    const send = vi.fn(async () => response())
    expect(await fetchTurnCredential('https://issuer.example/turn', { fetch: send })).toEqual({
      urls: profile.urls, username: profile.username, credential: profile.credential,
    })
    expect(send).toHaveBeenCalledTimes(1)
    const [url, init] = send.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://issuer.example/turn')
    expect(init).toEqual({ signal: expect.any(AbortSignal), credentials: 'omit', redirect: 'error',
      referrerPolicy: 'no-referrer', cache: 'no-store', mode: 'cors' })
  })
  for (const endpoint of ['http://issuer.example/turn', '//issuer.example/turn',
    'https://root:secret@issuer.example/turn', 'https://issuer.example/turn?apiKey=secret',
    '/turn#room-key', '/turn?room=secret', '/\\issuer.example/turn', '/turn\n', 'relative/turn', 'x'.repeat(2049)]) {
    it(`refuses an unsafe endpoint before contacting it (${JSON.stringify(endpoint.slice(0, 70))})`, async () => {
      const send = vi.fn(async () => response())
      expect(await fetchTurnCredential(endpoint, { fetch: send })).toBeUndefined()
      expect(send).not.toHaveBeenCalled()
    })
  }
  for (const patch of [{ ttl: undefined }, { ttl: 3599 }, { ttl: 86401 }, { ttl: '3600' }, { ttl: 3600.5 },
    { secret: 'root-key' }, { apiKey: 'account-key' }, { expiresAt: 9999999999 },
    { username: ['not-a-string'] }, { credential: {} }, { urls: ['stun:relay.example:3478'] },
    { urls: ['https://relay.example/'] }, { urls: ['turn:user:password@relay.example:3478'] }]) {
    it(`refuses malformed, master-key or unsupported lease fields (${JSON.stringify(patch)})`, async () => {
      expect(await fetchTurnCredential('/turn', { fetch: async () => response({ ...profile, ...patch }) })).toBeUndefined()
    })
  }
  it('bounds streamed bytes without trusting Content-Length and cancels the reader', async () => {
    let canceled = false
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(16385)) },
      cancel() { canceled = true },
    })
    expect(await fetchTurnCredential('/turn', { fetch: async () => new Response(stream, {
      headers: { 'content-type': 'application/json', 'content-length': '1' },
    }) })).toBeUndefined()
    expect(canceled).toBe(true)
  })
  it('bounds a stalled response body and cancels it', async () => {
    let canceled = false
    const stream = new ReadableStream<Uint8Array>({ cancel() { canceled = true } })
    const started = Date.now()
    expect(await fetchTurnCredential('/turn', { fetch: async () => new Response(stream, {
      headers: { 'content-type': 'application/json' },
    }), timeoutMs: 20 })).toBeUndefined()
    expect(Date.now() - started).toBeLessThan(1000)
    expect(canceled).toBe(true)
  })
  it('bounds fetches which ignore abort and never reads their late body', async () => {
    let finish!: (response: Response) => void
    const result = fetchTurnCredential('/turn', { fetch: () => new Promise(resolve => { finish = resolve }), timeoutMs: 20 })
    expect(await result).toBeUndefined()
    const late = response()
    const read = vi.spyOn(late.body!, 'getReader')
    finish(late)
    await Promise.resolve(); await Promise.resolve()
    expect(read).not.toHaveBeenCalled()
  })
  it('does not hand expired credentials to a new relay-only peer after refresh fails', async () => {
    let now = 100
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const options = { endpoint: '/turn', location: { protocol: 'https:', hostname: 'caller.example' } }
    const servers = withDeviceStun(await resolveIceServers([], { ...options, fetch: async () => response() }), ['stun:chosen.example:3478'])
    expect(hasRelay(servers)).toBe(true)
    now += 40 * 60 * 1000
    const failedRefresh = await resolveIceServers([], { ...options, fetch: async () => new Response('', { status: 503 }) })
    expect(() => relayOnlyIceConfiguration(failedRefresh)).toThrow()
    expect(() => relayOnlyIceConfiguration(liveIceServers(servers))).not.toThrow()
    now = 100 + 3600 * 1000
    expect(hasRelay(servers)).toBe(false)
    expect(() => relayOnlyIceConfiguration(liveIceServers(servers))).toThrow()
    expect(liveIceServers(servers).every(server => ![server.urls].flat().some(url => url.startsWith('turn')))).toBe(true)
  })
  it('starts the lease before the request, so network time is not added to validity', async () => {
    let now = 0
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const relay = await fetchTurnCredential('/turn', { fetch: async () => { now = 3000; return response() } })
    expect(relay).toBeDefined()
    now = 3600 * 1000
    expect(liveIceServers([relay!])).toEqual([])
  })
})

describe('a relay newly within reach', () => {
  const login = (username: string, ...urls: string[]): RTCIceServer => ({ urls, username, credential: `${username}-secret` })
  const stun: RTCIceServer = { urls: 'stun:chosen.example:3478' }

  it('is a first relay, or another address beside the one already held', () => {
    expect(gainsRelay([], [login('a', 'turns:room.example:443?transport=tcp')])).toBe(true)
    expect(gainsRelay([stun], [stun, login('a', 'turns:room.example:443?transport=tcp')])).toBe(true)
    expect(gainsRelay(
      [login('d', 'turn:deployment.example:3478')],
      [login('d', 'turn:deployment.example:3478'), login('a', 'turns:room.example:443?transport=tcp')],
    )).toBe(true)
  })

  it('is not a renewed login for the same relay', () => {
    const urls = ['turn:room.example:3478', 'turns:room.example:443?transport=tcp']
    expect(gainsRelay([stun, login('a', ...urls)], [stun, login('b', ...urls)])).toBe(false)
    expect(gainsRelay([login('a', ...urls)], [login('b', urls[1]!)])).toBe(false)
  })

  it('is not a relay being taken away, and is one when it comes back', () => {
    const held = [stun, login('a', 'turns:room.example:443?transport=tcp')]
    expect(gainsRelay(held, [stun])).toBe(false)
    expect(gainsRelay([stun], held)).toBe(true)
  })

  it('counts a login that has run out as no longer held', async () => {
    let now = 100
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const options = { endpoint: '/turn', location: { protocol: 'https:', hostname: 'caller.example' } }
    const first = await resolveIceServers([], { ...options, fetch: async () => response() })
    const renewed = await resolveIceServers([], { ...options, fetch: async () => response() })
    expect(gainsRelay(first, renewed)).toBe(false)
    now += 2 * 3600 * 1000
    const late = await resolveIceServers([], { ...options, fetch: async () => response() })
    expect(gainsRelay(first, late)).toBe(true)
  })
})
