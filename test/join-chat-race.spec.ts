import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { KINDS } from '../src/kinds.js'
import { encodeJoinUrl, generateRoomSecret } from '../src/room.js'

function testRelay(baseURL: string): string {
  const url = new URL('/__test-relay', baseURL)
  url.protocol = 'wss:'
  return url.href
}

async function contextFor(browser: Browser, baseURL: string): Promise<BrowserContext> {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: { width: 390, height: 844 } })
  await context.route('**/turn', r => r.fulfill({ status: 503, body: '' }))
  await context.routeWebSocket(url => url.protocol === 'wss:' && url.href !== testRelay(baseURL), ws => ws.close())
  return context
}

async function join(page: Page, url: string, name: string): Promise<void> {
  await page.goto(url)
  await page.locator('#displayName').fill(name)
  await page.locator('#join').click()
  await expect(page.locator('#roomArea')).toBeVisible()
}

async function send(page: Page, text: string): Promise<void> {
  await page.locator('#chatInput').fill(text)
  await page.locator('#chatInput').press('Enter')
}

test('roster arrival and UI events while join() awaits entry ACK never read session.chat early', async ({ browser, baseURL }) => {
  const relay = testRelay(baseURL!)
  const secret = generateRoomSecret()
  const link = encodeJoinUrl(baseURL!, secret, [relay])
  const adaContext = await contextFor(browser, baseURL!)
  const boContext = await contextFor(browser, baseURL!)

  let adaRosterEvent: Record<string, unknown> | undefined
  await adaContext.routeWebSocket(relay, ws => {
    const upstream = ws.connectToServer()
    ws.onMessage(raw => {
      const frame = JSON.parse(String(raw)) as unknown[]
      if (frame[0] === 'EVENT' && typeof frame[1] === 'object' && frame[1] !== null && (frame[1] as { kind?: number }).kind === KINDS.ROSTER) {
        adaRosterEvent = frame[1] as Record<string, unknown>
      }
      upstream.send(raw)
    })
    upstream.onMessage(raw => ws.send(raw))
  })

  let boRosterSubId: string | undefined
  let heldRosterEventId: string | undefined
  let injectedDuringHold = false
  let delayedOkDelivered = false
  let inFlightHoldTimer: ReturnType<typeof setTimeout> | undefined

  await boContext.routeWebSocket(relay, ws => {
    const upstream = ws.connectToServer()
    ws.onMessage(raw => {
      const frame = JSON.parse(String(raw)) as unknown[]
      if (frame[0] === 'REQ' && typeof frame[1] === 'string') {
        const filters = frame.slice(2) as Array<{ kinds?: number[] }>
        if (filters.some(filter => Array.isArray(filter?.kinds) && filter.kinds.includes(KINDS.ROSTER))) {
          boRosterSubId = frame[1]
        }
      }
      if (
        frame[0] === 'EVENT' &&
        typeof frame[1] === 'object' &&
        frame[1] !== null &&
        (frame[1] as { kind?: number }).kind === KINDS.ROSTER &&
        !injectedDuringHold &&
        boRosterSubId &&
        adaRosterEvent
      ) {
        heldRosterEventId = (frame[1] as { id: string }).id
        injectedDuringHold = true
        upstream.send(raw)
        ws.send(JSON.stringify(['EVENT', boRosterSubId, adaRosterEvent]))
        return
      }
      upstream.send(raw)
    })
    upstream.onMessage(raw => {
      const frame = JSON.parse(String(raw)) as unknown[]
      if (frame[0] === 'OK' && heldRosterEventId && frame[1] === heldRosterEventId && !delayedOkDelivered) {
        inFlightHoldTimer = setTimeout(() => {
          delayedOkDelivered = true
          try { ws.send(raw) } catch { /* Context already closing. */ }
        }, 350)
        return
      }
      ws.send(raw)
    })
    ws.onClose(() => {
      if (inFlightHoldTimer) clearTimeout(inFlightHoldTimer)
    })
  })

  try {
    const ada = await adaContext.newPage()
    await join(ada, link, 'Ada')
    await send(ada, 'Already in the room')
    await expect(ada.locator('#chatLog')).toContainText('Already in the room')
    await expect.poll(() => adaRosterEvent !== undefined).toBe(true)

    const bo = await boContext.newPage()
    const pageErrors: string[] = []
    bo.on('pageerror', error => pageErrors.push(error.message))

    await bo.goto(link)
    await bo.locator('#displayName').fill('Bo')
    await bo.locator('#join').click()

    await expect.poll(() => injectedDuringHold).toBe(true)
    await bo.waitForTimeout(80)
    await bo.evaluate(() => {
      window.dispatchEvent(new Event('focus'))
      document.dispatchEvent(new Event('visibilitychange'))
      document.getElementById('chatLog')?.dispatchEvent(new Event('scroll'))
    })

    await expect(bo.locator('#roomArea')).toBeVisible()
    expect(injectedDuringHold).toBe(true)
    await expect.poll(() => delayedOkDelivered).toBe(true)
    expect(pageErrors).toEqual([])
    await expect(bo.locator('#chatLog')).toContainText('Already in the room', { timeout: 15_000 })

    await send(bo, 'Joined cleanly')
    await expect(ada.locator('#chatLog')).toContainText('Joined cleanly', { timeout: 15_000 })
  } finally {
    if (inFlightHoldTimer) clearTimeout(inFlightHoldTimer)
    await adaContext.close()
    await boContext.close()
  }
})
