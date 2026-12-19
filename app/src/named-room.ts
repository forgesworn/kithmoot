import { schnorr } from '@noble/curves/secp256k1.js'
import { decode, npubEncode } from 'nostr-tools/nip19'
import type { RoomPolicy } from '../../src/types.js'
import { PersonError } from './error-copy.js'

/** Validate on this device. Do not look up the proposed members on relays. */
export function fourMemberPolicy(owner: string, input: string, blocked: (key: string) => boolean): RoomPolicy {
  const lines = input.trim().split(/\r?\n/).map(line => line.trim())
  if (lines.length !== 3) throw new PersonError('Enter three public npubs, one per line. Your account is already included.')
  const members = [owner]
  for (const [i, value] of lines.entries()) {
    let key: string
    try {
      if (!/^npub1[a-z0-9]{58}$/.test(value)) throw Error()
      const decoded = decode(value)
      if (decoded.type !== 'npub' || npubEncode(decoded.data) !== value) throw Error()
      schnorr.utils.lift_x(BigInt('0x' + decoded.data))
      key = decoded.data
    } catch {
      throw new PersonError(`Check line ${i + 1}. Use a valid public npub only.`)
    }
    if (members.includes(key)) throw new PersonError('Each account must be different. Your account is already included.')
    if (blocked(key)) throw new PersonError('Check your blocked contacts and contact permissions before starting this room.')
    members.push(key)
  }
  return { tier: 'open', members: members.sort() }
}

/** Named room links carry a durable capability. Only the creator may send it,
 * sealed to a named member, in a private conversation with that member. */
export function maySendNamedInvite(policy: RoomPolicy, sender: string, recipient: string, owns: boolean, privatePeer?: string): boolean {
  const members = policy.members
  return !!members && members.length > 2 && owns && sender !== recipient && privatePeer === recipient &&
    members.includes(sender) && members.includes(recipient)
}
