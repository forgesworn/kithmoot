import { describe, expect, it } from 'vitest'
import { ProtectionProfileAeadAes128Gcm, ProtectionProfileAes128CmHmacSha1_80, RtpHeader, RtpPacket, SrtpSession } from 'werift'
import { nearest, Numbers } from './numbers.js'

const ROUND = 0x10000, SSRC = 7
const packet = (index: number) => new RtpPacket(new RtpHeader({ ssrc: SSRC, sequenceNumber: index % ROUND, timestamp: index, payloadType: 96 }), Buffer.from('picture ' + index))

describe.each([['AES-CM', ProtectionProfileAes128CmHmacSha1_80, 14], ['AES-GCM', ProtectionProfileAeadAes128Gcm, 12]] as const)('%s', (_name, profile, salt) => {
  const session = (standard: boolean) => {
    const key = Buffer.alloc(16, 1), masterSalt = Buffer.alloc(salt, 2)
    const made = new SrtpSession({ profile, keys: { localMasterKey: key, localMasterSalt: masterSalt, remoteMasterKey: key, remoteMasterSalt: masterSalt } })
    if (standard) for (const context of [made.localContext, made.remoteContext]) context.updateRolloverCount = nearest
    return made
  }
  /** Somebody who is told how often the numbers went round. */
  const told = (data: Buffer, rounds: number) => {
    const reader = session(false)
    reader.remoteContext.srtpSSRCStates[SSRC] = { ssrc: SSRC, rolloverCounter: rounds, lastSequenceNumber: 0 }
    reader.remoteContext.updateRolloverCount = () => {}
    return RtpPacket.deSerialize(reader.decrypt(data)).payload.toString()
  }
  const send = (from: SrtpSession, index: number) => { const { header, payload } = packet(index); return from.encrypt(payload, header) }

  it('counts a round that nobody saw', () => {
    const sender = session(true), reader = session(true)
    // Up to each of these, then nothing until the next: 8,500 and 30,000 unseen.
    for (const index of [60_000, 60_001, 68_500, 68_501, 98_501, 128_501, 131_071, 131_072, 140_000]) {
      const data = send(sender, index)
      expect(told(data, Math.floor(index / ROUND))).toBe('picture ' + index)
      expect(RtpPacket.deSerialize(reader.decrypt(data)).payload.toString()).toBe('picture ' + index)
    }
  })
  it('reads a packet that was overtaken as the numbers went round', () => {
    const sender = session(true), reader = session(true)
    for (const index of [65_530, 65_537, 65_534, 65_538, 65_535, 65_536]) {
      const data = send(sender, index)
      expect(told(data, Math.floor(index / ROUND))).toBe('picture ' + index)
      expect(RtpPacket.deSerialize(reader.decrypt(data)).payload.toString()).toBe('picture ' + index)
    }
  })
  it('is not led astray by a packet that is not genuine', () => {
    const sender = session(true), reader = session(true)
    reader.decrypt(send(sender, 60_000))
    const forged = Buffer.from(send(session(true), 20_000))
    forged[forged.length - 1]! ^= 1
    expect(() => reader.decrypt(forged)).toThrow()
    expect(RtpPacket.deSerialize(reader.decrypt(send(sender, 60_001))).payload.toString()).toBe('picture 60001')
  })
  it('is needed: werift by itself misses the round, and uses a key twice', () => {
    // Should this fail, werift has been corrected.
    const sender = session(false)
    send(sender, 60_000)
    expect(() => told(send(sender, 68_500), 1)).toThrow()
    expect(told(send(sender, 68_501), 0)).toBe('picture 68501')
  })
})

describe('the numbers one person is sent', () => {
  const all = (numbers: Numbers, sent: number[]) => sent.map(n => numbers.next(n & 0xffff))

  it('are the sender\'s own until there is a pause, gaps and all', () => {
    expect(all(new Numbers(), [65_533, 65_534, 65_537, 65_536, 65_538])).toEqual([65_533, 65_534, 1, 0, 2])
  })
  it.each([[1], [8_500], [32_768], [40_000], [65_530], [65_536], [200_000]])('carry on after %i that were not sent', unseen => {
    const numbers = new Numbers()
    all(numbers, [60_000, 60_001])
    numbers.resume()
    const from = 60_002 + unseen
    expect(all(numbers, [from, from + 1, from + 4, from + 3])).toEqual([60_003, 60_004, 60_007, 60_006])
  })
  it('are never used for two packets', () => {
    const numbers = new Numbers()
    all(numbers, [100, 101, 102])
    numbers.resume()
    // 109 and 108 were overtaken by the first that this person was sent again.
    expect(all(numbers, [110, 109, 112, 108, 111])).toEqual([104, undefined, 106, undefined, 105])
    // Off and on again before anything came.
    numbers.resume(); numbers.resume()
    expect(all(numbers, [113, 112])).toEqual([108, undefined])
  })
  it('go round as often as they need to', () => {
    const numbers = new Numbers(), seen = new Set<number>()
    let index = 0, sent = 0, highest = -1
    for (let page = 0; page < 40; page++) {
      for (let i = 0; i < 5_000; i++, index++) {
        const next = numbers.next(index & 0xffff)!
        // The nearest number to the last, which is how the other side reads it.
        const number = highest < 0 ? next : highest + (((next - highest) & 0xffff))
        expect(seen.has(number)).toBe(false)
        seen.add(number); highest = number; sent++
      }
      numbers.resume()
      index += 1 + (page * 9_973) % 70_000
    }
    expect(highest).toBe(sent - 1 + 39)
  })
})
