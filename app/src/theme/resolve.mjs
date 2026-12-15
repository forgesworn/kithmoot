// Resolves the token file into one flat set of values per appearance.
// Plain ESM with JSDoc types, so the Node generator and vitest share it.

/**
 * @typedef {Record<string, string>} TokenValues
 * @typedef {{ colorScheme: 'dark' | 'light', values: TokenValues }} Theme
 * @typedef {{
 *   version: number,
 *   themes: Record<string, Theme>,
 *   moreContrast: Record<string, TokenValues>,
 *   palettes: Record<string, Record<string, TokenValues>>,
 *   aliases: Record<string, string>,
 *   aliasKeywords: Record<string, string>,
 *   forcedColors: TokenValues,
 *   checks: any[],
 *   separation: { tokens: string[], palette: string, minDeltaE: number },
 * }} Tokens
 */

export const THEME_IDS = ['dark', 'light', 'contrast-dark', 'contrast-light']
export const PALETTE_IDS = ['standard', 'blue-yellow']

/**
 * The values in force for a theme, with the OS "more contrast" bump (standard
 * themes only) and a colour palette on top, in that order.
 * @param {Tokens} tokens
 * @param {{ theme: string, more?: boolean, palette?: string }} choice
 * @returns {TokenValues}
 */
export function resolve(tokens, { theme, more = false, palette = 'standard' }) {
  const base = tokens.themes[theme]
  if (!base) throw new Error(`unknown theme ${theme}`)
  const out = { ...base.values }
  if (more && tokens.moreContrast[theme]) Object.assign(out, tokens.moreContrast[theme])
  if (palette !== 'standard') {
    const overrides = tokens.palettes[palette]?.[theme]
    if (!overrides) throw new Error(`palette ${palette} has no ${theme} overrides`)
    Object.assign(out, overrides)
  }
  return out
}

/**
 * The twelve sets that can be on screen: four themes by palette, plus dark
 * and light with the OS "more contrast" bump, by palette.
 * @param {Tokens} tokens
 */
export function combinations(tokens) {
  const out = []
  for (const palette of PALETTE_IDS) {
    for (const theme of THEME_IDS) {
      out.push({ theme, more: false, palette, values: resolve(tokens, { theme, palette }) })
    }
    for (const theme of ['dark', 'light']) {
      out.push({ theme, more: true, palette, values: resolve(tokens, { theme, more: true, palette }) })
    }
  }
  return out
}
