import { expect, it } from 'vitest'
import { FAMILIAR_ART, familiarArtwork, familiarLabel, familiarTextParts, withSkinTone } from './familiar-emoji.js'
import { isReactionEmoji } from './emoji-catalog.js'
import { LIBRARY_EMOJI } from './emoji-library-data.js'

it('uses recognised meanings with complete local artwork and human tones', () => {
  for (const item of FAMILIAR_ART) {
    expect(isReactionEmoji(item.emoji), item.emoji).toBe(true)
    expect(familiarArtwork(item.emoji), item.emoji).toMatch(/^[a-z0-9-]+\.png$/)
    for (let tone = 0; tone < 6; tone++) {
      const emoji = withSkinTone(item.emoji, tone)
      expect(isReactionEmoji(emoji), emoji).toBe(true)
      expect(familiarArtwork(emoji), emoji).toBeDefined()
      const face = LIBRARY_EMOJI.find(variant => variant.tone === tone && variant.baseUnicode === item.emoji)
      if (!item.toneable) expect(emoji).toBe(face?.emoji ?? item.emoji)
    }
  }
  expect(withSkinTone('👍', 3)).toBe('👍🏽')
  expect(withSkinTone('👎', 5)).toBe('👎🏿')
  expect(withSkinTone('✌️', 1)).toBe('✌🏻')
  expect(withSkinTone('😄', 3)).toBe(':fs_face_happy_medium:')
  expect(withSkinTone('🥶', 3)).toBe('🥶')
  expect(familiarLabel(':fs_face_happy_medium:')).toBe('Happy (medium skin tone)')
})

it('accepts the Pride artwork and keeps familiar and custom chat text intact', () => {
  const pride = LIBRARY_EMOJI.filter(item => item.category === 'Pride')
  for (const { emoji, file } of pride) {
    expect(isReactionEmoji(emoji), emoji).toBe(true)
    expect(familiarTextParts(`Pride ${emoji}`)).toEqual([{ text: 'Pride ' }, { text: emoji, artwork: file }])
  }
})

it('renders exact received graphemes without splitting unfamiliar emoji or changing copied text', () => {
  const text = 'Nice 👍🏽 ❤️ 👎🏿. Keep 👩🏽‍💻 👨‍👩‍👧‍👦 1️⃣ 🏴‍☠️ 🫏‍🦄 intact.'
  const parts = familiarTextParts(text)
  expect(parts.map(part => part.text).join('')).toBe(text)
  expect(parts.filter(part => part.artwork).map(part => part.text)).toEqual(['👍🏽', '❤️', '👎🏿'])
  expect(familiarArtwork('👍🏽‍🦄')).toBeUndefined()
  expect(familiarArtwork('❤')).toBe(familiarArtwork('❤️'))
  expect(() => withSkinTone('👍', 6)).toThrow()
})

it('allows only bundled brand shortcodes and preserves their copied text', () => {
  const brands = FAMILIAR_ART.filter(item => String(item.category) === 'forgesworn')
  expect(brands).toHaveLength(9)
  const text = brands.map(item => item.emoji).join(' ') + ' ₿ :fs_bad: :fs_forgesworn_extra: hello'
  const parts = familiarTextParts(text)
  expect(parts.map(part => part.text).join('')).toBe(text)
  expect(parts.filter(part => part.artwork).map(part => part.text)).toEqual([...brands.map(item => item.emoji), '₿'])
  for (const value of [':fs_bad:', ':fs_forgesworn_extra:', 'hello', 'B', '£']) expect(isReactionEmoji(value)).toBe(false)
})
