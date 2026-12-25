import type { RTCDtlsTransport } from 'werift'

type Counting = RTCDtlsTransport['srtp']['localContext']
type Count = Parameters<Counting['updateRolloverCount']>[1] & { highest?: number }

/** Packets are numbered from 0 to 65535 and round again. How often they went
 * round is part of the key for each packet but is not sent, so both ends work
 * it out alone, and have to agree. RFC 3711 takes the count that puts a packet
 * nearest to the highest one so far. Werift 0.24.4 only counts a round if the
 * packets on either side of it are within 100 of it. So when a camera's numbers
 * went round while it was off somebody's page, or while the network was away,
 * nothing that followed could be read. It also used numbers a second time
 * under one key. Call once for a connection, before it is up. */
export function countRounds(transport: RTCDtlsTransport): void {
  const { updateSrtpSession } = transport
  if (transport.srtpStarted || typeof updateSrtpSession !== 'function') throw Error('Unexpected media transport')
  transport.updateSrtpSession = function () {
    updateSrtpSession.call(this)
    const { localContext, remoteContext } = this.srtp
    for (const context of [localContext, remoteContext]) {
      if (typeof context?.updateRolloverCount !== 'function') throw Error('Unexpected media transport')
      context.updateRolloverCount = nearest
    }
  }
}
/** Werift keeps what this notes about a received packet only if the packet
 * proves to be genuine. */
export function nearest(sequence: number, count: Count): void {
  let number = sequence
  if (count.highest !== undefined) {
    number = count.highest + ahead(sequence, count.highest)
    if (number < 0) number += 0x10000
  }
  if (count.highest === undefined || number > count.highest) count.highest = number
  count.rolloverCounter = Math.floor(number / 0x10000)
  count.lastSequenceNumber = sequence
}
/** How far `sequence` is past `from`, the shorter way round. */
function ahead(sequence: number, from: number): number {
  const forward = (sequence - from) & 0xffff
  return forward > 0x8000 ? forward - 0x10000 : forward
}

/** How one source is numbered for one person. After more than 32,768 packets
 * unseen, some 18 minutes of a camera, the nearest count is the wrong one. So
 * carry on from the last number this person was sent. A packet lost on its way
 * here still leaves its gap, and no number is ever used for two packets. */
export class Numbers {
  /** The highest number sent, counting every round, and the packet it was for. */
  #sent?: number
  #last?: number
  #first = 0

  /** What comes next follows a time when nothing was sent. */
  resume(): void { this.#last = undefined }

  /** The number to send this packet with. None, if it is older than the first
   * since [resume]: its number belongs to a packet from before. */
  next(sequence: number): number | undefined {
    // Leave one out, so that nobody joins the new pictures to the old ones.
    const number = this.#last === undefined ? (this.#sent === undefined ? sequence : this.#sent + 2) : this.#sent! + ahead(sequence, this.#last)
    if (this.#last === undefined) this.#first = number
    else if (number < this.#first) return undefined
    if (this.#last === undefined || number > this.#sent!) {
      this.#sent = number
      this.#last = sequence
    }
    return number & 0xffff
  }
}
