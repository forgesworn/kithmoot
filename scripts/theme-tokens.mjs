#!/usr/bin/env node
// Generates app/src/theme-tokens.css from app/src/theme/tokens.json.
//
//   npm run theme            write the file
//   node scripts/theme-tokens.mjs --check   exit 1 if the file on disk differs
//
// The cascade is built as a list of blocks, each with the context it applies
// in, so the test can replay the CSS rules against every combination and
// prove that the sheet resolves to exactly what `resolve()` says.

import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolve } from '../app/src/theme/resolve.mjs'

const here = dirname(fileURLToPath(import.meta.url))
export const TOKENS_PATH = join(here, '../app/src/theme/tokens.json')
export const CSS_PATH = join(here, '../app/src/theme-tokens.css')

const HEADER = '/* Generated from app/src/theme/tokens.json by npm run theme. Do not edit. */\n'

/** Does a block apply in this context? ctx: { scheme, more, theme?, palette, forced } */
export function matches(block, ctx) {
  if (block.media === 'light' && ctx.scheme !== 'light') return false
  if (block.media === 'more' && !ctx.more) return false
  if (block.media === 'more-light' && !(ctx.more && ctx.scheme === 'light')) return false
  if (block.media === 'forced' && !ctx.forced) return false
  if (block.palette && !ctx.palette) return false
  switch (block.sel) {
    case 'root': return true
    case 'system': return !ctx.theme
    case 'system-or-dark': return !ctx.theme || ctx.theme === 'dark'
    case 'forced': return true
    default: return ctx.theme === block.sel
  }
}

const SELECTORS = {
  root: ':root',
  system: ':root:not([data-theme])',
  'system-or-dark': ':root:is(:not([data-theme]), [data-theme="dark"])',
  forced: ':root:root:root:root',
}
const MEDIA = {
  light: '@media (prefers-color-scheme: light)',
  more: '@media (prefers-contrast: more)',
  'more-light': '@media (prefers-contrast: more) and (prefers-color-scheme: light)',
  forced: '@media (forced-colors: active)',
}

function selectorOf(block) {
  let sel = SELECTORS[block.sel] ?? `:root[data-theme="${block.sel}"]`
  if (block.palette) sel += '[data-palette="blue-yellow"]'
  return sel
}

/** All contexts a visitor can be in. */
export function contexts() {
  const out = []
  for (const scheme of ['dark', 'light'])
    for (const more of [false, true])
      for (const theme of [undefined, 'dark', 'light', 'contrast-dark', 'contrast-light'])
        for (const palette of [false, true]) out.push({ scheme, more, theme, palette, forced: false })
  return out
}

/** What the sheet should resolve to in a context. */
export function expected(tokens, ctx) {
  const theme = ctx.theme ?? ctx.scheme
  const more = ctx.more && (theme === 'dark' || theme === 'light')
  const values = resolve(tokens, { theme, more, palette: ctx.palette ? 'blue-yellow' : 'standard' })
  const colorScheme = ctx.theme ? tokens.themes[theme].colorScheme : ctx.scheme === 'dark' ? 'dark light' : 'light'
  return { ...values, 'color-scheme': colorScheme }
}

/** The ordered block list. `specificity` is a single number: root 1, a
 *  theme or media group 2, a palette group 3, forced colours 4. */
export function blocks(tokens) {
  const r = (theme, more = false, palette = false) =>
    resolve(tokens, { theme, more, palette: palette ? 'blue-yellow' : 'standard' })
  const dark = r('dark')
  const paletteKeys = new Set()
  for (const sets of Object.values(tokens.palettes)) for (const o of Object.values(sets)) for (const k of Object.keys(o)) paletteKeys.add(k)

  /** @type {{ media: string | null, sel: string, palette: boolean, specificity: number, canonical: any, values: Record<string,string> }[]} */
  const list = []
  const add = (media, sel, canonical, palette = false) => {
    const own = palette
      ? Object.fromEntries([...paletteKeys].map(k => [k, resolve(tokens, { ...canonical, palette: 'blue-yellow' })[k]]))
      : r(canonical.theme, canonical.more)
    const block = { media, sel, palette, specificity: palette ? (sel === 'root' ? 2 : 3) : sel === 'root' ? 1 : 2, canonical, values: {} }
    list.push(block)
    return { block, own }
  }

  const rootValues = { ...dark }
  const colorSchemeOf = theme => tokens.themes[theme].colorScheme
  const plain = [
    ['light', 'system', { theme: 'light' }],
    [null, 'dark', { theme: 'dark' }],
    [null, 'light', { theme: 'light' }],
    ['more', 'system-or-dark', { theme: 'dark', more: true }],
    ['more', 'light', { theme: 'light', more: true }],
    ['more-light', 'system', { theme: 'light', more: true }],
    [null, 'contrast-dark', { theme: 'contrast-dark' }],
    [null, 'contrast-light', { theme: 'contrast-light' }],
  ]

  // Root: every token, then aliases.
  list.push({ media: null, sel: 'root', palette: false, specificity: 1, canonical: { theme: 'dark' }, values: { 'color-scheme': 'dark light', ...rootValues } })

  const emitted = []
  const coMatch = (a, b) => contexts().some(c => matches(a, c) && matches(b, c))
  for (const [media, sel, canonical] of plain) {
    const { block, own } = add(media, sel, canonical)
    const out = {}
    if (!canonical.more) out['color-scheme'] = colorSchemeOf(canonical.theme)
    // Everything that differs from the root, plus anything an earlier block
    // that can apply at the same time may have set (so this block puts it right).
    const inherited = new Set(emitted.filter(b => coMatch(block, b)).flatMap(b => Object.keys(b.values)))
    for (const [k, v] of Object.entries(own)) if (v !== rootValues[k] || inherited.has(k)) out[k] = v
    block.values = out
    emitted.push(block)
  }
  const palettePlain = [
    [null, 'root', { theme: 'dark' }],
    ...plain,
  ]
  for (const [media, sel, canonical] of palettePlain) {
    const { block, own } = add(media, sel, canonical, true)
    block.values = own
  }
  list.push({ media: 'forced', sel: 'forced', palette: false, specificity: 4, canonical: {}, values: { ...tokens.forcedColors } })
  return list
}

/** Applies the cascade for a context and returns the resulting values. */
export function cascade(tokens, ctx) {
  const out = {}
  const rank = {}
  const all = blocks(tokens)
  all.forEach((block, order) => {
    if (!matches(block, ctx)) return
    for (const [k, v] of Object.entries(block.values)) {
      const score = block.specificity * 1000 + order
      if (rank[k] === undefined || score >= rank[k]) { out[k] = v; rank[k] = score }
    }
  })
  return out
}

function decls(values, indent) {
  return Object.entries(values)
    .map(([k, v]) => `${indent}${k === 'color-scheme' ? k : `--${k}`}: ${v};`)
    .join('\n')
}

const NOTES = {
  root: '/* Standard dark, every token. Aliases keep the names from before the calm shell. */',
}

export function generate(tokens) {
  const all = blocks(tokens)
  const parts = [HEADER]
  const aliasLines = [
    ...Object.entries(tokens.aliases).map(([k, v]) => `  --${k}: var(--${v});`),
    ...Object.entries(tokens.aliasKeywords).map(([k, v]) => `  --${k}: ${v};`),
  ].join('\n')
  for (const block of all) {
    const sel = selectorOf(block)
    const isRoot = block.sel === 'root' && !block.palette
    let body = decls(block.values, block.media ? '    ' : '  ')
    if (isRoot) {
      parts.push(`${NOTES.root}\n${sel} {\n${body}\n${aliasLines}\n}\n`)
      continue
    }
    if (block.palette && block.sel === 'root') parts.push('/* The colour vision palette over each theme. The fuse and speaking token names describe the standard palette. */')
    if (block.media === 'forced') {
      body = decls(block.values, '    ')
      parts.push(`/* Forced colours (Windows contrast themes) always win over a chosen theme or palette. */\n${MEDIA.forced} {\n  ${sel} {\n${body}\n  }\n}\n`)
      continue
    }
    if (block.media) parts.push(`${MEDIA[block.media]} {\n  ${sel} {\n${body}\n  }\n}\n`)
    else parts.push(`${sel} {\n${body}\n}\n`)
  }
  return parts.join('\n')
}

const camel = key => key.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase())
const hex2 = n => n.toString(16).toUpperCase().padStart(2, '0')
const pascal = text => text.split('-').map(w => w[0].toUpperCase() + w.slice(1)).join('')

function kotlinColour(value) {
  let m = /^#([0-9a-f]{6})$/i.exec(value)
  if (m) return `Color(0xFF${m[1].toUpperCase()})`
  m = /^rgb\((\d+) (\d+) (\d+) \/ (\d+)%\)$/.exec(value)
  if (m) return `Color(0x${hex2(Math.floor(Number(m[4]) * 255 / 100 + 0.5))}${hex2(+m[1])}${hex2(+m[2])}${hex2(+m[3])})`
  throw new Error(`unreadable colour ${value}`)
}

/** The Android palette: one object per resolved combination, colours only (the shadow is dropped). */
export function generateKotlin(tokens) {
  const keys = Object.keys(tokens.themes.dark.values).filter(k => k !== 'shadow')
  const combos = []
  for (const palette of ['standard', 'blue-yellow']) {
    for (const theme of ['dark', 'light', 'contrast-dark', 'contrast-light']) combos.push({ theme, more: false, palette })
    for (const theme of ['dark', 'light']) combos.push({ theme, more: true, palette })
  }
  const name = c => pascal(c.theme) + (c.more ? 'MoreContrast' : '') + (c.palette === 'standard' ? '' : 'BlueYellow')
  const key = c => c.theme + (c.more ? '+more' : '') + (c.palette === 'standard' ? '' : '+blue-yellow')
  let out = `package dev.forgesworn.kithmoot.ui.theme

import androidx.compose.ui.graphics.Color

// Resolved from app/src/test/resources/theme/tokens.json (the web app's token
// file, vendored) by the web checkout's generator (npm run theme -- --kotlin).
// ThemeTokensTest fails if a value here drifts from the token file, so a stale
// copy cannot ship. Do not edit by hand.
//
// One object per combination that can be on screen: the four themes, dark and
// light again with the system's "high contrast text" bump (MoreContrast), each
// with and without the blue-yellow colour vision palette. The cascade is the
// web's: theme, then the more-contrast bump, then the palette.

/** Every colour token of one resolved combination, named as the token file names them in camel case. */
internal open class ThemeValues(
${keys.map(k => `    val ${camel(k)}: Color,`).join('\n')}
) {
    /** The colours by token name, for the test that compares them with the token file. */
    fun byToken(): Map<String, Color> = mapOf(
${keys.map(k => `        "${k}" to ${camel(k)},`).join('\n')}
    )
}
`
  for (const c of combos) {
    const v = resolve(tokens, { ...c })
    out += `\ninternal object ${name(c)} : ThemeValues(\n${keys.map(k => `    ${camel(k)} = ${kotlinColour(v[k])},`).join('\n')}\n)\n`
  }
  out += `\n/** Every combination by the key the token file's resolution uses, for the test. */\ninternal val ResolvedThemes: Map<String, ThemeValues> = mapOf(\n${combos.map(c => `    "${key(c)}" to ${name(c)},`).join('\n')}\n)\n`
  return out
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const tokens = JSON.parse(readFileSync(TOKENS_PATH, 'utf8'))
  const kotlinAt = process.argv.indexOf('--kotlin')
  if (kotlinAt !== -1) {
    const target = process.argv[kotlinAt + 1]
    if (!target) { console.error('Usage: theme-tokens.mjs --kotlin <path>'); process.exit(2) }
    writeFileSync(target, generateKotlin(tokens))
    console.log(`wrote ${target}`)
    process.exit(0)
  }
  const css = generate(tokens)
  if (process.argv.includes('--check')) {
    let disk = ''
    try { disk = readFileSync(CSS_PATH, 'utf8') } catch { /* missing counts as stale */ }
    if (disk !== css) {
      console.error('app/src/theme-tokens.css is stale. Run: npm run theme')
      process.exit(1)
    }
    console.log('theme-tokens.css is up to date')
  } else {
    writeFileSync(CSS_PATH, css)
    console.log(`wrote ${CSS_PATH}`)
  }
}
