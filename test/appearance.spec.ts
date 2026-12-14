import { test, expect, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { openSettings } from './browser.js'

/**
 * Appearance and the colour vision palette: chosen in Settings > Display,
 * painted before the first frame, kept on the device, and never a reason for
 * the system's own contrast and forced-colour settings to stop winning.
 * Screenshots go to test-results/a11y/appearance--<theme>-<palette>.png.
 */

const OUT = 'test-results/a11y'
mkdirSync(OUT, { recursive: true })

const THEMES = ['light', 'dark', 'contrast-light', 'contrast-dark'] as const
const RADIO: Record<(typeof THEMES)[number], string> = { light: 'Light', dark: 'Dark', 'contrast-light': 'High contrast light', 'contrast-dark': 'High contrast dark' }

const token = (page: Page, name: string) => page.evaluate(n => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), name)
const stored = (page: Page, key: string) => page.evaluate(k => localStorage.getItem(k), key)
const metas = (page: Page) => page.evaluate(() => [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')].map(m => m.content))

async function display(page: Page): Promise<void> {
  await openSettings(page, 'Display')
}

test.describe('appearance', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'one engine is enough for the colours; the others share the code')

  test('each choice changes the theme and its colours, and is kept', async ({ browser, baseURL }) => {
    const context = await browser.newContext({ viewport: { width: 1100, height: 800 }, colorScheme: 'light' })
    const page = await context.newPage()
    await page.goto(baseURL!)
    await display(page)
    const seen = new Set<string>()
    for (const theme of THEMES) {
      await page.getByRole('radio', { name: RADIO[theme], exact: true }).check()
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
      expect(await stored(page, 'kithmoot.appearance')).toBe(theme)
      seen.add(`${await token(page, '--bg')}|${await token(page, '--text')}|${await token(page, '--line')}`)
      await page.screenshot({ path: `${OUT}/appearance--${theme}-standard.png` })
    }
    expect(seen.size, 'four themes, four different sets of surface, text and line colours').toBe(4)

    // The palette changes the meanings, not the surfaces.
    await page.getByRole('radio', { name: 'Dark', exact: true }).check()
    const ok = await token(page, '--ok')
    const bg = await token(page, '--bg')
    await page.getByRole('checkbox', { name: 'Colour vision palette' }).check()
    await expect(page.locator('html')).toHaveAttribute('data-palette', 'blue-yellow')
    expect(await token(page, '--ok'), '--ok moves off green').not.toBe(ok)
    expect(await token(page, '--bg')).toBe(bg)
    for (const theme of THEMES) {
      await page.getByRole('radio', { name: RADIO[theme], exact: true }).check()
      await page.screenshot({ path: `${OUT}/appearance--${theme}-blue-yellow.png` })
    }

    // Kept across a reload, with the radios showing it.
    await page.getByRole('radio', { name: 'High contrast dark', exact: true }).check()
    await page.reload()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'contrast-dark')
    await expect(page.locator('html')).toHaveAttribute('data-palette', 'blue-yellow')
    await display(page)
    await expect(page.getByRole('radio', { name: 'High contrast dark', exact: true })).toBeChecked()
    await expect(page.getByRole('checkbox', { name: 'Colour vision palette' })).toBeChecked()

    // theme-color follows the choice, also after the reload.
    const bgNow = await token(page, '--bg')
    expect((await metas(page)).every(c => c.toLowerCase() === bgNow.toLowerCase()), `theme-color metas ${await metas(page)} follow --bg ${bgNow}`).toBe(true)

    // System and an unticked palette remove their keys; they never write "standard" or "system".
    await page.getByRole('radio', { name: 'System', exact: true }).check()
    await page.getByRole('checkbox', { name: 'Colour vision palette' }).uncheck()
    expect(await stored(page, 'kithmoot.appearance')).toBeNull()
    expect(await stored(page, 'kithmoot.palette')).toBeNull()
    await expect(page.locator('html')).not.toHaveAttribute('data-theme', /.*/)
    await expect(page.locator('html')).not.toHaveAttribute('data-palette', /.*/)
    await context.close()
  })

  test('there is no paint in the wrong theme, and the system wins where it must', async ({ browser, baseURL }) => {
    // A saved dark choice on a light system: the first frame is already dark.
    const context = await browser.newContext({ colorScheme: 'light' })
    await context.addInitScript(() => localStorage.setItem('kithmoot.appearance', 'dark'))
    const page = await context.newPage()
    // The attribute is there when the body first exists, before anything is painted.
    await page.addInitScript(() => {
      const seen = window as unknown as { __firstTheme?: string }
      new MutationObserver((_, o) => {
        if (document.body) { seen.__firstTheme = document.documentElement.dataset.theme ?? 'none'; o.disconnect() }
      }).observe(document, { childList: true, subtree: true })
    })
    await page.goto(baseURL!)
    expect(await page.evaluate(() => (window as unknown as { __firstTheme?: string }).__firstTheme)).toBe('dark')
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--bg').trim())).toBe('#0f1215')
    expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark')

    // Forced colours beat a chosen theme: the app's own colours step aside.
    await page.emulateMedia({ forcedColors: 'active' })
    const forced = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--line').trim())
    expect(forced.toLowerCase(), 'a system colour for the lines, not the dark choice').toBe('canvastext')
    await context.close()
  })
})
