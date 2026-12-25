import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import type { Event } from 'nostr-tools/pure'
import { generateRoomSecret, encodeJoinUrl } from '../src/room.js'
import { openSettings, closeSettings, leaveRoom } from './browser.js'
import { fetchFromTestBlossom } from './blossom.js'
import { RealNode, WILDBLOOMD } from './wildbloomd.js'

/**
 * Settings › Privacy › Where files go › My own server: the address is asked
 * whether it takes this device's files before anything is stored, and a
 * server that refuses the device says how to let it in. The last tests run
 * against a real `wildbloomd`, reached for real: see test/wildbloomd.ts.
 */

const OWN = 'https://files.example.net'
const NODE_HOST = 'home.example.net'
/** A private node that happens to have a ForgeSworn name. */
const NAMED = 'https://shelter.forgesworn.dev'
const CONSENT = 'kithmoot.file-storage.v1'
const FILE_KEY = 'kithmoot.file-key.v1'
const LINE = /^([0-9a-f]{64}):5368709120:(\d{10})$/

test.use({ launchOptions: [async ({ browserName }, use) => {
  await use(browserName === 'chromium' ? { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--disable-audio-output', `--host-resolver-rules=MAP ${NODE_HOST} 127.0.0.1`] } : {})
}, { scope: 'worker' }] })

interface Ask { method: string; pubkey: string }
interface Room { page: Page; context: BrowserContext; link: string }

async function enter(browser: Browser, baseURL: string, name: string, link?: string, viewport = { width: 390, height: 844 }): Promise<Room> {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport })
  const relay = new URL('/__test-relay', baseURL); relay.protocol = 'wss:'
  await context.routeWebSocket(url => url.href !== relay.href, ws => ws.close())
  await context.route('**/turn', route => route.fulfill({ status: 503, body: '' }))
  // What the page copies, whichever browser this is and whatever it asks permission for.
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => { (window as unknown as { copied: string }).copied = text } } })
  })
  const page = await context.newPage()
  const url = link ?? encodeJoinUrl(baseURL, generateRoomSecret(), [relay.href])
  await page.goto(url)
  await page.locator('#displayName').fill(name)
  await page.locator('#join').click()
  await expect(page.locator('#roomArea')).toBeVisible()
  return { page, context, link: url }
}

const signerOf = (authorisation: string | undefined): string => authorisation
  ? (JSON.parse(Buffer.from(authorisation.slice('Nostr '.length), 'base64').toString()) as Event).pubkey : ''

/** The person's own server, answering uploads by who signs them. */
async function ownServer(context: BrowserContext, allowed: Set<string>, answers: { status?: number; down?: boolean; hangsUp?: boolean } = {}, origin = OWN): Promise<Ask[]> {
  const asks: Ask[] = []
  await context.route(url => url.origin === origin, async route => {
    const request = route.request(), path = new URL(request.url()).pathname
    const pubkey = signerOf(request.headers().authorization)
    if (request.method() !== 'OPTIONS') asks.push({ method: request.method(), pubkey })
    if (answers.down) return route.abort()
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization,content-type,x-sha-256,x-content-length,x-content-type', 'access-control-allow-methods': 'GET,HEAD,PUT,DELETE' }
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 200, headers: cors, body: '' })
    if (path === '/upload' && answers.status) return route.fulfill({ status: answers.status, headers: cors, body: '' })
    if (answers.hangsUp && request.method() === 'PUT' && !allowed.has(pubkey)) return route.abort('connectionreset')
    if (path === '/upload' && !allowed.has(pubkey)) return route.fulfill({ status: 401, headers: cors, body: '' })
    if (request.method() === 'HEAD' && path === '/upload') return route.fulfill({ status: 200, headers: cors, body: '' })
    return route.fulfill({ response: await fetchFromTestBlossom(route, origin) })
  })
  return asks
}

async function openWhere(page: Page): Promise<void> {
  await openSettings(page, 'Privacy')
  await page.locator('#privacyDeviceDetails > summary').click()
  await page.locator('#privacyFiles').click()
  await expect(page.locator('#settingsTitle')).toHaveText('Where files go')
}

async function use(page: Page, address: string): Promise<void> {
  await page.getByRole('radio', { name: 'My own server' }).check()
  await page.locator('#attachServer').fill(address)
  await page.getByRole('button', { name: 'Use this server' }).click()
}

async function pick(page: Page, name: string, text: string): Promise<void> {
  const chooser = page.waitForEvent('filechooser')
  await page.locator('#attachToggle').click()
  if (await page.locator('#attachToggle').getAttribute('aria-haspopup') === 'menu') await page.getByRole('menuitem', { name: 'Photo or file…' }).click()
  await (await chooser).setFiles([{ name, mimeType: 'text/plain', buffer: Buffer.from(text) }])
}

const read = (page: Page, key: string) => page.evaluate(k => localStorage.getItem(k), key)
const copied = (page: Page) => page.evaluate(() => (window as unknown as { copied?: string }).copied ?? '')
/** Coming back to KithMoot from Wildbloom Node's window. */
const comeBack = (page: Page) => page.evaluate(() => { window.dispatchEvent(new Event('focus')) })

/** Copy the line and give back the public key it names. */
async function copyLine(page: Page): Promise<string> {
  await page.getByRole('button', { name: 'Copy line for Wildbloom' }).click()
  await expect(page.locator('#fileGrantCopied')).toHaveText('Copied.')
  const line = await copied(page)
  expect(line).toMatch(LINE)
  return LINE.exec(line)![1]!
}

test('a server that refuses this device says how to let it in, and is used once it does', async ({ browser, baseURL }, testInfo) => {
  const { page, context } = await enter(browser, baseURL!, 'Ada')
  const allowed = new Set<string>()
  const asks = await ownServer(context, allowed)
  try {
    await openWhere(page)
    await use(page, OWN)
    await expect(page.locator('#fileOwnCheck')).toHaveText('files.example.net hasn’t let this device in yet.')
    const steps = page.getByRole('group', { name: 'If it’s your Wildbloom Node, let this device in:' })
    await expect(steps).toBeVisible()
    // Nothing is chosen yet, and no key exists until a line is asked for.
    expect(await read(page, CONSENT)).toBeNull()
    expect(await read(page, FILE_KEY)).toBeNull()
    expect(asks).toHaveLength(1)

    const key = await copyLine(page)
    await page.screenshot({ path: testInfo.outputPath('let-in.png') })
    expect((await new AxeBuilder({ page }).include('#settingsPane').analyze()).violations).toEqual([])
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.getByRole('button', { name: 'Check again' }).click()
    await expect(page.locator('#fileOwnCheck')).toHaveText('files.example.net hasn’t let this device in yet.')
    expect(asks.at(-1)!.pubkey).toBe(key)

    allowed.add(key)
    await comeBack(page)
    await expect(page.locator('#fileOwnCheck')).toHaveText('Files you send go to files.example.net.')
    await expect(steps).toBeHidden()
    expect(JSON.parse((await read(page, CONSENT))!)).toEqual({ mode: 'shared', disclosure: 3, origin: OWN, via: 'wildbloom' })
    await page.screenshot({ path: testInfo.outputPath('ready.png') })
    await closeSettings(page)
    await expect(page.locator('#privacyFilesState')).toHaveText('My Wildbloom · files.example.net')

    // The file key signs the upload, and nothing the server saw was a room's own key.
    asks.length = 0
    await pick(page, 'garden.txt', 'Beans, peas')
    await expect(page.locator('#attachStaged .attachChip .s')).toHaveText('64 KB', { timeout: 30_000 })
    expect(asks.filter(a => a.method === 'PUT')).toEqual([{ method: 'PUT', pubkey: key }])
    const records = await page.evaluate(() => Object.entries(localStorage).filter(([k]) => k.startsWith('kithmoot.uploads.v1.')).flatMap(([, v]) => JSON.parse(v) as { key: string }[]))
    expect(records.map(r => r.key)).toEqual(['file'])
  } finally { await context.close() }
})

test('a node under a ForgeSworn name is used once it lets this device in, and still is after a reload', async ({ browser, baseURL }) => {
  const { page, context } = await enter(browser, baseURL!, 'Ada')
  const allowed = new Set<string>()
  const asks = await ownServer(context, allowed, {}, NAMED)
  try {
    await openWhere(page)
    await use(page, NAMED)
    await expect(page.locator('#fileOwnCheck')).toHaveText('shelter.forgesworn.dev hasn’t let this device in yet.')
    expect(await read(page, CONSENT)).toBeNull()
    const key = await copyLine(page)
    allowed.add(key)
    await comeBack(page)
    await expect(page.locator('#fileOwnCheck')).toHaveText('Files you send go to shelter.forgesworn.dev.')
    const chosen = { mode: 'shared', disclosure: 3, origin: NAMED, via: 'wildbloom' }
    expect(JSON.parse((await read(page, CONSENT))!)).toEqual(chosen)

    // Starting again is when a choice of a closed server is taken away. This one stays.
    await page.reload()
    const join = page.locator('#join'), room = page.locator('#roomArea')
    await expect.poll(async () => await join.isVisible() || await room.isVisible()).toBe(true)
    if (await join.isVisible()) await join.click()
    await expect(room).toBeVisible()
    expect(JSON.parse((await read(page, CONSENT))!)).toEqual(chosen)
    asks.length = 0
    await pick(page, 'garden.txt', 'Beans, peas')
    await expect(page.locator('#attachStaged .attachChip .s')).toHaveText('64 KB', { timeout: 30_000 })
    expect(asks.filter(a => a.method === 'PUT')).toEqual([{ method: 'PUT', pubkey: key }])

    // Its files are still there, so nothing says they have gone.
    await page.locator('#chatForm button[type=submit]').click()
    await expect(page.locator('#chatLog .attachment')).toHaveCount(1, { timeout: 30_000 })
    await expect(page.locator('#chatLog')).not.toContainText('no longer on')
  } finally { await context.close() }
})

for (const [what, status] of [['takes files from anybody', 200], ['doesn’t say what it takes', 404]] as const) {
  test(`a ForgeSworn server that ${what} is not used`, async ({ browser, baseURL }) => {
    const { page, context } = await enter(browser, baseURL!, 'Ada')
    const asks = await ownServer(context, new Set(), { status }, NAMED)
    try {
      await openWhere(page)
      await use(page, NAMED)
      await expect(page.locator('#fileOwnCheck')).toHaveText('KithMoot sends files to a ForgeSworn server only after it has let this device in. Choose another server.')
      await expect(page.locator('#fileLetIn')).toBeHidden()
      expect(await read(page, CONSENT)).toBeNull()
      expect(asks.length).toBeGreaterThan(0)
      expect(asks.map(a => a.method)).not.toContain('PUT')
    } finally { await context.close() }
  })
}

test('ForgeSworn’s closed storage is refused without being asked', async ({ browser, baseURL }) => {
  const { page, context } = await enter(browser, baseURL!, 'Ada')
  const closed = 'https://kithmoot.forgesworn.dev'
  const asks = await ownServer(context, new Set(), {}, closed)
  try {
    await openWhere(page)
    await use(page, closed)
    await expect(page.locator('#fileOwnCheck')).toHaveText('KithMoot no longer sends files to ForgeSworn’s storage. Choose another server.')
    expect(asks).toEqual([])
    expect(await read(page, CONSENT)).toBeNull()
  } finally { await context.close() }
})

test('a server that takes files from any key is used at once and never sees the file key', async ({ browser, baseURL }) => {
  const { page, context } = await enter(browser, baseURL!, 'Ada')
  const asks = await ownServer(context, new Set(), { status: 200 })
  try {
    await openWhere(page)
    await use(page, OWN)
    await expect(page.locator('#fileOwnCheck')).toHaveText('Files you send go to files.example.net.')
    expect(JSON.parse((await read(page, CONSENT))!)).toMatchObject({ origin: OWN, via: 'typed' })
    expect(asks).toHaveLength(1)
    expect(await read(page, FILE_KEY)).toBeNull()
  } finally { await context.close() }
})

test('a server that hangs up on a file it refuses is still understood, and one that is down is not blamed', async ({ browser, baseURL }) => {
  const { page, context } = await enter(browser, baseURL!, 'Ada')
  const allowed = new Set<string>(), answers: { down?: boolean; hangsUp?: boolean } = { hangsUp: true }
  await ownServer(context, allowed, answers)
  try {
    await openWhere(page)
    await use(page, OWN)
    allowed.add(await copyLine(page))
    await comeBack(page)
    await expect(page.locator('#fileOwnCheck')).toHaveText('Files you send go to files.example.net.')
    await closeSettings(page)
    allowed.clear()
    await pick(page, 'garden.txt', 'Beans, peas')
    await expect(page.locator('#fileTrayErrorText')).toHaveText('files.example.net didn’t let this device store garden.txt.', { timeout: 30_000 })
    await expect(page.getByRole('button', { name: 'Let this device in' })).toBeVisible()
    answers.down = true
    await page.locator('#attachStaged .attachChip button').first().click()
    await pick(page, 'shed.txt', 'Rakes')
    await expect(page.locator('#fileTrayErrorText')).toHaveText('files.example.net didn’t take shed.txt. Check your connection and try again.', { timeout: 30_000 })
    await expect(page.getByRole('button', { name: 'Let this device in' })).toBeHidden()
  } finally { await context.close() }
})

test('an address that cannot take files says why, and nothing is chosen', async ({ browser, baseURL }) => {
  const { page, context } = await enter(browser, baseURL!, 'Ada')
  const answers: { status?: number; down?: boolean } = {}
  const asks = await ownServer(context, new Set(), answers)
  const line = page.locator('#fileOwnCheck')
  try {
    await openWhere(page)
    for (const [address, words] of [
      ['http://abcdefghijklmnop.onion', 'That’s a Tor address, which browsers can’t open. In Wildbloom Node, choose Direct and give it an HTTPS address.'],
      ['http://127.0.0.1:3742', 'That address only works on this computer. To let other people open your files, give your server an HTTPS address.'],
    ] as const) {
      await use(page, address)
      await expect(line).toHaveText(words)
    }
    expect(asks).toEqual([])
    answers.status = 415
    await use(page, OWN)
    await expect(line).toHaveText('files.example.net won’t store KithMoot’s encrypted files. Choose another server.')
    answers.status = 502
    await use(page, OWN)
    await expect(line).toHaveText('files.example.net answered with an error. Try again.')
    answers.down = true
    await use(page, OWN)
    await expect(line).toHaveText('Couldn’t reach files.example.net. Check the address, and that the server lets this app connect.')
    await expect(page.locator('#fileLetIn')).toBeHidden()
    expect(await read(page, CONSENT)).toBeNull()
    // It does not say what it takes: used, and the person is told to try it.
    answers.down = false; answers.status = 404
    await use(page, OWN)
    await expect(line).toHaveText('Files you send go to files.example.net. It didn’t say whether it takes them, so send one to find out.')
    expect(JSON.parse((await read(page, CONSENT))!)).toMatchObject({ origin: OWN, via: 'typed' })
  } finally { await context.close() }
})

test('changing your mind while it checks leaves the choice alone', async ({ browser, baseURL }) => {
  const { page, context } = await enter(browser, baseURL!, 'Ada')
  let answer!: () => void
  const held = new Promise<void>(resolve => { answer = resolve })
  await context.route(url => url.origin === OWN, async route => { await held; await route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' }, body: '' }).catch(() => {}) })
  try {
    await openWhere(page)
    await use(page, OWN)
    await expect(page.locator('#fileOwnCheck')).toHaveText('Checking files.example.net…')
    await page.getByRole('radio', { name: 'Nowhere' }).check()
    answer()
    await expect(page.locator('#fileOwnCheck')).toBeHidden()
    await page.waitForTimeout(500)
    expect(JSON.parse((await read(page, CONSENT))!)).toEqual({ mode: 'off', disclosure: 3 })
  } finally { await context.close() }
})

test.describe('a real Wildbloom Node', () => {
  test.skip(!WILDBLOOMD, 'set E2E_WILDBLOOMD_BINARY to a built wildbloomd')
  test.skip(({ browserName }) => browserName !== 'chromium', 'only Chromium can be told where the node’s name leads')

  test('refuses the device, lets it in by the copied line, holds its file, gives it to the room, and deletes it', async ({ browser, baseURL }, testInfo) => {
    test.setTimeout(150_000)
    const node = await RealNode.prepare(NODE_HOST)
    const ada = await enter(browser, baseURL!, 'Ada', undefined, { width: 1280, height: 860 })
    let bob: Room | undefined
    try {
      await node.start()
      await openWhere(ada.page)
      await use(ada.page, node.origin)
      const host = new URL(node.origin).host
      await expect(ada.page.locator('#fileOwnCheck')).toHaveText(`${host} hasn’t let this device in yet.`)
      await copyLine(ada.page)
      const line = await copied(ada.page)

      // What Save and restart does in the node's own window.
      await node.halt()
      await comeBack(ada.page)
      await expect(ada.page.locator('#fileOwnCheck')).toHaveText(`Couldn’t reach ${host}. If it’s restarting, give it a moment and check again.`)
      await expect(ada.page.locator('#fileLetIn')).toBeVisible()
      await node.start('--friend-grant', line)
      await ada.page.getByRole('button', { name: 'Check again' }).click()
      await expect(ada.page.locator('#fileOwnCheck')).toHaveText(`Files you send go to ${host}.`)
      await closeSettings(ada.page)

      bob = await enter(browser, baseURL!, 'Bob', ada.link, { width: 1280, height: 860 })
      await pick(ada.page, 'garden.txt', 'Beans, peas and one squash')
      await expect(ada.page.locator('#attachStaged .attachChip .s')).toHaveText('64 KB', { timeout: 30_000 })
      await ada.page.locator('#chatForm button[type=submit]').click()
      const card = bob.page.locator('#chatLog .attachment')
      await expect(card).toHaveCount(1, { timeout: 30_000 })
      await card.getByRole('button', { name: /^Show/ }).click()
      await expect(bob.page.locator('body')).toContainText('Beans, peas and one squash', { timeout: 30_000 })
      const uploaded = () => ada.page.evaluate(() => (Object.entries(localStorage).filter(([k]) => k.startsWith('kithmoot.uploads.v1.')).flatMap(([, v]) => JSON.parse(v) as { url: string }[])).map(({ url }) => url))
      const statuses = (urls: string[]) => Promise.all(urls.map(async url => (await node.fetch(url)).status))
      expect(await statuses(await uploaded())).toEqual([200])

      // The grant is gone, as it is a year on: the refusal offers the fix where it shows.
      await node.halt()
      await node.start()
      // Too big to be sent before the node says no.
      await pick(ada.page, 'shed.txt', 'Rakes\n'.repeat(1_000_000))
      await expect(ada.page.locator('#fileTrayErrorText')).toHaveText(`${host} didn’t let this device store shed.txt.`, { timeout: 30_000 })
      await ada.page.screenshot({ path: testInfo.outputPath('refused-in-chat.png') })
      await ada.page.getByRole('button', { name: 'Let this device in' }).click()
      await expect(ada.page.locator('#fileOwnCheck')).toHaveText(`${host} hasn’t let this device in yet.`)
      await expect(ada.page.locator('#fileGrantPaste')).toContainText('in place of this device’s old line')
      await copyLine(ada.page)
      expect((await copied(ada.page)).split(':')[0]).toBe(line.split(':')[0])
      await node.halt()
      await node.start('--friend-grant', await copied(ada.page))
      await comeBack(ada.page)
      await expect(ada.page.locator('#fileOwnCheck')).toHaveText(`Files you send go to ${host}.`)
      await closeSettings(ada.page)
      // The refused file went as soon as it was let in.
      await expect(ada.page.locator('#attachStaged .attachChip .s')).toHaveText(/MB$/, { timeout: 30_000 })

      await ada.page.locator('#chatForm button[type=submit]').click()
      await expect(ada.page.locator('#chatLog .attachment')).toHaveCount(2, { timeout: 30_000 })
      const urls = await uploaded()
      expect(urls.map(url => new URL(url).origin)).toEqual([node.origin, node.origin])
      expect(await statuses(urls)).toEqual([200, 200])

      // Leaving and tidying up deletes them, signed by the key that put them there.
      await leaveRoom(ada.page, { tidy: true })
      await ada.page.locator('#tidyUpRun').click()
      await expect.poll(() => statuses(urls), { timeout: 30_000 }).toEqual([404, 404])
    } finally {
      await bob?.context.close()
      await ada.context.close()
      await node.stop()
    }
  })
})
