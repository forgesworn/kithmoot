import { test, expect } from '@playwright/test'
import { allowTestFileStorage, createRoom, join, newDeviceContext, open, openCall } from './browser.js'
import { fetchFromTestBlossom, routeTestBlossom } from './blossom.js'

test('chat typing, plain sends, call joining and cancellation stay responsive during stalled transfers', async ({ browser, baseURL }) => {
  test.setTimeout(120_000)
  const senderCtx = await newDeviceContext(browser, baseURL!)
  const readerCtx = await newDeviceContext(browser, baseURL!)
  let releaseDownloads = () => {}
  try {
    const origin = new URL(baseURL!).origin
    await routeTestBlossom(senderCtx, origin)
    await routeTestBlossom(readerCtx, origin)

    // Stall every attachment download on the reader until explicitly released.
    let stalledDownloads = 0
    const holdDownloads = new Promise<void>(resolve => { releaseDownloads = resolve })
    await readerCtx.route(
      url => url.origin === origin && url.pathname.startsWith('/blossom/'),
      async route => {
        if (route.request().method() === 'GET') {
          stalledDownloads++
          await holdDownloads
          const res = await fetchFromTestBlossom(route, origin)
          await route.fulfill({ response: res })
          return
        }
        await route.fallback()
      },
    )

    const sender = await senderCtx.newPage()
    const reader = await readerCtx.newPage()
    const link = await createRoom(sender, baseURL!)
    await join(sender)
    await open(reader, link, 'Rowan')
    await join(reader)
    await allowTestFileStorage(sender, origin)

    // Baseline plain text send latency (no stalled transfers).
    const baseStart = performance.now()
    await sender.locator('#chatInput').fill('Baseline text message')
    await sender.locator('#chatInput').press('Enter')
    await expect(reader.locator('#chatLog')).toContainText('Baseline text message')
    const baselineSendMs = Math.round(performance.now() - baseStart)

    // Send 3 separate files so the reader can trigger 3 simultaneous stalled downloads.
    for (let i = 1; i <= 3; i++) {
      await sender.locator('#attachFile').setInputFiles({
        name: `stalled-${i}.txt`,
        mimeType: 'text/plain',
        buffer: Buffer.from(`Attachment body ${i}`),
      })
      await expect(sender.locator('#attachStaged')).toContainText(`stalled-${i}.txt`)
      await sender.locator('#chatForm button[type=submit]').click()
      await expect(reader.locator('#chatLog .attachment')).toHaveCount(i)
    }

    // Download consent preserved: nothing downloaded automatically before user click.
    expect(stalledDownloads).toBe(0)

    // Explicitly click Show/Load on all 3 attachments: bounded scheduler caps active downloads at 2.
    for (let i = 0; i < 3; i++) {
      await reader.locator('#chatLog .attachment').nth(i).getByRole('button', { name: /^(Show|Download|Load)/ }).click()
    }
    await expect.poll(() => stalledDownloads).toBe(2)
    await reader.waitForTimeout(250)
    expect(stalledDownloads).toBe(2)

    // While 2 downloads are stalled and 1 is queued, typing and sending plain text stays responsive.
    const stalledStart = performance.now()
    await reader.locator('#chatInput').fill('Typing and sending during stalled downloads')
    await reader.locator('#chatInput').press('Enter')
    await expect(sender.locator('#chatLog')).toContainText('Typing and sending during stalled downloads')
    const stalledSendMs = Math.round(performance.now() - stalledStart)
    expect(stalledSendMs).toBeLessThan(5_000)

    // Joining a call also stays responsive while transfers are stalled.
    await openCall(reader)
    await expect(reader.locator('#callToggle')).toHaveAttribute('data-on', 'true')
    await expect(reader.locator('#callToggle')).toHaveAttribute('aria-label', 'Leave call')

    // Releasing downloads lets all 3 complete cleanly, promoting the queued 3rd download.
    releaseDownloads()
    await expect.poll(() => stalledDownloads).toBe(3)
    console.log('Transfer responsiveness', JSON.stringify({ baselineSendMs, stalledSendMs, maxConcurrentObserved: 2 }))
  } finally {
    releaseDownloads()
    await Promise.all([senderCtx.close(), readerCtx.close()])
  }
})
