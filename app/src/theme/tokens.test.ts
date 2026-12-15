import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
// @ts-expect-error plain ESM module
import { CSS_PATH, cascade, contexts, expected, generate } from '../../../scripts/theme-tokens.mjs'

const tokens = JSON.parse(readFileSync(new URL('./tokens.json', import.meta.url), 'utf8'))
const themeNames = Object.keys(tokens.themes)
const names = (o: Record<string, unknown>) => Object.keys(o).sort()
const COLOUR = /^(#[0-9a-f]{6}|rgb\(\d+ \d+ \d+ \/ \d+%\))$/i
const SHADOW = /^(0 \d+px \d+px rgb\([^)]*\)(, )?)+$|^rgb\([^)]*\)$/

describe('token file', () => {
  it('lists the same token names in every theme', () => {
    const first = names(tokens.themes[themeNames[0]].values)
    for (const theme of themeNames) expect(names(tokens.themes[theme].values), theme).toEqual(first)
  })

  it('only overrides tokens that exist', () => {
    const known = new Set(names(tokens.themes.dark.values))
    const unknown: string[] = []
    for (const [theme, o] of Object.entries<Record<string, string>>(tokens.moreContrast)) for (const k of Object.keys(o)) if (!known.has(k)) unknown.push(`moreContrast.${theme}.${k}`)
    for (const [p, sets] of Object.entries<Record<string, Record<string, string>>>(tokens.palettes)) for (const [theme, o] of Object.entries(sets)) for (const k of Object.keys(o)) if (!known.has(k)) unknown.push(`palettes.${p}.${theme}.${k}`)
    for (const k of Object.keys(tokens.forcedColors)) if (!known.has(k)) unknown.push(`forcedColors.${k}`)
    for (const [alias, target] of Object.entries<string>(tokens.aliases)) {
      if (known.has(alias)) unknown.push(`alias ${alias} shadows a token`)
      if (!known.has(target)) unknown.push(`alias ${alias} -> ${target}`)
    }
    expect(unknown).toEqual([])
  })

  it('holds a colour, or a shadow built from colours, in every value', () => {
    const bad: string[] = []
    const check = (where: string, k: string, v: string) => {
      if (k === 'shadow' || k === 'drop-shadow') { if (!SHADOW.test(v)) bad.push(`${where}.${k}=${v}`); return }
      if (!COLOUR.test(v)) bad.push(`${where}.${k}=${v}`)
    }
    for (const [t, theme] of Object.entries<any>(tokens.themes)) for (const [k, v] of Object.entries<string>(theme.values)) check(t, k, v)
    for (const [t, o] of Object.entries<Record<string, string>>(tokens.moreContrast)) for (const [k, v] of Object.entries(o)) check(`more.${t}`, k, v)
    for (const [p, sets] of Object.entries<any>(tokens.palettes)) for (const [t, o] of Object.entries<Record<string, string>>(sets)) for (const [k, v] of Object.entries(o)) check(`${p}.${t}`, k, v)
    expect(bad).toEqual([])
  })

  it('keeps forced colours to system colour keywords', () => {
    for (const v of Object.values<string>(tokens.forcedColors)) expect(v).toMatch(/^(CanvasText|Highlight|LinkText|Canvas|ButtonText)$/)
  })
})

describe('generated sheet', () => {
  it('is up to date on disk', () => {
    expect(readFileSync(CSS_PATH, 'utf8')).toBe(generate(tokens))
  })

  it('resolves to exactly the resolver output in every context', () => {
    const wrong: string[] = []
    for (const ctx of contexts()) {
      const want = expected(tokens, ctx)
      const got = cascade(tokens, ctx)
      for (const [k, v] of Object.entries<string>(want)) if (got[k] !== v) wrong.push(`${JSON.stringify(ctx)} ${k}: ${got[k]} != ${v}`)
    }
    expect(wrong.slice(0, 10)).toEqual([])
  })

  it('lets forced colours win over a chosen theme and palette', () => {
    for (const ctx of contexts()) {
      const got = cascade(tokens, { ...ctx, forced: true })
      for (const [k, v] of Object.entries<string>(tokens.forcedColors)) expect(got[k], `${JSON.stringify(ctx)} ${k}`).toBe(v)
    }
  })

  it('emits aliases as var() references, once', () => {
    const css = generate(tokens)
    expect(css.match(/--panel: var\(--surface\);/g)).toHaveLength(1)
    expect(css).toContain('--focus-glow: transparent;')
  })
})

describe('Android palette emitter', () => {
  it('writes the twelve combinations and every colour token, shadow dropped', async () => {
    // @ts-expect-error plain ESM module
    const { generateKotlin } = await import('../../../scripts/theme-tokens.mjs')
    const kotlin: string = generateKotlin(tokens)
    expect([...kotlin.matchAll(/^internal object (\w+) : ThemeValues\(/gm)].map(m => m[1])).toEqual([
      'Dark', 'Light', 'ContrastDark', 'ContrastLight', 'DarkMoreContrast', 'LightMoreContrast',
      'DarkBlueYellow', 'LightBlueYellow', 'ContrastDarkBlueYellow', 'ContrastLightBlueYellow',
      'DarkMoreContrastBlueYellow', 'LightMoreContrastBlueYellow',
    ])
    const colourTokens = Object.keys(tokens.themes.dark.values).filter(k => k !== 'shadow').length
    expect(kotlin.match(/^    val \w+: Color,$/gm)).toHaveLength(colourTokens)
    expect(kotlin).not.toContain('shadow =')
  })
})
