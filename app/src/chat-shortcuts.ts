import { emojiSearchWords } from './emoji-search.js'
import { EMOJI_CATALOG } from '../../src/emoji-catalog.js'
import { FAMILIAR_ART, withSkinTone } from '../../src/familiar-emoji.js'
import { ROOM_ART } from '../../src/room-art-data.js'
import { LIBRARY_EMOJI } from '../../src/emoji-library-data.js'
import { ORIGINAL_EMOJIS } from '../../src/original-art.js'
import { CULT_EMOJIS } from '../../src/custom-emoji.js'
import { ORIGINAL_ART } from './original-art-data.js'
import config from './chat-aliases.json'

export interface Shortcut {
  code: string
  label: string
  kind: 'emoji' | 'sticker' | 'gif'
  value: string
  member?: boolean
}
interface Indexed extends Shortcut { keys: string[]; words: string }
export interface Completion { start: number; end: number; options: Shortcut[]; passive: boolean }

const normal = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')
const aliases = new Map(Object.entries(config.aliases))
const matches = new Map<string, string[]>(Object.entries(config.matches))
const stripTone = (s: string) => s.replace(/[\u{1f3fb}-\u{1f3ff}]/gu, '')
let index: Indexed[] | undefined

/** Use the sender's catalogue. Only sent values, never shorthand, reach the wire. */
function buildIndex(): Indexed[] {
  const rows: Indexed[] = []
  const claimed = new Map(aliases)
  const byValue = new Map<string, Indexed>()
  function add(value: string, label: string, extra = '', member = false) {
    const known = byValue.get(value)
    const name = normal(label)
    if (known) {
      known.words += ' ' + normal(extra)
      if (name && !known.keys.includes(name)) known.keys.push(name)
      return
    }
    const custom = value.startsWith(':')
    const preferred = [...aliases].filter(([, v]) => v === value).map(([k]) => k)
    let code = preferred[0] ?? (custom ? value.slice(1, -1) : name)
    // Different Unicode names can reduce to the same ASCII slug (e.g. keycaps).
    if (!code || (claimed.has(code) && claimed.get(code) !== value)) {
      code = 'u_' + Array.from(value, c => c.codePointAt(0)!.toString(16)).join('_')
    }
    claimed.set(code, value)
    const keys = [code, ...preferred, name, ...(custom ? [value.slice(1, -1)] : [])]
    const row: Indexed = { code, label, kind: 'emoji', value, member, keys, words: normal(extra) }
    rows.push(row)
    byValue.set(value, row)
  }
  for (const item of [...FAMILIAR_ART, ...ROOM_ART, ...LIBRARY_EMOJI]) add(item.emoji, item.title, item.slug + ' ' + emojiSearchWords(item.emoji, item.keywords))
  for (const [value, label] of EMOJI_CATALOG) add(value, label)
  for (const [value, words] of ORIGINAL_EMOJIS) add(value, value.slice(4, -1), words)
  for (const [value, label] of CULT_EMOJIS) add(value, label, '', true)
  for (const item of ORIGINAL_ART) {
    for (const kind of ['sticker', 'gif'] as const) {
      if (kind === 'gif' && !item.animated) continue
      const key = normal(item.slug)
      const code = kind + '_' + key
      rows.push({ value: item.slug, kind, code, label: item.title, keys: [code, key, normal(item.title)], words: normal(item.keywords + ' ' + item.caption) })
    }
  }
  return rows
}

export function shortcutCatalogue(): readonly Indexed[] { return index ??= buildIndex() }

function choices(query: string, member: boolean, media: boolean, exact = false): Shortcut[] {
  const ranks: Indexed[][] = [[], [], [], []]
  for (const row of shortcutCatalogue()) {
    if ((row.member && !member) || (row.kind !== 'emoji' && !media)) continue
    if (row.code === query || aliases.get(query) === row.value) ranks[0].push(row)
    else if (row.keys.includes(query)) ranks[1].push(row)
    else if (!exact && row.keys.some(key => key.startsWith(query))) ranks[2].push(row)
    else if (!exact && query.length > 1 && (row.words.includes(query) || row.keys.some(key => key.includes(query)))) ranks[3].push(row)
  }
  return ranks.flat().slice(0, 8)
}

/** Only complete a token at the caret. Avoid URLs, times, existing wire codes and inline/fenced code. */
export function completeChat(text: string, caret: number, member: boolean, media: boolean, closing = false): Completion | undefined {
  const prefix = text.slice(Math.max(0, caret - 162), caret)
  const match = /(?:^|[\s([{"'“‘]):([a-z0-9_+-]{1,156})(:?)$/i.exec(prefix)
  if (match && !!match[2] === closing && (match.index > 0 || caret === prefix.length || match[0][0] !== ':')) {
    if (/^[a-z0-9_+-]/i.test(text.slice(caret, caret + 1))) return
    const start = caret - match[1].length - 1 - (closing ? 1 : 0)
    if (text.slice(0, start).split('`').length % 2 === 0) return
    const raw = match[1].toLowerCase()
    const query = raw === '-1' || raw === '+1' ? raw : raw.replaceAll('-', '_')
    const options = choices(query, member, media, closing)
    if (options.length) return { start, end: caret + (!closing && text[caret] === ':' ? 1 : 0), options, passive: false }
  }
  if (!closing && media && match?.[2]) {
    const closed = completeChat(text, caret, member, media, true)
    if (closed?.options[0]?.kind !== 'emoji') return closed
  }
  if (!closing && media && caret === text.length && text.length <= 16) {
    const slugs = matches.get(stripTone(text))
    if (!slugs) return
    const options = shortcutCatalogue().filter(row => row.kind !== 'emoji' && slugs.includes(row.value))
    if (options.length) return { start: 0, end: caret, options, passive: true }
  }
}

export function shortcutText(choice: Shortcut, tone: number): string {
  return choice.kind === 'emoji' ? withSkinTone(choice.value, tone) : ''
}
