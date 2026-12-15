import { describe, expect, test } from 'vitest'
import { stageEndpoint, type InvitedStage } from '../../src/invited-stage.js'
import { mySeat, seatElsewhereLocked, seatElsewhereNews, seatElsewhereNotice, seatPlace, seatRowNote } from './stage-seat.js'

const id = (n: number) => n.toString(16).padStart(64, '0')
const join = (n: number) => n.toString(16).padStart(32, '0')
const host = id(1), bob = id(2), casey = id(3)
const bobPhone = id(20), bobLaptop = id(21)
const stage: InvitedStage = {
  call: 'ab'.repeat(16), epoch: 2, started: 100, waiting: [],
  seats: [
    { participant: host, endpoint: stageEndpoint(id(10), join(1)) },
    { participant: bob, endpoint: stageEndpoint(bobPhone, join(2)) },
    { participant: casey, offered: 101 },
  ],
}

describe('seatPlace', () => {
  test('no seat, or only an offer, is no seat', () => {
    expect(seatPlace(stage, id(9), [[id(90), join(9)]])).toBe('none')
    expect(seatPlace(stage, casey, [[id(30), join(3)]])).toBe('none')
  })

  test('the connection holding the seat is here, whichever device it is listed with', () => {
    expect(seatPlace(stage, bob, [[bobPhone, join(2)]])).toBe('here')
    expect(seatPlace(stage, bob, [[bobLaptop, join(5)], [bobPhone, join(2)]])).toBe('here')
  })

  test('a rejoin on the same device, or another device, is elsewhere', () => {
    expect(seatPlace(stage, bob, [[bobPhone, join(6)]])).toBe('elsewhere')
    expect(seatPlace(stage, bob, [[bobLaptop, join(5)]])).toBe('elsewhere')
  })

  test('says nothing until every listed device shows its call join', () => {
    // A join is missing for a moment after a rejoin or an accept: lag is not
    // evidence that a seat is lost.
    expect(seatPlace(stage, bob, [[bobPhone, undefined]])).toBe('unknown')
    expect(seatPlace(stage, bob, [[bobLaptop, join(5)], [bobPhone, undefined]])).toBe('unknown')
    expect(seatPlace(stage, bob, [])).toBe('unknown')
  })
})

describe('mySeat', () => {
  test('this connection holding the seat is here; no seat is none', () => {
    expect(mySeat(stage, bob, [bobPhone, join(2)], [])).toBe('here')
    expect(mySeat(stage, id(9), [id(90), join(9)], [])).toBe('none')
  })

  test('a seat on their other device in the call is not a lost seat', () => {
    expect(mySeat(stage, bob, [bobLaptop, join(5)], [[bobPhone, join(2)]])).toBe('other-device')
  })

  test('a seat no connection in the call holds is elsewhere', () => {
    expect(mySeat(stage, bob, [bobPhone, join(6)], [])).toBe('elsewhere')
    expect(mySeat(stage, bob, [bobLaptop, join(5)], [[bobPhone, join(6)]])).toBe('elsewhere')
  })

  test('says nothing while this connection or another device lacks a join', () => {
    expect(mySeat(stage, bob, [bobPhone, undefined], [])).toBe('none')
    expect(mySeat(stage, bob, [bobLaptop, join(5)], [[bobPhone, undefined]])).toBe('none')
  })
})

describe('the words', () => {
  test('say how the seat comes back', () => {
    expect(seatElsewhereNotice('elsewhere', 'hand')).toBe('Watching · Your seat is with an earlier connection. Raise your hand to be invited again.')
    expect(seatElsewhereNotice('elsewhere', 'resume')).toBe('Watching · Your seat is with an earlier connection. Resume hosting to take it back.')
    expect(seatElsewhereNotice('elsewhere', 'host-device')).toBe('Watching · Your seat is with an earlier connection. The device that runs the room can take it back with Resume hosting.')
    expect(seatElsewhereNotice('other-device', 'hand')).toBe('Watching · Your seat is with your other device in this call.')
    expect(seatElsewhereLocked('elsewhere', 'hand')).toBe('Your stage seat is with an earlier connection, such as a call you left, so this one cannot use a microphone, camera or screen share. Raise your hand to be invited again.')
    expect(seatElsewhereLocked('other-device', 'resume')).toBe('Your stage seat is with your other device in this call, so this one cannot use a microphone, camera or screen share. Speak from that device.')
  })

  test('tell the host how to seat them again', () => {
    expect(seatElsewhereNews('Bob', true)).toBe('Bob is in the call again, but their seat is still with an earlier connection. Choose Invite again to offer it to them here.')
    expect(seatElsewhereNews('Bob', false)).toBe('Bob is in the call again, but their seat is still with an earlier connection. Move them to the audience, then invite them again.')
  })

  test('keep leaving the call apart from coming back on a new connection', () => {
    expect(seatRowNote(false, 'unknown')).toBe(' (left the call)')
    expect(seatRowNote(true, 'elsewhere')).toBe(' (seat is with an earlier connection)')
    expect(seatRowNote(true, 'unknown')).toBeUndefined()
  })
})
