/**
 * Which look the app wears: System, Light, Dark or one of two high contrast
 * themes, and a colour vision palette that goes over any of them.
 *
 * Nothing is stored until the person chooses. System and the standard palette
 * are the absence of a key, so choosing them removes it rather than writing
 * "system" or "standard". Only the allowlisted values below are ever written,
 * and `ordinary-physical-snapshot.ts` holds on anything else.
 *
 * Loaded as its own module from ordinary-startup-entry.ts, straight after
 * text-size.ts and for the same reason: after the storage absence guard and
 * before main.js, so the shell never paints in the wrong theme. main.ts does
 * not import it; the desktop menu reads `documentElement.dataset` and chooses
 * through the radios, as it does for text size.
 *
 * The colours themselves are in theme/tokens.json, generated into
 * theme-tokens.css. This module only sets `data-theme` and `data-palette`.
 */

export const APPEARANCES = ['light', 'dark', 'contrast-light', 'contrast-dark'] as const
export type Appearance = (typeof APPEARANCES)[number]
export const PALETTES = ['blue-yellow'] as const
export type Palette = (typeof PALETTES)[number]

const APPEARANCE_KEY = 'kithmoot.appearance'
const PALETTE_KEY = 'kithmoot.palette'

/** What the two theme-color metas say when the app follows the system. */
const SYSTEM_THEME_COLOURS: Record<string, string> = { light: '#ffffff', dark: '#0f1215' }

function isAppearance(value: unknown): value is Appearance {
  return typeof value === 'string' && (APPEARANCES as readonly string[]).includes(value)
}
function isPalette(value: unknown): value is Palette {
  return typeof value === 'string' && (PALETTES as readonly string[]).includes(value)
}

function read(key: string): string | null {
  try { return localStorage.getItem(key) } catch { return null }
}
function write(key: string, value: string | undefined): void {
  try {
    if (value === undefined) localStorage.removeItem(key)
    else localStorage.setItem(key, value)
  } catch { /* private mode: the choice lasts this visit */ }
}

function savedAppearance(): Appearance | undefined {
  const value = read(APPEARANCE_KEY)
  return isAppearance(value) ? value : undefined
}
function savedPalette(): Palette | undefined {
  const value = read(PALETTE_KEY)
  return isPalette(value) ? value : undefined
}

function setThemeColour(): void {
  const root = document.documentElement
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
    if (!meta.dataset.systemColour) meta.dataset.systemColour = meta.content
    if (root.dataset.theme) meta.content = getComputedStyle(root).getPropertyValue('--bg').trim() || meta.dataset.systemColour
    else meta.content = meta.dataset.systemColour || SYSTEM_THEME_COLOURS[meta.media.includes('dark') ? 'dark' : 'light']!
  }
}

function tick(appearance: Appearance | undefined, palette: Palette | undefined): void {
  for (const group of document.querySelectorAll('[data-appearance]')) {
    for (const input of group.querySelectorAll<HTMLInputElement>('input[type=radio]')) {
      input.checked = input.value === (appearance ?? 'system')
    }
    for (const input of group.querySelectorAll<HTMLInputElement>('input[type=checkbox]')) {
      input.checked = palette !== undefined && input.value === palette
    }
  }
}

function apply(appearance: Appearance | undefined, palette: Palette | undefined): void {
  const root = document.documentElement
  if (appearance) root.dataset.theme = appearance
  else delete root.dataset.theme
  if (palette) root.dataset.palette = palette
  else delete root.dataset.palette
  setThemeColour()
  tick(appearance, palette)
  document.dispatchEvent(new CustomEvent('kithmoot:appearance'))
}

let appearance = savedAppearance()
let palette = savedPalette()
apply(appearance, palette)

document.addEventListener('change', (event) => {
  const input = event.target
  if (!(input instanceof HTMLInputElement) || !input.closest('[data-appearance]')) return
  if (input.type === 'radio' && input.name === 'appAppearance') {
    if (input.value === 'system') appearance = undefined
    else if (isAppearance(input.value)) appearance = input.value
    else return
    write(APPEARANCE_KEY, appearance)
  } else if (input.type === 'checkbox' && input.name === 'appPalette') {
    if (!isPalette(input.value)) return
    palette = input.checked ? input.value : undefined
    write(PALETTE_KEY, palette)
  } else return
  apply(appearance, palette)
})

// The markup may arrive after this module in a slow parse; tick the saved
// choice again once the document is complete.
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => apply(appearance, palette), { once: true })
