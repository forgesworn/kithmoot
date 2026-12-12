import { describe, expect, it, vi } from 'vitest'
import { generateSecretKey, getPublicKey, type Event as NostrEvent } from 'nostr-tools/pure'
import { matchFilters, type Filter } from 'nostr-tools/filter'
import { SimRelay, SimTransport } from '../test/sim-relay.js'
import { stateAfter } from '../app/src/pending-sends.js'
import { chatPollResults, chatPollResultText, MAX_POLL_OPTIONS, MAX_POLL_OPTION, MAX_POLL_QUESTION } from './chat-polls.js'
import { encodeEpochGrant, encodeRekeyEvent } from './epoch.js'
import { localIdentity } from './identity.js'
import { KINDS } from './kinds.js'
import { refKey, refOf } from './messages.js'
import { connectNearbyBle } from './nearby-ble.js'
import { connectNearbyRoom, NearbyPublicationUnconfirmed } from './nearby-room.js'
import { deriveRoom } from './room.js'
import { RoomSession } from './session.js'
import {
  encodeNearbyEnvelope, fragmentNearbyEnvelope, NEARBY_INBOX_CHARACTERISTIC, NEARBY_MAX_FRAME_BYTES,
  NEARBY_WIDE_INBOX_CHARACTERISTIC, NEARBY_WIDE_WRITE_CHARACTERISTIC, NEARBY_WRITE_BUDGET_CHARACTERISTIC, NEARBY_WRITE_CHARACTERISTIC,
  NearbyEnvelopeReader, nearbyRoomDiscovery,
} from './nearby-ble-wire.js'

const rootRoomId = '00'.repeat(32)
const androidId = 'ab'.repeat(32)
const { scope, serviceUuid } = nearbyRoomDiscovery(rootRoomId)
const textFrame = Uint8Array.of(0x12, 0xa9, 0, 0xff)

function fixture(budget?: number[], wide = false) {
  const requests: string[] = []
  const written: Uint8Array[] = []
  const sender = new EventTarget()
  const startNotifications = vi.fn(async () => {})
  const writeValueWithResponse = vi.fn(async (packet: Uint8Array) => { written.push(packet.slice()) })
  const readValue = vi.fn(async () => new DataView(Uint8Array.from(budget ?? []).buffer))
  const characteristicMethods = { readValue, startNotifications, writeValueWithResponse }
  const outbound = Object.assign(new EventTarget(), characteristicMethods)
  const inbox = Object.assign(new EventTarget(), { ...characteristicMethods, value: undefined as DataView | undefined })
  const writeBudget = Object.assign(new EventTarget(), characteristicMethods)
  const gatt = {
    connected: false,
    async connect() { this.connected = true; return this },
    disconnect() { this.connected = false },
    async getPrimaryService(uuid: string) {
      requests.push(uuid)
      return {
        async getCharacteristic(id: string) {
          requests.push(id)
          if (id === NEARBY_INBOX_CHARACTERISTIC) return inbox
          if (id === NEARBY_WRITE_CHARACTERISTIC) return outbound
          if (id === NEARBY_WIDE_INBOX_CHARACTERISTIC || id === NEARBY_WIDE_WRITE_CHARACTERISTIC) {
            if (wide) return id === NEARBY_WIDE_INBOX_CHARACTERISTIC ? inbox : outbound
            throw new DOMException('The Android peer has no extended framing characteristic', 'NotFoundError')
          }
          if (id === NEARBY_WRITE_BUDGET_CHARACTERISTIC) {
            if (budget !== undefined) return writeBudget
            throw new DOMException('The Android peer has no write budget characteristic', 'NotFoundError')
          }
          throw new Error('Unexpected characteristic')
        },
      }
    },
  }
  const device = Object.assign(sender, { gatt })
  const bluetooth = { requestDevice: vi.fn(async () => device) }
  const notify = (packet: Uint8Array) => {
    inbox.value = new DataView(packet.buffer, packet.byteOffset, packet.byteLength)
    inbox.dispatchEvent(new Event('characteristicvaluechanged'))
  }
  return { bluetooth, gatt, inbox, notify, requests, sender, written, readValue, writeValueWithResponse }
}

type RoomWireFrame = { k: 'kithmoot-lab/event/v1'; p: { scope: string; event: NostrEvent } } |
  { k: 'kithmoot-lab/query/v1'; p: { scope: string; filters: Filter[] } }

function roomFixture(secret: Uint8Array, budget?: number[], wide = false) {
  const gatt = fixture(budget, wide)
  const roomScope = nearbyRoomDiscovery(deriveRoom(secret).roomId).scope
  const android = new NearbyEnvelopeReader(roomScope, androidId)
  const frames: RoomWireFrame[] = []
  const relay = new SimRelay()
  let counter = 0
  const push = (event: NostrEvent, scope = roomScope) => {
    const body = new TextEncoder().encode(JSON.stringify({ k: 'kithmoot-lab/event/v1', p: { scope, event } }))
    const bytes = new Uint8Array(body.length + 4)
    new DataView(bytes.buffer).setUint32(0, body.length)
    bytes.set(body, 4)
    const envelope = encodeNearbyEnvelope(bytes, roomScope, androidId, `android-${counter}`)
    for (const packet of fragmentNearbyEnvelope(envelope, counter++, wide ? (budget?.[0] ?? 20) : 167, wide)) gatt.notify(packet)
  }
  gatt.writeValueWithResponse.mockImplementation(async packet => {
    gatt.written.push(packet.slice())
    const frame = android.receive(new DataView(packet.buffer, packet.byteOffset, packet.byteLength), wide)
    if (!frame) return
    expect(new DataView(frame.bytes.buffer).getUint32(0)).toBe(frame.bytes.length - 4)
    const decoded: RoomWireFrame = JSON.parse(new TextDecoder().decode(frame.bytes.subarray(4)))
    frames.push(decoded)
    expect(decoded.p.scope).toBe(roomScope)
    if (decoded.k === 'kithmoot-lab/event/v1') relay.publish(decoded.p.event)
    else for (const event of relay.published) {
      if (event.kind === KINDS.CHAT && matchFilters(decoded.p.filters, event)) push(event)
    }
  })
  class AndroidTransport extends SimTransport {
    override async publish(event: NostrEvent) {
      await super.publish(event)
      push(event)
    }
  }
  return { ...gatt, relay, frames, push, androidTransport: new AndroidTransport(relay) }
}

describe('Bluetooth room traffic', () => {
  const secret = new Uint8Array(32).fill(19)
  const room = () => ({
    secret, now: () => 1_800_000_000, deviceSk: generateSecretKey(),
    identity: localIdentity(generateSecretKey()), announceJitterMs: 0,
  })
  const maximumPoll = {
    kind: 'open' as const,
    question: '議'.repeat(MAX_POLL_QUESTION),
    options: Array.from({ length: MAX_POLL_OPTIONS }, (_, index) => '選'.repeat(MAX_POLL_OPTION - 1) + index),
  }

  it('posts an ordinary ballot over the real packet format and keeps an echo from confirming a send', async () => {
    const radio = roomFixture(secret)
    const peer = new RoomSession({ ...room(), transport: radio.androidTransport })
    await peer.join([], {})
    const remotePoll = { kind: 'open' as const, question: 'Food?', options: ['Soup', 'Salad', 'Both'] }
    await peer.chat.send('', { poll: remotePoll })
    const browser = await connectNearbyRoom({ room: room(), bluetooth: radio.bluetooth })
    try {
      await vi.waitFor(() => expect(browser.session.chat.messages().at(-1)?.poll).toEqual(remotePoll))
      const poll = { kind: 'open' as const, question: 'Meet today?', options: ['Yes', 'No'] }
      const prepared = browser.session.chat.prepare('', { poll })
      const attempt = prepared.publish().catch(error => error)
      await expect(attempt).resolves.toBeInstanceOf(NearbyPublicationUnconfirmed)
      expect(stateAfter(await attempt)).toBe('unknown')
      expect(peer.chat.messages().find(message => message.id === prepared.message.id)?.poll).toEqual(poll)
      radio.push(prepared.event)
      expect(browser.session.chat.messages().map(message => message.poll)).toEqual([remotePoll])

      const ballot = refOf(browser.session.chat.messages()[0]!)
      const vote = peer.chat.prepare('', { poll: { kind: 'vote', poll: ballot, option: 2 } })
      radio.push({ ...vote.event, sig: '0'.repeat(128) })
      radio.push(vote.event, 'ff'.repeat(32))
      expect(chatPollResults(browser.session.chat.messages(), browser.session.participant).get(refKey(ballot))?.counts).toEqual([0, 0, 0])
      await vote.publish()
      radio.push(vote.event)
      const result = chatPollResults(browser.session.chat.messages(), browser.session.participant).get(refKey(ballot))!
      expect(result.counts).toEqual([0, 0, 1])
      expect(chatPollResultText(result)).toContain('Both: 1')
    } finally {
      await browser.close()
      await peer.leave()
      radio.relay.close()
    }
  })

  it('never releases a pinned-authority room on Bluetooth packet success alone', async () => {
    const radio = roomFixture(secret)
    await expect(connectNearbyRoom({ room: { ...room(), authority: getPublicKey(generateSecretKey()), epochRequestTimeoutMs: 100 },
      bluetooth: radio.bluetooth })).rejects.toThrow()
    expect(radio.frames.length).toBeGreaterThan(0)
    expect(radio.frames.every(frame => frame.k === 'kithmoot-lab/event/v1' && frame.p.event.kind === KINDS.EPOCH_REQUEST)).toBe(true)
    expect(radio.gatt.connected).toBe(false)
    radio.relay.close()
  })

  it('posts a full eight-option poll after Android increases its write size', async () => {
    const budget = [20]
    const radio = roomFixture(secret, budget)
    const peer = new RoomSession({ ...room(), transport: radio.androidTransport })
    await peer.join([], {})
    const browser = await connectNearbyRoom({ room: room(), bluetooth: radio.bluetooth })
    try {
      const poll = maximumPoll
      const prepared = browser.session.chat.prepare('', { poll })
      await expect(prepared.publish()).rejects.toThrow(/too large/)
      expect(peer.chat.messages()).toHaveLength(0)
      const before = radio.written.length
      const reads = radio.readValue.mock.calls.length

      budget[0] = 168
      await expect(prepared.publish()).rejects.toBeInstanceOf(NearbyPublicationUnconfirmed)
      expect(radio.readValue).toHaveBeenCalledTimes(reads + 1)
      expect(Math.max(...radio.written.slice(before).map(packet => packet.byteLength))).toBe(168)
      expect(peer.chat.messages().find(message => message.id === prepared.message.id)?.poll).toEqual(poll)
    } finally {
      await browser.close()
      await peer.leave()
      radio.relay.close()
    }
  })

  it('passes signed maximum-length polls in both directions on a 20-byte GATT connection', async () => {
    const radio = roomFixture(secret, [20], true)
    const peer = new RoomSession({ ...room(), transport: radio.androidTransport })
    await peer.join([], {})
    const browser = await connectNearbyRoom({ room: room(), bluetooth: radio.bluetooth })
    try {
      await peer.chat.send('', { poll: maximumPoll })
      await vi.waitFor(() => expect(browser.session.chat.messages().at(-1)?.poll).toEqual(maximumPoll))

      const prepared = browser.session.chat.prepare('', { poll: maximumPoll })
      const before = radio.written.length
      await expect(prepared.publish()).rejects.toBeInstanceOf(NearbyPublicationUnconfirmed)
      expect(peer.chat.messages().find(message => message.id === prepared.message.id)?.poll).toEqual(maximumPoll)
      const packets = radio.written.slice(before)
      expect(packets.filter(packet => packet[1] === 2).length).toBeGreaterThan(255)
      expect(packets.every(packet => packet.length <= 20)).toBe(true)
      expect(radio.requests).toContain(NEARBY_WIDE_WRITE_CHARACTERISTIC)
      expect(radio.requests).toContain(NEARBY_WIDE_INBOX_CHARACTERISTIC)
      expect(radio.requests).not.toContain(NEARBY_WRITE_CHARACTERISTIC)
    } finally {
      await browser.close()
      await peer.leave()
      radio.relay.close()
    }
  })

  it('opens with a fresh authority grant and discards the old route when the room rekeys', async () => {
    const radio = roomFixture(secret)
    const authoritySk = generateSecretKey()
    const roomId = deriveRoom(secret).roomId
    const now = room().now()
    const onDisconnect = vi.fn()
    radio.relay.subscribe([{ kinds: [KINDS.EPOCH_REQUEST] }], request => {
      radio.push(encodeEpochGrant({ roomId, authoritySk, device: request.pubkey, request: request.id,
        epoch: { epoch: 0, secret }, removed: [], now }))
    })
    const browser = await connectNearbyRoom({ room: { ...room(), authority: getPublicKey(authoritySk) },
      bluetooth: radio.bluetooth, onDisconnect })
    try {
      const prepared = browser.session.chat.prepare('Still in the old epoch')
      radio.push(encodeRekeyEvent({ roomId, authoritySk, current: browser.session.epochKeys(),
        next: { epoch: 1, secret: generateSecretKey() }, recipients: [browser.session.device], removed: [], now }))
      await vi.waitFor(() => expect(onDisconnect).toHaveBeenCalledOnce())
      expect(radio.gatt.connected).toBe(false)
      await expect(prepared.publish()).rejects.toThrow()
      expect(radio.relay.published.some(event => event.id === prepared.event.id)).toBe(false)
    } finally {
      await browser.close()
      radio.relay.close()
    }
  })
})

describe('Android Nearby link in a browser', () => {
  it('discovers exactly the service in the Android fixture', () => {
    expect(scope).toBe('2146e17bde92bea929e9931fb2d5c29cb72bdec454e257cdf69590faa40cbea1')
    expect(serviceUuid).toBe('e918d37a-758d-84a5-a121-cfc3b3bf9580')
    expect(() => nearbyRoomDiscovery(rootRoomId.slice(1))).toThrow(/room ID/)
  })

  it('writes and receives Android packets, preserving bytes and suppressing duplicate envelopes', async () => {
    const gatt = fixture()
    const onFrame = vi.fn()
    const link = await connectNearbyBle({ rootRoomId, bluetooth: gatt.bluetooth, onFrame })
    expect(gatt.bluetooth.requestDevice).toHaveBeenCalledExactlyOnceWith({ filters: [{ services: [serviceUuid] }] })
    expect(gatt.requests).toEqual([
      serviceUuid, NEARBY_WIDE_WRITE_CHARACTERISTIC, NEARBY_WRITE_CHARACTERISTIC, NEARBY_WIDE_INBOX_CHARACTERISTIC,
      NEARBY_INBOX_CHARACTERISTIC, NEARBY_WRITE_BUDGET_CHARACTERISTIC,
    ])
    expect(gatt.inbox.startNotifications).toHaveBeenCalledOnce()

    await Promise.all([link.write(textFrame), link.write(Uint8Array.of(1, 2, 3))])
    const android = new NearbyEnvelopeReader(scope, androidId)
    const received = gatt.written.flatMap(packet => {
      expect(packet.length).toBeLessThanOrEqual(20)
      const frame = android.receive(new DataView(packet.buffer, packet.byteOffset, packet.byteLength))
      return frame ? [frame.bytes] : []
    })
    expect(received).toEqual([textFrame, Uint8Array.of(1, 2, 3)])

    const envelope = encodeNearbyEnvelope(textFrame, scope, androidId, 'android-message')
    const packets = fragmentNearbyEnvelope(envelope, 12, 167)
    for (const packet of packets.reverse()) {
      gatt.notify(packet)
      gatt.notify(packet)
    }
    for (const packet of fragmentNearbyEnvelope(envelope, 13, 167)) gatt.notify(packet)
    expect(onFrame).toHaveBeenCalledExactlyOnceWith({ bytes: textFrame, from: androidId })
    const otherRoom = encodeNearbyEnvelope(textFrame, '11'.repeat(32), androidId, 'other-room-message')
    for (const packet of fragmentNearbyEnvelope(otherRoom, 14, 167)) gatt.notify(packet)
    expect(onFrame).toHaveBeenCalledOnce()
    link.close()
    expect(gatt.gatt.connected).toBe(false)
  })

  it('matches the Android extended header fixture and only reads it on an extended characteristic', () => {
    const packets = fragmentNearbyEnvelope(new Uint8Array(3061), 0x01020304, 20, true)
    expect(packets).toHaveLength(307)
    expect(Array.from(packets[0]!.subarray(0, 10))).toEqual([0x4d, 2, 1, 2, 3, 4, 0, 0, 1, 0x33])

    const bytes = new Uint8Array(2400).fill(0xa1)
    const envelope = encodeNearbyEnvelope(bytes, scope, androidId, 'wide')
    const extended = fragmentNearbyEnvelope(envelope, 1, 20, true)
    const reader = new NearbyEnvelopeReader(scope, 'cd'.repeat(32))
    for (const packet of extended) expect(reader.receive(new DataView(packet.buffer))).toBeUndefined()
    for (const packet of extended.slice(1).reverse()) {
      expect(reader.receive(new DataView(packet.buffer), true)).toBeUndefined()
    }
    expect(reader.receive(new DataView(extended[0]!.buffer), true)).toEqual({ bytes, from: androidId })
  })

  it('extends the idle timeout as long frames arrive and still expires stalled or very slow frames', () => {
    const bytes = new Uint8Array(2400).fill(0xa1)
    const envelope = encodeNearbyEnvelope(bytes, scope, androidId, 'long-transfer')
    const packets = fragmentNearbyEnvelope(envelope, 2, 20, true)
    const receive = (stepMs: number, pauseMs = 0) => {
      let now = 0
      const reader = new NearbyEnvelopeReader(scope, 'cd'.repeat(32), () => now)
      return packets.flatMap((packet, index) => {
        now = index * stepMs + (index > 0 ? pauseMs : 0)
        const frame = reader.receive(new DataView(packet.buffer), true)
        return frame ? [frame] : []
      })
    }
    expect(receive(200)).toEqual([{ bytes, from: androidId }])
    expect(receive(200, 30_000)).toEqual([])
    expect(receive(1000)).toEqual([])
  })

  it('fits the full Android room frame within the negotiated write size', async () => {
    // The Android MeshBleWire fixture reports 0xa8 for ATT MTU 247.
    const gatt = fixture([0xa8])
    const link = await connectNearbyBle({ rootRoomId, bluetooth: gatt.bluetooth, onFrame: vi.fn() })
    const bytes = Uint8Array.from({ length: NEARBY_MAX_FRAME_BYTES }, (_, index) => index % 251)
    try {
      await link.write(bytes)
      expect(gatt.written.length).toBeLessThan(255)
      expect(Math.max(...gatt.written.map(packet => packet.byteLength))).toBe(0xa8)
      const android = new NearbyEnvelopeReader(scope, androidId)
      const frames = gatt.written.flatMap(packet => {
        const frame = android.receive(new DataView(packet.buffer, packet.byteOffset, packet.byteLength))
        return frame ? [frame.bytes] : []
      })
      expect(frames).toEqual([bytes])
    } finally {
      link.close()
    }
  })

  it.each([[19], [169], [168, 0]])('uses the default write size for an invalid budget %s', async (...budget) => {
    const gatt = fixture(budget)
    const link = await connectNearbyBle({ rootRoomId, bluetooth: gatt.bluetooth, onFrame: vi.fn() })
    try {
      await link.write(textFrame)
      expect(Math.max(...gatt.written.map(packet => packet.byteLength))).toBe(20)
    } finally {
      link.close()
    }
  })

  it('refuses an oversized frame before offering any packet', async () => {
    const gatt = fixture()
    const link = await connectNearbyBle({ rootRoomId, bluetooth: gatt.bluetooth, onFrame: vi.fn() })
    await expect(link.write(new Uint8Array(4000))).rejects.toThrow(/too large/)
    expect(gatt.written).toHaveLength(0)
    await expect(link.write(textFrame)).resolves.toBeUndefined()
    link.close()
  })

  it('disconnects and stops the write queue on a failed packet', async () => {
    const gatt = fixture()
    const onDisconnect = vi.fn()
    gatt.writeValueWithResponse.mockRejectedValueOnce(new Error('GATT write failed'))
    const link = await connectNearbyBle({ rootRoomId, bluetooth: gatt.bluetooth, onFrame: vi.fn(), onDisconnect })
    const pending = [link.write(textFrame), link.write(textFrame)]
    const settled = await Promise.allSettled(pending)
    expect(settled.map(item => item.status)).toEqual(['rejected', 'rejected'])
    expect(gatt.writeValueWithResponse).toHaveBeenCalledOnce()
    expect(onDisconnect).toHaveBeenCalledOnce()
    expect(gatt.gatt.connected).toBe(false)
  })

  it('tears down a GATT connection that finishes after cancellation', async () => {
    const gatt = fixture()
    const controller = new AbortController()
    let finishConnect!: () => void
    const delayedConnect = new Promise<void>(resolve => { finishConnect = resolve })
    gatt.gatt.connect = async () => {
      controller.abort()
      await delayedConnect
      gatt.gatt.connected = true
      return gatt.gatt
    }
    const pending = connectNearbyBle({ rootRoomId, bluetooth: gatt.bluetooth, onFrame: vi.fn(), signal: controller.signal })
    finishConnect()
    await expect(pending).rejects.toThrow(/closed/)
    expect(gatt.gatt.connected).toBe(false)
    expect(gatt.requests).toEqual([])
  })
})
