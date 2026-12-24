import { hexToBytes } from '@noble/hashes/utils'
import type { TrackRole } from '../../src/types.js'
import { SLOT_ORDER, SLOT_KINDS } from '../../src/peer-slots.js'
import { FrameReceiver, FrameSender } from './vendor/fleetwing/forgesworn_sframe.js'

export interface Direction {
  grant: string
  epoch: number
  binding: string
  from: string
  to: string
}

/** One object per RTP slot, including across replaceTrack and ICE restarts. */
export function slotCipher(role: TrackRole, direction: Direction, seed?: Uint8Array) {
  const { grant, epoch, binding, from, to } = direction
  const index = SLOT_ORDER.indexOf(role)
  if (index < 0 || !/^[0-9a-f]{704}$/.test(grant)) throw Error('Invalid Fleetwing slot')
  const call = hexToBytes(grant.slice(0, 64))
  const record = grant.slice(64 + index * 160, 64 + (index + 1) * 160)
  const track = hexToBytes(record.slice(0, 32))
  const key = hexToBytes(record.slice(32, 96))
  const kid = BigInt('0x' + record.slice(0, 16))
  const metadata = new TextEncoder().encode(['kithmoot/rtc/v1', binding, from, to, role, ''].join('/'))
  const video = SLOT_KINDS[role] === 'video'
  function initialise() {
    try {
      return seed
        ? FrameSender.signed(4, kid, key, call, BigInt(epoch), track, seed)
        : FrameReceiver.signed(4, kid, key, call, BigInt(epoch), track, hexToBytes(record.slice(96)))
    } finally { key.fill(0); seed?.fill(0) }
  }
  const cipher = initialise()
  return {
    transform: (data: ArrayBuffer) => transformCodecFrame(data, video, metadata, cipher),
    free: () => cipher.free(),
  }
}

// Keep the packetiser-visible bytes identical for mesh and forwarded RTP.
// Each caller supplies a separately authenticated track and profile.
export function transformCodecFrame(data: ArrayBuffer, video: boolean, metadata: Uint8Array,
  cipher: FrameSender | FrameReceiver): ArrayBuffer {
  // The RTP packetiser reads the Opus TOC or VP8 frame tag and keyframe
  // dimensions. Leave just those bytes visible and authenticate them.
  const bytes = new Uint8Array(data)
  const size = video ? (bytes[0] & 1 ? 3 : 10) : 1
  if (bytes.length < size || bytes.length > 8 * 1024 * 1024) throw Error('Invalid frame size')
  const header = bytes.subarray(0, size)
  const aad = new Uint8Array(metadata.length + size)
  aad.set(metadata)
  aad.set(header, metadata.length)
  const tail = bytes.subarray(size)
  const body = cipher instanceof FrameSender ? cipher.seal(tail, aad) : cipher.open(tail, aad)
  const out = new Uint8Array(size + body.length)
  out.set(header)
  out.set(body, size)
  return out.buffer
}
