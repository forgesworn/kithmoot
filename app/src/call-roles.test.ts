import { describe, expect, test } from 'vitest'
import { micTakesSound, mustGiveUpMic, otherDeviceLine, remotePlaybackMuted } from './call-roles.js'

describe('the microphone and the sound move together', () => {
  test('bringing the microphone here brings the sound', () => {
    expect(micTakesSound(false, 'both')).toBe(true)
  })

  test('unmuting a microphone this device already holds leaves the sound where it is', () => {
    expect(micTakesSound(true, 'both')).toBe(false)
  })

  test('the deliberate "Mic only" leaves the sound behind', () => {
    expect(micTakesSound(false, 'mic-only')).toBe(false)
  })

  test('a device whose microphone moved elsewhere gives up its track', () => {
    expect(mustGiveUpMic('laptop', 'phone', true)).toBe(true)
    expect(mustGiveUpMic('phone', 'phone', true)).toBe(false)
    expect(mustGiveUpMic(undefined, 'phone', true)).toBe(false)
    expect(mustGiveUpMic('laptop', 'phone', false)).toBe(false)
  })
})

describe('the line for a person on two devices', () => {
  const base = { twoDevices: true, me: 'phone' }

  test('one device says nothing and offers nothing', () => {
    expect(otherDeviceLine({ ...base, twoDevices: false, micHolder: 'phone', soundHere: true }))
      .toEqual({ text: '', bothElsewhere: false, useBoth: false, micOnly: false, soundOnly: false })
  })

  test('both elsewhere: one sentence, the primary control, and the split behind it', () => {
    expect(otherDeviceLine({ ...base, micHolder: 'laptop', soundHere: false }))
      .toEqual({ text: 'Mic and sound are on your other device.', bothElsewhere: true, useBoth: true, micOnly: true, soundOnly: true })
  })

  test('both here: nothing to move', () => {
    expect(otherDeviceLine({ ...base, micHolder: 'phone', soundHere: true }))
      .toEqual({ text: 'Sound plays on this device.', bothElsewhere: false, useBoth: false, micOnly: false, soundOnly: false })
  })

  test('a split the person chose: the primary control brings the other half, the split choices are not offered', () => {
    expect(otherDeviceLine({ ...base, micHolder: 'laptop', soundHere: true }))
      .toMatchObject({ text: 'Sound plays on this device.', useBoth: true, micOnly: false, soundOnly: false })
    expect(otherDeviceLine({ ...base, micHolder: 'phone', soundHere: false }))
      .toMatchObject({ text: 'Sound plays on your other device.', useBoth: true, micOnly: false, soundOnly: false })
  })

  test('nobody has the microphone and the sound is elsewhere', () => {
    expect(otherDeviceLine({ ...base, micHolder: undefined, soundHere: false }))
      .toEqual({ text: 'Sound plays on your other device.', bothElsewhere: false, useBoth: true, micOnly: true, soundOnly: true })
  })
})

test('remote voices play only on the device that holds the sound, and never after Leave or from an own device', () => {
  const play = { soundHere: true, leftCall: false, ownDevice: false, gated: false }
  expect(remotePlaybackMuted(play)).toBe(false)
  expect(remotePlaybackMuted({ ...play, soundHere: false })).toBe(true)
  expect(remotePlaybackMuted({ ...play, leftCall: true })).toBe(true)
  expect(remotePlaybackMuted({ ...play, ownDevice: true })).toBe(true)
  expect(remotePlaybackMuted({ ...play, gated: true })).toBe(true)
})
