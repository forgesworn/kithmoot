import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { createRoom, join, joinWithMedia, newDeviceContext, open } from './browser.js'

/**
 * The callers' traces sit under the pictures while the call has the stage on
 * a wide screen, above the controls, and go back above the call everywhere
 * else.
 */

test.use({ actionTimeout: 30_000 })

const SHOTS = process.env.AUDIO_STRIP_SHOTS ?? resolve('test-results/audio-strip-placement')

async function joinCall(browser: Browser, baseURL: string, url: string, name: string, contexts: BrowserContext[], camera = true): Promise<Page> {
  const context = await newDeviceContext(browser, baseURL)
  contexts.push(context)
  const page = await context.newPage()
  await page.setViewportSize({ width: 1440, height: 900 })
  await open(page, url, name)
  await join(page)
  await expect(page.locator('#callToggle')).toHaveText('Join call', { timeout: 60_000 })
  await page.locator('#callToggle').click()
  await expect(page.locator('#deviceControls')).toBeVisible()
  if (camera) {
    await page.locator('#toggleCamera').click()
    await expect(page.locator('#toggleCamera')).toHaveAttribute('data-on', 'true')
  }
  return page
}

/** Where the traces are, against the pictures and the controls. */
async function placement(page: Page) {
  return page.evaluate(() => {
    const audioBar = document.getElementById('callAudio')!
    const box = (id: string) => {
      const r = document.getElementById(id)!.getBoundingClientRect()
      return { top: Math.round(r.top), bottom: Math.round(r.bottom), height: Math.round(r.height) }
    }
    return {
      parent: audioBar.parentElement?.id,
      next: audioBar.nextElementSibling?.id,
      traces: box('callAudioActivity'),
      room: box('room'),
      bay: box('callBay'),
    }
  })
}

test('the callers\' traces sit under the pictures on a wide call and above the call elsewhere', async ({ browser, baseURL }, info) => {
  test.skip(!baseURL, 'no baseURL resolved')
  test.setTimeout(240_000)
  await mkdir(SHOTS, { recursive: true })
  const contexts: BrowserContext[] = []
  try {
    const context = await newDeviceContext(browser, baseURL!)
    contexts.push(context)
    const ada = await context.newPage()
    await ada.setViewportSize({ width: 1440, height: 900 })
    const url = await createRoom(ada, baseURL!)
    await joinWithMedia(ada, url, 'Ada')
    // The desktop app draws a camera caller's trace inside their picture, so
    // there Bob joins without a camera and his trace stays in the strip.
    await joinCall(browser, baseURL!, url, 'Bob', contexts, info.project.name !== 'chromium-desktop')
    await expect.poll(() => ada.locator('#room > .participant:visible').count(), { timeout: 90_000 }).toBe(2)
    await expect(ada.locator('html')).toHaveAttribute('data-call-first', '')
    const traces = ada.locator('#callAudioActivity')
    await expect(traces).toBeVisible()

    // Wide, the call on the stage: under the pictures, above the controls.
    await expect.poll(async () => (await placement(ada)).parent).toBe('callStage')
    const wide = await placement(ada)
    expect(wide.traces.height).toBeGreaterThan(0)
    expect(wide.traces.top).toBeGreaterThanOrEqual(wide.room.bottom - 1)
    expect(wide.traces.bottom).toBeLessThanOrEqual(wide.bay.top + 1)
    await ada.screenshot({ path: resolve(SHOTS, 'wide.png') })

    // A phone-sized window has no stage: the traces go back above the call.
    await ada.setViewportSize({ width: 390, height: 844 })
    await expect(ada.locator('html')).not.toHaveAttribute('data-call-first', '')
    await expect.poll(async () => (await placement(ada)).parent).toBe('callSurface')
    expect((await placement(ada)).next).toBe('callStage')

    // And under the pictures again when the window is wide once more.
    await ada.setViewportSize({ width: 1440, height: 900 })
    await expect(ada.locator('html')).toHaveAttribute('data-call-first', '')
    await expect.poll(async () => (await placement(ada)).parent).toBe('callStage')
    const again = await placement(ada)
    expect(again.traces.top).toBeGreaterThanOrEqual(again.room.bottom - 1)
    expect(again.traces.bottom).toBeLessThanOrEqual(again.bay.top + 1)
  } finally {
    for (const context of contexts) await context.close().catch(() => {})
  }
})
