import { test, expect } from '@playwright/test'
import { newDeviceContext, openSettings } from './browser.js'
import { testRelays } from './relays.js'

/**
 * Settings › Calls › Pointer in shared windows: offered only where the
 * desktop app shares windows through its Wayland helper, and the choice is
 * what arms the next window share.
 */

async function visit(browser: Parameters<typeof newDeviceContext>[0], baseURL: string, wayland: boolean, stored?: string) {
  test.skip(!testRelays()?.length, 'needs the offline test relay')
  const context = await newDeviceContext(browser, baseURL)
  await context.addInitScript(({ wayland, stored }) => {
    if (stored && localStorage.getItem('kithmoot.call.sharePointer') === null) localStorage.setItem('kithmoot.call.sharePointer', stored)
    if (!wayland) return
    const w = window as any
    w.kithmootDesktop = {
      setCallActive: () => {}, setUnread: () => {}, notify: () => {}, onOpenRoom: () => () => {},
      waylandWindow: {
        arm: async () => false,
        disarmIfUnused: () => {}, stop: () => {}, subscribe: () => () => {},
      },
    }
  }, { wayland, stored })
  const page = await context.newPage()
  await page.goto(baseURL)
  await expect(page.locator('#openAppSettings')).toBeVisible({ timeout: 30_000 })
  return { page, close: () => context.close() }
}

test('a browser has no pointer setting', async ({ browser, baseURL }) => {
  const { page, close } = await visit(browser, baseURL!, false)
  try {
    await openSettings(page, 'Calls')
    await expect(page.locator('#sharePointerSettings')).toBeHidden()
  } finally { await close() }
})

test('the Wayland desktop app offers the pointer choice and keeps it', async ({ browser, baseURL }) => {
  const { page, close } = await visit(browser, baseURL!, true, 'larger')
  try {
    await openSettings(page, 'Calls')
    const select = page.getByLabel('Pointer in shared windows')
    await expect(select).toBeVisible()
    await expect(select).toHaveValue('larger')
    await expect(select.locator('option')).toHaveText(['Show it', 'Show it larger (GNOME)', 'Leave it out (GNOME)'])
    await select.selectOption('hidden')
    expect(await page.evaluate(() => localStorage.getItem('kithmoot.call.sharePointer'))).toBe('hidden')
    await page.reload()
    await expect(page.locator('#openAppSettings')).toBeVisible({ timeout: 30_000 })
    await openSettings(page, 'Calls')
    await expect(page.getByLabel('Pointer in shared windows')).toHaveValue('hidden')
  } finally { await close() }
})
