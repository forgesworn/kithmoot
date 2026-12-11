import { describe, expect, it, vi } from 'vitest'
import { connectNearbyBle } from './nearby-ble.js'
import {
  encodeNearbyEnvelope, fragmentNearbyEnvelope, NEARBY_INBOX_CHARACTERISTIC, NEARBY_WRITE_CHARACTERISTIC,
  NearbyEnvelopeReader, nearbyRoomDiscovery,
} from './nearby-ble-wire.js'

const rootRoomId = '00'.repeat(32)
const androidId = 'ab'.repeat(32)
const { scope, serviceUuid } = nearbyRoomDiscovery(rootRoomId)
const textFrame = Uint8Array.of(0x12, 0xa9, 0, 0xff)

function fixture() {
  const requests: string[] = []
  const written: Uint8Array[] = []
  const sender = new EventTarget()
  const startNotifications = vi.fn(async () => {})
  const writeValueWithResponse = vi.fn(async (packet: Uint8Array) => { written.push(packet.slice()) })
  const outbound = Object.assign(new EventTarget(), { startNotifications, writeValueWithResponse })
  const inbox = Object.assign(new EventTarget(), { value: undefined as DataView | undefined, startNotifications, writeValueWithResponse })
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
  return { bluetooth, gatt, inbox, notify, requests, sender, written, writeValueWithResponse }
}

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
    expect(gatt.requests).toEqual([serviceUuid, NEARBY_WRITE_CHARACTERISTIC, NEARBY_INBOX_CHARACTERISTIC])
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
