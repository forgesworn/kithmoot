import { HEADER_BYTES, hasFrameMagic } from './wire.js'

export const AUDIO_BATCH_VERSION = 1
export const AUDIO_BATCH_WAIT_MS = 4
export const MAX_AUDIO_BATCH_BYTES = 1150
export const AUDIO_BATCH_HEADER_BYTES = 4
export const AUDIO_BATCH_LENGTH_BYTES = 2
const MIN_AUDIO_DATAGRAM_BYTES = HEADER_BYTES + 17
const MAGIC = [75, 82, 66, 49]

export function isAudioBatch(bytes: Uint8Array): boolean {
  return MAGIC.every((byte, index) => bytes[index] === byte)
}

export function fitsAudioBatch(bytes: Uint8Array): boolean {
  return AUDIO_BATCH_HEADER_BYTES + 2 * AUDIO_BATCH_LENGTH_BYTES + MIN_AUDIO_DATAGRAM_BYTES + bytes.length <= MAX_AUDIO_BATCH_BYTES
}

/** The caller supplies validated, individually sealed audio datagrams. */
export function packAudioBatch(datagrams: readonly Uint8Array[]): Uint8Array {
  const size = datagrams.reduce((sum, bytes) => sum + AUDIO_BATCH_LENGTH_BYTES + bytes.length, AUDIO_BATCH_HEADER_BYTES)
  const batch = new Uint8Array(size)
  batch.set(MAGIC)
  const view = new DataView(batch.buffer)
  let offset = AUDIO_BATCH_HEADER_BYTES
  for (const bytes of datagrams) {
    view.setUint16(offset, bytes.length)
    offset += AUDIO_BATCH_LENGTH_BYTES
    batch.set(bytes, offset)
    offset += bytes.length
  }
  return batch
}

/** Validate the entire envelope before releasing any inner packet. The
 * receiver still performs the usual per-publication authentication. */
export function unpackAudioBatch(batch: Uint8Array): Uint8Array[] | null {
  if (!isAudioBatch(batch) || batch.length > MAX_AUDIO_BATCH_BYTES) return null
  const view = new DataView(batch.buffer, batch.byteOffset, batch.byteLength)
  const datagrams: Uint8Array[] = []
  let offset = AUDIO_BATCH_HEADER_BYTES
  while (offset < batch.length) {
    if (batch.length - offset < AUDIO_BATCH_LENGTH_BYTES) return null
    const length = view.getUint16(offset)
    offset += AUDIO_BATCH_LENGTH_BYTES
    if (length < MIN_AUDIO_DATAGRAM_BYTES || length > batch.length - offset) return null
    const datagram = batch.subarray(offset, offset + length)
    // KRF1 or KRF2 kind audio, fragment index zero, fragment count one.
    if (!hasFrameMagic(datagram) || datagram[32] !== 2 || view.getUint32(offset + 34) !== 1) return null
    datagrams.push(datagram)
    offset += length
  }
  return datagrams.length >= 2 ? datagrams : null
}
