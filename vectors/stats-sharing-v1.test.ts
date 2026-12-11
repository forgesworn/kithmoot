import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { decodeControl } from '../src/control.js'
import { decodeStatsMessage, statsSharingOn, verifyStatsNotice, type StatsNotice } from '../src/stats-sharing.js'

const vectors = JSON.parse(readFileSync(new URL('./stats-sharing-v1.json', import.meta.url), 'utf8')) as {
  roomId: string; authority: string
  notices: Array<{ name: string; notice: StatsNotice; sig: string; encoded?: string; now: number; verifies: boolean; on: boolean }>
  messages: Array<{ name: string; text: string; accept: boolean }>
}

describe('stats-sharing-v1 vectors', () => {
  for (const v of vectors.notices) {
    it(`notice: ${v.name}`, () => {
      const verifies = verifyStatsNotice({ roomId: vectors.roomId, notice: v.notice, sig: v.sig, authority: vectors.authority })
      expect(verifies).toBe(v.verifies)
      expect(verifies && statsSharingOn(v.notice, v.now)).toBe(v.on)
      if (v.encoded) expect(decodeControl(v.encoded)).toEqual({ op: 'stats', ...v.notice, sig: v.sig })
    })
  }
  for (const v of vectors.messages) it(`message: ${v.name}`, () => expect(decodeStatsMessage(v.text) !== undefined).toBe(v.accept))
})
