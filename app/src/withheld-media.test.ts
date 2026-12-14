import { describe, expect, test } from 'vitest'
import { withheldMark, withheldNote, type Withheld } from './withheld-media.js'

const bob = (sending: Partial<Withheld> = {}): Withheld => ({ name: 'Bob', reason: 'speaker', share: false, video: false, audio: false, ...sending })

describe('withheldMark', () => {
  test('says which rule keeps them off', () => {
    expect(withheldMark('speaker')).toBe('Not a speaker')
    expect(withheldMark('stage')).toBe('Not on the stage')
  })
})

describe('withheldNote', () => {
  test('nobody withheld, nothing said', () => {
    expect(withheldNote([])).toBe('')
  })

  test('names what is not shown or played, and why', () => {
    expect(withheldNote([bob({ video: true, audio: true })])).toBe("Bob is sending video and sound, but isn't a speaker in this meeting, so this app isn't showing or playing it.")
    expect(withheldNote([bob({ share: true })])).toBe("Bob is sharing a screen, but isn't a speaker in this meeting, so this app isn't showing it.")
    expect(withheldNote([bob({ share: true, audio: true })])).toBe("Bob is sharing a screen and sending sound, but isn't a speaker in this meeting, so this app isn't showing or playing it.")
    expect(withheldNote([bob({ share: true, video: true, audio: true })])).toBe("Bob is sharing a screen and sending video and sound, but isn't a speaker in this meeting, so this app isn't showing or playing it.")
    expect(withheldNote([bob({ audio: true })])).toBe("Bob is sending sound, but isn't a speaker in this meeting, so this app isn't playing it.")
    expect(withheldNote([bob({ video: true })])).toBe("Bob is sending video, but isn't a speaker in this meeting, so this app isn't showing it.")
  })

  test('an invited stage says stage, not speaker', () => {
    expect(withheldNote([bob({ reason: 'stage', share: true })])).toBe("Bob is sharing a screen, but isn't on the stage, so this app isn't showing it.")
  })

  test('several people are one sentence, and a long list is cut short', () => {
    expect(withheldNote([bob({ audio: true }), { ...bob({ video: true }), name: 'Cy' }]))
      .toBe("Bob and Cy are sending sound or video, but aren't speakers in this meeting, so this app isn't showing or playing it.")
    const many = ['Bob', 'Cy', 'Dee', 'Eve', 'Fay'].map(name => ({ ...bob({ audio: true }), name }))
    expect(withheldNote(many)).toBe("Bob, Cy, Dee and 2 others are sending sound or video, but aren't speakers in this meeting, so this app isn't showing or playing it.")
    expect(withheldNote(many.map(w => ({ ...w, reason: 'stage' as const })))).toContain("aren't on the stage")
  })

  test('someone withheld who sends nothing is not news', () => {
    expect(withheldNote([bob()])).toBe('')
  })
})
