import { expect, test } from '@playwright/test'
import { createRoom, join, newDeviceContext, open, openSettings, SYNTHETIC_MIC } from './browser.js'

test('a blocked camera can be fixed and checked again in the phone layout', async ({ browser, baseURL }) => {
  const context = await newDeviceContext(browser, baseURL!, { viewport: { width: 360, height: 640 } })
  await context.addInitScript(SYNTHETIC_MIC)
  await context.addInitScript(() => {
    const media = navigator.mediaDevices
    if (!media) return
    const capture = media.getUserMedia.bind(media)
    let opened = 0
    const tracks: MediaStreamTrack[] = []
    const fixture = { blocked: true, get opened() { return opened }, tracks, copied: '' }
    Object.assign(window, { diagnosticCameraFixture: fixture })
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => { fixture.copied = text } } })
    media.getUserMedia = async constraints => {
      if (constraints?.video && fixture.blocked) throw new DOMException('fixture permission', 'NotAllowedError')
      const stream = await capture(constraints)
      if (constraints?.video) { opened++; tracks.push(...stream.getTracks()) }
      return stream
    }
  })
  try {
    const page = await context.newPage()
    await page.goto(baseURL!)
    await expect(page.locator('html')).toHaveAttribute('data-ordinary-startup', 'ready')
    await openSettings(page, 'About and help')
    const run = page.getByRole('button', { name: 'Run diagnostics' })
    await run.focus()
    await page.keyboard.press('Enter')
    const dialog = page.locator('#diagnostics')
    await expect(dialog.getByRole('heading')).toHaveText('What’s going wrong?')
    await dialog.getByRole('button', { name: 'My mic, camera or sound isn’t working' }).click()
    await dialog.getByRole('button', { name: /^Camera ·/ }).click()
    await expect(dialog.locator('video')).toHaveCount(0)
    expect(await page.evaluate(() => (window as any).diagnosticCameraFixture.opened)).toBe(0)
    await dialog.getByRole('button', { name: 'Start preview' }).click()
    await expect(dialog).toContainText('KithMoot was denied access to the camera.')
    await dialog.getByText('Show details', { exact: true }).click()
    await expect(dialog.getByText('MEDIA_PERMISSION_BLOCKED', { exact: true })).toBeVisible()
    await dialog.getByRole('button', { name: 'Preview support summary' }).click()
    const report = dialog.getByRole('textbox', { name: 'Support summary preview' })
    await expect(report).toHaveValue(/KithMoot support summary\nApp version: .+\nPlatform: Web\nCamera: Needs attention \(MEDIA_PERMISSION_BLOCKED\)/)
    await expect(report).not.toHaveValue(/fixture permission|https?:|127\.0\.0\.1/)
    const preview = await report.inputValue()
    expect(await page.evaluate(() => (window as any).diagnosticCameraFixture.copied)).toBe('')
    await dialog.getByRole('button', { name: 'Copy support summary' }).click()
    await expect(dialog.getByRole('status')).toHaveText('Support summary copied.')
    expect(await page.evaluate(() => (window as any).diagnosticCameraFixture.copied)).toBe(preview)
    await dialog.getByRole('button', { name: 'Back to results' }).click()
    await page.evaluate(() => { (window as any).diagnosticCameraFixture.blocked = false })
    await dialog.getByRole('button', { name: 'Check again' }).click()
    await expect(dialog.locator('video')).toBeVisible()
    await dialog.getByRole('button', { name: 'I can see the picture' }).click()
    await expect(dialog).toContainText('You confirmed the camera picture.')
    await expect(dialog.getByRole('list')).toContainText('Camera · Confirmed')
    await dialog.getByRole('button', { name: 'Check again' }).click()
    await expect(dialog.locator('video')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(run).toBeFocused()
    await expect.poll(() => page.evaluate(() => (window as any).diagnosticCameraFixture.tracks.map((track: MediaStreamTrack) => track.readyState)))
      .toEqual(['ended', 'ended'])
    await run.press('Enter')
    await dialog.getByRole('button', { name: 'My mic, camera or sound isn’t working' }).click()
    await dialog.getByRole('button', { name: 'Start microphone test' }).click()
    await expect(dialog.getByRole('meter', { name: 'Local microphone level' })).toBeVisible()
    await expect(dialog).toContainText('The microphone picked up sound on this device.')
  } finally { await context.close() }
})

test('an incomplete invitation leads to a corrected link and a successful room check', async ({ browser, baseURL }) => {
  const host = await newDeviceContext(browser, baseURL!)
  const guest = await newDeviceContext(browser, baseURL!)
  try {
    const link = await createRoom(await host.newPage(), baseURL!, undefined, 'Diagnostics host')
    const page = await guest.newPage()
    await page.goto(link.replace(/#.+$/, '#incomplete'))
    const run = page.locator('#failureDiagnostics')
    await expect(run).toBeVisible()
    await run.click()
    const dialog = page.locator('#diagnostics')
    await expect(dialog.getByRole('heading')).toHaveText('Invitation')
    await expect(dialog).toContainText('Ask the room owner for the whole link')
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    await open(page, link, 'Diagnostics guest')
    await join(page)
    await openSettings(page, 'About and help')
    await page.getByRole('button', { name: 'Run diagnostics' }).click()
    await dialog.getByRole('button', { name: 'I can’t open a room' }).click()
    await expect(dialog).toContainText('This device opened the room.')
    await expect(dialog).toContainText('Confirmed')
  } finally { await Promise.all([host.close(), guest.close()]) }
})
