import { afterEach, expect, it, vi } from 'vitest'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { readNodeRoom, signNodeRoom } from '@forgesworn/fold-kit/node-room'
import { localIdentity } from '../../src/identity.js'
import { nodeRoomTransport } from '../../src/kithmoot-node.js'
import { relayDials } from '../../src/relay-dial-gate.js'
import { fakeRelay, FakeWebSocket, resetFakeRelays } from '../../test/fake-socket.js'
import { memoryDeviceStore } from './device-store.js'
import { PendingSends } from './pending-sends.js'

afterEach(() => {
  relayDials.clear()
  resetFakeRelays()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function fixture(allowed = () => true) {
  vi.useFakeTimers()
  vi.spyOn(Math, 'random').mockReturnValue(0)
  const now = Math.floor(Date.now() / 1000)
  const node = readNodeRoom(signNodeRoom({ authoritySk: generateSecretKey(), room: 'ab'.repeat(32),
    serviceKey: getPublicKey(generateSecretKey()), origin: 'https://node.example', now }), now)!
  const relay = fakeRelay(node.relay)
  relay.authChallenge = 'device'
  const key = generateSecretKey()
  const pool = nodeRoomTransport(node, localIdentity(key), 'room', { allowed, websocketImplementation: FakeWebSocket as unknown as typeof WebSocket })
  return { pool, key, node, relay, now }
}

it('shares two early redials across polls and respects admission, relay holds and background recovery', async () => {
  let allowed = true
  const { pool, relay, node } = fixture(() => allowed)
  try {
    pool.subscribe([{ kinds: [1] }], () => {})
    await vi.advanceTimersByTimeAsync(1)
    relay.disconnectAll()
    allowed = false
    pool.recoverForSend?.()
    await vi.advanceTimersByTimeAsync(10)
    expect(relay.attempts).toBe(1)
    allowed = true
    relayDials.throttled(node.relay)
    pool.recoverForSend?.()
    await vi.advanceTimersByTimeAsync(10)
    expect(relay.attempts).toBe(1)
    relayDials.clear()
    relay.refuseConnections = true
    for (let second = 0; second < 10; ++second) {
      pool.recoverForSend?.()
      pool.recoverForSend?.()
      await vi.advanceTimersByTimeAsync(1_000)
    }
    expect(relay.attempts).toBe(3)
    relay.refuseConnections = false
    await vi.advanceTimersByTimeAsync(11_000)
    expect(pool.health()[0]?.authentication).toBe('authenticated')
    expect(relay.attempts).toBe(4)
  } finally { pool.close() }
})

it('reopens a dropped node for queued chat after a failed dial, without waiting two background cycles', async () => {
  const { pool, key, node, relay, now } = fixture()
  const pending = new PendingSends({ store: memoryDeviceStore(),
    connected: () => pool.health().some(r => r.state === 'connected'),
    onDisconnected: () => pool.recoverForSend?.(),
  })
  try {
    pool.subscribe([{ kinds: [1] }], () => {})
    await vi.advanceTimersByTimeAsync(1)
    expect(pool.health()[0]?.authentication).toBe('authenticated')
    relay.disconnectAll()
    const started = Date.now()
    // Lose just the next handshake, however long it takes the client to ask.
    const greet = relay.greet.bind(relay)
    vi.spyOn(relay, 'greet').mockImplementationOnce(socket => queueMicrotask(() => socket.dropped())).mockImplementation(greet)
    const sent: number[] = []
    for (const text of ['one', 'two']) {
      const event = finalizeEvent({ kind: 1, content: text, created_at: now, tags: [['expiration', String(now + 600)]] }, key)
      await pending.add({ id: event.id, roomId: node.room, channel: 'Chat', text, event, files: [], durable: true,
        publish: async retained => { await pool.publish(retained); sent.push(Date.now() - started) } })
    }
    await vi.advanceTimersByTimeAsync(35_000)
    expect(sent).toHaveLength(2)
    expect(Math.max(...sent)).toBeLessThanOrEqual(3_000)
    expect(relay.attempts).toBe(3)
    expect(relay.authenticated).toEqual([getPublicKey(key), getPublicKey(key)])
    expect(relay.stored.map(e => e.content).sort()).toEqual(['one', 'two'])
    expect(pending.items().every(item => item.acknowledged && item.attempts === 1)).toBe(true)
  } finally {
    pool.close()
    await pending.close()
  }
})
