import { chacha20poly1305 } from '@noble/ciphers/chacha.js'
import { hkdf } from '@noble/hashes/hkdf'
import { sha256 } from '@noble/hashes/sha2'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils'

export interface CompressedFrame {
  kind: 'video' | 'audio'
  type: 'key' | 'delta'
  timestampUs: number
  durationUs: number
  data: Uint8Array
}

// Independently generated opaque publication IDs reveal neither a room name
// nor its key. The room's authenticated control path supplies these bindings.
export interface Publication { id: string; sender: string }
export const MAX_FRAME_BYTES = 512 * 1024
export const DATAGRAM_BYTES = 12 * 1024
export const HEADER_BYTES = 54
const CHUNK_BYTES = DATAGRAM_BYTES - HEADER_BYTES
const HEX32 = /^[0-9a-f]{32}$/
const HEX64 = /^[0-9a-f]{64}$/
const MAGIC = [75, 82, 70, 49]
const SIGNED_VERSION = 50

/** The endpoint owns these publication-specific handles for one admission. */
export interface SignedSender { seal(data: Uint8Array, metadata: Uint8Array): Uint8Array }
export interface SignedReceiver { open(data: Uint8Array, metadata: Uint8Array): Uint8Array }

// Sign the route, salt, sequence, media flags and playback times. Fragment
// layout and total length are known only after sealing the signed frame.
function signedMetadata(header: Uint8Array): Uint8Array {
  const metadata = new Uint8Array(46)
  metadata.set(header.subarray(0, 34))
  metadata.set(header.subarray(38, 50), 34)
  return metadata
}
const LIMIT = 0xffff_ffff
const REPLAY_WINDOW = 64
export function newPublication(sender: string): Publication {
  if (!HEX64.test(sender)) throw new Error('Invalid publication sender')
  return { id: bytesToHex(crypto.getRandomValues(new Uint8Array(16))), sender }
}

export function publicationKey(roomKey: Uint8Array, publication: Publication): Uint8Array {
  if (roomKey.length !== 32 || !HEX32.test(publication.id) || !HEX64.test(publication.sender)) throw new Error('Invalid publication binding')
  return hkdf(sha256, roomKey, undefined, `kithmoot/realtime/v1/${publication.sender}/${publication.id}`, 32)
}

export interface DatagramHeader {
  publication: string; sequence: number; kind: 'video' | 'audio'; key: boolean
  timestampUs: number; durationUs: number; totalBytes: number; index: number; count: number
}

export function hasFrameMagic(bytes: Uint8Array): boolean {
  return bytes[0] === MAGIC[0] && bytes[1] === MAGIC[1] && bytes[2] === MAGIC[2] && (bytes[3] === MAGIC[3] || bytes[3] === SIGNED_VERSION)
}

function validEnvelope(bytes: Uint8Array): boolean {
  return bytes.length > HEADER_BYTES && bytes.length <= DATAGRAM_BYTES && hasFrameMagic(bytes)
}

/** Route to the appropriate opener, which validates and authenticates the frame. */
export function datagramPublication(bytes: Uint8Array): string | null {
  return validEnvelope(bytes) ? bytesToHex(bytes.subarray(4, 20)) : null
}

/** Only bounded public metadata is inspected by a forwarder. */
export function inspectDatagram(bytes: Uint8Array): DatagramHeader | null {
  if (!validEnvelope(bytes)) return null
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const sequence = v.getUint32(28), kind = bytes[32], flag = bytes[33]
  const index = v.getUint16(34), count = v.getUint16(36), timestampUs = v.getFloat64(38)
  const durationUs = v.getUint32(46), totalBytes = v.getUint32(50)
  if ((kind !== 1 && kind !== 2) || flag! > 1 || !Number.isSafeInteger(timestampUs) || timestampUs < 0
    || totalBytes < 17 || totalBytes > MAX_FRAME_BYTES + 16 || count !== Math.ceil(totalBytes / CHUNK_BYTES)
    || index >= count || bytes.length - HEADER_BYTES !== Math.min(CHUNK_BYTES, totalBytes - index * CHUNK_BYTES)) return null
  return { publication: bytesToHex(bytes.subarray(4, 20)), sequence, kind: kind === 1 ? 'video' : 'audio', key: flag === 1,
    timestampUs, durationUs, totalBytes, index, count }
}

export class FrameSealer {
  #key: Uint8Array
  #salt = crypto.getRandomValues(new Uint8Array(8))
  #sequence = 0
  #closed = false
  constructor(readonly publication: Publication, roomKey: Uint8Array, private readonly signer?: SignedSender) { this.#key = publicationKey(roomKey, publication) }
  seal(frame: CompressedFrame): { sequence: number; packet: Uint8Array } {
    if (this.#closed || this.#sequence > LIMIT || !['video', 'audio'].includes(frame.kind) || !['key', 'delta'].includes(frame.type)
      || !Number.isSafeInteger(frame.timestampUs) || frame.timestampUs < 0 || !Number.isSafeInteger(frame.durationUs)
      || frame.durationUs < 0 || frame.durationUs > LIMIT || frame.data.length === 0 || frame.data.length > MAX_FRAME_BYTES) throw new Error('Invalid realtime frame')
    const header = new Uint8Array(HEADER_BYTES), view = new DataView(header.buffer)
    header.set(MAGIC); header.set(hexToBytes(this.publication.id), 4); header.set(this.#salt, 20)
    const sequence = this.#sequence++
    view.setUint32(28, sequence); header[32] = frame.kind === 'video' ? 1 : 2; header[33] = frame.type === 'key' ? 1 : 0
    view.setFloat64(38, frame.timestampUs); view.setUint32(46, frame.durationUs)
    if (this.signer) header[3] = SIGNED_VERSION
    const body = this.signer ? this.signer.seal(frame.data, signedMetadata(header)) : frame.data
    if (!body.length || body.length > MAX_FRAME_BYTES) throw new Error('Invalid sealed frame size')
    const length = body.length + 16, count = Math.ceil(length / CHUNK_BYTES)
    view.setUint16(36, count); view.setUint32(50, length)
    const nonce = header.slice(20, 32)
    const ciphertext = chacha20poly1305(this.#key, nonce, header).encrypt(body)
    const packet = new Uint8Array(HEADER_BYTES + ciphertext.length); packet.set(header); packet.set(ciphertext, HEADER_BYTES)
    return { sequence, packet }
  }
  close(): void { this.#closed = true; this.#key.fill(0); this.#salt.fill(0) }
}

export function fragmentPacket(packet: Uint8Array): Uint8Array[] {
  const length = packet.length - HEADER_BYTES
  if (length < 17 || length > MAX_FRAME_BYTES + 16) throw new Error('Invalid encrypted frame')
  return Array.from({ length: Math.ceil(length / CHUNK_BYTES) }, (_, i) => {
    const data = new Uint8Array(HEADER_BYTES + Math.min(CHUNK_BYTES, length - i * CHUNK_BYTES))
    data.set(packet.subarray(0, HEADER_BYTES)); new DataView(data.buffer).setUint16(34, i)
    data.set(packet.subarray(HEADER_BYTES + i * CHUNK_BYTES, HEADER_BYTES + (i + 1) * CHUNK_BYTES), HEADER_BYTES)
    return data
  })
}

interface Assembly { header: Uint8Array; meta: DatagramHeader; chunks: Map<number, Uint8Array>; expires: number }

/** Bounded reassembly and authenticated replay checks at a participant only. */
export class FrameOpener {
  #key: Uint8Array
  #assemblies = new Map<string, Assembly>()
  #bytes = 0
  #highest = -1
  #seen = new Float64Array(REPLAY_WINDOW).fill(-1)
  #salt: string | null = null
  #closed = false
  constructor(readonly publication: Publication, roomKey: Uint8Array, readonly now = () => performance.now(), private readonly verifier?: SignedReceiver) {
    this.#key = publicationKey(roomKey, publication)
  }
  tick(): void {
    if (this.#assemblies.size === 0) return
    const now = this.now()
    for (const [id, a] of this.#assemblies) if (now >= a.expires) this.#forget(id, a)
  }
  #forget(id: string, a: Assembly): void { this.#assemblies.delete(id); this.#bytes -= a.meta.totalBytes }
  push(bytes: Uint8Array): (CompressedFrame & { sequence: number }) | null {
    if (this.#closed) return null
    this.tick()
    // Keep the validated bytes stable throughout authentication, including
    // if a caller supplies shared memory that another agent can modify.
    if (!(bytes.buffer instanceof ArrayBuffer)) {
      if (!validEnvelope(bytes)) return null
      bytes = new Uint8Array(bytes)
    }
    const meta = inspectDatagram(bytes)
    if ((bytes[3] === SIGNED_VERSION) !== !!this.verifier) return null
    if (!meta || meta.publication !== this.publication.id || meta.sequence <= this.#highest - REPLAY_WINDOW
      || this.#seen[meta.sequence % REPLAY_WINDOW] === meta.sequence) return null
    const salt = bytesToHex(bytes.subarray(20, 28))
    if (this.#salt !== null && this.#salt !== salt) return null
    if (meta.count === 1) {
      // A complete frame already has fragment index zero and needs no
      // reassembly. Its original header and ciphertext can be read directly.
      const frame = this.#authenticate(meta, salt, bytes.subarray(0, HEADER_BYTES), bytes.subarray(HEADER_BYTES))
      if (frame && this.#assemblies.size) {
        const id = `${salt}/${meta.sequence}`, assembly = this.#assemblies.get(id)
        if (assembly) this.#forget(id, assembly)
      }
      return frame
    }
    const id = `${salt}/${meta.sequence}`
    let a = this.#assemblies.get(id)
    const canonical = new Uint8Array(bytes.subarray(0, HEADER_BYTES)); canonical[34] = 0; canonical[35] = 0
    if (!a) {
      if (this.#assemblies.size >= 8 || this.#bytes + meta.totalBytes > 2 * MAX_FRAME_BYTES) return null
      a = { header: canonical, meta, chunks: new Map(), expires: this.now() + (meta.kind === 'audio' ? 120 : 500) }
      this.#assemblies.set(id, a); this.#bytes += meta.totalBytes
    } else if (canonical.some((v, i) => a!.header[i] !== v)) return null
    if (a.chunks.has(meta.index)) return null
    a.chunks.set(meta.index, new Uint8Array(bytes.subarray(HEADER_BYTES)))
    if (a.chunks.size !== meta.count) return null
    const ciphertext = new Uint8Array(meta.totalBytes)
    for (let i = 0; i < meta.count; i++) ciphertext.set(a.chunks.get(i)!, i * CHUNK_BYTES)
    this.#forget(id, a)
    return this.#authenticate(meta, salt, canonical, ciphertext)
  }
  #authenticate(meta: DatagramHeader, salt: string, header: Uint8Array, ciphertext: Uint8Array): (CompressedFrame & { sequence: number }) | null {
    let data: Uint8Array
    try {
      data = chacha20poly1305(this.#key, header.subarray(20, 32), header).decrypt(ciphertext)
      // Neither a valid room envelope nor a failed signature may pin the
      // publisher's salt or advance its replay window on a signed stream.
      if (this.verifier) data = this.verifier.open(data, signedMetadata(header))
      if (!data.length) return null
    } catch { return null }
    // Sequences inside the replay window each have a distinct slot, even
    // when packets arrive out of order or the slot wraps.
    this.#salt = salt
    this.#highest = Math.max(this.#highest, meta.sequence)
    this.#seen[meta.sequence % REPLAY_WINDOW] = meta.sequence
    return { kind: meta.kind, type: meta.key ? 'key' : 'delta', timestampUs: meta.timestampUs, durationUs: meta.durationUs, data, sequence: meta.sequence }
  }
  snapshot(): { assemblies: number; bytes: number } { return { assemblies: this.#assemblies.size, bytes: this.#bytes } }
  close(): void { this.#closed = true; this.#assemblies.clear(); this.#bytes = 0; this.#seen.fill(-1); this.#key.fill(0) }
}
