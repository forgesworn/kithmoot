import { expect, it } from 'vitest'
import { completeChat, shortcutCatalogue, shortcutText } from './chat-shortcuts.js'
import { EMOJI_CATALOG } from '../../src/emoji-catalog.js'
import { isReactionEmoji } from '../../src/reaction-emoji.js'
import config from './chat-aliases.json'

const lookup = (s: string, member = false, media = true) => completeChat(s, s.length, member, media, s.endsWith(':'))
it('indexes every Unicode entry and keeps the short aliases unique and valid', () => {
  const all = shortcutCatalogue()
  expect(new Set(all.map(r => r.code)).size).toBe(all.length)
  const values = new Set(all.filter(r => r.kind === 'emoji').map(r => r.value))
  expect(EMOJI_CATALOG.every(([e]) => values.has(e) && isReactionEmoji(e))).toBe(true)
  for (const [key,value] of Object.entries(config.aliases)) expect(lookup(':' + key)?.options[0].value, key).toBe(value)
  for (const e of Object.keys(config.matches)) expect(lookup(e)?.passive, e).toBe(true)
})
it('resolves short names at the caret and preserves suffix, membership and tone', () => {
  const c = completeChat('Wait :BrB please', 9, false, true)!
  expect([c.start,c.end,c.options[0].value]).toEqual([5,9,':fs_room_signals_back_soon:'])
  expect(lookup(':head_against_wall')?.options[0].value).toBe('🤦')
  expect(lookup(':brb:')?.options[0].value).toEqual(':fs_room_signals_back_soon:')
  expect(lookup(':600_laser')).toBeUndefined()
  expect(lookup(':600_laser', true)?.options[0].value).toBe(':600_laser:')
  expect(shortcutText(lookup(':thumbsup')!.options[0], 5)).toBe('👍🏿')
  expect(lookup(':cracking_face')?.options[0].value).toBe('\u{1FAEB}')
  expect(lookup(':progress_pride_heart')?.options[0].value).toBe(':fs_pride_progress_heart:')
})
it('does not intercept ordinary text or offer media during edits', () => {
  for (const s of ['12:30','https://a/:brb','x:brb', '::brb','`:brb','```\n:brb','no :such_name_xyz',' :brb.txt',':br:']) expect(lookup(s), s).toBeUndefined()
  expect(completeChat(':brbX',4,false,true)).toBeUndefined()
  expect(lookup(':gif_coffee',false,false)).toBeUndefined()
  expect(lookup(':gif_coffee')?.options[0].kind).toBe('gif')
  expect(lookup(':sticker_coffee')?.options[0].kind).toBe('sticker')
  expect(lookup('☕')?.options.map(o=>o.kind)).toEqual(['sticker','gif'])
})
