import { FAMILIAR_ART, FAMILIAR_DRAWINGS } from './familiar-art-data.js'
import { ROOM_ART } from './room-art-data.js'
import { LIBRARY_EMOJI } from './emoji-library-data.js'
export { FAMILIAR_ART, FORGEMOJI_SOURCE } from './familiar-art-data.js'

export const HUMAN_SKIN_TONES = ['', '🏻', '🏼', '🏽', '🏾', '🏿'] as const
const canonical = (emoji: string): string => emoji.replaceAll('\uFE0F', '')
const drawings = new Map<string, string>([...FAMILIAR_DRAWINGS, ...ROOM_ART, ...LIBRARY_EMOJI].map(item => [canonical(item.emoji), item.file]))
const pickerArt = [...FAMILIAR_ART, ...ROOM_ART, ...LIBRARY_EMOJI]
const definitions = new Map(pickerArt.map(item => [canonical(item.emoji), item] as const))
const toneableHands = new Set(FAMILIAR_ART.filter(item => item.toneable).map(item => canonical(item.emoji)))
const descriptions = new Map([...ROOM_ART, ...LIBRARY_EMOJI].flatMap(item => 'description' in item && item.description ? [[canonical(item.emoji), item.description] as const] : []))
const faceTones = new Map(LIBRARY_EMOJI.flatMap(item => item.baseUnicode ? [[`${canonical(item.baseUnicode)}:${item.tone}`, item.emoji] as const] : []))

/** Prefer standard tone modifiers for hands and explicit artwork shortcodes for faces. */
export function withSkinTone(emoji: string, tone: number): string {
  if (!Number.isInteger(tone) || tone < 0 || tone >= HUMAN_SKIN_TONES.length) throw new RangeError('Unknown skin tone')
  if (!tone) return emoji
  const base = canonical(emoji)
  if (toneableHands.has(base)) return base + HUMAN_SKIN_TONES[tone]
  return faceTones.get(`${base}:${tone}`) ?? emoji
}
export function familiarArtwork(emoji: string): string | undefined { return drawings.get(canonical(emoji)) }
export function isFamiliarEmoji(value: unknown): value is string { return typeof value === 'string' && drawings.has(canonical(value)) }
export const FAMILIAR_SHORTCODES: readonly string[] = pickerArt.map(item => item.emoji).filter(emoji => /^:fs_[a-z0-9_]+:$/.test(emoji))
const familiarShortcodePattern = FAMILIAR_SHORTCODES.length ? new RegExp(`(${FAMILIAR_SHORTCODES.join('|')})`, 'g') : undefined
const familiarShortcodes = new Set(FAMILIAR_SHORTCODES)
export function familiarLabel(emoji: string): string | undefined { return definitions.get(canonical(emoji).replace(/[\u{1F3FB}-\u{1F3FF}]/u, ''))?.title }
export function familiarDescription(emoji: string): string | undefined { return descriptions.get(canonical(emoji)) }

/** Match complete graphemes: unfamiliar ZWJ sequences and other variants remain untouched. */
const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' })
export function familiarTextParts(text: string): { text: string; artwork?: string }[] {
  const parts: { text: string; artwork?: string }[] = []
  const chunks = familiarShortcodePattern ? text.split(familiarShortcodePattern) : [text]
  for (const chunk of chunks) {
    if (familiarShortcodes.has(chunk)) { parts.push({ text: chunk, artwork: familiarArtwork(chunk)! }); continue }
    for (const { segment } of graphemes.segment(chunk)) {
      const artwork = familiarArtwork(segment)
      if (artwork) parts.push({ text: segment, artwork })
      else if (parts.length && !parts[parts.length - 1]!.artwork) parts[parts.length - 1]!.text += segment
      else parts.push({ text: segment })
    }
  }
  return parts
}
