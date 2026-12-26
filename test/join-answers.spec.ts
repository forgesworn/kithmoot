import { test, expect, type BrowserContext, type Page } from '@playwright/test'
import type { Event } from 'nostr-tools/pure'
import { KINDS } from '../src/kinds.js'
import { encodeRoomLink } from '../src/link.js'
import { decodeRosterEvent } from '../src/roster.js'
import { deriveRoom, generateRoomSecret } from '../src/room.js'
import { join, newDeviceContext, open } from './browser.js'
import { testRelaysFor } from './relays.js'

const localRelay = (baseURL: string): string => {
  const url = new URL('/__test-relay', baseURL)
  url.protocol = 'wss:'
  return url.href
}

test.beforeEach(({ baseURL }) => {
  const relays = testRelaysFor(baseURL!)
  test.skip(relays?.length !== 1 || relays[0] !== localRelay(baseURL!), 'needs one local test relay')
})

/**
 * Pressing Start call or Join call always answers.
 *
 * Joining is announced through the room's relay. A relay that had stopped
 * confirming anything held the join for twenty seconds and more, and the
 * page said nothing: the button still read Join call, while the app already
 * counted this device as on the call, so a second press left it.
 */
async function roomWithHeldRelay(context: BrowserContext, baseURL: string): Promise<{ page: Page; relay: { hold: boolean; held: number }; release: () => void }> {
  const relay = { hold: false, held: 0 }
  const waiting: (() => void)[] = []
  const secret = generateRoomSecret()
  const room = deriveRoom(secret)
  await context.routeWebSocket(localRelay(baseURL), socket => {
    const upstream = socket.connectToServer()
    socket.onMessage(raw => {
      const [verb, event] = JSON.parse(String(raw)) as [string, Event | undefined]
      if (relay.hold && verb === 'EVENT' && event?.kind === KINDS.ROSTER &&
        decodeRosterEvent(event, { ...room, now: Math.floor(Date.now() / 1000) })?.call) {
        relay.held++
        waiting.push(() => upstream.send(raw))
        return
      }
      upstream.send(raw)
    })
  })
  const page = await context.newPage()
  await open(page, encodeRoomLink(baseURL, { secret, relays: [localRelay(baseURL)], iceUrls: [] }), 'Ada')
  await join(page)
  await expect(page.locator('#roomArea')).toBeVisible()
  relay.hold = true
  return { page, relay, release: () => { relay.hold = false; for (const send of waiting.splice(0)) send() } }
}

test('a call whose relay is slow to confirm opens at once, says it is still joining, and finishes', async ({ browser, baseURL }) => {
  const context = await newDeviceContext(browser, baseURL!)
  try {
    const { page, relay, release } = await roomWithHeldRelay(context, baseURL!)
    await page.locator('#callToggle').click()
    // The wait for a call already going is at most two and a half seconds.
    await expect(page.locator('#deviceControls')).toBeVisible({ timeout: 6_000 })
    await expect(page.locator('#callToggle')).toHaveAttribute('aria-label', 'Leave call')
    await expect(page.locator('#status')).toContainText('Still joining the call', { timeout: 6_000 })
    expect(relay.held).toBeGreaterThan(0)
    release()
    await expect(page.locator('#status')).toBeEmpty({ timeout: 10_000 })
    await expect(page.locator('#deviceControls')).toBeVisible()
    await expect(page.locator('#callToggle')).toHaveAttribute('aria-label', 'Leave call')
  } finally { await context.close() }
})

test('pressing the call button twice quickly joins once and stays on', async ({ browser, baseURL }) => {
  const context = await newDeviceContext(browser, baseURL!)
  try {
    const { page, release } = await roomWithHeldRelay(context, baseURL!)
    // Past the wait for a call already going, so the press announces at once.
    await page.waitForTimeout(2_600)
    await page.locator('#callToggle').dblclick()
    await expect(page.locator('#deviceControls')).toBeVisible({ timeout: 6_000 })
    release()
    await page.waitForTimeout(1_500)
    await expect(page.locator('#deviceControls')).toBeVisible()
    await expect(page.locator('#callToggle')).toHaveAttribute('aria-label', 'Leave call')
  } finally { await context.close() }
})

test('a call the person leaves while it is still joining stays left', async ({ browser, baseURL }) => {
  const context = await newDeviceContext(browser, baseURL!)
  try {
    const { page, release } = await roomWithHeldRelay(context, baseURL!)
    await page.locator('#callToggle').click()
    await expect(page.locator('#callToggle')).toHaveAttribute('aria-label', 'Leave call', { timeout: 6_000 })
    await page.locator('#leaveCall').click({ timeout: 5_000 })
    await expect(page.locator('#deviceControls')).toBeHidden({ timeout: 5_000 })
    release()
    await page.waitForTimeout(1_500)
    await expect(page.locator('#callToggle')).toHaveAttribute('aria-label', 'Start call', { timeout: 10_000 })
    await expect(page.locator('#deviceControls')).toBeHidden()
    await expect(page.locator('#status')).toBeEmpty()
  } finally { await context.close() }
})

test('a relay that never confirms the call ends the join with its reason, ready to try again', async ({ browser, baseURL }) => {
  test.setTimeout(90_000)
  const context = await newDeviceContext(browser, baseURL!)
  try {
    const { page, release } = await roomWithHeldRelay(context, baseURL!)
    await page.locator('#callToggle').click()
    await expect(page.locator('#status')).toContainText('Still joining the call', { timeout: 10_000 })
    await expect(page.locator('#status')).toContainText("the room's relay did not answer", { timeout: 45_000 })
    await expect(page.locator('#deviceControls')).toBeHidden()
    await expect(page.locator('#callToggle')).toHaveAttribute('aria-label', 'Start call')
    release()
    await page.locator('#callToggle').click()
    await expect(page.locator('#deviceControls')).toBeVisible({ timeout: 6_000 })
    await expect(page.locator('#callToggle')).toHaveAttribute('aria-label', 'Leave call')
  } finally { await context.close() }
})
