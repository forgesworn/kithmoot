import { test, expect, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { openSettings } from './browser.js'

// Private groups screens against the fake delivery driver. Run with
//   npx playwright test -c playwright.private-groups.config.ts
// A check that promises real delivery needs the real engine and is marked fixme with the item it waits for.
// Screenshots go to test-results/private-groups/<check>-<device>-<orientation>-<mode>.png.

const SHOTS = 'test-results/private-groups'
const PREF = 'kithmoot.mls.enabled.v1'
const BOUND_TO_ENGINE = (item: string): void => test.fixme(true, `Blocked on ${item}: needs the real delivery driver`)

const shot = async (page: Page, name: string, info: { project: { name: string } }): Promise<void> => {
  mkdirSync(SHOTS, { recursive: true })
  const size = page.viewportSize()
  const orientation = size && size.width > size.height ? 'landscape' : 'portrait'
  await page.screenshot({ path: `${SHOTS}/${name}-${info.project.name}-${orientation}-light.png` })
}

async function start(page: Page, query = '', on = true): Promise<void> {
  await page.addInitScript(([key, enable]) => { if (enable) localStorage.setItem(key as string, '1') }, [PREF, on])
  await page.goto(`?pgSignedIn=1${query ? `&${query}` : ''}`)
  await page.locator('#workspaceContent').waitFor({ state: 'attached' })
}

const groupRows = (page: Page) => page.locator('[data-pg-row]')

test('private groups are absent while the switch is off', async ({ page }, info) => {
  const engines: string[] = []
  page.on('request', request => { if (request.url().includes('vmls-wasm-admin2-candidate/')) engines.push(request.url()) })
  await start(page, '', false)
  await expect(page.locator('#chatFilters')).toBeVisible()
  expect(await page.locator('[data-pg-row], [data-pg-empty], .pgPane, [data-pg-chip], #pgSettingsRow').count()).toBe(0)
  await expect(page.getByRole('button', { name: 'New private group' })).toHaveCount(0)
  expect(await page.locator('[class*="pg"], [id^="pg"]').evaluateAll(nodes => nodes.map(n => n.id || n.className).filter(x => !/pgSwitch/.test(String(x))))).toEqual([])
  expect(engines).toEqual([])
  await shot(page, '01-off', info)
})

test('admin2 product build keeps Nostr as the default account network', async () => {
  BOUND_TO_ENGINE('E0 (the admin2 product build and its account network default)')
})

test('private groups switch is a switch and reveals one settings row', async ({ page }, info) => {
  await start(page, '', false)
  await openSettings(page, 'Relays')
  const toggle = page.getByRole('switch', { name: 'Private groups' })
  await expect(toggle).toBeVisible()
  await expect(toggle).not.toBeChecked()
  await expect(page.locator('#pgSettingsRow')).toHaveCount(0)
  await toggle.check()
  await expect(page.locator('#pgSettingsRow')).toHaveCount(1)
  const box = await page.locator('#pgSwitch').evaluate(input => { const s = getComputedStyle(input); return { w: parseFloat(s.width), h: parseFloat(s.height) } })
  expect(box.w).toBeGreaterThanOrEqual(44)
  expect(box.h).toBeGreaterThanOrEqual(24)
  await shot(page, '03-relays-on', info)
  await toggle.uncheck()
  await expect(page.locator('#pgSettingsRow')).toHaveCount(0)
})

test('setup reaches ready with one consent prompt', async () => {
  BOUND_TO_ENGINE('E1, E2 and E3 (home box setup and the device key)')
})

test('a sent group message reaches delivered to home box automatically', async () => {
  BOUND_TO_ENGINE('E10 (the real delivery driver)')
})

test('deposit without a verified receipt never shows delivered', async () => {
  BOUND_TO_ENGINE('E10 (a unit test on the real driver client; the fake cannot show this)')
})

test('together invitation adds a member who can send', async () => {
  BOUND_TO_ENGINE('E4, E5 and E10 (two contexts, a home box and decoded QR images)')
})

test('copy and paste invitation survives the page being hidden', async () => {
  BOUND_TO_ENGINE('E5 and E10 (the exchange legs against a real engine)')
})

test('invitation payloads stay inside the exchange', async () => {
  BOUND_TO_ENGINE('E5 and E10 (real invitation bytes to observe)')
})

test('exchange sheet clears codes when hidden', async ({ page }) => {
  await start(page, 'pgView=invite')
  const sheet = page.locator('[data-pg-sheet]')
  await page.locator('#pgInviteName').fill('Sam')
  await page.locator('[data-pg-how="together"]').click()
  await page.locator('[data-pg-next]').first().click()
  await expect(sheet).toBeVisible()
  const canvases = () => page.locator('[data-pg-qr] canvas').count()
  await expect.poll(canvases).toBeGreaterThan(0)
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await expect.poll(async () => page.locator('[data-pg-qr] canvas').evaluateAll(list => list.filter(c => (c as HTMLCanvasElement).width > 0 && (c as HTMLCanvasElement).toDataURL().length > 2000).length)).toBe(0)
})

test('group conversation shows no call or media controls', async ({ page }, info) => {
  await start(page, 'pgView=conversation')
  const bar = page.locator('.pgPane')
  await expect(bar).toBeVisible()
  for (const name of ['Start call', 'Share screen', 'Room board', 'Mic setup', 'Search in room', 'Voice note', 'Add a file or poll', 'Create a poll']) {
    await expect(bar.getByRole('button', { name })).toHaveCount(0)
  }
  await expect(bar.locator('#callToggle, #screenShare, #attachToggle, #voiceNoteOpen, #emojiToggle, #privacyDial')).toHaveCount(0)
  await shot(page, '11-conversation', info)
})

test('unreachable home box holds then delivers', async () => {
  BOUND_TO_ENGINE('E10 (a stoppable disposable home box)')
})

test('delivery runs only while visible', async () => {
  BOUND_TO_ENGINE('E10 (request log of a real driver)')
})

test('no empty claim before the first complete fetch', async () => {
  BOUND_TO_ENGINE('E10 (a box that delays the first fetch)')
})

test('removal shows exact copy and engine claim', async () => {
  BOUND_TO_ENGINE('E10 (three accounts and the engine claimCopy)')
})

test('member leaves and last admin is guarded', async () => {
  BOUND_TO_ENGINE('E6 and E10 (leave requests between two accounts)')
})

test('state loss, import and clone each require rejoining', async () => {
  BOUND_TO_ENGINE('the engine DetectedStateLoss path with import and clone fixtures')
})

test('private groups keyboard journey', async ({ page }) => {
  await start(page, 'pgView=chats')
  await page.locator('#newChatMenuButton, #newMenuButton, [aria-label="New"]').first().focus().catch(() => {})
  await page.keyboard.press('Tab')
  const row = groupRows(page).first()
  await row.focus()
  await expect(row).toBeFocused()
  await page.keyboard.press('Enter')
  const composer = page.locator('.pgInput')
  await expect(composer).toBeVisible()
  await composer.focus()
  await page.keyboard.type('Seed order is in.')
  await page.keyboard.press('Enter')
  await expect(page.locator('.pgPane .bubble', { hasText: 'Seed order is in.' })).toBeVisible()
  await page.locator('.pgPane [aria-label*="Group info"], .pgPane .roomBar button').first().focus()
  await page.keyboard.press('Enter')
  const invite = page.locator('[data-pg-invite]')
  await invite.focus()
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(invite).toBeFocused()
})

test('tor-only pauses private groups', async () => {
  BOUND_TO_ENGINE('E10 (box requests to observe while a Tor-only room is open)')
})

test('private groups state gallery', async ({ page }, info) => {
  await start(page)
  const states: string[] = await page.evaluate(() => (window as unknown as { __privateGroupsGallery: { states: string[] } }).__privateGroupsGallery.states)
  expect(states.length).toBeGreaterThan(30)
  for (const state of states) {
    await page.goto(`?pgSignedIn=1&pgState=${encodeURIComponent(state)}`)
    await page.locator('#workspaceContent').waitFor({ state: 'attached' })
    await page.waitForTimeout(400)
    await expect(page.locator('[data-pg-error="generic"]')).toHaveCount(0)
    const name = state.replace(/[^a-z0-9]+/gi, '-')
    await shot(page, `25-${name}`, info)
  }
})

test('room composer refuses private group codes', async ({ page }) => {
  const frames: string[] = []
  page.on('websocket', socket => socket.on('framesent', frame => frames.push(String(frame.payload))))
  await start(page)
  const before = frames.length
  const composer = page.locator('#chatForm textarea, #chatForm input[type=text], #message').first()
  for (const text of ['PG1:join:abc:0:1:AAAA', `VMI2:${'A'.repeat(40)}`, "KithMoot private group invitation. Paste it in KithMoot. Don't post it anywhere public."]) {
    await composer.fill(text)
    await page.locator('#chatForm button[type=submit]').click({ force: true })
    await expect(page.locator('#pasteSizeNote')).toContainText('private group code')
    await expect(composer).toHaveValue(text)
  }
  expect(frames.slice(before).filter(f => f.includes('"EVENT"'))).toEqual([])
})

test('only home box keepers start and invite', async ({ page }) => {
  await start(page, 'pgScenario=non-keeper&pgView=chats')
  await expect(page.getByRole('menuitem', { name: 'New private group' })).toHaveCount(0)
  await page.goto('?pgSignedIn=1&pgScenario=non-keeper&pgView=info')
  await expect(page.locator('[data-pg-invite]')).toHaveCount(0)
})
