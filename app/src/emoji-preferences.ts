import { isCultEmoji } from '../../src/custom-emoji.js'
import { isReactionEmoji } from '../../src/reaction-emoji.js'
import { REACTION_EMOJIS } from '../../src/reactions.js'
import { withSkinTone } from '../../src/familiar-emoji.js'

const toneKey = 'kithmoot:emoji:skinTone'

export function preferredSkinTone(): number {
  try { const value = Number(localStorage.getItem(toneKey)); return Number.isInteger(value) && value >= 0 && value <= 5 ? value : 0 } catch { return 0 }
}

export function preferredReaction(emoji: string): string { return withSkinTone(emoji, preferredSkinTone()) }

export function setPreferredSkinTone(tone: number): void {
  if (!Number.isInteger(tone) || tone < 0 || tone > 5) throw new RangeError('Unknown skin tone')
  try { localStorage.setItem(toneKey, String(tone)) } catch { /* The current picker also works without storage. */ }
}

const favouriteKey = 'kithmoot:emoji:favourites'

export function favouriteEmoji(member: boolean): string[] {
  try {
    const values: unknown = JSON.parse(localStorage.getItem(favouriteKey) ?? '[]')
    if (!Array.isArray(values)) return []
    return [...new Set(values.filter(isReactionEmoji))].slice(0, REACTION_EMOJIS.length)
      .filter(value => member || !isCultEmoji(value))
  } catch { return [] }
}

export function toggleFavourite(emoji: string): boolean {
  const before = favouriteEmoji(true)
  const next = before.includes(emoji) ? before.filter(value => emoji !== value) : [emoji, ...before].slice(0, REACTION_EMOJIS.length)
  try { localStorage.setItem(favouriteKey, JSON.stringify(next)); return true } catch { return false }
}

export function quickReactions(member: boolean): string[] {
  return [...new Set([...favouriteEmoji(member), ...REACTION_EMOJIS.map(preferredReaction)])].slice(0, REACTION_EMOJIS.length)
}
