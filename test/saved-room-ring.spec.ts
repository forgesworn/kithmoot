import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test'
import WebSocket from 'ws'
import { generateSecretKey } from 'nostr-tools/pure'
import type { Event } from 'nostr-tools/pure'
import { deriveRoom, generateRoomSecret } from '../src/room.js'
import { encodeRoomLink } from '../src/link.js'
import { callBellListenTags, decodeCallBellEvent, type CallBellState } from '../src/call-bell.js'
import { KINDS } from '../src/kinds.js'
import { testRelaysFor } from './relays.js'
import { TEST_RELAY_WS, openRoomMenu } from './browser.js'
import { accountDevice, signInAccount } from './nostr-account.js'

/**
 * Saved rooms ring while the app is open (app/src/saved-room-ring.ts): Ada
 * has room R saved and another room open, and a call that starts in R rings
 * her with the ring sound and the system alert, as the Android listener
 * does. Opening R hands over to the open room's own ring and Answer. Her own
 * other device starting a call does not ring her, a muted room does not
 * ring, and an `end`, or her other device answering, stops the ring.
 *
 * The people are synthetic and the rooms are fresh secret links on the
 * local test relay. What rang is read from a spy on the page: every
 * oscillator the ring sound starts, and every system alert.
 */

const SPY = () => {
  localStorage.setItem('kithmoot.notify', 'true')
  const seen = { oscillators: 0, alerts: [] as string[] }
  ;(window as unknown as { ringSpy: typeof seen }).ringSpy = seen
  const create = AudioContext.prototype.createOscillator
  AudioContext.prototype.createOscillator = function (this: AudioContext) { seen.oscillators++; return create.call(this) }
  class Spy {
    static permission = 'granted'
    static requestPermission = async () => 'granted'
    constructor(title: string, options?: NotificationOptions) { seen.alerts.push(`${title}: ${options?.body}`) }
    close() {}
  }
  Object.defineProperty(window, 'Notification', { value: Spy, configurable: true })
}
type RingSpy = { oscillators: number; alerts: string[] }
const spy = (page: Page) => page.evaluate(() => (window as unknown as { ringSpy: RingSpy }).ringSpy)

function room(baseURL: string) {
  const secret = generateRoomSecret()
  const { roomKey } = deriveRoom(secret)
  return { secret, roomKey, link: encodeRoomLink(baseURL, { secret, relays: testRelaysFor(baseURL) ?? [], iceUrls: [] }) }
}

/** The bells the relay carries for a room from now on, decoded. */
function bells(secret: Uint8Array): { states: () => CallBellState[]; close: () => void; ready: Promise<void> } {
  const { roomId, roomKey } = deriveRoom(secret)
  const now = Math.floor(Date.now() / 1000)
  const socket = new WebSocket(TEST_RELAY_WS)
  const events: Event[] = []
  const ready = new Promise<void>((resolve, reject) => {
    socket.on('open', () => socket.send(JSON.stringify(['REQ', 'ring', { kinds: [KINDS.CALL_BELL], '#d': callBellListenTags(roomKey, now) }])))
    socket.on('message', raw => {
      const frame = JSON.parse(String(raw))
      if (frame[0] === 'EOSE' && frame[1] === 'ring') resolve()
      if (frame[0] === 'EVENT' && frame[1] === 'ring') events.push(frame[2])
    })
    socket.on('error', reject)
  })
  const states = () => events.map(e => decodeCallBellEvent(e, { roomId, key: roomKey, now: Math.floor(Date.now() / 1000) })?.state)
    .filter((s): s is CallBellState => s !== undefined)
  return { states, close: () => socket.close(), ready }
}

async function visitorContext(browser: Browser, baseURL: string): Promise<BrowserContext> {
  const relay = new URL('/__test-relay', baseURL); relay.protocol = 'wss:'
  const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: { width: 1440, height: 900 } })
  await context.routeWebSocket(url => url.protocol === 'wss:' && url.href !== relay.href, ws => ws.close())
  await context.route('**/turn', route => route.fulfill({ status: 503, body: '' }))
  await context.grantPermissions(['camera', 'microphone'], { origin: new URL(baseURL).origin })
  return context
}

async function enter(page: Page, link: string, name?: string): Promise<void> {
  await page.goto('about:blank')
  await page.goto(link)
  await expect(page.locator('#displayName:visible, #join:visible, #chatLog:visible').first()).toBeVisible({ timeout: 60_000 })
  if (await page.locator('#chatLog').isVisible()) return
  if (name && await page.locator('#displayName').isVisible()) await page.locator('#displayName').fill(name)
  await expect(page.locator('#join')).toBeEnabled({ timeout: 60_000 })
  await page.locator('#join').click()
  await expect(page.locator('#chatLog')).toBeVisible({ timeout: 60_000 })
}

/** A visitor who has been in `saved`, and has `open` on screen now. */
async function ada(browser: Browser, baseURL: string, saved: string, open: string, beforeLeaving?: (page: Page) => Promise<void>) {
  const context = await visitorContext(browser, baseURL)
  await context.addInitScript(SPY)
  const page = await context.newPage()
  page.on('dialog', dialog => { void dialog.accept() })
  await enter(page, saved, 'Ada')
  await beforeLeaving?.(page)
  await enter(page, open, 'Ada')
  return { context, page }
}

async function bob(browser: Browser, baseURL: string, link: string) {
  const context = await visitorContext(browser, baseURL)
  const page = await context.newPage()
  page.on('dialog', dialog => { void dialog.accept() })
  await enter(page, link, 'Bob')
  return { context, page }
}

async function startCall(page: Page): Promise<void> {
  await page.locator('#callToggle').click()
  await expect(page.locator('#callToggle')).toHaveAttribute('aria-label', 'Leave call', { timeout: 30_000 })
}

async function leaveCall(page: Page): Promise<void> {
  // On a call the header's button gives way to the call bar's Leave.
  await page.locator('#leaveCall').click()
  await expect(page.locator('#callToggle')).not.toHaveAttribute('aria-label', 'Leave call', { timeout: 30_000 })
}

/** Rings: an alert saying who, and the ring sound going. */
async function expectRinging(page: Page, who: string): Promise<void> {
  await expect.poll(async () => (await spy(page)).alerts, { timeout: 60_000 }).toEqual([expect.stringContaining(`${who} is calling`)])
  const before = (await spy(page)).oscillators
  await expect.poll(async () => (await spy(page)).oscillators, { timeout: 10_000 }).toBeGreaterThan(before)
}

/** Quiet: no new ring sound over a few pulses of it. */
async function expectQuiet(page: Page): Promise<void> {
  await page.waitForTimeout(1_000)
  const before = (await spy(page)).oscillators
  await page.waitForTimeout(7_000)
  expect((await spy(page)).oscillators, 'the ring sound went on').toBe(before)
}

test.describe('saved rooms ring while the app is open', () => {
  test.beforeEach(({ baseURL }) => {
    test.skip(!testRelaysFor(baseURL!)?.length, 'needs the local test relay to watch the bells')
  })

  test('a call in a saved room that is not open rings with sound and alert, and opening the room answers it', async ({ browser, baseURL }) => {
    const r = room(baseURL!), s = room(baseURL!)
    const contexts: BrowserContext[] = []
    try {
      const caller = await bob(browser, baseURL!, r.link); contexts.push(caller.context)
      const her = await ada(browser, baseURL!, r.link, s.link); contexts.push(her.context)
      // Settled in the other room, with nothing ringing.
      await her.page.waitForTimeout(2_000)
      expect((await spy(her.page)).alerts).toEqual([])
      await startCall(caller.page)
      await expectRinging(her.page, 'Bob')
      // Opening R, as the alert does: the open room's own ring and Answer take over.
      await enter(her.page, r.link)
      await expect(her.page.locator('#ringBanner')).toBeVisible({ timeout: 30_000 })
      await expect(her.page.locator('#ringBanner')).toContainText('Bob is calling')
      await her.page.locator('#ringAnswer').click()
      await expect(her.page.locator('#callToggle')).toHaveAttribute('aria-label', 'Leave call', { timeout: 30_000 })
      await expect(her.page.locator('#ringBanner')).toBeHidden()
    } finally { await Promise.allSettled(contexts.map(c => c.close())) }
  })

  test('the call ending stops the ring', async ({ browser, baseURL }) => {
    const r = room(baseURL!), s = room(baseURL!)
    const wire = bells(r.secret)
    const contexts: BrowserContext[] = []
    try {
      await wire.ready
      const caller = await bob(browser, baseURL!, r.link); contexts.push(caller.context)
      const her = await ada(browser, baseURL!, r.link, s.link); contexts.push(her.context)
      await startCall(caller.page)
      await expectRinging(her.page, 'Bob')
      await leaveCall(caller.page)
      await expect.poll(() => wire.states(), { timeout: 30_000 }).toContain('end')
      await expectQuiet(her.page)
    } finally { wire.close(); await Promise.allSettled(contexts.map(c => c.close())) }
  })

  test('a saved room set to Nothing does not ring', async ({ browser, baseURL }) => {
    const r = room(baseURL!), s = room(baseURL!)
    const wire = bells(r.secret)
    const contexts: BrowserContext[] = []
    try {
      await wire.ready
      const caller = await bob(browser, baseURL!, r.link); contexts.push(caller.context)
      const her = await ada(browser, baseURL!, r.link, s.link, async page => {
        await openRoomMenu(page)
        const menu = page.locator('#roomMoreMenu')
        const parent = menu.getByRole('menuitem', { name: 'Notifications', exact: true })
        await expect(async () => {
          const choices = menu.getByRole('menuitemradio').first()
          if (!(await choices.isVisible())) { await parent.focus(); await page.keyboard.press('ArrowRight') }
          await expect(choices).toBeVisible({ timeout: 1_000 })
        }).toPass({ timeout: 15_000 })
        await menu.getByRole('menuitemradio', { name: 'Nothing' }).click()
        await expect(page.locator('#roomMuted')).toBeVisible()
      })
      contexts.push(her.context)
      await startCall(caller.page)
      // The bell went out, so the silence below is the mute's.
      await expect.poll(() => wire.states(), { timeout: 30_000 }).toContain('start')
      await expectQuiet(her.page)
      expect((await spy(her.page)).alerts).toEqual([])
    } finally { wire.close(); await Promise.allSettled(contexts.map(c => c.close())) }
  })

  test('her own other device starting a call does not ring her, and her other device answering stops the ring', async ({ browser, baseURL }) => {
    const r = room(baseURL!), s = room(baseURL!)
    const wire = bells(r.secret)
    const secret = generateSecretKey()
    const contexts: BrowserContext[] = []
    const device = async () => {
      const context = await accountDevice(browser, baseURL!, secret); contexts.push(context)
      await context.grantPermissions(['camera', 'microphone'], { origin: new URL(baseURL!).origin })
      await context.addInitScript(SPY)
      const page = await context.newPage()
      page.on('dialog', dialog => { void dialog.accept() })
      await page.setViewportSize({ width: 1440, height: 900 })
      await signInAccount(page, baseURL!)
      return page
    }
    try {
      await wire.ready
      const laptop = await device()
      await enter(laptop, r.link)
      await enter(laptop, s.link)
      const phone = await device()
      await enter(phone, r.link)

      // Her phone starts a call in R: the bell is on the relay, and the laptop stays quiet.
      await startCall(phone)
      await expect.poll(() => wire.states(), { timeout: 30_000 }).toContain('start')
      await expectQuiet(laptop)
      expect((await spy(laptop)).alerts).toEqual([])
      await leaveCall(phone)
      await expect.poll(() => wire.states(), { timeout: 30_000 }).toContain('end')

      // Somebody else calls: the laptop rings. Her phone answers: the laptop stops.
      const caller = await bob(browser, baseURL!, r.link); contexts.push(caller.context)
      await startCall(caller.page)
      await expectRinging(laptop, 'Bob')
      // The phone was on a call in R a moment ago, so its own banner keeps
      // quiet (QUIET_AFTER_CALL_MS); it picks up from the call button, which
      // sends the same `answer` bell.
      await expect(phone.locator('#callToggle')).toHaveAttribute('aria-label', 'Join call', { timeout: 60_000 })
      await startCall(phone)
      await expect.poll(() => wire.states(), { timeout: 30_000 }).toContain('answer')
      await expectQuiet(laptop)
      expect((await spy(laptop)).alerts).toHaveLength(1)
    } finally { wire.close(); await Promise.allSettled(contexts.map(c => c.close())) }
  })
})
