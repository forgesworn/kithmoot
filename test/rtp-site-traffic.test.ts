import { describe, expect, it } from 'vitest'
import { siteTraffic } from './rtp-site-traffic.mjs'

describe('Hypothetical secondary forwarding site', () => {
  it('sends one copy of each requested track and still charges for every local delivery', () => {
    const recipients = [[true, true, true], [false, true, false], [true, false, false], [false, false, false]]
    expect(siteTraffic(1, recipients, [5, 3, 2, 10])).toEqual({
      primary: 20, remote: 13, shared: 8, primaryWithBranch: 15, combinedWithBranch: 28,
    })
  })
  it('shows no reduction for one listener and still adds a hop', () => {
    expect(siteTraffic(2, [[false, true, true]], [11])).toEqual({
      primary: 22, remote: 11, shared: 11, primaryWithBranch: 22, combinedWithBranch: 33,
    })
  })
  it('rejects incomplete records', () => {
    expect(() => siteTraffic(1, [[true, false]], [])).toThrow()
    expect(() => siteTraffic(1, [[true, false], [false]], [1, 2])).toThrow()
  })
})
