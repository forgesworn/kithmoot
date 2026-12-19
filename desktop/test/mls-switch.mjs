/** Exercise the built renderer with a private profile across three Electron launches. */
import { _electron as electron, expect } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { stopIsolatedApp } from './isolated-app.mjs'

const desktop = process.env.MLS_DESKTOP_ROOT ?? fileURLToPath(new URL('../', import.meta.url))
const profile = await mkdtemp(join(tmpdir(), 'kithmoot-mls-switch-'))
const executablePath = process.env.ELECTRON_EXECUTABLE ?? join(desktop, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')
try {
  for (const [from, to] of [[false, true], [true, false], [false, false]]) {
    let app
    try {
      app = await electron.launch({ executablePath, env: { ...process.env, KITHMOOT_DESKTOP_TEST_PROFILE: profile }, args: [desktop, '--user-data-dir=' + profile], timeout: 30_000 })
      expect(await app.evaluate(({ app }) => app.getPath('userData'))).toBe(profile)
      const page = await app.firstWindow()
      const errors = []
      page.on('pageerror', error => errors.push(error.message))
      await page.locator('#openAppSettings').click({ timeout: 15000 })
      await page.locator('#settingsPane .infoRow').filter({ has: page.locator('.infoRowTitle', { hasText: /^Relays$/ }) }).click({ timeout: 7000 })
      const toggle = page.getByRole('switch', { name: 'Private groups (MLS)' })
      const rooms = page.locator('#pgSettingsRow')
      await expect(page.locator('#mlsRoomDevelopmentOpen, #pgSwitch')).toHaveCount(0)
      await expect(toggle).toBeVisible()
      await expect(toggle).toBeChecked({ checked: from })
      await expect(rooms).toBeVisible({ visible: from })
      if (from !== to) await toggle.click()
      await expect(toggle).toBeChecked({ checked: to })
      await expect(rooms).toBeVisible({ visible: to })
      if (to) {
        await rooms.click()
        await expect(page.locator('[data-settings-page="privateGroups"]')).toBeVisible()
        await expect(page.locator('[data-pg-signin]')).toBeVisible()
      }
      expect(errors).toEqual([])
      console.log('MLS at launch', from, 'before exit', to)
    } finally { await stopIsolatedApp(app, profile) }
  }
} finally {
  await rm(profile, { recursive: true, force: true })
}
