import { describe, expect, it } from 'vitest'
import { ASK_FIRST_LABEL, ONLY_MAKER_CAN, askFirstOn, askFirstSwitch, nextAskFirstVersion } from './ask-first-door.js'

describe('whether a browser room asks before letting people in', () => {
  it('only a room whose link knocks can ask, and it asks unless its maker said otherwise', () => {
    expect(askFirstOn({ knocks: false })).toBe(false)
    expect(askFirstOn({ knocks: false, state: { on: true } })).toBe(false)
    expect(askFirstOn({ knocks: true })).toBe(true)
    expect(askFirstOn({ knocks: true, state: { on: false } })).toBe(false)
    expect(askFirstOn({ knocks: true, state: { on: true } })).toBe(true)
  })

  it('a version always moves forward, even within one second', () => {
    expect(nextAskFirstVersion(undefined, 1_800_000_000)).toBe(1_800_000_000)
    expect(nextAskFirstVersion(1_800_000_000, 1_800_000_000)).toBe(1_800_000_001)
    expect(nextAskFirstVersion(1_800_000_005, 1_800_000_000)).toBe(1_800_000_006)
  })
})

describe('the switch for a browser room', () => {
  const maker = { maker: true, convertible: true, knocks: false }

  it('offers the maker of a room whose link lets people in the switch, off', () => {
    expect(askFirstSwitch(maker)).toEqual({ setting: 'askFirst', label: ASK_FIRST_LABEL, on: false, status: 'ready' })
    expect(ASK_FIRST_LABEL).toBe('Ask before letting people in')
  })

  it('is on for the maker once the room knocks, and follows the signed state after that', () => {
    expect(askFirstSwitch({ maker: true, convertible: false, knocks: true })).toMatchObject({ on: true, status: 'ready' })
    expect(askFirstSwitch({ maker: true, convertible: false, knocks: true, state: { on: false } })).toMatchObject({ on: false, status: 'ready' })
  })

  it('is pending while a change is under way, then failed with what to do next', () => {
    expect(askFirstSwitch({ ...maker, change: { to: true } })).toMatchObject({ on: false, status: 'pending', to: true })
    const failed = askFirstSwitch({ ...maker, change: { to: true, failed: 'Check your connection, then try again.' } })
    expect(failed).toMatchObject({ on: false, status: 'failed', note: 'Check your connection, then try again.' })
  })

  it('is read-only for everybody else, saying who can change it, and shows what the room does', () => {
    expect(askFirstSwitch({ maker: false, convertible: false, knocks: false })).toEqual({
      setting: 'askFirst', label: ASK_FIRST_LABEL, on: false, status: 'locked', note: ONLY_MAKER_CAN,
    })
    expect(ONLY_MAKER_CAN).toBe('Only the person who made this room can change this.')
    expect(askFirstSwitch({ maker: false, convertible: false, knocks: true })).toMatchObject({ on: true, status: 'locked' })
    expect(askFirstSwitch({ maker: false, convertible: false, knocks: true, state: { on: false } })).toMatchObject({ on: false, status: 'locked' })
    // A member's own change in flight means nothing: they cannot make one.
    expect(askFirstSwitch({ maker: false, convertible: false, knocks: false, change: { to: true } })).toMatchObject({ status: 'locked' })
  })

  it('is not offered to a maker whose room cannot change here, who keeps the way that can', () => {
    expect(askFirstSwitch({ maker: true, convertible: false, knocks: false })).toBeUndefined()
  })
})
