import { bytesToHex } from '@noble/hashes/utils'
import {
  encodeNearbyEnvelope, fragmentNearbyEnvelope, NEARBY_INBOX_CHARACTERISTIC, NEARBY_WRITE_CHARACTERISTIC,
  NEARBY_MAX_WRITE_BYTES, NEARBY_WRITE_BUDGET_CHARACTERISTIC,
  NearbyEnvelopeReader, nearbyRoomDiscovery, type NearbyFrame,
} from './nearby-ble-wire.js'

// Web Bluetooth does not expose the negotiated ATT MTU. Without a budget
// from the peer, stay within the default 23-byte ATT MTU.
const DEFAULT_GATT_WRITE_BYTES = 20
const MAX_PENDING_WRITES = 8
const WRITE_TIMEOUT_MS = 5_000

interface GattCharacteristic extends EventTarget {
  value?: DataView
  readValue(): Promise<DataView>
  startNotifications(): Promise<unknown>
  writeValueWithResponse(value: Uint8Array<ArrayBuffer>): Promise<void>
}

interface GattServer {
  connected: boolean
  connect(): Promise<GattServer>
  disconnect(): void
  getPrimaryService(uuid: string): Promise<{ getCharacteristic(uuid: string): Promise<GattCharacteristic> }>
}

interface NearbyDevice extends EventTarget {
  gatt?: GattServer
}

export interface NearbyBluetooth {
  requestDevice(options: { filters: { services: string[] }[] }): Promise<NearbyDevice>
}

export interface NearbyBleLink {
  /** Resolves when the selected GATT peer acknowledged the last packet. */
  write(bytes: Uint8Array): Promise<void>
  close(): void
}

export interface ConnectNearbyBleOptions {
  rootRoomId: string
  onFrame(frame: NearbyFrame): void
  onDisconnect?(): void
  signal?: AbortSignal
  bluetooth?: NearbyBluetooth
}

/** Open a direct link to a nearby Android client from a browser user gesture.
 * The room layer still has to authenticate every event and decide delivery. */
export async function connectNearbyBle(options: ConnectNearbyBleOptions): Promise<NearbyBleLink> {
  const bluetooth = options.bluetooth ?? (globalThis.navigator as (Navigator & { bluetooth?: NearbyBluetooth }) | undefined)?.bluetooth
  if (!bluetooth) throw new Error('This browser does not provide Bluetooth room connections.')
  const { scope, serviceUuid } = nearbyRoomDiscovery(options.rootRoomId)
  options.signal?.throwIfAborted()
  // Call the chooser in the same turn as the caller's user gesture.
  const device = await bluetooth.requestDevice({ filters: [{ services: [serviceUuid] }] })
  options.signal?.throwIfAborted()
  const gatt = device.gatt
  if (!gatt) throw new Error('The selected device does not provide a Bluetooth GATT connection.')

  const selfId = bytesToHex(crypto.getRandomValues(new Uint8Array(32)))
  const reader = new NearbyEnvelopeReader(scope, selfId)
  let inbox: GattCharacteristic | undefined
  let closed = false
  let pendingWrites = 0
  let queue = Promise.resolve()
  let messageId = crypto.getRandomValues(new Uint32Array(1))[0]!

  const receive = () => {
    const value = inbox?.value
    const frame = !closed && value ? reader.receive(value) : undefined
    if (frame) options.onFrame(frame)
  }
  function close() {
    if (closed) return
    closed = true
    options.signal?.removeEventListener('abort', close)
    inbox?.removeEventListener('characteristicvaluechanged', receive)
    device.removeEventListener('gattserverdisconnected', disconnected)
    reader.clear()
    gatt?.disconnect()
  }
  function disconnected() {
    if (closed) return
    close()
    options.onDisconnect?.()
  }
  function assertOpen() {
    if (closed || !gatt?.connected) throw new Error('The nearby Bluetooth connection closed.')
  }

  try {
    options.signal?.addEventListener('abort', close, { once: true })
    device.addEventListener('gattserverdisconnected', disconnected)
    const server = await gatt.connect()
    // If cancellation happened during connect, the link may only have become
    // connected now. The cleanup on the failure path disconnects it again.
    assertOpen()
    const service = await server.getPrimaryService(serviceUuid)
    assertOpen()
    const write = await service.getCharacteristic(NEARBY_WRITE_CHARACTERISTIC)
    assertOpen()
    inbox = await service.getCharacteristic(NEARBY_INBOX_CHARACTERISTIC)
    assertOpen()
    inbox.addEventListener('characteristicvaluechanged', receive)
    await inbox.startNotifications()
    assertOpen()

    const budget = await service.getCharacteristic(NEARBY_WRITE_BUDGET_CHARACTERISTIC).catch((error: unknown) => {
      if (error instanceof DOMException && error.name === 'NotFoundError') return undefined
      throw error
    })
    assertOpen()
    const value = budget && await budget.readValue()
    assertOpen()
    const expectedWriteBytes = value?.byteLength === 1 ? value.getUint8(0) : DEFAULT_GATT_WRITE_BYTES
    const writeBytes = expectedWriteBytes >= DEFAULT_GATT_WRITE_BYTES && expectedWriteBytes <= NEARBY_MAX_WRITE_BYTES
      ? expectedWriteBytes : DEFAULT_GATT_WRITE_BYTES

    return {
      write: async bytes => {
        assertOpen()
        if (pendingWrites >= MAX_PENDING_WRITES) throw new Error('The nearby Bluetooth send queue is full.')
        const envelope = encodeNearbyEnvelope(bytes, scope, selfId, crypto.randomUUID())
        const packets = fragmentNearbyEnvelope(envelope, messageId++, writeBytes)
        pendingWrites++
        const operation = queue.then(async () => {
          for (const packet of packets) {
            assertOpen()
            let deadline: ReturnType<typeof setTimeout> | undefined
            try {
              await Promise.race([
                write.writeValueWithResponse(packet),
                new Promise<never>((_, reject) => {
                  deadline = setTimeout(() => reject(new Error('The nearby Bluetooth write timed out.')), WRITE_TIMEOUT_MS)
                }),
              ])
            } catch (error) {
              disconnected()
              throw error
            } finally {
              clearTimeout(deadline)
            }
          }
        }).finally(() => { pendingWrites-- })
        queue = operation.catch(() => {})
        await operation
      },
      close,
    }
  } catch (error) {
    if (closed) gatt.disconnect()
    else close()
    throw error
  }
}
