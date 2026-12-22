import { expect, test } from '@playwright/test'
import { createRoom, join, newDeviceContext, open, openRoomDetails, startRelay } from './browser.js'

const RELAY_PORT = 7791

test('two browser contexts negotiate PQ hybrid ordinary room seals and display Room Info PQ indicator', async ({ browser, baseURL }) => {
  test.skip(!baseURL, 'no baseURL resolved from playwright.config.ts')
  test.setTimeout(180_000)

  const relay = await startRelay(RELAY_PORT)
  const ctxA = await newDeviceContext(browser, baseURL!)
  const ctxB = await newDeviceContext(browser, baseURL!)
  try {
    const pageA = await ctxA.newPage()
    const url = await createRoom(pageA, baseURL!, [relay.url], 'Alice')
    await expect(pageA.locator('#roomArea')).toBeVisible({ timeout: 60_000 })

    const pageB = await ctxB.newPage()
    await open(pageB, url, 'Bob')
    await join(pageB)
    await expect(pageB.locator('#roomArea')).toBeVisible({ timeout: 60_000 })

    await pageA.locator('#chatInput').fill('pq-hello-alice')
    await pageA.locator('#chatInput').press('Enter')
    await expect(pageB.locator('#chatLog')).toContainText('pq-hello-alice', { timeout: 30_000 })

    await pageB.locator('#chatInput').fill('pq-hello-bob')
    await pageB.locator('#chatInput').press('Enter')
    await expect(pageA.locator('#chatLog')).toContainText('pq-hello-bob', { timeout: 30_000 })

    await openRoomDetails(pageA)
    await expect(pageA.locator('#infoSubPrivacy')).toHaveText('Encrypted · public relays')
    await expect(pageA.locator('#infoSubPq')).toBeVisible({ timeout: 15_000 })
    await expect(pageA.locator('#infoSubPq')).toContainText('Post-quantum hybrid (ML-KEM-768 + secp256k1)')

    // Verify own PQ seal seeds were stored for this room on both browsers.
    for (const page of [pageA, pageB]) {
      const hasPqKeys = await page.evaluate(() =>
        Object.keys(localStorage).some((k) => k.includes('kithmoot.own-pq-seal.')),
      )
      expect(hasPqKeys).toBe(true)
    }
  } finally {
    await ctxA.close()
    await ctxB.close()
    await relay.stop()
  }
})
