import { afterEach, it, expect, vi } from 'vitest'
import { favouriteEmoji, toggleFavourite, quickReactions } from './emoji-preferences.js'

afterEach(() => vi.unstubAllGlobals())

it('keeps ten local favourites, hides locked packs and deduplicates quick reactions', () => {
  const data = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: (key: string) => data.get(key), setItem: (key: string, value: string) => data.set(key, value) })
  for (const emoji of ['🫂', '👍', ':600_laser:']) toggleFavourite(emoji)
  expect(favouriteEmoji(false)).toEqual(['👍', '🫂'])
  expect(quickReactions(true).slice(0, 3)).toEqual([':600_laser:', '👍', '🫂'])
  expect(new Set(quickReactions(true)).size).toBe(10)
  toggleFavourite('👍')
  expect(favouriteEmoji(false)).toEqual(['🫂'])
  data.set('kithmoot:emoji:favourites', '["invalid", "👀", "👀"]')
  expect(favouriteEmoji(false)).toEqual(['👀'])
})
