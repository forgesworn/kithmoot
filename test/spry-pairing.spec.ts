import { test, expect, type BrowserContext } from '@playwright/test'
import { finalizeEvent, generateSecretKey, getPublicKey, type EventTemplate } from 'nostr-tools/pure'
import { encrypt, decrypt, getConversationKey } from 'nostr-tools/nip44'
import { createRoom, openCallSettings, closeSettings } from './browser.js'
import { testRelaysFor } from './relays.js'

function pairingHash() {
  return '#spry=' + Buffer.from(JSON.stringify({ v: 1, endpoint: 'https://relay.example:3744', code: 'a'.repeat(43), expiresAt: Math.floor(Date.now() / 1000) + 180 })).toString('base64url')
}

test('reading call relay settings does not create a visitor identity', async ({ page, baseURL }) => {
  await page.goto(baseURL!)
  await expect(page.locator('html[data-ordinary-startup=ready]')).toBeVisible()
  expect(await page.evaluate(() => localStorage.getItem('kithmoot.participant'))).toBeNull()
  for (const section of ['Your Spry node', 'Public call relays'] as const) {
    await openCallSettings(page, section)
    if (section === 'Your Spry node') await expect(page.locator('#spryUnpaired')).toBeVisible()
    expect(await page.evaluate(() => localStorage.getItem('kithmoot.participant'))).toBeNull()
    await closeSettings(page)
  }
})

test('a pairing link opened in this tab keeps the open room and its draft when cancelled', async ({ page, baseURL }) => {
  let claims = 0
  await page.route('https://relay.example:3744/**', route => { claims++; return route.abort() })
  await createRoom(page, baseURL!, testRelaysFor(baseURL!))
  const address = page.url()
  const input = page.locator('#chatInput')
  await input.fill('Still in this room')
  await page.goto(baseURL! + pairingHash())
  const dialog = page.getByRole('dialog', { name: 'Where do you want to pair Spry?' })
  await expect(dialog).toBeVisible()
  expect(page.url()).toBe(address)
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(dialog).toBeHidden()
  await expect(input).toHaveValue('Still in this room')
  expect(await page.evaluate(() => localStorage.getItem('kithmoot.spry-pairing.v1'))).toBeNull()
  expect(claims).toBe(0)
})

test('a browser retains an unclaimed native pairing and offers a local phone QR', async ({ page, context, baseURL, browserName }) => {
  test.skip(browserName !== 'chromium', 'Clipboard inspection is a Chromium fixture; the device chooser is covered separately in Safari.')
  const hash = pairingHash()
  let claims = 0
  await page.route('https://relay.example:3744/**', route => { claims++; return route.abort() })
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.goto(baseURL! + hash)
  const dialog = page.getByRole('dialog', { name: 'Where do you want to pair Spry?' })
  await expect(dialog).toBeVisible()
  await expect(page).not.toHaveURL(/#spry=/)
  await expect(dialog.getByRole('button', { name: 'Open KithMoot app', exact: true })).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Copy pairing link', exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: 'Copy pairing link', exact: true }).click()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('kithmoot://join' + hash)
  await dialog.getByRole('button', { name: 'Pair Android phone', exact: true }).click()
  const canvas = dialog.getByLabel('Spry pairing QR code for Android')
  await expect(canvas).toBeVisible()
  expect(await canvas.evaluate((element: HTMLCanvasElement) => element.width)).toBeGreaterThan(0)
  expect(await page.evaluate(() => localStorage.getItem('kithmoot.spry-pairing.v1'))).toBeNull()
  expect(claims).toBe(0)
  await page.setViewportSize({ width: 360, height: 800 })
  expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(dialog).toBeHidden()
  expect(claims).toBe(0)
})

test('the device chooser offers an app and phone QR without claiming in the browser', async ({ page, baseURL }) => {
  let claims = 0
  await page.route('https://relay.example:3744/**', route => { claims++; return route.abort() })
  await page.goto(baseURL! + pairingHash())
  const dialog = page.getByRole('dialog', { name: 'Where do you want to pair Spry?' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Open KithMoot app', exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: 'Pair Android phone', exact: true }).click()
  await expect(dialog.getByLabel('Spry pairing QR code for Android')).toBeVisible()
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  expect(claims).toBe(0)
})

test('a refused clipboard leaves a selectable native link without claiming or signing in', async ({ page, baseURL }) => {
  let claims = 0
  await page.route('https://relay.example:3744/**', route => { claims++; return route.abort() })
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', {
    configurable: true, value: { writeText: async () => { throw new Error('Fixture denied') } },
  }))
  const hash = pairingHash()
  await page.goto(baseURL! + hash)
  const dialog = page.getByRole('dialog', { name: 'Where do you want to pair Spry?' })
  await dialog.getByRole('button', { name: 'Copy pairing link', exact: true }).click()
  const field = dialog.getByRole('textbox', { name: 'Pairing link for the KithMoot app' })
  await expect(field).toHaveValue('kithmoot://join' + hash)
  expect(await field.evaluate((element: HTMLInputElement) => element.selectionStart === 0 && element.selectionEnd === element.value.length)).toBe(true)
  await expect(dialog.getByRole('status')).toContainText('link is selected')
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  expect(claims).toBe(0)
})

test('pairing one signed-in browser follows the account and unpairing reaches another device', async ({ browser, baseURL }) => {
  const secret = generateSecretKey(), pubkey = getPublicKey(secret)
  const relay = testRelaysFor(baseURL!)![0]
  const contexts: BrowserContext[] = []
  async function device() {
    const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block' })
    contexts.push(context)
    await context.exposeFunction('__sprySign', (event: EventTemplate) => finalizeEvent(event, secret))
    await context.exposeFunction('__spryEncrypt', (peer: string, text: string) => encrypt(text, getConversationKey(secret, peer)))
    await context.exposeFunction('__spryDecrypt', (peer: string, text: string) => decrypt(text, getConversationKey(secret, peer)))
    await context.addInitScript(({ pubkey, relay }) => {
      localStorage.setItem('kithmoot.relays.v1', JSON.stringify({ default: [{ url: relay, read: true, write: true }] }))
      const fixture = window as unknown as { nostr: unknown; __sprySign: (event: unknown) => Promise<unknown>; __spryEncrypt: (peer: string, text: string) => Promise<string>; __spryDecrypt: (peer: string, text: string) => Promise<string> }
      fixture.nostr = { getPublicKey: async () => pubkey, getRelays: async () => ({ [relay]: { read: true, write: true } }),
        signEvent: (event: unknown) => fixture.__sprySign(event), nip44: { encrypt: fixture.__spryEncrypt, decrypt: fixture.__spryDecrypt } }
    }, { pubkey, relay })
    await context.routeWebSocket('**', socket => {
      if (new URL(socket.url()).href === new URL(relay).href) socket.connectToServer()
      else socket.close()
    })
    return context
  }
  try {
    const a = await (await device()).newPage()
    let claims = 0, revocations = 0
    await a.route('https://relay.example:3744/**', async route => {
      const headers = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'authorization,content-type' }
      if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers })
      if (route.request().url().endsWith('/v1/pairings/claim')) {
        claims++
        return route.fulfill({ headers, json: { version: 1, endpoint: 'https://relay.example:3744', id: 'b'.repeat(43) } })
      }
      if (route.request().url().endsWith('/v1/pairings/remove-self')) {
        revocations++
        return route.fulfill({ headers, json: { removed: true } })
      }
      throw new Error('Unexpected fixture request')
    })
    await a.goto(baseURL! + '?signin=nostr')
    await a.getByRole('button', { name: /Browser extension/ }).click()
    await openCallSettings(a, 'Your Spry node')
    await a.locator('#spryPairingInput').fill('kithmoot://join' + pairingHash())
    await a.locator('#spryPairingAdd').click()
    const confirm = a.getByRole('alertdialog', { name: 'Pair Spry with KithMoot?' })
    // What pairing does to other people: shared only in rooms you make, or by choice.
    await expect(confirm).toContainText('shares this relay automatically in new and existing rooms you own. In other rooms, you choose under Privacy and connection.')
    await expect(confirm).not.toContainText('temporary relay access')
    await confirm.getByRole('button', { name: 'Pair Spry', exact: true }).click()
    await expect(a.locator('#spryPairingInput')).toHaveValue('')
    await expect.poll(() => a.evaluate(() => localStorage.getItem('kithmoot.spry-pairing.v1'))).toBeTruthy()
    const b = await (await device()).newPage()
    await b.goto(baseURL! + '?signin=nostr')
    await b.getByRole('button', { name: /Browser extension/ }).click()
    await expect.poll(() => b.evaluate(() => localStorage.getItem('kithmoot.spry-pairing.v1'))).toBeTruthy()
    const [first, second] = await Promise.all([a, b].map(page => page.evaluate(() => JSON.parse(localStorage.getItem('kithmoot.spry-pairing.v1')!))))
    expect(second).toEqual(first)
    expect(second.participant).toBe(pubkey)
    expect(claims).toBe(1)
    await openCallSettings(a, 'Your Spry node')
    await a.locator('#spryPairingRemove').click()
    await a.getByRole('alertdialog', { name: 'Unpair Spry for your account?' }).getByRole('button', { name: 'Unpair Spry', exact: true }).click()
    await expect.poll(() => b.evaluate(() => localStorage.getItem('kithmoot.spry-pairing.v1'))).toBeNull()
    expect(revocations).toBe(1)
  } finally { await Promise.all(contexts.map(context => context.close().catch(() => {}))) }
})

test('pairing this browser requires the explicit browser choice', async ({ page, baseURL }) => {
  let claims = 0
  await page.route('https://relay.example:3744/**', async route => {
    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'authorization,content-type' }
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers })
    expect(route.request().postDataJSON().code).toBe('a'.repeat(43))
    claims++
    await route.fulfill({ headers, json: { version: 1, endpoint: 'https://relay.example:3744', id: 'b'.repeat(43) } })
  })
  await page.goto(baseURL! + pairingHash())
  const dialog = page.getByRole('dialog', { name: 'Where do you want to pair Spry?' })
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('automatically in new and existing rooms you own')
  await expect(dialog).toContainText('Rooms hosted on a KithMoot node use that node')
  expect(claims).toBe(0)
  await dialog.getByRole('button', { name: 'Pair this browser', exact: true }).click()
  await expect.poll(() => claims).toBe(1)
  await expect.poll(() => page.evaluate(() => localStorage.getItem('kithmoot.spry-pairing.v1'))).toBeTruthy()
})
