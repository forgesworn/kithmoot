import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { createRoom, join, joinWithMedia, newDeviceContext, open, openRoomBoard } from './browser.js'

/**
 * The room's board, opened during a call on a wide screen, can be used:
 * nothing from the call is drawn over it or takes its clicks.
 */

test.use({ actionTimeout: 30_000 })

const SHOTS = process.env.BOARD_CALL_SHOTS ?? resolve('test-results/board-during-call')

async function joinCall(browser: Browser, baseURL: string, url: string, name: string, contexts: BrowserContext[]): Promise<Page> {
  const context = await newDeviceContext(browser, baseURL)
  contexts.push(context)
  const page = await context.newPage()
  await page.setViewportSize({ width: 1440, height: 900 })
  await open(page, url, name)
  await join(page)
  await expect(page.locator('#callToggle')).toHaveText('Join call', { timeout: 60_000 })
  await page.locator('#callToggle').click()
  await expect(page.locator('#deviceControls')).toBeVisible()
  await page.locator('#toggleCamera').click()
  await expect(page.locator('#toggleCamera')).toHaveAttribute('data-on', 'true')
  return page
}

/** What is drawn on top at points spread over the board. */
async function boardHits(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const board = document.getElementById('roomBoardPanel')!.getBoundingClientRect()
    const hits: string[] = []
    for (const fx of [0.2, 0.4, 0.5, 0.6, 0.8]) for (const fy of [0.2, 0.5, 0.8]) {
      const x = board.left + board.width * fx, y = board.top + board.height * fy
      const el = document.elementFromPoint(x, y)
      if (!el || el.closest('#roomBoardPanel')) continue
      const owner = el.closest('[id]')
      hits.push(`${Math.round(x)},${Math.round(y)} ${el.tagName.toLowerCase()}${owner ? `#${owner.id}` : ''}`)
    }
    return hits
  })
}

test('the room board opened during a call is not covered by the call', async ({ browser, baseURL }) => {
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
    await joinCall(browser, baseURL!, url, 'Bob', contexts)
    await joinCall(browser, baseURL!, url, 'Cy', contexts)
    await expect.poll(() => ada.locator('#room > .participant:visible').count(), { timeout: 90_000 }).toBe(3)
    await expect(ada.locator('html')).toHaveAttribute('data-call-first', '')

    await openRoomBoard(ada)
    await ada.waitForTimeout(600)
    await ada.screenshot({ path: `${SHOTS}/${test.info().project.name}-board-open.png` })
    const state = await ada.evaluate(() => ({
      callFirst: document.documentElement.hasAttribute('data-call-first'),
      callBar: document.documentElement.hasAttribute('data-call-bar'),
      surface: (() => { const r = document.getElementById('callSurface')!.getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map(Math.round) })(),
      board: (() => { const r = document.getElementById('roomBoardPanel')!.getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map(Math.round) })(),
    }))
    console.log(`[board-during-call] ${test.info().project.name} ${JSON.stringify(state)}`)
    expect(await boardHits(ada), 'call elements drawn over the board').toEqual([])
    // The board takes typing, and the call carries on in a strip under it:
    // every picture and the controls on screen, none of them over the board.
    const frame = ada.frameLocator('#roomBoardPanel iframe')
    await frame.getByPlaceholder('Add a card').first().click()
    await expect(ada.locator('html')).toHaveAttribute('data-call-board', '')
    const board = (await ada.locator('#roomBoardPanel').boundingBox())!
    for (const selector of ['#room > .participant >> nth=0', '#room > .participant >> nth=2', '#leaveCall', '#toggleMic']) {
      const box = (await ada.locator(selector).boundingBox())!
      expect(box.y, `${selector} starts under the board`).toBeGreaterThanOrEqual(board.y + board.height - 1)
      expect(box.y + box.height, `${selector} is on screen`).toBeLessThanOrEqual(900 + 1)
    }
    // The call strip is at most a third of the window, so the board and its
    // conversation keep the rest.
    const strip = (await ada.locator('#callSurface').boundingBox())!
    expect(strip.height, 'the call strip is bounded').toBeLessThanOrEqual(900 / 3)
    await ada.screenshot({ path: `${SHOTS}/${test.info().project.name}-board-strip.png` })
    // Closing the board gives the call its stage back.
    await ada.locator('#roomBoardBack').click()
    await expect(ada.locator('html')).toHaveAttribute('data-call-first', '')
    await expect(ada.locator('html')).not.toHaveAttribute('data-call-board', '')
    await ada.screenshot({ path: `${SHOTS}/${test.info().project.name}-board-closed.png` })
  } finally {
    for (const context of contexts) await context.close().catch(() => {})
  }
})
