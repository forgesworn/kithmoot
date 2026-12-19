import { test, expect } from '@playwright/test'
import { build } from 'esbuild'

const origin = 'https://private-groups-delivery.kithmoot.test'
let bundle: string
test.beforeAll(async () => {
  bundle = (await build({ entryPoints: ['test/private-groups-delivery.browser-entry.ts'], bundle: true, write: false, format: 'iife', globalName: 'D',
    define: { 'import.meta.env.DEV': 'false' } })).outputFiles![0]!.text
})

// Spec section 12, check 13 (driver half): no box work while hidden, a fetch
// within 5 s of becoming visible. The F-TWO half needs the admin2 build.
test('delivery runs only while visible', async ({ context }) => {
  await context.route(origin + '/**', route => new URL(route.request().url()).pathname === '/fixture.js'
    ? route.fulfill({ contentType: 'text/javascript', body: bundle })
    : route.fulfill({ contentType: 'text/html', body: '<script src="/fixture.js"></script>' }))
  const page = await context.newPage()
  await page.goto(origin)
  await page.evaluate('D.start()')
  await expect.poll(() => page.evaluate('D.boxCalls.length') as Promise<number>).toBeGreaterThan(0)
  await page.evaluate('D.setVisible(false)')
  const paused = await page.evaluate('D.events.filter(e => e.type === "home").at(-1).link') as { state: string; reason?: string }
  expect(paused).toEqual({ state: 'paused', reason: 'hidden' })
  const before = await page.evaluate('D.boxCalls.length') as number
  await page.waitForTimeout(12_000)
  expect(await page.evaluate('D.boxCalls.length')).toBe(before)
  const shownAt = await page.evaluate('(D.setVisible(true), Date.now())') as number
  await expect.poll(() => page.evaluate('D.boxCalls.length') as Promise<number>, { timeout: 5_000 }).toBeGreaterThan(before)
  const first = await page.evaluate(`D.boxCalls[${before}].at`) as number
  expect(first - shownAt).toBeLessThan(5_000)
})

test('composer retains a refusal, holds a lost reply and reconciles only the exact send', async ({ context }) => {
  await context.route(origin + '/**', route => new URL(route.request().url()).pathname === '/fixture.js'
    ? route.fulfill({ contentType: 'text/javascript', body: bundle })
    : route.fulfill({ contentType: 'text/html', body: '<script src="/fixture.js"></script>' }))
  const page = await context.newPage()
  page.setDefaultTimeout(5000)
  await page.goto(origin)
  await page.evaluate('D.compose().then(c => { window.client = c })')
  const field = page.locator('[data-pg-composer] textarea')
  const check = page.locator('[data-pg-check-send]')
  await field.fill('Room draft')
  await field.press('Enter')
  await expect(field).toHaveValue('Room draft')
  await expect(field).toBeEditable()
  await field.press('Enter')
  await expect(check).toBeVisible()
  await expect(field).not.toBeEditable()
  await page.evaluate('client.reopen()')
  await field.press('Enter')
  expect(await page.evaluate('client.sends()')).toBe(2)
  await page.evaluate('client.see(false)')
  await expect(page.locator('#pgLog')).toContainText('Room draft')
  await expect(check).toBeVisible()
  await expect(field).toHaveValue('Room draft')
  await page.evaluate('client.see(true)')
  await expect(check).toHaveCount(0)
  await expect(field).toHaveValue('')
  await expect(field).toBeEditable()
  expect(await page.evaluate('client.sends()')).toBe(2)
})
