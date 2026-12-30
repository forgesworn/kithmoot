import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest'
import { finalizeEvent, generateSecretKey, type Event } from 'nostr-tools/pure'
import { useWebSocketImplementation } from 'nostr-tools/pool'
import { NostrRelayPool, PROBE_QUIET_MS } from './relay-pool.js'
import { FakeWebSocket, fakeRelay, resetFakeRelays, type FakeRelayServer } from '../test/fake-socket.js'
import { boundedEventVerifier } from './verify.js'
import { nothingKept } from './publish-outcome.js'
import { RelayDialGate, relayDials, type RelayDialLease } from './relay-dial-gate.js'

// Must happen before any pool is constructed: SimplePool reads the websocket
// implementation once, in its constructor.
beforeAll(() => {
  useWebSocketImplementation(FakeWebSocket as unknown as typeof WebSocket)
})

const URL_A = 'wss://relay-a.test'
const URL_B = 'wss://relay-b.test'

function evt(kind = 20461, tags: string[][] = []): Event {
  return finalizeEvent(
    { kind, created_at: Math.floor(Date.now() / 1000), tags, content: 'x' },
    generateSecretKey(),
  )
}

/** Let the fake sockets connect and every queued frame be delivered. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

describe('NostrRelayPool', () => {
  let a: FakeRelayServer
  let b: FakeRelayServer
  let pool: NostrRelayPool

  beforeEach(() => {
    resetFakeRelays()
    // The gate outlives every pool, and fake clocks move it about.
    relayDials.clear()
    a = fakeRelay(URL_A)
    b = fakeRelay(URL_B)
    // Redials wait no random moment here; the jitter has tests of its own.
    pool = new NostrRelayPool([URL_A, URL_B], undefined, { reconnectJitterMs: 0 })
  })

  afterEach(() => {
    pool.close()
    vi.useRealTimers()
  })

  it('suspends recovery, stalls and scheduled read-back, then recreates readers without replaying seen events', async () => {
    vi.useFakeTimers(); pool.close(); pool = new NostrRelayPool([URL_A])
    const seen: string[] = [], first = evt(1), missed = evt(1)
    pool.subscribe([{ kinds: [1] }], e => seen.push(e.id))
    const sent = pool.publish(first); await vi.advanceTimersByTimeAsync(1); await sent
    expect(seen).toEqual([first.id])
    pool.suspend(); const frames = a.frames.length, attempts = a.attempts
    a.seed(missed)
    await vi.advanceTimersByTimeAsync(30_000)
    // The plain test socket permits cancellation CLOSE frames. The owned
    // native socket fences those too; neither path starts fresh REQ/EVENT.
    expect(a.frames.slice(frames).every(frame => JSON.parse(frame)[0] === 'CLOSE')).toBe(true)
    expect(a.attempts).toBe(attempts); expect(seen).toEqual([first.id])
    await pool.joinBackground(); pool.resume(); await vi.advanceTimersByTimeAsync(1)
    expect(seen).toEqual([first.id, missed.id]); expect(a.attempts).toBe(attempts + 1)
  })

  it('leaves an already sent slower publication ACK drainable while forbidding retries and new work', async () => {
    vi.useFakeTimers(); pool.close()
    const sockets: FakeWebSocket[] = []
    class Socket extends FakeWebSocket { constructor(url: string) { super(url); sockets.push(this) } }
    pool = new NostrRelayPool([URL_A, URL_B], undefined, { websocketImplementation: Socket as unknown as typeof WebSocket })
    b.silent = true
    const event = evt(), sent = pool.publish(event)
    await vi.advanceTimersByTimeAsync(1); await sent
    expect(b.stored.some(e => e.id === event.id)).toBe(true); expect(pool.publishing).toBe(true)
    pool.suspend()
    expect(() => pool.resume()).toThrow('not drained')
    await expect(pool.publish(evt())).rejects.toThrow('suspended')
    expect(() => pool.subscribe([], () => {})).toThrow('suspended')
    expect(() => pool.reconnect()).toThrow('suspended')
    sockets.find(s => s.url.startsWith(URL_B))!.deliver(JSON.stringify(['OK', event.id, true, 'accepted']))
    await vi.advanceTimersByTimeAsync(1); expect(pool.publishing).toBe(false)
    await pool.joinBackground(); pool.resume()
  })

  it('cancels a retry delay without reopening or resending during suspension', async () => {
    vi.useFakeTimers(); pool.close(); pool = new NostrRelayPool([URL_A])
    a.silent = true
    const failure = expect(pool.publish(evt())).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(1)
    pool.suspend(); const attempts = a.attempts, writes = a.stored.length
    await vi.advanceTimersByTimeAsync(30_000); await failure
    expect(a.attempts).toBe(attempts); expect(a.stored).toHaveLength(writes); expect(pool.publishing).toBe(false)
    await pool.joinBackground()
  })

  it('cancels active query, probe and read-back obligations instead of waiting for new deadlines', async () => {
    vi.useFakeTimers(); pool.close(); pool = new NostrRelayPool([URL_A])
    const sent = pool.publish(evt(1)); await vi.advanceTimersByTimeAsync(1); await sent
    a.silent = true
    await vi.advanceTimersByTimeAsync(3100)
    const query = pool.query(URL_A, [{ kinds: [1] }], 30_000), probe = pool.probe(30_000)
    await vi.advanceTimersByTimeAsync(1); pool.suspend(); const frames = a.frames.length
    expect((await query).complete).toBe(false); await probe; await pool.joinBackground()
    pool.resume(); await vi.advanceTimersByTimeAsync(30_000)
    expect(a.frames.slice(frames).every(frame => JSON.parse(frame)[0] === 'CLOSE')).toBe(true)
    expect(pool.health()[0]!.unreturned).toBeUndefined()
  })

  it('retains the original history deadline across a pause beyond it', async () => {
    vi.useFakeTimers(); pool.close(); pool = new NostrRelayPool([URL_A])
    a.silent = true; let eosed = 0
    pool.subscribe([{ kinds: [1] }], () => {}, () => eosed++)
    await vi.advanceTimersByTimeAsync(1000); pool.suspend()
    await vi.advanceTimersByTimeAsync(10_000); expect(eosed).toBe(0)
    await pool.joinBackground(); pool.resume(); await vi.advanceTimersByTimeAsync(1)
    expect(eosed).toBe(1)
    await vi.advanceTimersByTimeAsync(9000); expect(eosed).toBe(1)
  })

  it('settles every unfinished dial on suspension without waiting for connection deadlines', async () => {
    vi.useFakeTimers()
    pool.close()
    const gate = new RelayDialGate()
    gate.failed(URL_A + '/')
    const previousBackoff = gate.retryAt(URL_A + '/')
    await vi.advanceTimersByTimeAsync(1000)
    pool = new NostrRelayPool([URL_A, URL_B], undefined, { dialGate: gate })
    a.stallConnections = true; b.stallConnections = true
    pool.subscribe([{ kinds: [1] }], () => {})
    await vi.advanceTimersByTimeAsync(1)
    expect(a.stalled.size).toBe(1); expect(b.stalled.size).toBe(1)
    const before = Date.now()
    pool.suspend(); await pool.joinBackground()
    expect(Date.now()).toBe(before)
    expect(a.stalled.size).toBe(0); expect(b.stalled.size).toBe(0)
    expect(gate.retryAt(URL_A + '/')).toBe(previousBackoff)
    expect(gate.failing(URL_B + '/')).toBe(false)
    expect(gate.open(URL_A + '/')).toBe(true)
    a.stallConnections = false; b.stallConnections = false
    pool.resume(); await vi.advanceTimersByTimeAsync(1)
    expect(a.frames.some(frame => JSON.parse(frame)[0] === 'REQ')).toBe(true)
    expect(b.frames.some(frame => JSON.parse(frame)[0] === 'REQ')).toBe(true)
  })

  it('repeated cancellation never releases a dial reservation acquired by another pool after the drain', async () => {
    vi.useFakeTimers(); pool.close()
    const gate = new RelayDialGate()
    gate.failed(URL_A + '/'); await vi.advanceTimersByTimeAsync(1000)
    pool = new NostrRelayPool([URL_A], undefined, { dialGate: gate })
    a.stallConnections = true; pool.subscribe([{ kinds: [1] }], () => {})
    await vi.advanceTimersByTimeAsync(1); pool.suspend(); await pool.joinBackground()
    expect(gate.take(URL_A + '/')).toBe(true)
    pool.close(); expect(gate.open(URL_A + '/')).toBe(false)
  })

  it('cancelling a cached connected ensure cannot release another pool’s dial reservation', async () => {
    vi.useFakeTimers(); pool.close()
    const gate = new RelayDialGate(), starts: (() => void)[] = []
    let delayed = false
    pool = new NostrRelayPool([URL_A], undefined, { dialGate: gate, ownBackground: body => delayed
      ? new Promise<void>((resolve, reject) => { starts.push(() => { void body().then(resolve, reject) }) }) : body() })
    pool.subscribe([{ kinds: [1] }], () => {}); await vi.advanceTimersByTimeAsync(1)
    gate.failed(URL_A + '/'); await vi.advanceTimersByTimeAsync(1000)
    const other = gate.reserve(URL_A + '/')!
    delayed = true; const publication = expect(pool.publish(evt())).rejects.toThrow()
    expect(starts).toHaveLength(1); pool.suspend(); starts[0]!()
    await publication; await pool.joinBackground()
    expect(gate.open(URL_A + '/')).toBe(false)
    expect(gate.release(other)).toBe(true)
  })

  it('a second success callback cannot release a reservation acquired after the first callback', async () => {
    vi.useFakeTimers(); pool.close()
    let other: RelayDialLease | undefined
    class Gate extends RelayDialGate {
      override release(receipt: RelayDialLease): boolean {
        const released = super.release(receipt)
        if (released && !other) other = this.reserve(URL_A + '/')
        return released
      }
    }
    const gate = new Gate(); gate.failed(URL_A + '/'); await vi.advanceTimersByTimeAsync(1000)
    pool = new NostrRelayPool([URL_A], undefined, { dialGate: gate })
    pool.subscribe([{ kinds: [1] }], () => {}); await vi.advanceTimersByTimeAsync(1)
    expect(other).toBeDefined(); expect(gate.open(URL_A + '/')).toBe(false)
    pool.close(); expect(gate.open(URL_A + '/')).toBe(false)
  })

  it('refuses a delayed ownership body before it can dial after the pause latch', async () => {
    vi.useFakeTimers(); pool.close()
    let start!: () => void
    pool = new NostrRelayPool([URL_A], undefined, { ownBackground: body => new Promise<void>((resolve, reject) => {
      start = () => { void body().then(resolve, reject) }
    }) })
    const failure = expect(pool.publish(evt())).rejects.toThrow()
    pool.suspend(); start(); await vi.advanceTimersByTimeAsync(30_000); await failure; await pool.joinBackground()
    expect(a.attempts).toBe(0); expect(a.frames).toHaveLength(0)
  })

  it('recovers a failed first connection without interrupting a healthy relay', async () => {
    vi.useFakeTimers()
    const missing = 'wss://later.test'
    pool.close()
    pool = new NostrRelayPool([URL_A, missing], undefined, { reconnectJitterMs: 0 })
    const seen: string[] = []
    pool.subscribe([{ kinds: [20461] }], event => seen.push(event.id))
    await vi.advanceTimersByTimeAsync(1)
    const healthyRequests = a.frames.filter(frame => JSON.parse(frame)[0] === 'REQ').length
    const later = fakeRelay(missing)
    const missed = evt(); later.seed(missed)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(seen).toEqual([missed.id])
    expect(a.connections).toBe(1)
    expect(a.frames.filter(frame => JSON.parse(frame)[0] === 'REQ')).toHaveLength(healthyRequests)
  })

  it('recovers after a disconnected relay stalls its next handshake and delivers missed same-second events once', async () => {
    vi.useFakeTimers()
    pool.close()
    pool = new NostrRelayPool([URL_A, URL_B], undefined, { reconnectJitterMs: 0 })
    const first = evt(), missed = evt()
    expect(first.created_at).toBe(missed.created_at)
    a.seed(first); b.seed(first)
    const seen: string[] = []
    pool.subscribe([{ kinds: [20461] }], event => seen.push(event.id))
    await vi.advanceTimersByTimeAsync(1)
    expect(seen).toEqual([first.id])
    a.stallConnections = true
    a.disconnectAll()
    a.seed(missed)
    await vi.advanceTimersByTimeAsync(24_000)
    expect(seen).toEqual([first.id])
    a.stallConnections = false
    await vi.advanceTimersByTimeAsync(11_000)
    expect(seen).toEqual([first.id, missed.id])
    expect(b.connections).toBe(1)
  })

  it('does not lose a replacement socket when the dropped reader closes again after its idle timeout', async () => {
    vi.useFakeTimers()
    pool.close()
    pool = new NostrRelayPool([URL_A], undefined, { reconnectJitterMs: 0 })
    const seen: string[] = []
    pool.subscribe([{ kinds: [20461] }], event => seen.push(event.id))
    await vi.advanceTimersByTimeAsync(1)
    a.disconnectAll()
    await vi.advanceTimersByTimeAsync(16_000)
    expect(a.attempts).toBe(2)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(pool.health()[0]?.state).toBe('connected')
    const live = evt()
    const send = pool.publish(live)
    await vi.advanceTimersByTimeAsync(5_000)
    await send
    expect(seen).toEqual([live.id])
    expect(a.attempts).toBe(2)
    pool.close()
    expect(a.connections).toBe(0)
  })

  it('restores readers when a publish reconnects the socket before subscription recovery', async () => {
    vi.useFakeTimers()
    pool.close()
    pool = new NostrRelayPool([URL_A, URL_B])
    const first = evt(), missed = evt()
    a.seed(first); b.seed(first)
    const seen: string[] = []
    pool.subscribe([{ kinds: [20461] }], event => seen.push(event.id))
    await vi.advanceTimersByTimeAsync(1)
    const healthyRequests = b.frames.filter(frame => JSON.parse(frame)[0] === 'REQ').length
    a.disconnectAll()
    a.seed(missed)
    // A presence heartbeat can reopen the socket before the recovery timer.
    // A connected socket does not imply that the old readers survived.
    const published = pool.publish(evt(20462))
    await vi.advanceTimersByTimeAsync(1)
    await published
    expect(pool.health()[0]!.state).toBe('connected')
    // A recovered socket needs its readers on the next recovery tick. The
    // disconnected-dial cooldown must not leave it write-only for 15s.
    await vi.advanceTimersByTimeAsync(5_000)
    expect(seen).toEqual([first.id, missed.id])
    expect(b.connections).toBe(1)
    expect(b.frames.filter(frame => JSON.parse(frame)[0] === 'REQ')).toHaveLength(healthyRequests)
  })

  it('does not recreate a closed subscription while its relay is unavailable', async () => {
    vi.useFakeTimers()
    pool.close()
    pool = new NostrRelayPool([URL_A])
    const seen = vi.fn()
    const off = pool.subscribe([{ kinds: [20461] }], seen)
    await vi.advanceTimersByTimeAsync(1)
    a.disconnectAll()
    off()
    a.seed(evt())
    await vi.advanceTimersByTimeAsync(30_000)
    expect(a.connections).toBe(0)
    expect(seen).not.toHaveBeenCalled()
    pool.close()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(a.connections).toBe(0)
  })

  it('refuses to be built with no relays at all', () => {
    expect(() => new NostrRelayPool([])).toThrow(/at least one relay/)
  })

  it('publishes to every relay, not to whichever one answers first', async () => {
    // No relay is load-bearing, which is the entire point: an event that
    // reached only one of them is an event that disappears when that relay
    // does.
    const event = evt()
    await pool.publish(event)

    expect(a.stored.map((e) => e.id)).toEqual([event.id])
    expect(b.stored.map((e) => e.id)).toEqual([event.id])
  })

  it('asks one relay alone and writes to one relay alone, quietly', async () => {
    // A room's shared subscription hides which relay held what; a device
    // putting history back has to ask, and write to, each one separately.
    const onlyA = evt(1460, [['d', 'room']])
    const onBoth = evt(1460, [['d', 'room']])
    a.seed(onlyA); a.seed(onBoth); b.seed(onBoth)
    const fromB = await pool.query(URL_B, [{ kinds: [1460], '#d': ['room'] }], 2_000)
    expect(fromB.complete).toBe(true)
    expect(fromB.events.map(e => e.id)).toEqual([onBoth.id])
    const fromA = await pool.query(URL_A, [{ kinds: [1460], '#d': ['room'] }], 2_000)
    expect(fromA.complete).toBe(true)
    expect(fromA.events.map(e => e.id).sort()).toEqual([onlyA.id, onBoth.id].sort())
    await pool.publishQuietly(URL_B, onlyA)
    expect(b.stored.map(e => e.id)).toContain(onlyA.id)
    expect(a.stored.filter(e => e.id === onlyA.id)).toHaveLength(1)
    // Quiet: neither a refusal nor an acceptance is shown as the relay's health.
    b.rejectPublishes = true
    await expect(pool.publishQuietly(URL_B, evt(1460, [['d', 'room']]))).rejects.toBeTruthy()
    expect(pool.health()[1]!.lastError).toBeUndefined()
    expect(pool.health()[1]!.lastPublishedAt).toBeUndefined()
    expect(pool.publishing).toBe(false)
    await expect(pool.publishQuietly('wss://elsewhere.test', onlyA)).rejects.toThrow(/not a writable relay/)
    await expect(pool.query('wss://elsewhere.test', [{ kinds: [1460] }])).rejects.toThrow(/not a readable relay/)
  })

  it('says a query that timed out is unknown, not empty', async () => {
    a.silent = true
    a.seed(evt(1460, [['d', 'room']]))
    expect(await pool.query(URL_A, [{ kinds: [1460], '#d': ['room'] }], 200)).toEqual({ events: [], complete: false })
  })

  it('says a query the relay refused with CLOSED was refused, not timed out', async () => {
    a.refuseReads = 'auth-required: sign in first'
    expect(await pool.query(URL_A, [{ kinds: [1460], '#d': ['room'] }], 2_000)).toEqual({ events: [], complete: false, closed: true })
  })

  it('does not call an answered query refused', async () => {
    a.seed(evt(1460, [['d', 'room']]))
    const answer = await pool.query(URL_A, [{ kinds: [1460], '#d': ['room'] }], 2_000)
    expect(answer.complete).toBe(true)
    expect(answer.closed).toBeUndefined()
  })

  it('enforces an explicit query event cap before appending and closes its own request', async () => {
    const first = evt(1460), second = evt(1460)
    a.seed(first); a.seed(second)
    const result = await pool.query(URL_A, [{ kinds: [1460] }], 2000, 1)
    expect(result.complete).toBe(false)
    expect(result.events).toHaveLength(1)
    expect(result.events[0]!.id).toBe(first.id)
    expect(a.closedSubscriptions()).toHaveLength(1)
  })

  it.each([0, -1, NaN, Infinity, 1.5])('rejects invalid explicit query cap %s before opening a request', async maxEvents => {
    await expect(pool.query(URL_A, [{ kinds: [1460] }], 2000, maxEvents)).rejects.toThrow('invalid query event limit')
    expect(a.frames).toEqual([])
  })

  it('says when every relay has answered, so a caller can close without cutting a slow one off', async () => {
    await pool.publish(evt())
    await pool.settled()
    expect(pool.publishing).toBe(false)

    // A relay that never answers holds the publish open; settling gives up
    // at its deadline rather than waiting for ever.
    b.silent = true
    await pool.publish(evt())
    expect(pool.publishing).toBe(true)
    const started = Date.now()
    await pool.settled(50)
    expect(Date.now() - started).toBeLessThan(1_000)
  })

  it('succeeds when one relay accepts and the other refuses', async () => {
    b.rejectPublishes = true
    const event = evt()

    await expect(pool.publish(event)).resolves.toBeUndefined()
    expect(a.stored.map((e) => e.id)).toEqual([event.id])
  })

  describe('says whether a failed publish may have left the event somewhere', () => {
    /** What `publish` rejected with, given time for its retries. */
    async function failure(): Promise<unknown> {
      const failed = pool.publish(evt()).then(() => { throw new Error('it was published') }, (error: unknown) => error)
      await vi.advanceTimersByTimeAsync(60_000)
      return failed
    }
    /** Answer the nth EVENT this relay is sent as `answer` says. */
    function script(server: FakeRelayServer, answer: (attempt: number, socket: FakeWebSocket, id: string) => void): void {
      const original = server.receive.bind(server)
      let attempts = 0
      server.receive = (socket, frame) => {
        const message = JSON.parse(frame)
        if (message[0] === 'EVENT') answer(++attempts, socket, message[1].id)
        else original(socket, frame)
      }
    }
    const refuse = (reason: string) => (_: number, socket: FakeWebSocket, id: string) => socket.deliver(JSON.stringify(['OK', id, false, reason]))
    beforeEach(() => { vi.useFakeTimers() })

    it('is certain when every relay turned it away', async () => {
      a.rejectPublishes = true
      b.rejectPublishes = true
      expect(nothingKept(await failure())).toBe(true)
    })

    it('is certain when no socket ever opened', async () => {
      a.refuseConnections = true
      b.refuseConnections = true
      expect(nothingKept(await failure())).toBe(true)
    })

    it('is certain when nothing was written at all', async () => {
      pool.suspend()
      expect(nothingKept(await failure())).toBe(true)
      pool.close()
      expect(nothingKept(await failure())).toBe(true)
      pool = new NostrRelayPool([{ url: URL_A, read: true, write: false }])
      expect(nothingKept(await failure())).toBe(true)
    })

    it('is certain when every relay is being left alone', async () => {
      for (const { url } of pool.health()) relayDials.throttled(url)
      const failed = await pool.publish(evt(1)).then(() => undefined, (error: unknown) => error)
      expect(String(failed)).toMatch(/asked this device to slow down/)
      expect(nothingKept(failed)).toBe(true)
    })

    it('is in doubt when one relay refused and another never answered', async () => {
      a.rejectPublishes = true
      b.silent = true
      const error = await failure()
      expect(String(error)).toMatch(/every relay rejected the event/)
      expect(nothingKept(error)).toBe(false)
    })

    it('is in doubt when a relay went quiet once and refused it the next time', async () => {
      pool.close()
      pool = new NostrRelayPool([URL_A], undefined, { reconnectJitterMs: 0 })
      let sent = 0
      script(a, (attempt, socket, id) => { sent = attempt; if (attempt > 1) refuse('blocked: not you')(attempt, socket, id) })
      const error = await failure()
      expect(sent).toBe(2)
      expect(String(error)).toMatch(/blocked: not you/)
      expect(nothingKept(error)).toBe(false)
    })

    it('is in doubt when the connection was lost after the event was sent', async () => {
      pool.close()
      pool = new NostrRelayPool([URL_A], undefined, { reconnectJitterMs: 0 })
      script(a, () => { a.disconnectAll() })
      expect(nothingKept(await failure())).toBe(false)
    })

    it('is in doubt when the socket broke after the event was sent', async () => {
      pool.close()
      pool = new NostrRelayPool([URL_A], undefined, { reconnectJitterMs: 0 })
      script(a, (_, socket) => { socket.onerror?.() })
      expect(nothingKept(await failure())).toBe(false)
    })

    it.each(['error: could not store it', 'duplicate: already have this event', 'not today'])('is in doubt when a relay only says "%s"', async (reason) => {
      pool.close()
      pool = new NostrRelayPool([URL_A], undefined, { reconnectJitterMs: 0 })
      script(a, refuse(reason))
      expect(nothingKept(await failure())).toBe(false)
    })
  })

  it('fails only when every relay refuses', async () => {
    a.rejectPublishes = true
    b.rejectPublishes = true

    // Each relay's own words ride the error: the reason a room cannot start
    // is on a relay's lips, and a box that holds only drops says exactly
    // what it holds.
    await expect(pool.publish(evt())).rejects.toThrow(/every relay rejected the event \(.*blocked: this relay refuses everything.*\)/)
  })

  it('hears an event once, however many relays deliver it', async () => {
    // Publishing everywhere means being told everything twice, and a caller
    // of `RelayTransport` is promised it hears each event once. `nostr-tools`
    // happens to de-duplicate within a subscription too, so this pins the
    // contract rather than one line of ours - deleting our own `seen` set
    // leaves this green. Which is the point: the day the dependency stops
    // doing it, this is what notices.
    const event = evt()
    a.seed(event)
    b.seed(event)

    const seen: string[] = []
    pool.subscribe([{ kinds: [20461] }], (e) => seen.push(e.id))
    await settle()

    expect(seen).toEqual([event.id])
  })

  it('fans every filter out to every relay, and ORs them', async () => {
    // `subscribeMany` takes one filter per relay, so a multi-filter subscribe
    // has to be fanned out and regrouped - otherwise a second filter is
    // silently dropped and the room goes deaf to a whole kind. This is the
    // piece most likely to break on a version bump.
    const roster = evt(20461)
    const chat = evt(1460)
    a.seed(roster)
    b.seed(chat)

    const seen: number[] = []
    pool.subscribe([{ kinds: [20461] }, { kinds: [1460] }], (e) => seen.push(e.kind))
    await settle()

    expect(seen.sort()).toEqual([1460, 20461])
    // Both filters reached both relays, grouped into one REQ each.
    for (const relay of [a, b]) {
      expect(relay.requestedFilters()).toHaveLength(1)
      expect(relay.requestedFilters()[0]).toEqual([{ kinds: [20461] }, { kinds: [1460] }])
    }
  })

  it('delivers events published while the subscription is open', async () => {
    const seen: string[] = []
    pool.subscribe([{ kinds: [20461] }], (e) => seen.push(e.id))
    await settle()

    const event = evt()
    await pool.publish(event)
    await settle()

    expect(seen).toEqual([event.id])
  })

  it('stops delivering, and closes the subscription on every relay, once unsubscribed', async () => {
    const seen: string[] = []
    const unsub = pool.subscribe([{ kinds: [20461] }], (e) => seen.push(e.id))
    await settle()

    unsub()
    await settle()

    expect(a.closedSubscriptions()).toHaveLength(1)
    expect(b.closedSubscriptions()).toHaveLength(1)

    await pool.publish(evt())
    await settle()
    expect(seen).toEqual([])
  })

  it('refuses to publish or subscribe once closed', async () => {
    pool.close()

    await expect(pool.publish(evt())).rejects.toThrow(/pool is closed/)
    expect(() => pool.subscribe([{ kinds: [20461] }], () => {})).toThrow(/pool is closed/)
  })

  it('re-opens its subscriptions when a relay drops the socket', async () => {
    // A conference room is nothing but long-lived subscriptions, and a relay
    // restart, a laptop lid, or a phone crossing from Wi-Fi to mobile closes
    // every one of them from the far side. Nothing tells the person; the
    // room simply stops hearing anybody new and, after the presence
    // timeout, everybody else stops hearing them.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    const tick = () => vi.advanceTimersByTimeAsync(0)
    // Somebody else on the same relay, whose publishes prove whether our
    // subscription is live there - a pool of one relay, so nothing can be
    // heard by way of another.
    const mine = new NostrRelayPool([URL_A])
    const theirs = new NostrRelayPool([URL_A])
    try {
      const seen: string[] = []
      mine.subscribe([{ kinds: [20461] }], (e) => seen.push(e.id))
      await tick()

      const before = evt()
      await theirs.publish(before)
      await tick()
      expect(seen).toEqual([before.id])

      a.disconnectAll()
      await tick()
      expect(a.connections).toBe(0)

      // nostr-tools waits out a backoff before dialling again; give it
      // several, not one, so the test pins the behaviour and not the number.
      await vi.advanceTimersByTimeAsync(60_000)

      const after = evt()
      await theirs.publish(after)
      await tick()
      expect(seen).toEqual([before.id, after.id])
    } finally {
      mine.close()
      theirs.close()
      vi.useRealTimers()
    }
  })

  it('enforces read and write permissions independently', async () => {
    pool.setRelays([{ url: URL_A, read: true, write: false }, { url: URL_B, read: false, write: true }])
    const received = evt()
    a.seed(received)
    const seen: string[] = []
    pool.subscribe([{ kinds: [20461] }], event => seen.push(event.id))
    await settle()
    const sent = evt()
    await pool.publish(sent)
    expect(seen).toEqual([received.id])
    expect(a.stored.map(event => event.id)).toEqual([received.id])
    expect(b.stored.map(event => event.id)).toEqual([sent.id])
    expect(b.requestedFilters()).toHaveLength(0)
    pool.setRelays([{ url: URL_A, read: true, write: false }])
    await expect(pool.publish(evt())).rejects.toThrow('no writable relay')
  })

  it('moves live subscriptions to added relays, closes removed sockets and does not replay duplicates', async () => {
    pool.setRelays([URL_A])
    const first = evt(); a.seed(first); b.seed(first)
    const second = evt(); b.seed(second)
    const seen: string[] = []
    const off = pool.subscribe([{ kinds: [20461] }], event => seen.push(event.id))
    await settle()
    expect(seen).toEqual([first.id])
    pool.setRelays([URL_B])
    await settle()
    expect(a.connections).toBe(0)
    expect(seen).toEqual([first.id, second.id])
    await pool.publish(evt())
    await settle()
    expect(a.stored).toHaveLength(1)
    expect(seen).toHaveLength(3)
    pool.reconnect(); await settle()
    expect(seen).toHaveLength(3)
    off(); await settle()
    expect(b.closedSubscriptions().length).toBeGreaterThan(0)
  })

  it('reports real connections and accepted or rejected writes separately', async () => {
    expect(pool.health().every(relay => relay.state === 'idle')).toBe(true)
    pool.subscribe([{ kinds: [20461] }], () => {})
    await settle()
    expect(pool.health().every(relay => relay.state === 'connected')).toBe(true)
    b.rejectPublishes = true
    await pool.publish(evt())
    const [first, second] = pool.health()
    expect(first).toMatchObject({ state: 'connected', lastPublishedAt: expect.any(Number), publishLatencyMs: expect.any(Number) })
    expect(second).toMatchObject({ state: 'connected', lastError: 'Write refused: not accepted from this account or kind' })
    expect(second!.lastPublishedAt).toBeUndefined()
    a.disconnectAll()
    expect(pool.health()[0]!.state).toBe('disconnected')
    pool.close()
    expect(pool.health().every(relay => relay.state === 'closed')).toBe(true)
  })

  it('records a read only when the relay itself answered it', async () => {
    expect(pool.health().every(relay => relay.readEvidence === undefined)).toBe(true)
    b.refuseReads = 'restricted: members only'
    pool.subscribe([{ kinds: [20461] }], () => {})
    await settle()
    const [first, second] = pool.health()
    expect(first!.readEvidence).toBe('confirmed')
    expect(second!.readEvidence).toBe('refused')
  })

  it('does not call a relay fault a refused read', async () => {
    a.refuseReads = 'error: database unavailable'
    pool.subscribe([{ kinds: [20461] }], () => {})
    await settle()
    expect(pool.health()[0]!.readEvidence).toBeUndefined()
  })

  it('says a relay wants authentication to read, apart from refusing outright', async () => {
    a.refuseReads = 'auth-required: sign in first'
    pool.subscribe([{ kinds: [20461] }], () => {})
    await settle()
    expect(pool.health()[0]!.readEvidence).toBe('authentication-required')
  })

  it('does not let one subscription\'s answered read hide another\'s refusal on the same relay', async () => {
    a.refuseReads = 'blocked: not this kind'
    a.refuseReadKinds = [30078]
    pool.subscribe([{ kinds: [20461] }], () => {})
    await settle()
    expect(pool.health()[0]!.readEvidence).toBe('confirmed')
    const stop = pool.subscribe([{ kinds: [30078] }], () => {})
    await settle()
    expect(pool.health()[0]!.readEvidence).toBe('refused')
    // The refused reader gone, what is left is what the relay said to the rest.
    stop()
    expect(pool.health()[0]!.readEvidence).toBe('confirmed')
  })

  it('leaves a read unknown when the relay never answers it', async () => {
    vi.useFakeTimers()
    a.silent = true
    pool.subscribe([{ kinds: [20461] }], () => {})
    await vi.advanceTimersByTimeAsync(30_000)
    expect(pool.health()[0]!.readEvidence).toBeUndefined()
    expect(pool.health()[1]!.readEvidence).toBe('confirmed')
  })

  it('keeps a relay\'s refusal reason out of health, describing it by kind', async () => {
    b.rejectPublishes = true
    await pool.publish(evt())
    expect(pool.health()[1]!.lastError).toBe('Write refused: not accepted from this account or kind')
    expect(pool.health()[1]!.lastError).not.toContain('refuses everything')
  })

  it('refuses invalid URLs and duplicate permissions without altering current connections', () => {
    for (const url of ['https://relay.test', 'ws://public.test', 'wss://user:secret@relay.test', 'wss://relay.test/#key']) {
      expect(() => pool.setRelays([url])).toThrow()
    }
    expect(() => pool.setRelays([URL_A, `${URL_A}/`])).toThrow('already')
    expect(() => pool.setRelays([{ url: URL_A, read: false, write: false }])).toThrow('reading or writing')
    expect(pool.configuration().map(relay => relay.url)).toEqual([`${URL_A}/`, `${URL_B}/`])
  })

  it('ignores an event that matches no filter', async () => {
    a.seed(evt(1460))

    const seen: string[] = []
    pool.subscribe([{ kinds: [20461] }], (e) => seen.push(e.id))
    await settle()

    expect(seen).toEqual([])
  })

  it('retries a stalled connection handshake and delivers the same prepared event after recovery', async () => {
    vi.useFakeTimers()
    pool.close()
    pool = new NostrRelayPool([URL_A])
    a.stallConnections = true
    const event = evt()
    const outcomes: unknown[] = []
    const published = pool.publish(event).then(() => outcomes.push('published'), error => outcomes.push(error))
    await vi.advanceTimersByTimeAsync(3_400)
    expect(outcomes).toEqual([])
    expect(a.stored).toEqual([])
    a.stallConnections = false
    await vi.advanceTimersByTimeAsync(5_000)
    await published
    expect(outcomes).toEqual(['published'])
    expect(a.stored.map(item => item.id)).toEqual([event.id])
  })

  it('keeps the existing retry budget when connection handshakes never recover', async () => {
    vi.useFakeTimers()
    pool.close()
    pool = new NostrRelayPool([URL_A])
    a.stallConnections = true
    const failure = expect(pool.publish(evt())).rejects.toThrow(/no relay could be reached in time/)
    await vi.advanceTimersByTimeAsync(30_000)
    await failure
  })

  it('reopens a failed connection handshake and publishes once when it recovers', async () => {
    vi.useFakeTimers()
    const laterUrl = 'wss://later.test'
    pool.close()
    pool = new NostrRelayPool([laterUrl])
    const event = evt()
    const published = pool.publish(event)
    await vi.advanceTimersByTimeAsync(1)
    const later = fakeRelay(laterUrl)
    await vi.advanceTimersByTimeAsync(1_000)
    await published
    expect(later.stored.map(item => item.id)).toEqual([event.id])
  })

  it('does not retry an explicit refusal that quotes the connection timeout wording', async () => {
    vi.useFakeTimers()
    pool.close()
    pool = new NostrRelayPool([URL_A])
    const original = a.receive.bind(a)
    let attempts = 0
    a.receive = (socket, frame) => {
      const message = JSON.parse(frame)
      if (message[0] !== 'EVENT') return original(socket, frame)
      attempts++
      socket.deliver(JSON.stringify(['OK', message[1].id, false, 'connection failure: connection timed out']))
    }
    const failure = expect(pool.publish(evt())).rejects.toThrow(/every relay rejected the event/)
    await vi.advanceTimersByTimeAsync(30_000)
    await failure
    expect(attempts).toBe(1)
  })

  it('does not retry an explicit refusal that quotes the connection failed wording', async () => {
    vi.useFakeTimers()
    pool.close()
    pool = new NostrRelayPool([URL_A])
    const original = a.receive.bind(a)
    let attempts = 0
    a.receive = (socket, frame) => {
      const message = JSON.parse(frame)
      if (message[0] !== 'EVENT') return original(socket, frame)
      attempts++
      socket.deliver(JSON.stringify(['OK', message[1].id, false, 'connection failure: connection failed']))
    }
    const failure = expect(pool.publish(evt())).rejects.toThrow(/every relay rejected the event/)
    await vi.advanceTimersByTimeAsync(30_000)
    await failure
    expect(attempts).toBe(1)
  })

  it('retries a relay whose publish times out, and resolves once it recovers', async () => {
    // A joiner's socket opened while the door was showing goes half-open in
    // the background: `send()` succeeds into the void and no `OK` ever
    // comes back. The retry has to notice, reopen just that connection, and
    // try again rather than leaving the whole publish to fail.
    vi.useFakeTimers()
    a.silent = true
    const event = evt()
    const published = pool.publish(event)
    await vi.advanceTimersByTimeAsync(4_400) // AbstractRelay's own publish timeout
    expect(pool.health()[0]).toMatchObject({ lastError: 'Publish timed out' })
    a.silent = false // the reopened connection behaves normally
    await vi.advanceTimersByTimeAsync(1_000) // first retry backoff
    await published
    expect(a.stored.map(e => e.id)).toContain(event.id)
    expect(pool.health()[0]).toMatchObject({ state: 'connected', lastError: undefined })
  })

  it('recovers a failed connection once for a burst of pending writes', async () => {
    vi.useFakeTimers()
    pool.close()
    const gate = new RelayDialGate()
    const failed = vi.spyOn(gate, 'failedDial')
    pool = new NostrRelayPool([URL_A], undefined, { dialGate: gate, reconnectJitterMs: 0 })
    pool.subscribe([{ kinds: [20461] }], () => {})
    await vi.advanceTimersByTimeAsync(1)
    expect(a.attempts).toBe(1)
    a.silent = true

    const first = pool.publish(evt())
    await vi.advanceTimersByTimeAsync(100)
    const pending = Promise.all([first, ...Array.from({ length: 7 }, () => pool.publish(evt()))])
    await vi.advanceTimersByTimeAsync(4_320)
    const failuresOnLostConnection = failed.mock.calls.length

    a.silent = false
    await vi.advanceTimersByTimeAsync(10_000)
    await pending
    expect(failuresOnLostConnection).toBe(1)
    expect(a.attempts).toBe(2)
  })

  it('retries an unacknowledged write without closing a relay answering other writes', async () => {
    vi.useFakeTimers()
    pool.close()
    pool = new NostrRelayPool([URL_A])
    const original = a.receive.bind(a)
    const missed = evt()
    let missedAttempts = 0
    a.receive = (socket, frame) => {
      const message = JSON.parse(frame)
      if (message[0] === 'EVENT' && message[1].id === missed.id && ++missedAttempts === 1) return
      original(socket, frame)
    }

    const pending = pool.publish(missed)
    await vi.advanceTimersByTimeAsync(2_000)
    const acknowledged = pool.publish(evt())
    await vi.advanceTimersByTimeAsync(1)
    await acknowledged

    await vi.advanceTimersByTimeAsync(4_000)
    await pending
    expect(missedAttempts).toBe(2)
    expect(a.attempts).toBe(1)
  })

  it('resolves as soon as one relay acknowledges, while a silent relay keeps retrying behind it', async () => {
    // Before this, a publish waited for every relay to finish - including a
    // half-open one's own retries, at up to ~13s. A caller only ever needed
    // to know the event reached somewhere.
    vi.useFakeTimers()
    a.silent = true
    const event = evt()
    const published = pool.publish(event)
    // b's OK arrives on the next microtask; nothing here advances anywhere
    // near a's 4.4s publish timeout, so a resolved `published` at this point
    // is the proof this did not wait for a at all.
    await vi.advanceTimersByTimeAsync(1)
    await published
    expect(b.stored.map(e => e.id)).toContain(event.id)
    // a's socket accepted the send (it stores every event, silent or not -
    // that is what makes it a stand-in for a half-open socket) but never
    // sent an `OK`, so this publish did not - and could not - wait for it:
    // no timeout mark has landed yet.
    expect(pool.health()[0]?.lastError).toBeUndefined()
    // a is still retrying in the background - let it recover and confirm the
    // health mark catches up, with no unhandled rejection along the way.
    await vi.advanceTimersByTimeAsync(4_400)
    expect(pool.health()[0]).toMatchObject({ lastError: 'Publish timed out' })
    a.silent = false
    await vi.advanceTimersByTimeAsync(1_000)
    expect(pool.health()[0]).toMatchObject({ state: 'connected', lastError: undefined })
  })

  it('rejects with timeout wording, not rejection wording, when every relay only ever times out', async () => {
    vi.useFakeTimers()
    a.silent = true
    b.silent = true
    const failure = expect(pool.publish(evt())).rejects.toThrow(/no relay could be reached in time/)
    // Retries for as long as the 20s per-relay budget allows, each preceded
    // by AbstractRelay's own timeout: comfortably more than two rounds.
    await vi.advanceTimersByTimeAsync(30_000)
    await failure
  })

  it('does not retry an explicit OK false', async () => {
    a.rejectPublishes = true
    b.rejectPublishes = true
    const event = evt()
    await expect(pool.publish(event)).rejects.toThrow(/every relay rejected the event/)
    // No reconnection attempt: an explicit refusal answered, so the socket
    // it answered on is not suspect.
    expect(a.connections).toBe(1)
    expect(b.connections).toBe(1)
  })

  it('probe reconnects a relay whose socket has gone silent, and its subscription hears events again', async () => {
    vi.useFakeTimers()
    const seen: string[] = []
    pool.subscribe([{ kinds: [20461] }], event => seen.push(event.id))
    await vi.advanceTimersByTimeAsync(1)
    // Only a socket that has been quiet for a while is probed.
    await vi.advanceTimersByTimeAsync(PROBE_QUIET_MS)
    a.silent = true
    const missed = evt()
    a.seed(missed)
    const probed = pool.probe(3_000)
    // Cross a clock tick before the library reuses the open socket. That
    // local step has to count as silence unless the relay sends a reply.
    vi.setSystemTime(Date.now() + 1)
    // The reopened socket answers normally; a relay that has genuinely gone
    // quiet stays silent, so this has to happen before the probe's own
    // timeout decides the connection is dead and reopens it.
    await vi.advanceTimersByTimeAsync(2_900)
    a.silent = false
    await vi.advanceTimersByTimeAsync(200)
    await probed
    // The silence counted as a failed connection, so the redial waits out
    // the first step of the dial backoff.
    expect(seen).toEqual([])
    await vi.advanceTimersByTimeAsync(1_000)
    // The reconnect resubscribes, and a fresh `REQ` replays whatever the
    // relay holds - including what arrived while the old socket sat silent.
    expect(a.attempts).toBe(2)
    expect(seen).toEqual([missed.id])
  })

  it('keeps a live subscription when a relay misses only the probe', async () => {
    vi.useFakeTimers()
    const seen: string[] = []
    pool.subscribe([{ kinds: [20461] }], event => seen.push(event.id))
    await vi.advanceTimersByTimeAsync(PROBE_QUIET_MS + 1)
    const liveRequest = a.frames.map(frame => JSON.parse(frame)).find(frame => frame[0] === 'REQ')!

    a.silent = true
    const probed = pool.probe(3_000)
    await vi.advanceTimersByTimeAsync(1)
    a.silent = false
    const liveEvent = evt()
    const published = pool.publish(liveEvent)
    await vi.advanceTimersByTimeAsync(1)
    await published
    expect(seen).toEqual([liveEvent.id])

    await vi.advanceTimersByTimeAsync(3_000)
    await probed
    expect(a.connections).toBe(1)
    expect(a.closedSubscriptions()).not.toContain(liveRequest[1])
  })

  it('rechecks the dial deadline when its timer fires before the wall clock reaches it', async () => {
    vi.useFakeTimers()
    pool.subscribe([{ kinds: [20461] }], () => {})
    await vi.advanceTimersByTimeAsync(PROBE_QUIET_MS + 1)
    a.silent = true
    const probed = pool.probe(3_000)
    await vi.advanceTimersByTimeAsync(3_000)
    await probed
    a.silent = false
    const deadline = relayDials.retryAt(new URL(URL_A).href)
    // Timers and the wall clock need not cross the same millisecond together.
    // An early wake must keep the redial pending rather than consume it.
    const clock = vi.spyOn(Date, 'now').mockReturnValue(deadline - 1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(a.connections).toBe(0)
    clock.mockReturnValue(deadline)
    await vi.advanceTimersByTimeAsync(2)
    expect(a.connections).toBe(1)
    clock.mockRestore()
  })

  it('leaves a healthy relay and its subscriptions untouched when another relay is reconnected by probe', async () => {
    vi.useFakeTimers()
    const seen: string[] = []
    pool.subscribe([{ kinds: [20461] }], event => seen.push(event.id))
    await vi.advanceTimersByTimeAsync(PROBE_QUIET_MS)
    const healthyRequests = b.frames.filter(frame => JSON.parse(frame)[0] === 'REQ').length
    a.silent = true
    const probed = pool.probe(3_000)
    await vi.advanceTimersByTimeAsync(3_000)
    await probed
    // b answers its own probe round trip (one more REQ, immediately closed)
    // but is never reconnected: no new socket, no resubscribe.
    expect(b.connections).toBe(1)
    expect(b.frames.filter(frame => JSON.parse(frame)[0] === 'REQ')).toHaveLength(healthyRequests + 1)
    // b never went near reconnection, so its live subscription just keeps
    // hearing new events, and a's own retries (still silent) do not stop
    // the publish resolving on b's account.
    const stillHeard = evt()
    const published = pool.publish(stillHeard)
    await vi.advanceTimersByTimeAsync(4_400 + 1_000 + 4_400 + 3_000 + 4_400)
    await published
    expect(seen).toEqual([stillHeard.id])
  })

  it('reports per-relay EOSE, refusal and timeout independently and retries only unfinished relays', async () => {
    vi.useFakeTimers()
    const URL_C = 'wss://relay-c.test'
    const c = fakeRelay(URL_C)
    pool.close()
    pool = new NostrRelayPool([URL_A, URL_B, URL_C], undefined, { reconnectJitterMs: 0 })

    const now = Math.floor(Date.now() / 1000)
    const heldA = finalizeEvent({ kind: 1460, created_at: now, tags: [['d', 'room']], content: 'from-a' }, generateSecretKey())
    const heldB = finalizeEvent({ kind: 1460, created_at: now, tags: [['d', 'room']], content: 'from-b' }, generateSecretKey())
    a.seed(heldA)
    b.seed(heldB)
    b.silent = true
    c.refuseReads = 'restricted: members only'

    const seen: string[] = []
    const phases = new Map<string, string[]>()
    const sub = pool.subscribeMonitored(
      [{ kinds: [1460], '#d': ['room'], limit: 10 }],
      event => seen.push(event.id),
      {
        onRelay: update => {
          const list = phases.get(update.url) ?? []
          list.push(update.phase)
          phases.set(update.url, list)
        },
      },
    )

    await vi.advanceTimersByTimeAsync(20)
    // Working relay A completes immediately and delivers its stored event; refusing relay C is marked refused.
    expect(seen).toEqual([heldA.id])
    expect(phases.get(`${URL_A}/`)?.at(-1)).toBe('complete')
    expect(phases.get(`${URL_C}/`)?.at(-1)).toBe('refused')
    // Silent relay B has not completed yet.
    expect(phases.get(`${URL_B}/`)?.at(-1)).toBe('checking')

    // After the subscription deadline, silent relay B reports timeout (never complete).
    await vi.advanceTimersByTimeAsync(8_500)
    expect(phases.get(`${URL_B}/`)?.at(-1)).toBe('timeout')

    // Live delivery on working relay A keeps working without interruption.
    const live = finalizeEvent({ kind: 1460, created_at: now, tags: [['d', 'room']], content: 'live-a' }, generateSecretKey())
    const livePub = pool.publish(live)
    await vi.advanceTimersByTimeAsync(50)
    await livePub.catch(() => {})
    expect(seen).toContain(live.id)

    // Targeted retry touches only relay B, leaving relay A's live binding intact.
    const aReqsBefore = a.requestedFilters().length
    b.silent = false
    sub.retry([`${URL_B}/`], { force: true })
    await vi.advanceTimersByTimeAsync(50)
    expect(a.requestedFilters().length).toBe(aReqsBefore)
    expect(phases.get(`${URL_B}/`)?.at(-1)).toBe('complete')
    expect(seen).toContain(heldB.id)
    // Tied timestamps across relays produce no duplicates.
    expect(new Set(seen).size).toBe(seen.length)
    sub.unsubscribe()
  })

  it('withdraws a complete check when a socket drops and times out a silent automatic reconnect', async () => {
    vi.useFakeTimers()
    pool.close()
    pool = new NostrRelayPool([URL_A], undefined, { reconnectJitterMs: 0 })
    const phases: string[] = []
    const sub = pool.subscribeMonitored([{ kinds: [20461] }], () => {}, {
      onRelay: update => phases.push(update.phase),
    })
    await vi.advanceTimersByTimeAsync(20)
    expect(phases.at(-1)).toBe('complete')
    a.silent = true
    a.disconnectAll()
    await vi.advanceTimersByTimeAsync(10)
    expect(phases.at(-1)).toBe('disconnected')
    await vi.advanceTimersByTimeAsync(25_000)
    expect(phases.at(-1)).toBe('timeout')
    a.silent = false
    sub.retry([URL_A], { force: false })
    await vi.advanceTimersByTimeAsync(20)
    expect(phases.at(-1)).toBe('complete')
    sub.unsubscribe()
  })

  it('marks a relay capped rather than complete when stored events hit the filter limit, including duplicate replays', async () => {
    vi.useFakeTimers()
    const now = Math.floor(Date.now() / 1000)
    const e1 = finalizeEvent({ kind: 1460, created_at: now, tags: [['d', 'room']], content: '1' }, generateSecretKey())
    const e2 = finalizeEvent({ kind: 1460, created_at: now, tags: [['d', 'room']], content: '2' }, generateSecretKey())
    a.seed(e1); a.seed(e2)
    b.seed(e1); b.seed(e2)

    const latest = new Map<string, string>()
    const sub = pool.subscribeMonitored(
      [{ kinds: [1460], '#d': ['room'], limit: 2 }],
      () => {},
      { onRelay: update => latest.set(update.url, update.phase) },
    )
    await vi.advanceTimersByTimeAsync(50)
    expect(latest.get(`${URL_A}/`)).toBe('capped')
    expect(latest.get(`${URL_B}/`)).toBe('capped')
    await vi.advanceTimersByTimeAsync(90_000)
    sub.retry([URL_A], { force: true })
    await vi.advanceTimersByTimeAsync(50)
    expect(latest.get(`${URL_A}/`)).toBe('capped')
    expect(a.requestedFilters().at(-1)?.[0]?.since).toBeUndefined()
    sub.unsubscribe()
  })
})

describe('boundedEventVerifier', () => {
  it('verifies an exact relay replay once', () => {
    const verify = vi.fn(() => true)
    const cached = boundedEventVerifier(8, verify)
    const event = evt()

    expect(cached(event)).toBe(true)
    expect(cached(structuredClone(event))).toBe(true)
    expect(verify).toHaveBeenCalledTimes(1)
  })

  it('does not transfer a verdict to changed signed fields with the same id', () => {
    const verify = vi.fn((event: Event) => event.content === 'x')
    const cached = boundedEventVerifier(8, verify)
    const event = evt()

    expect(cached(event)).toBe(true)
    expect(cached({ ...event, content: 'changed' })).toBe(false)
    expect(verify).toHaveBeenCalledTimes(1)
  })

  it('evicts old verdicts at its fixed bound', () => {
    const verify = vi.fn(() => true)
    const cached = boundedEventVerifier(1, verify)
    const first = evt()

    expect(cached(first)).toBe(true)
    expect(cached(evt())).toBe(true)
    expect(cached(first)).toBe(true)
    expect(verify).toHaveBeenCalledTimes(3)
  })
})
