import { CULT_EMOJIS, isCultEmoji } from '../../src/custom-emoji.js'
import { ORIGINAL_EMOJIS, isOriginalEmoji } from '../../src/original-art.js'
import { familiarArtwork, familiarDescription, familiarLabel, familiarTextParts } from '../../src/familiar-emoji.js'
import { EMOJI_CATALOG } from '../../src/emoji-catalog.js'
import { setLocalImage } from './local-image.js'

export type EmojiDisplay = 'inline' | 'picker' | 'feedback' | 'sticker' | 'large'
const DISPLAY_SIZE_PX: Record<EmojiDisplay, number> = { inline: 32, picker: 44, feedback: 72, sticker: 112, large: 80 }
const CULT_THUMBNAILS: Record<string, { fallbackUrl: string; srcset: string }> = {
  '600-cult-cutout': {
    fallbackUrl: new URL('./assets/600-original/600-cult-cutout.png', import.meta.url).href,
    srcset: `${new URL('./assets/600-original/600-cult-cutout-64.webp', import.meta.url).href} 64w, ${new URL('./assets/600-original/600-cult-cutout-128.webp', import.meta.url).href} 128w, ${new URL('./assets/600-original/600-cult-cutout-256.webp', import.meta.url).href} 256w, ${new URL('./assets/600-original/600-cult-cutout-384.webp', import.meta.url).href} 384w`,
  },
  '600-facepalm': {
    fallbackUrl: new URL('./assets/600-original/600-facepalm.png', import.meta.url).href,
    srcset: `${new URL('./assets/600-original/600-facepalm-64.webp', import.meta.url).href} 64w, ${new URL('./assets/600-original/600-facepalm-128.webp', import.meta.url).href} 128w, ${new URL('./assets/600-original/600-facepalm-256.webp', import.meta.url).href} 256w, ${new URL('./assets/600-original/600-facepalm-384.webp', import.meta.url).href} 384w`,
  },
  '600-moon': {
    fallbackUrl: new URL('./assets/600-original/600-moon.png', import.meta.url).href,
    srcset: `${new URL('./assets/600-original/600-moon-64.webp', import.meta.url).href} 64w, ${new URL('./assets/600-original/600-moon-128.webp', import.meta.url).href} 128w, ${new URL('./assets/600-original/600-moon-256.webp', import.meta.url).href} 256w, ${new URL('./assets/600-original/600-moon-384.webp', import.meta.url).href} 384w`,
  },
  '600-laser': {
    fallbackUrl: new URL('./assets/600-original/600-laser.png', import.meta.url).href,
    srcset: `${new URL('./assets/600-original/600-laser-64.webp', import.meta.url).href} 64w, ${new URL('./assets/600-original/600-laser-128.webp', import.meta.url).href} 128w, ${new URL('./assets/600-original/600-laser-256.webp', import.meta.url).href} 256w, ${new URL('./assets/600-original/600-laser-384.webp', import.meta.url).href} 384w`,
  },
}
const IMAGE_NAMES: Record<string, string> = { ':600_facepalm:': '600-facepalm', ':600_moon:': '600-moon', ':600_laser:': '600-laser' }
const accents: Record<string, string> = { ':600_moon:': '🚀', ':600_fire:': '🔥', ':600_facepalm:': '🤦', ':600_handshake:': '🤝', ':600_laser:': '⚡' }
const known = [...CULT_EMOJIS, ...ORIGINAL_EMOJIS].map(([code]) => code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
const customEmojiPattern = new RegExp(`(${known.join('|')})`, 'g')
const unicodeEmojiNames = new Map(EMOJI_CATALOG)
const characters = new Map<string, string>(ORIGINAL_EMOJIS)
const memberArtwork = new Map<string, string>(CULT_EMOJIS)
const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' })

export function emojiName(emoji: string): string | undefined {
  return (familiarArtwork(emoji) ? familiarLabel(emoji) : undefined) ?? characters.get(emoji) ?? memberArtwork.get(emoji) ?? unicodeEmojiNames.get(emoji)
}

export function emojiTooltip(emoji: string, name = emojiName(emoji)): string | undefined {
  const meaning = familiarDescription(emoji)
  return meaning ? `${name}\n${meaning}` : name
}

function image600(name: string, display: EmojiDisplay): HTMLImageElement {
  const image = document.createElement('img')
  image.alt = ''
  image.width = 32
  image.height = 32
  image.loading = 'lazy'
  image.decoding = 'async'
  image.referrerPolicy = 'no-referrer'
  setLocalImage(image, { ...CULT_THUMBNAILS[name]!, sizes: `${DISPLAY_SIZE_PX[display]}px` })
  return image
}

export function emojiGlyph(emoji: string, display: EmojiDisplay = 'inline'): HTMLElement {
  const glyph = document.createElement('span')
  const name = emojiName(emoji)
  if (name) {
    glyph.title = emojiTooltip(emoji, name)!
    glyph.setAttribute('role', 'img')
    glyph.setAttribute('aria-label', name)
    const meaning = familiarDescription(emoji)
    if (meaning) glyph.setAttribute('aria-description', meaning)
  }
  const familiar = familiarArtwork(emoji)
  if (familiar) {
    // Keep the Unicode text selectable and copyable beneath our local drawing.
    glyph.className = 'familiarEmoji'; glyph.textContent = emoji
    const image = document.createElement('img')
    image.alt = ''
    image.width = 32
    image.height = 32
    image.loading = 'lazy'
    image.decoding = 'async'
    image.referrerPolicy = 'no-referrer'
    const fallbackUrl = `${import.meta.env.BASE_URL}emoji/${familiar}`
    setLocalImage(image, { fallbackUrl, displayUrl: familiar.endsWith('.png') ? `${import.meta.env.BASE_URL}emoji/${familiar.replace(/\.png$/, '.webp')}` : fallbackUrl })
    glyph.append(image)
    return glyph
  }
  if (isOriginalEmoji(emoji)) {
    glyph.className = 'cultEmoji originalEmoji'
    const slug = emoji.slice(4, -1)
    const image = document.createElement('img')
    image.alt = ''
    image.width = 32
    image.height = 32
    image.loading = 'lazy'
    image.decoding = 'async'
    image.referrerPolicy = 'no-referrer'
    setLocalImage(image, { fallbackUrl: `${import.meta.env.BASE_URL}chat-art/${slug}.png`, displayUrl: `${import.meta.env.BASE_URL}chat-art/${slug}.webp` })
    glyph.append(image)
    return glyph
  }
  if (!isCultEmoji(emoji)) { glyph.className = 'unicodeEmoji'; glyph.textContent = emoji; return glyph }
  glyph.className = 'cultEmoji ' + emoji.slice(1, -1)
  const image = image600(IMAGE_NAMES[emoji] ?? '600-cult-cutout', display)
  glyph.append(image)
  if (accents[emoji] && !IMAGE_NAMES[emoji]) { const accent = document.createElement('span'); accent.textContent = accents[emoji]; glyph.append(accent) }
  return glyph
}

/** A full message can be one emoji or shortcode, with optional outer whitespace. */
export function appendStandaloneEmoji(container: HTMLElement, text: string): boolean {
  const emoji = text.trim()
  const name = emojiName(emoji)
  if (!name) return false
  const sticker = isCultEmoji(emoji) || isOriginalEmoji(emoji)
  const label = document.createElement('span')
  label.className = 'singleEmojiName'
  label.textContent = name
  label.setAttribute('aria-hidden', 'true')
  container.classList.add('singleEmoji', ...(sticker ? ['cultSticker'] : []))
  container.append(emojiGlyph(emoji, sticker ? 'sticker' : 'large'), label)
  return true
}

function unicodeText(text: string, display: EmojiDisplay): (HTMLElement | Text)[] {
  const parts: (HTMLElement | Text)[] = []
  let plain = ''
  for (const { segment } of graphemes.segment(text)) {
    if (!unicodeEmojiNames.has(segment)) { plain += segment; continue }
    if (plain) { parts.push(document.createTextNode(plain)); plain = '' }
    parts.push(emojiGlyph(segment, display))
  }
  if (plain) parts.push(document.createTextNode(plain))
  return parts
}

/** Render known emoji without changing links, code or unsupported graphemes. */
export function paintCustomEmoji(container: HTMLElement, display: EmojiDisplay = 'inline'): void {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
  const nodes: Text[] = []
  while (walker.nextNode()) nodes.push(walker.currentNode as Text)
  for (const node of nodes) {
    if (node.parentElement?.closest('a, code, pre, .familiarEmoji, .cultEmoji, .unicodeEmoji, .singleEmojiName')) continue
    const parts = node.data.split(customEmojiPattern)
    const rendered = parts.flatMap(part => isCultEmoji(part) || isOriginalEmoji(part)
      ? [emojiGlyph(part, display)]
      : familiarTextParts(part).flatMap(item => item.artwork ? [emojiGlyph(item.text, display)] : unicodeText(item.text, display)))
    if (parts.length > 1 || rendered.some(item => item instanceof HTMLElement)) node.replaceWith(...rendered)
  }
}
