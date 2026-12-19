// This experimental endpoint uses local, domain-separated signed events.
// No Nostr relay, account, invitation password or room secret is involved.
import { finalizeEvent, verifyEvent } from 'nostr-tools/pure'
import { v2 } from 'nostr-tools/nip44'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils'

export { bytesToHex, hexToBytes }
export const key = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
export const publication = value => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value)
export const sources = ['mic', 'camera', 'screen']
export const now = () => Math.floor(Date.now() / 1000)
export const random = size => crypto.getRandomValues(new Uint8Array(size))
export const lifetime = 4 * 3600
export const lease = 45
const domain = 'kithmoot/meeting/fleetwing-signed-v1'
export const sign = (secret, message) => finalizeEvent({
  kind: 20262, tags: [], created_at: now(), content: JSON.stringify([domain, message]),
}, secret)
export function read(event) {
  if (event?.kind !== 20262 || event.tags?.length !== 0 || !Number.isSafeInteger(event.created_at) ||
    Math.abs(now() - event.created_at) > lease || !key(event.pubkey) || !verifyEvent(event)) throw Error('Invalid event')
  const [profile, message] = JSON.parse(event.content)
  if (profile !== domain || !message || typeof message.op !== 'string') throw Error('Invalid profile')
  return message
}

export function encrypt(secret, to, data) {
  const shared = v2.utils.getConversationKey(secret, to)
  try { return v2.encrypt(JSON.stringify(data), shared) } finally { shared.fill(0) }
}

export function decrypt(secret, from, ciphertext) {
  const shared = v2.utils.getConversationKey(secret, from)
  try { return JSON.parse(v2.decrypt(ciphertext, shared)) } finally { shared.fill(0) }
}

// The owner authenticates the complete set on every change. Endpoints pin
// their own fresh device key, the owner, the occurrence and its hard stop.
export function validRoster(next, current, paired) {
  const { room, end, revision, seats } = next
  return key(room) && Number.isSafeInteger(end) && end > now() && end <= now() + lifetime &&
    Number.isSafeInteger(revision) && revision > 0 &&
    (!current || (room === current.room && end === current.end && revision > current.revision &&
      seats?.[0]?.id === current.seats[0].id)) &&
    Array.isArray(seats) && seats.length >= 1 && seats.length <= (paired ? 2 : 12) &&
    seats.every(s => key(s.id) && typeof s.speaker === 'boolean') && seats[0].speaker &&
    seats.filter(s => s.speaker).length <= 5 && new Set(seats.map(s => s.id)).size === seats.length
}

// One publication per purpose per sender. The outer routing ID is repeated
// in the signed binding. Timing and frame type stay inside the ciphertext.
export function packet(id, payload) {
  const data = new Uint8Array(16 + payload.length)
  data.set(hexToBytes(id))
  data.set(payload, 16)
  return data
}
export function packFrame(frame) {
  const bytes = new Uint8Array(13 + frame.data.length)
  const view = new DataView(bytes.buffer)
  bytes[0] = frame.type === 'key' ? 1 : 0
  view.setFloat64(1, frame.timestampUs)
  view.setUint32(9, frame.durationUs)
  bytes.set(frame.data, 13)
  return bytes
}
export function unpackFrame(bytes, source) {
  if (bytes.length <= 13 || bytes[0] > 1 || bytes.length > 524288 + 13) throw Error('Invalid frame')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const timestampUs = view.getFloat64(1)
  if (!Number.isSafeInteger(timestampUs) || timestampUs < 0) throw Error('Invalid time')
  return { kind: source === 'mic' ? 'audio' : 'video', type: bytes[0] ? 'key' : 'delta',
    timestampUs, durationUs: view.getUint32(9), data: bytes.slice(13) }
}
