import type { RtpTransceiverLike } from './peer.js'
import type { TrackRole } from './types.js'

/** One instance per connection generation. Only the embedding browser
 * touches the encoded streams. The grant travels inside the existing
 * device-signed, recipient-encrypted description, never in SDP or presence. */
export interface FleetwingConnection {
  readonly grant: string
  accept(grant: string): void
  install(role: TrackRole, transceiver: RtpTransceiverLike): void
  close(): void
}

export interface FleetwingPair {
  binding: string
  create(stop: () => void): FleetwingConnection
}

export type FleetwingFactory = (context: {
  binding: string
  epoch: number
  local: string
  remote: string
  stop: () => void
}) => FleetwingConnection

/** Both ends compute the same binding from their own current roster.
 * A fresh call join or room epoch retires the whole connection. */
export function pairBinding(call: string, epoch: number, local: string, localJoin: string, remote: string, remoteJoin: string): string {
  const joins = local < remote ? [localJoin, remoteJoin] : [remoteJoin, localJoin]
  return ['fleetwing-signed-v1', call, epoch, ...joins].join('/')
}
