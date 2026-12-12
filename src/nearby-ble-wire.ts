import { sha256 } from '@noble/hashes/sha2'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils'

const CHUNK_HEADER_BYTES = 8
const WIDE_CHUNK_HEADER_BYTES = 10
const MAX_CHUNKS = 255
const MAX_ENVELOPE_BYTES = 32 * 1024
const MAX_WIDE_CHUNKS = Math.ceil(MAX_ENVELOPE_BYTES / (20 - WIDE_CHUNK_HEADER_BYTES))
const MAX_PENDING = 16
const MAX_SEEN = 512
const REASSEMBLY_TIMEOUT_MS = 30_000
const WIDE_REASSEMBLY_LIMIT_MS = 300_000
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

export const NEARBY_MAX_FRAME_BYTES = 20 * 1024
export const NEARBY_MAX_WRITE_BYTES = 168
export const NEARBY_WRITE_CHARACTERISTIC = '29b8d9f3-2c2b-4ed1-a12c-7401e5b7b37f'
export const NEARBY_INBOX_CHARACTERISTIC = '29b8d9f3-2c2b-4ed1-a12c-7401e5b7b380'
export const NEARBY_WRITE_BUDGET_CHARACTERISTIC = '29b8d9f3-2c2b-4ed1-a12c-7401e5b7b381'
export const NEARBY_WIDE_WRITE_CHARACTERISTIC = '29b8d9f3-2c2b-4ed1-a12c-7401e5b7b382'
export const NEARBY_WIDE_INBOX_CHARACTERISTIC = '29b8d9f3-2c2b-4ed1-a12c-7401e5b7b383'

const SCOPE_DOMAIN = 'kithmoot/nearby/scope/v1'
const SERVICE_DOMAIN = 'kithmoot/nearby/service/v1'
export const NEARBY_DISCOVERY_LABELS = [SCOPE_DOMAIN, SERVICE_DOMAIN] as const

export function nearbyRoomDiscovery(rootRoomId: string): { scope: string; serviceUuid: string } {
  if (!/^[0-9a-f]{64}$/.test(rootRoomId)) throw new Error('A valid root room ID is required.')
  const derive = (domain: string, bytes: Uint8Array) => sha256.create().update(encoder.encode(domain + '\0')).update(bytes).digest()
  const scope = derive(SCOPE_DOMAIN, hexToBytes(rootRoomId))
  const uuid = derive(SERVICE_DOMAIN, scope).subarray(0, 16)
  uuid[6] = (uuid[6]! & 0x0f) | 0x80
  uuid[8] = (uuid[8]! & 0x3f) | 0x80
  const hex = bytesToHex(uuid)
  const serviceUuid = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
  return { scope: bytesToHex(scope), serviceUuid }
}

/** Android's version 1 BLE envelope with one-hop delivery to the selected room. */
export function encodeNearbyEnvelope(bytes: Uint8Array, scope: string, from: string, id: string): Uint8Array {
  if (bytes.length < 1 || bytes.length > NEARBY_MAX_FRAME_BYTES) throw new Error('The nearby frame is outside the supported size.')
  return encoder.encode(JSON.stringify({ v: 1, r: scope, t: '*', f: from, id, h: 0, d: btoa(String.fromCharCode(...bytes)) }))
}

function chunkPayloadBytes(maximumWriteBytes: number, headerBytes: number): number {
  return Math.max(0, Math.min(maximumWriteBytes, NEARBY_MAX_WRITE_BYTES) - headerBytes)
}

export function nearbyEnvelopeCapacity(maximumWriteBytes: number): number {
  return Math.min(chunkPayloadBytes(maximumWriteBytes, CHUNK_HEADER_BYTES) * MAX_CHUNKS, MAX_ENVELOPE_BYTES)
}

export function fragmentNearbyEnvelope(envelope: Uint8Array, messageId: number, maximumWriteBytes: number,
  allowWide = false): Uint8Array<ArrayBuffer>[] {
  const wide = envelope.length > nearbyEnvelopeCapacity(maximumWriteBytes)
  const headerBytes = wide ? WIDE_CHUNK_HEADER_BYTES : CHUNK_HEADER_BYTES
  const chunkPayload = chunkPayloadBytes(maximumWriteBytes, headerBytes)
  const count = Math.ceil(envelope.length / chunkPayload)
  if (envelope.length < 1 || envelope.length > MAX_ENVELOPE_BYTES || (wide && !allowWide) ||
    !(count >= 1 && count <= (wide ? MAX_WIDE_CHUNKS : MAX_CHUNKS))) {
    throw new Error('The nearby frame is too large for this Bluetooth connection.')
  }
  return Array.from({ length: count }, (_, index) => {
    const payload = envelope.subarray(index * chunkPayload, (index + 1) * chunkPayload)
    const packet = new Uint8Array(headerBytes + payload.length)
    packet.set([0x4d, wide ? 2 : 1])
    const view = new DataView(packet.buffer)
    view.setUint32(2, messageId)
    if (wide) {
      view.setUint16(6, index)
      view.setUint16(8, count)
    } else {
      view.setUint8(6, index)
      view.setUint8(7, count)
    }
    packet.set(payload, headerBytes)
    return packet
  })
}

type PendingEnvelope = { started: number; expires: number; wide: boolean; chunks: Map<number, Uint8Array>; size: number; count: number }
export type NearbyFrame = { bytes: Uint8Array; from: string }

/** A receiver belongs to one connection. IDs from other peers or sessions never share its partial packets. */
export class NearbyEnvelopeReader {
  #pending = new Map<number, PendingEnvelope>()
  #seen = new Set<string>()

  constructor(private readonly scope: string, private readonly selfId: string, private readonly now = () => performance.now()) {}

  receive(packet: DataView, allowWide = false): NearbyFrame | undefined {
    if (packet.byteLength <= CHUNK_HEADER_BYTES || packet.byteLength > NEARBY_MAX_WRITE_BYTES || packet.getUint8(0) !== 0x4d) return
    const version = packet.getUint8(1)
    const wide = version === 2
    const headerBytes = wide ? WIDE_CHUNK_HEADER_BYTES : CHUNK_HEADER_BYTES
    if (version !== 1 && (!wide || !allowWide || packet.byteLength <= headerBytes)) return
    const id = packet.getUint32(2)
    const index = wide ? packet.getUint16(6) : packet.getUint8(6)
    const count = wide ? packet.getUint16(8) : packet.getUint8(7)
    if (index >= count || count > MAX_WIDE_CHUNKS) return

    const now = this.now()
    for (const [key, pending] of this.#pending) if (pending.expires <= now) this.#pending.delete(key)
    let pending = this.#pending.get(id)
    if (!pending) {
      if (this.#pending.size >= MAX_PENDING) return
      pending = { started: now, expires: now + REASSEMBLY_TIMEOUT_MS, wide, chunks: new Map(), size: 0, count }
      this.#pending.set(id, pending)
    }
    const payload = new Uint8Array(packet.buffer, packet.byteOffset + headerBytes, packet.byteLength - headerBytes)
    if (pending.count !== count || pending.wide !== wide) {
      this.#pending.delete(id)
      return
    }
    if (pending.chunks.has(index)) return
    if (pending.size + payload.length > MAX_ENVELOPE_BYTES) {
      this.#pending.delete(id)
      return
    }
    pending.chunks.set(index, payload.slice())
    pending.size += payload.length
    if (wide) pending.expires = Math.min(now + REASSEMBLY_TIMEOUT_MS, pending.started + WIDE_REASSEMBLY_LIMIT_MS)
    if (pending.chunks.size !== count) return

    this.#pending.delete(id)
    const envelope = new Uint8Array(pending.size)
    let offset = 0
    for (let i = 0; i < count; i++) {
      const chunk = pending.chunks.get(i)!
      envelope.set(chunk, offset)
      offset += chunk.length
    }
    return this.#readEnvelope(envelope)
  }

  #readEnvelope(envelope: Uint8Array): NearbyFrame | undefined {
    try {
      const frame = JSON.parse(decoder.decode(envelope))
      if (frame?.v !== 1 || frame.r !== this.scope || (frame.t !== '*' && frame.t !== this.selfId) || frame.h !== 0 ||
        typeof frame.f !== 'string' || !/^[0-9a-f]{64}$/.test(frame.f) || frame.f === this.selfId ||
        typeof frame.id !== 'string' || frame.id.length < 1 || frame.id.length > 64 || this.#seen.has(frame.id) ||
        typeof frame.d !== 'string' || frame.d.length > Math.ceil(NEARBY_MAX_FRAME_BYTES / 3) * 4) return
      const base64Bytes = atob(frame.d)
      if (base64Bytes.length < 1 || base64Bytes.length > NEARBY_MAX_FRAME_BYTES) return
      this.#seen.add(frame.id)
      if (this.#seen.size > MAX_SEEN) this.#seen.delete(this.#seen.values().next().value!)
      return { bytes: Uint8Array.from(base64Bytes, byte => byte.charCodeAt(0)), from: frame.f }
    } catch {
      return
    }
  }

  clear(): void {
    this.#pending.clear()
    this.#seen.clear()
  }
}
