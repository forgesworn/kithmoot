import { EMOJI_CATALOG } from '../../src/emoji-catalog.js'
import { FAMILIAR_ART } from '../../src/familiar-emoji.js'

// Illustrated emoji replace the plain Unicode entry in both pickers. Keep the
// original search terms, even when the selected skin tone changes the glyph.
const names = new Map<string, string>(EMOJI_CATALOG)
const terms = new Map<string, string>(FAMILIAR_ART.map(item => {
  const extra = item.emoji === '🤦' ? 'head against wall frustrated' : ''
  return [item.emoji, [item.title, item.keywords, names.get(item.emoji), extra].filter(Boolean).join(' ')]
}))

export function emojiSearchWords(emoji: string, fallback: string): string {
  return terms.get(emoji) ?? fallback
}
