import { expect, test, type Page } from '@playwright/test'
import { build } from 'esbuild'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { mlsDestination, signMlsMove } from '../src/room-mls-move.js'

const room = '01'.repeat(32), target = mlsDestination('02'.repeat(32), '03'.repeat(32))
const secret = generateSecretKey(), authority = getPublicKey(secret), code = signMlsMove(room, target, secret)
const origin = 'https://local-move.kithmoot.test'
let bundle: string
test.beforeAll(async () => {
  bundle = (await build({ entryPoints: ['app/src/room-mls-panel.ts'], bundle: true, format: 'iife', globalName: 'Move', write: false })).outputFiles[0]!.text
})
test.beforeEach(async ({ page }) => {
  await page.route(origin + '/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' }))
  await page.goto(origin)
})
async function show(page: Page, mode = '') {
  await page.addScriptTag({ content: bundle })
  await page.evaluate(({ room, authority, target, mode }) => {
    const store = { get: (k: string) => localStorage.getItem(k), set: (k: string, v: string) => localStorage.setItem(k, v) }
    let reads = 0
    ;(window as any).Move.showChatMove(store, {
      room, name: 'Field club', account: 'a', authority, current: () => true, pending: () => mode === 'draft',
      allowed: () => true, targets: async () => [{ target, name: 'Committee', members: ['a', 'b'],
        leaves: ['a/1', mode === 'device' && ++reads > 1 ? 'b/3' : 'b/2'], session: 'local' }],
      open: (id: string) => { document.title = id; return true }, changed() {},
    })
  }, { room, authority, target, mode })
  await expect(page.locator('#moveApply')).toBeVisible()
}
test('refuses a different room, then saves and reopens the signed destination only', async ({ page }) => {
  await show(page)
  await page.locator('#moveCode').fill(signMlsMove('04'.repeat(32), target, secret))
  await page.locator('#moveApply').click()
  await expect(page.locator('#moveStatus')).toContainText('does not match')
  expect(await page.evaluate(() => localStorage.length)).toBe(0)
  await page.locator('#moveCode').fill(code)
  await page.locator('#moveApply').click()
  await expect(page).toHaveTitle('local')
  await page.reload()
  await show(page)
  await expect(page.locator('#moveCode')).toBeHidden()
  await page.getByRole('button', { name: 'Open MLS chat' }).click()
  await expect(page).toHaveTitle('local')
})
for (const mode of ['device', 'draft']) test('refuses an intervening ' + mode + ' change', async ({ page }) => {
  await show(page, mode)
  await page.locator('#moveCode').fill(code)
  await page.locator('#moveApply').click()
  await expect(page.locator('#moveStatus')).toContainText(mode === 'draft' ? 'draft' : 'Membership changed')
  expect(await page.evaluate(() => localStorage.length)).toBe(0)
})
