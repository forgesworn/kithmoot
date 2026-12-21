import { schnorr } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils'

export const ROOM_MLS_MOVE_LABELS = ['kithmoot/v1/admin2:', 'kithmoot/v1/move-chat:'] as const

const digest = (s: string) => sha256(new TextEncoder().encode(s))
const hex = (s: string) => typeof s === 'string' && /^[0-9a-f]{64}(?![\s\S])/.test(s)

/** The Admin2 group ID is shared across devices. A session ID is local.
 * Only the commitment travels to the existing keeper, never a Welcome,
 * pairing capability, transcript, device key or list of members. */
export function mlsDestination(group: string, home: string): string {
  if (!hex(group) || !hex(home)) throw Error('Invalid MLS destination')
  return bytesToHex(digest('kithmoot/v1/admin2:' + group + ':' + home))
}

function message(room: string, target: string) {
  if (!hex(room) || !hex(target)) throw Error('Invalid room or MLS destination')
  return digest('kithmoot/v1/move-chat:' + room + ':' + target)
}

/** A one-way chat move. This signature cannot admit a member or authorise
 * a second destination. Keep the original record for returning devices. */
export function signMlsMove(room: string, target: string, authoritySk: Uint8Array): string {
  return 'KMM1:' + target + ':' + bytesToHex(schnorr.sign(message(room, target), authoritySk))
}

export function verifyMlsMove(room: string, authority: string, code: string): string | undefined {
  if (!hex(room) || !hex(authority) || typeof code !== 'string' || code.length !== 198) return
  const match = /^KMM1:([a-f0-9]{64}):([a-f0-9]{128})$/.exec(code)
  if (!match) return
  try {
    if (schnorr.verify(hexToBytes(match[2]!), message(room, match[1]!), hexToBytes(authority))) return match[1]
  } catch { /* Invalid authority or signature. */ }
}
