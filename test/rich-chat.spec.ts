import { test, expect, type Page, type Locator } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, resolve } from 'node:path'
import { generateSecretKey, getPublicKey, finalizeEvent } from 'nostr-tools/pure'
import { generateRoomSecret } from '../src/room.js'
import { encodeRoomLink } from '../src/link.js'
import { localIdentity } from '../src/identity.js'
import { RoomAgent } from '../src/agent.js'
import { CULT_REGISTRY } from '../app/src/nostr-packs.js'
import { TEST_RELAY_WS, openSettings, openProfileSettings, closeProfileSettings } from './browser.js'
import { openRoomUrl } from './relays.js'
import { nostrTestDevice, signInNostrTestDevice } from './nostr-device.js'
import { FAMILIAR_ART } from '../src/familiar-emoji.js'
import { KINDS } from '../src/kinds.js'
import type { Event } from 'nostr-tools/pure'
import { ORIGINAL_ART } from '../app/src/original-art-data.js'

/** Serve the built PWA over loopback HTTP so service-worker installation is
 *  tested without a self-signed TLS origin. */
async function staticAppServer() {
  const root = resolve('app/dist')
  const mime: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp', '.wasm': 'application/wasm' }
  let available = true
  let artworkAllowance = Infinity
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      const relative = url.pathname.startsWith('/j/') ? url.pathname.slice(3) : ''
      if (!available || (/^(chat-art|emoji)\/.*\.webp$/.test(relative) && artworkAllowance-- <= 0)) {
        response.writeHead(503).end()
        return
      }
      const file = resolve(root, relative || 'index.html')
      if (!file.startsWith(root + '/')) { response.writeHead(404).end(); return }
      const body = await readFile(file)
      response.writeHead(200, { 'content-type': mime[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' })
      response.end(body)
    })().catch(() => { if (!response.headersSent) response.writeHead(404); response.end() })
  })
  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Static app server failed to start')
  let closed = false
  return {
    base: `http://127.0.0.1:${address.port}/j/`,
    setAvailable(value: boolean) { available = value },
    allowArtwork(count: number) { artworkAllowance = count },
    close: async () => {
      if (closed) return
      closed = true
      server.closeAllConnections()
      await new Promise<void>((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose()))
    },
  }
}

async function artworkSearch(page: Page, name: string) {
  const query = page.getByRole('searchbox', { name, exact: true })
  if (!(await query.isVisible())) await page.getByRole('button', { name: 'Search artwork', exact: true }).click()
  return query
}

async function selectEmojiCollection(page: Page, name: string) {
  const picker = page.locator('.chatArtPicker')
  await expect(picker).toBeVisible({ timeout: 10_000 })
  const collection = picker.getByRole('button', { name, exact: true })
  if (!(await collection.isVisible())) await picker.getByRole('button', { name: 'Emoji collections', exact: true }).click({ timeout: 10_000 })
  await collection.click({ timeout: 10_000 })
}

async function openGIFs(page: Page) {
  await page.locator('#emojiToggle').click()
  await page.locator('.chatArtPicker').getByRole('tab', { name: 'GIFs', exact: true }).click()
}

async function expectCurrentSrc(image: Locator, expected: string | RegExp) {
  const suffix = typeof expected === 'string' ? new RegExp(`${expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) : expected
  await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.currentSrc)).toMatch(suffix)
}

async function expectCultThumbnail(image: Locator, displaySize: number) {
  // Candidate choice also depends on DPR and the browser's cached images.
  // Check the declared slot, bundled derivative and decoding separately.
  await expect(image).toHaveAttribute('sizes', `${displaySize}px`)
  await expectCurrentSrc(image, /\/600-cult-cutout-(?:64|128|256|384)-[^/]+\.webp$/)
  await expect.poll(() => image.evaluate((element: HTMLImageElement) =>
    element.complete && element.naturalWidth > 0
      && element.srcset.split(',').some(candidate => candidate.trim().split(/\s+/)[0] === element.currentSrc),
  )).toBe(true)
}

async function expectPlayback(image: Locator, animated: boolean) {
  const first = await image.screenshot()
  await image.evaluate(() => new Promise(resolve => setTimeout(resolve, 180)))
  expect((await image.screenshot()).equals(first)).toBe(!animated)
}

test('familiar artwork keeps Unicode, human tones, drafts and links intact', async ({ browser, baseURL }) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: { width: 390, height: 844 } })
  const relay = new URL('/__test-relay', baseURL); relay.protocol = 'wss:'
  await context.routeWebSocket(url => url.href !== relay.href, socket => socket.close())
  await context.route('**/turn', route => route.fulfill({ status: 503, body: '' }))
  const external: string[] = []
  context.on('request', request => { const url = new URL(request.url()); if (url.protocol.startsWith('http') && url.origin !== new URL(baseURL!).origin) external.push(url.href) })
  const link = encodeRoomLink(baseURL!, { secret: generateRoomSecret(), name: 'Familiar emoji room', relays: [relay.href], iceUrls: [] })
  const writer = await RoomAgent.join({ link, relays: [TEST_RELAY_WS], name: 'Rowan', agent: false })
  try {
    const page = await context.newPage(); await openRoomUrl(page, link); await page.locator('#displayName').fill('Ada'); await page.locator('#join').click()
    await expect(page.locator('#roomArea')).toBeVisible()
    await page.locator('#chatInput').fill('Nice ')
    await page.locator('#emojiToggle').click()
    await expect(page.locator('.emojiGrid button')).toHaveCount(FAMILIAR_ART.filter(item => String(item.category) !== 'forgesworn').length)
    await page.getByRole('combobox', { name: 'Skin tone' }).selectOption('3')
    const happy = page.getByRole('button', { name: ':fs_face_happy_medium: Happy (medium skin tone)', exact: true })
    await expect(happy.locator('.emojiPickerName')).toHaveText('Happy')
    await expectCurrentSrc(happy.locator('img'), '/j/emoji/library/face-tones/svg/happy-medium.svg')
    await page.locator('.emojiGrid button').filter({ has: page.locator('.familiarEmoji', { hasText: '👍🏽' }) }).click()
    await expect(page.locator('#chatInput')).toHaveValue('Nice 👍🏽')
    await page.getByRole('button', { name: 'Close emoji picker', exact: true }).click()
    await page.locator('#chatForm button[type=submit]').click()
    await expect.poll(() => writer.chat.messages().some(message => message.text === 'Nice 👍🏽')).toBe(true)
    await writer.chat.send('Received 👎🏿 ❤️, keep 👩🏽‍💻 intact. https://example.test/👍🏽')
    const row = page.locator('#chatLog .msg').filter({ hasText: 'Received' }).first()
    await expect(row.locator('.text')).toHaveText('Received 👎🏿 ❤️, keep 👩🏽‍💻 intact. https://example.test/👍🏽')
    await expect(row.locator('.familiarEmoji')).toHaveCount(2)
    const familiar = row.locator('.familiarEmoji').first()
    await expect(familiar).toHaveText('👎🏿')
    await expectCurrentSrc(familiar.locator('img'), '/j/emoji/thumbs-down-tone5.webp')
    const selected = await row.locator('.text').evaluate(element => {
      const range = document.createRange(); range.selectNodeContents(element)
      const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range)
      const text = selection.toString(); selection.removeAllRanges(); return text
    })
    expect(selected).toBe('Received 👎🏿 ❤️, keep 👩🏽‍💻 intact. https://example.test/👍🏽')
    await expect(row.locator('a .familiarEmoji')).toHaveCount(0)
    await row.getByRole('button', { name: 'React to message from Rowan', exact: true }).click()
    await page.getByRole('button', { name: 'Add 👍🏽 reaction', exact: true }).click()
    await expect.poll(() => writer.chat.messages().some(message => message.reaction?.emoji === '👍🏽')).toBe(true)
    await page.locator('#emojiToggle').click()
    await expect(page.getByRole('combobox', { name: 'Skin tone' })).toHaveValue('3')
    await (await artworkSearch(page, 'Search emoji')).fill('donkey')
    const donkey = page.locator('.emojiGrid button').filter({ has: page.locator('.familiarEmoji', { hasText: '🫏' }) })
    await donkey.click()
    await expect(page.locator('#chatInput')).toHaveValue('🫏')
    await page.getByRole('button', { name: 'Close emoji picker', exact: true }).click()
    await page.locator('#chatInput').fill('')
    await page.locator('#emojiToggle').click()
    await selectEmojiCollection(page, 'ForgeSworn')
    await expect(page.locator('.emojiGrid button')).toHaveCount(9)
    await expect(page.getByRole('combobox', { name: 'Skin tone' })).toBeHidden()
    await page.locator('.emojiGrid button').filter({ has: page.locator('.familiarEmoji', { hasText: ':fs_kithmoot:' }) }).click()
    await expect(page.locator('#chatInput')).toHaveValue(':fs_kithmoot:')
    await page.getByRole('button', { name: 'Close emoji picker', exact: true }).click()
    await page.locator('#chatForm button[type=submit]').click()
    await expect.poll(() => writer.chat.messages().some(message => message.text === ':fs_kithmoot:')).toBe(true)
    await writer.chat.send('Brand :fs_forgesworn: ₿ 🕷️ 🪨, literal :fs_bad: https://example.test/:fs_kithmoot:')
    const brandRow = page.locator('#chatLog .msg').filter({ hasText: 'Brand' }).first()
    await expect(brandRow.locator('.familiarEmoji')).toHaveCount(4)
    await expect(brandRow.locator('a .familiarEmoji')).toHaveCount(0)
    await expect(brandRow.locator('.text')).toHaveText('Brand :fs_forgesworn: ₿ 🕷️ 🪨, literal :fs_bad: https://example.test/:fs_kithmoot:')
    await brandRow.getByRole('button', { name: 'React to message from Rowan', exact: true }).click()
    await page.getByRole('button', { name: 'More emoji reactions', exact: true }).click({ timeout: 10_000 })
    await selectEmojiCollection(page, 'ForgeSworn')
    await page.locator('.emojiGrid button').filter({ has: page.locator('.familiarEmoji', { hasText: ':fs_forgesworn:' }) }).click()
    await expect.poll(() => writer.chat.messages().some(message => message.reaction?.emoji === ':fs_forgesworn:')).toBe(true)
    await page.locator('#emojiToggle').click()
    await selectEmojiCollection(page, 'Rabbit hole')
    await expect(page.locator('.emojiGrid button')).toHaveCount(8)
    const rabbit = page.getByRole('button', { name: ':fs_white_rabbit_scout: White Rabbit Scout', exact: true })
    await expectCurrentSrc(rabbit.locator('img'), '/j/emoji/white-rabbit-scout.svg')
    await rabbit.click()
    await expect(page.locator('#chatInput')).toHaveValue(':fs_white_rabbit_scout:')
    await page.getByRole('button', { name: 'Close emoji picker', exact: true }).click()
    await page.locator('#chatForm button[type=submit]').click()
    await expect.poll(() => writer.chat.messages().some(message => message.text === ':fs_white_rabbit_scout:')).toBe(true)
    await writer.chat.send('Signal :fs_room_signals_happy_stimming:')
    const signalRow = page.locator('#chatLog .msg').filter({ hasText: 'Signal :fs_room_signals_happy_stimming:' }).first()
    await expectCurrentSrc(signalRow.locator('.familiarEmoji img'), '/j/emoji/room-signals-happy-stimming.svg')
    await expect(signalRow.locator('.familiarEmoji')).toHaveAttribute('title', 'Happy stimming\nI’m expressing joy through stimming.')
    await signalRow.getByRole('button', { name: 'React to message from Rowan', exact: true }).click()
    await page.getByRole('button', { name: 'More emoji reactions', exact: true }).click({ timeout: 10_000 })
    await selectEmojiCollection(page, 'Neurodiversity')
    await expect(page.locator('.emojiGrid button')).toHaveCount(51)
    await expect(page.getByRole('button', { name: ':fs_room_signals_busy: Busy', exact: true })).toHaveCount(0)
    await expect(page.getByRole('button', { name: ':fs_room_signals_on_hold: On Hold', exact: true })).toHaveCount(0)
    const aac = page.getByRole('button', { name: ':fs_neurodiversity_use_aac: I use AAC', exact: true })
    await expect(aac.locator('.emojiPickerName')).toHaveText('I use AAC')
    await expectCurrentSrc(aac.locator('img'), '/j/emoji/library/neurodiversity/svg/use-aac.svg')
    await selectEmojiCollection(page, 'Availability')
    await expect(page.locator('.emojiGrid button')).toHaveCount(10)
    await expect(page.getByRole('button', { name: ':fs_room_signals_on_hold: On Hold', exact: true })).toBeVisible()
    await page.getByRole('button', { name: ':fs_room_signals_busy: Busy', exact: true }).click()
    await expect.poll(() => writer.chat.messages().some(message => message.reaction?.emoji === ':fs_room_signals_busy:')).toBe(true)
    const dim = ':fs_neurodiversity_dim_the_lights:'
    const dimTooltip = 'Dim the lights, please\nBright light is hard for me right now. Please lower it if you can.'
    await writer.chat.send('Could we? ' + dim)
    const inline = page.locator('#chatLog .msg').filter({ hasText: 'Could we? ' + dim }).locator('.familiarEmoji')
    await expectCurrentSrc(inline.locator('img'), '/j/emoji/library/neurodiversity/svg/dim-the-lights.svg')
    await expect(inline).toHaveAttribute('title', dimTooltip)
    await page.locator('#chatInput').fill(dim)
    await page.locator('#chatForm button[type=submit]').click()
    const dimSingle = page.locator('#chatLog .singleEmoji').filter({ hasText: dim })
    await expect(dimSingle.locator('.singleEmojiName')).toHaveText('Dim the lights, please')
    await expect(dimSingle.locator('.familiarEmoji')).toHaveAttribute('title', dimTooltip)
    await expect(dimSingle.locator('.familiarEmoji')).toHaveCSS('width', '80px')
    await page.locator('#emojiToggle').click()
    await selectEmojiCollection(page, 'Pride')
    await expect(page.locator('.emojiGrid button')).toHaveCount(49)
    await page.getByRole('button', { name: ':fs_pride_trans_heart: Trans Pride heart', exact: true }).click()
    await expect(page.locator('#chatInput')).toHaveValue(':fs_pride_trans_heart:')
    await page.getByRole('button', { name: 'Close emoji picker', exact: true }).click()
    await page.locator('#chatForm button[type=submit]').click()
    const single = page.locator('#chatLog .singleEmoji').filter({ hasText: ':fs_pride_trans_heart:' })
    await expect(single.locator('.singleEmojiName')).toHaveText('Trans Pride heart')
    await expect(single.locator('.familiarEmoji')).toHaveAttribute('title', 'Trans Pride heart\nSends love and support to trans people.')
    await expect(single.locator('.familiarEmoji')).toHaveCSS('width', '80px')
    await writer.chat.send('🦄')
    await expect(page.locator('#chatLog .singleEmoji').filter({ hasText: '🦄' }).locator('.singleEmojiName')).toHaveText('unicorn')
    await writer.chat.send('Two 🦄 🦄')
    const mixed = page.locator('#chatLog .msg').filter({ hasText: 'Two 🦄 🦄' })
    await expect(mixed.locator('.singleEmoji')).toHaveCount(0)
    await expect(mixed.locator('.unicodeEmoji[title="unicorn"]')).toHaveCount(2)
    expect(external).toEqual([])
    await page.screenshot({ path: test.info().outputPath('familiar-emoji-phone.png') })
  } finally { await writer.leave(); await context.close() }
})

for (const member of [false, true]) test(`full reactions, clickable profiles and picker-only member packs (${member ? 'member' : 'non-member'})`, async ({ browser, baseURL }) => {
  const secret = generateSecretKey(), senderKey = generateSecretKey(), identity = localIdentity(senderKey)
  const context = await nostrTestDevice(browser, baseURL!, secret)
  await context.addInitScript(() => localStorage.setItem('kithmoot.profiles.enabled', 'true'))
  const relay = new URL('/__test-relay', baseURL); relay.protocol = 'wss:'
  const link = encodeRoomLink(baseURL!, { secret: generateRoomSecret(), name: 'Rich chat', relays: [relay.href], iceUrls: [] })
  let registryRequests = 0
  await context.route(CULT_REGISTRY, route => {
    registryRequests++; expect(route.request().headers()['authorization']).toBeUndefined()
    return route.fulfill({ json: { names: member ? { test: getPublicKey(secret) } : {} } })
  })
  let addressRequests = 0
  await context.route('https://profiles.example/.well-known/nostr.json?name=rowan', route => {
    addressRequests++; return route.abort()
  })
  const writer = await RoomAgent.join({ link, identity, relays: [TEST_RELAY_WS], name: 'Rowan', agent: false })
  try {
    const page = await context.newPage(); await signInNostrTestDevice(page, baseURL!)
    await openRoomUrl(page, link); await page.locator('#displayName').fill('Ada'); await page.locator('#join').click()
    await expect(page.locator('#roomArea')).toBeVisible()
    await writer.session.setRoomProfile({ event: finalizeEvent({
      kind: 0, created_at: Math.floor(Date.now() / 1000), tags: [],
      content: JSON.stringify({ name: 'Rowan', nip05: 'rowan@profiles.example' }),
    }, senderKey) })
    await writer.chat.send('Inline :600_spin: artwork')
    const row = page.locator('#chatLog .msg').filter({ hasText: 'Inline' }).first()
    // Receiving this local artwork is independent of membership and needs no registry request.
    await expect(row.locator('.cultEmoji img')).toBeVisible()
    await expectCurrentSrc(row.locator('.cultEmoji img'), /\/600-cult-cutout-64-[^/]+\.webp$/)
    await expect.poll(() => row.locator('.cultEmoji img').evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(32)
    await writer.chat.send(':600_spin:')
    const standalone = page.locator('#chatLog .cultSticker').last()
    await expectCultThumbnail(standalone.locator('img'), 112)
    await expect.poll(() => standalone.locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(100)
    expect(registryRequests).toBe(0)
    await page.locator('#emojiToggle').click(); await (await artworkSearch(page, 'Search emoji')).fill('600')
    const basic600 = FAMILIAR_ART.filter(item => item.keywords.includes('600')).length
    await expect(page.locator('.emojiGrid button')).toHaveCount(basic600)
    await page.getByRole('button', { name: 'Characters', exact: true }).click()
    await (await artworkSearch(page, 'Search emoji')).fill('600')
    await page.getByRole('button', { name: 'Unlock Nostr packs' }).click()
    await expect(page.locator('.chatArtPicker [role=status]')).toContainText(member ? 'unlocked' : 'No member packs')
    expect(registryRequests).toBe(1)
    await expect(page.locator('.emojiGrid button')).toHaveCount(basic600 + (member ? 8 : 0))
    if (member) await expectCultThumbnail(page.locator('.chatArtPicker').getByRole('button', { name: /:600_spin:/ }).locator('img'), 44)
    await page.getByRole('button', { name: 'Close emoji picker' }).click()
    if (member) {
      await row.getByRole('button', { name: 'React to message from Rowan', exact: true }).click()
      await page.getByRole('button', { name: 'More emoji reactions', exact: true }).click()
      await (await artworkSearch(page, 'Search emoji')).fill('600')
      await page.locator('.chatArtPicker').getByRole('button', { name: /:600_spin:/ }).click()
      await expectCultThumbnail(page.locator('.reactionFeedback img'), 72)
      await expect(page.locator('.reactionFeedback')).toHaveCount(0)
    }
    await row.getByRole('button', { name: 'React to message from Rowan', exact: true }).click()
    await page.getByRole('button', { name: 'More emoji reactions', exact: true }).click()
    await (await artworkSearch(page, 'Search emoji')).fill('unicorn')
    await page.getByRole('button', { name: '🦄 unicorn', exact: true }).click()
    const reaction = row.getByRole('button', { name: 'Remove 🦄 reaction, 1', exact: true })
    await expect(reaction).toHaveAttribute('aria-pressed', 'true')
    await expect.poll(() => writer.chat.messages().some(message => message.reaction?.emoji === '🦄' && message.reaction.active)).toBe(true)
    const bubble = await row.locator('.bubble').boundingBox(), chip = await reaction.boundingBox()
    // A reaction is a pill of its own, 26px on a fine pointer (44px to hit on
    // touch), under its bubble rather than over the bubble's lower edge (#458).
    expect(chip!.height).toBeGreaterThanOrEqual(26)
    expect(chip!.y).toBeGreaterThanOrEqual(bubble!.y + bubble!.height)
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value: string) => { (window as any).__copied = value } } }))
    await row.getByRole('button', { name: 'View details for Rowan' }).dispatchEvent('click')
    const card = page.getByRole('dialog', { name: 'Participant details' })
    await card.getByRole('button', { name: 'Copy npub', exact: true }).click()
    await expect(card.getByRole('button', { name: 'Copied npub' })).toBeVisible()
    expect(await page.evaluate(() => (window as any).__copied)).toMatch(/^npub1/)
    await expect(card.getByRole('button', { name: 'Copy NIP-05', exact: true })).toHaveCount(0)
    expect(addressRequests).toBe(0)
    await card.getByRole('button', { name: 'Close participant details', exact: true }).click()
    await openProfileSettings(page)
    await expect(page.locator('#verifyAddresses')).not.toBeChecked()
    await page.locator('#verifyAddresses').check(); await closeProfileSettings(page)
    await row.getByRole('button', { name: 'View details for Rowan' }).dispatchEvent('click')
    await expect(card.getByRole('button', { name: 'Copy NIP-05', exact: true })).toHaveCount(0)
    expect(addressRequests).toBe(0)
    await page.screenshot({ path: test.info().outputPath('participant-card.png') })
    await card.getByRole('button', { name: 'Message privately', exact: true }).click()
    await expect(page.locator('#status')).toContainText('Private conversation with Rowan', { timeout: 30_000 })
  } finally { await writer.leave(); await context.close() }
})

test('built-in GIF and stickers arrive locally on another client without uploads or storage consent', async ({ browser, baseURL }) => {
  const contexts = await Promise.all([
    browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: { width: 390, height: 844 }, hasTouch: true }),
    browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' }),
  ])
  const relay = new URL('/__test-relay', baseURL); relay.protocol = 'wss:'
  const external: string[] = [], uploads: string[] = [], wire: Event[] = []
  for (const context of contexts) {
    await context.routeWebSocket(url => url.href !== relay.href, socket => socket.close())
    await context.route('**/turn', route => route.fulfill({ status: 503, body: '' }))
    await context.route('**/upload', route => route.abort())
    context.on('request', request => {
      if (request.method() === 'PUT') uploads.push(request.url())
      const url = new URL(request.url()); if (url.protocol.startsWith('http') && url.origin !== new URL(baseURL!).origin) external.push(url.href)
    })
    context.on('page', page => page.on('websocket', socket => socket.on('framesent', frame => {
      try { const message = JSON.parse(String(frame.payload)); if (message[0] === 'EVENT') wire.push(message[1]) } catch { /* Binary or non-event frames do not publish messages. */ }
    })))
  }
  const link = encodeRoomLink(baseURL!, { secret: generateRoomSecret(), name: 'Local artwork room', relays: [relay.href], iceUrls: [] })
  const writer = await RoomAgent.join({ link, relays: [TEST_RELAY_WS], name: 'Rowan', agent: false })
  try {
    const [page, receiver] = await Promise.all(contexts.map(context => context.newPage()))
    for (const [client, name] of [[page!, 'Ada'], [receiver!, 'Bryn']] as const) {
      await openRoomUrl(client, link); await client.locator('#displayName').fill(name); await client.locator('#join').click()
      await expect(client.locator('#roomArea')).toBeVisible()
      // Nothing has been chosen on this device, so nothing is stored.
      expect(await client.evaluate(() => localStorage.getItem('kithmoot.file-storage.v1'))).toBeNull()
    }
    await openGIFs(page!)
    await (await artworkSearch(page!, 'Search GIFs and stickers')).fill('coffee')
    await page!.getByRole('button', { name: 'Preview Coffee.gif', exact: true }).click()
    await expect(page!.locator('#attachStaged .artworkChip')).toHaveCount(0)
    await page!.getByRole('button', { name: 'Add Coffee.gif', exact: true }).click()
    await expect(page!.getByRole('dialog', { name: 'GIFs and stickers' })).not.toBeVisible()
    await expect(page!.locator('#attachStaged .artworkChip')).toHaveCount(1)
    await expect(page!.locator('#chatInput')).toHaveValue('')
    expect(await page!.evaluate(() => localStorage.getItem('kithmoot.file-storage.v1'))).toBeNull()
    await page!.locator('#chatForm button[type=submit]').click()
    await expect.poll(() => writer.chat.messages().some(message => message.artwork?.[0]?.kind === 'gif')).toBe(true)
    const message = writer.chat.messages().find(message => message.artwork?.[0]?.kind === 'gif')!
    expect(message.text).toBe('GIF: Coffee')
    expect(message.attachments).toBeUndefined()
    expect(message.artwork).toEqual([{ pack: 'kithmoot-original-v1', id: 'coffee', kind: 'gif', sha256: ORIGINAL_ART.find(item => item.slug === 'coffee')!.gif!.sha256, label: 'Coffee' }])
    const coffeeAnimated = page!.locator('#chatLog .chatArtwork img'), coffeeStatic = receiver!.locator('#chatLog .chatArtwork img')
    await expect(coffeeAnimated).toHaveAttribute('src', '/j/chat-art/coffee.gif')
    await expect(coffeeStatic).toHaveAttribute('src', '/j/chat-art/coffee-animation.png')
    await expectCurrentSrc(coffeeAnimated, '/j/chat-art/coffee.animated.webp')
    await expectCurrentSrc(coffeeStatic, '/j/chat-art/coffee-animation.webp')
    await expect(coffeeStatic).toBeVisible()
    await expectPlayback(coffeeAnimated, true)
    await expectPlayback(coffeeStatic, false)
    await expect(receiver!.locator('#chatLog .text')).not.toContainText('GIF: Coffee')
    await receiver!.getByRole('button', { name: 'Expand Coffee.gif' }).click()
    const expandedCoffee = receiver!.getByRole('dialog', { name: 'Coffee.gif' }).locator('img')
    await expect(expandedCoffee).toHaveAttribute('src', /\/j\/chat-art\/coffee-animation\.png$/)
    await expectCurrentSrc(expandedCoffee, '/j/chat-art/coffee-animation.webp')
    await receiver!.getByRole('dialog', { name: 'Coffee.gif' }).getByRole('button', { name: 'Close', exact: true }).click()
    await page!.locator(`#chatLog .msg[data-message-id="${message.id}"] .messageMore`).click()
    await page!.locator('#messageActionPanel').getByRole('button', { name: 'Edit this message' }).click()
    await expect(page!.locator('#attachStaged .artworkChip')).toHaveCount(1)
    await expect(page!.locator('#chatInput')).toHaveValue('')
    await page!.locator('#chatInput').fill('Coffee break')
    await page!.locator('#chatForm button[type=submit]').click()
    await expect.poll(() => writer.chat.messages().some(edit => edit.replaces === message.id && edit.text === 'Coffee break')).toBe(true)
    expect(writer.chat.messages().find(edit => edit.replaces === message.id)!.artwork).toEqual(message.artwork)
    await expect(receiver!.locator('#chatLog')).toContainText('Coffee break')
    await expect(receiver!.locator('#chatLog .chatArtwork')).toHaveCount(1)
    await openGIFs(page!)
    await page!.getByRole('tab', { name: 'Stickers', exact: true }).click()
    await (await artworkSearch(page!, 'Search GIFs and stickers')).fill('facepalm')
    await page!.getByRole('button', { name: 'Add Facepalm.png', exact: true }).click()
    await page!.locator('#chatInput').fill('Not again')
    await page!.locator('#chatForm button[type=submit]').click()
    const facepalm = receiver!.locator('#chatLog .chatArtwork[data-artwork-id="facepalm"] img')
    await expect(facepalm).toHaveAttribute('src', '/j/chat-art/facepalm.png')
    await expectCurrentSrc(facepalm, '/j/chat-art/facepalm.webp')
    await expect(receiver!.locator('#chatLog')).toContainText('Not again')
    const unknown = { ...message.artwork![0]!, pack: 'future-pack', label: 'Future coffee' }
    await writer.chat.send('GIF: Future coffee', { artwork: [unknown] })
    await expect(receiver!.locator('#chatLog')).toContainText('GIF: Future coffee')
    await expect(receiver!.locator('#chatLog .chatArtwork')).toHaveCount(2)
    const donkeyArt = [['donkey-belly-laugh', 'Donkey belly laugh'], ['donkey-sideeye', 'Donkey side-eye'], ['donkey-facepalm', 'Donkey facepalm'], ['donkey-bitcoin', 'Donkey Bitcoin']] as const
    for (const [slug, title] of donkeyArt) {
      await openGIFs(page!)
      await (await artworkSearch(page!, 'Search GIFs and stickers')).fill(title)
      await page!.getByRole('button', { name: `Add ${title}.gif`, exact: true }).click()
      await page!.locator('#chatForm button[type=submit]').click()
      await expect.poll(() => writer.chat.messages().some(sent => sent.artwork?.[0]?.id === slug)).toBe(true)
      const sent = writer.chat.messages().find(sent => sent.artwork?.[0]?.id === slug)!
      expect(sent.attachments).toBeUndefined()
      expect(sent.artwork![0]!.sha256).toBe(ORIGINAL_ART.find(item => item.slug === slug)!.gif!.sha256)
      const animated = page!.locator(`#chatLog .chatArtwork[data-artwork-id="${slug}"] img`), still = receiver!.locator(`#chatLog .chatArtwork[data-artwork-id="${slug}"] img`)
      await expect(animated).toHaveAttribute('src', `/j/chat-art/${slug}.gif`)
      await expect(still).toHaveAttribute('src', `/j/chat-art/${slug}.png`)
      await expectCurrentSrc(animated, `/j/chat-art/${slug}.animated.webp`)
      await expectCurrentSrc(still, `/j/chat-art/${slug}.webp`)
      await expect(still).toBeVisible()
      await expectPlayback(animated, true)
      await expectPlayback(still, false)
    }
    expect(uploads).toEqual([]); expect(external).toEqual([])
    expect(wire.some(event => event.kind === 1063)).toBe(false)
    const chatEvents = wire.filter(event => event.kind === KINDS.CHAT)
    expect(chatEvents.length).toBeGreaterThanOrEqual(2)
    for (const event of chatEvents) {
      expect(event.content).not.toContain('kithmoot-original-v1')
      for (const id of ['coffee', ...donkeyArt.map(([slug]) => slug)]) expect(JSON.stringify(event.tags)).not.toContain(id)
      expect(JSON.stringify(event)).not.toContain(message.artwork![0]!.sha256)
    }
    await page!.screenshot({ path: test.info().outputPath('local-gif-phone.png') })
    await receiver!.screenshot({ path: test.info().outputPath('local-artwork-received.png') })
  } finally { await writer.leave(); await Promise.all(contexts.map(context => context.close())) }
})

test('WebP load failures recover to the pinned original GIF and PNG', async ({ browser, baseURL }) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block' })
  const relay = new URL('/__test-relay', baseURL); relay.protocol = 'wss:'
  await context.routeWebSocket(url => url.href !== relay.href, socket => socket.close())
  await context.route('**/turn', route => route.fulfill({ status: 503, body: '' }))
  await context.route(/\/chat-art\/(?:coffee\.animated|facepalm)\.webp$/, route => route.abort())
  const link = encodeRoomLink(baseURL!, { secret: generateRoomSecret(), name: 'Artwork fallback', relays: [relay.href], iceUrls: [] })
  const writer = await RoomAgent.join({ link, relays: [TEST_RELAY_WS], name: 'Rowan', agent: false })
  try {
    const page = await context.newPage(); await openRoomUrl(page, link)
    await page.locator('#displayName').fill('Ada'); await page.locator('#join').click()
    await expect(page.locator('#roomArea')).toBeVisible()
    const coffee = ORIGINAL_ART.find(item => item.slug === 'coffee')!, facepalm = ORIGINAL_ART.find(item => item.slug === 'facepalm')!
    await writer.chat.send('GIF: Coffee; Sticker: Facepalm', { artwork: [
      { pack: 'kithmoot-original-v1', id: 'coffee', kind: 'gif', sha256: coffee.gif!.sha256, label: 'Coffee' },
      { pack: 'kithmoot-original-v1', id: 'facepalm', kind: 'sticker', sha256: facepalm.png.sha256, label: 'Facepalm' },
    ] })
    const coffeeImage = page.locator('#chatLog .chatArtwork[data-artwork-id="coffee"] img'), facepalmImage = page.locator('#chatLog .chatArtwork[data-artwork-id="facepalm"] img')
    await expect(coffeeImage).toHaveAttribute('src', '/j/chat-art/coffee.gif')
    await expect(facepalmImage).toHaveAttribute('src', '/j/chat-art/facepalm.png')
    await expectCurrentSrc(coffeeImage, '/j/chat-art/coffee.gif')
    await expectCurrentSrc(facepalmImage, '/j/chat-art/facepalm.png')
    await coffeeImage.evaluate(async (image: HTMLImageElement) => { await image.decode() })
    await facepalmImage.evaluate(async (image: HTMLImageElement) => { await image.decode() })
    await page.getByRole('button', { name: 'Expand Coffee.gif', exact: true }).click()
    await expectCurrentSrc(page.getByRole('dialog', { name: 'Coffee.gif' }).locator('img'), '/j/chat-art/coffee.gif')
  } finally { await writer.leave(); await context.close() }
})

test('600 artwork selects responsive candidates in a high-DPR context', async ({ browser, baseURL }) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block', deviceScaleFactor: 2, viewport: { width: 390, height: 844 } })
  const relay = new URL('/__test-relay', baseURL); relay.protocol = 'wss:'
  await context.routeWebSocket(url => url.href !== relay.href, socket => socket.close())
  await context.route('**/turn', route => route.fulfill({ status: 503, body: '' }))
  const link = encodeRoomLink(baseURL!, { secret: generateRoomSecret(), name: 'Responsive artwork', relays: [relay.href], iceUrls: [] })
  const writer = await RoomAgent.join({ link, relays: [TEST_RELAY_WS], name: 'Rowan', agent: false })
  try {
    const page = await context.newPage(); await openRoomUrl(page, link)
    await page.locator('#displayName').fill('Ada'); await page.locator('#join').click()
    await expect(page.locator('#roomArea')).toBeVisible()
    await writer.chat.send('Inline :600_spin: artwork')
    const inline = page.locator('#chatLog .msg').filter({ hasText: 'Inline' }).locator('.cultEmoji img')
    await expectCurrentSrc(inline, /\/600-cult-cutout-64-[^/]+\.webp$/)
    await expect.poll(() => inline.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(32)
    await writer.chat.send(':600_spin:')
    const standalone = page.locator('#chatLog .cultSticker').last().locator('img')
    await expectCurrentSrc(standalone, /\/600-cult-cutout-256-[^/]+\.webp$/)
    await expect.poll(() => standalone.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(100)
  } finally { await writer.leave(); await context.close() }
})

test('chat becomes available offline before the optional artwork pack downloads', async ({ browser }) => {
  test.setTimeout(300_000)
  const app = await staticAppServer()
  const context = await browser.newContext({ serviceWorkers: 'allow' })
  const external: string[] = []
  await context.routeWebSocket(/.*/, socket => socket.close())
  context.on('request', request => {
    const url = new URL(request.url())
    if (url.protocol.startsWith('http') && url.origin !== new URL(app.base).origin) external.push(url.href)
  })
  try {
    const page = await context.newPage()
    await page.goto(app.base)
    await page.evaluate(async () => { await navigator.serviceWorker.ready })
    await page.reload()
    await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true)
    await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller?.state)).toBe('activated')
    await expect(page.locator('#home')).toBeVisible()
    await page.waitForLoadState('networkidle')
    const initial = await page.evaluate(async () => {
      const names = await caches.keys()
      const urls = (await Promise.all(names.filter(n => n.startsWith('workbox-precache-')).map(async n =>
        (await (await caches.open(n)).keys()).map(k => k.url)))).flat()
      return urls.filter(url => /\/(chat-art|emoji)\/.*\.webp/.test(url))
    })
    expect(initial).toEqual([])
    // The pack is every public output in the artwork receipt, so its size
    // follows the artwork rather than a number that goes stale.
    const receipt = JSON.parse(await readFile(new URL('../artwork/derivatives-v1.json', import.meta.url), 'utf8')) as { outputs: Array<{ output: { path: string; bytes: number; sha256: string } }> }
    const packFiles = receipt.outputs.map(entry => entry.output).filter(output => output.path.startsWith('app/public/'))
    expect(packFiles.length).toBeGreaterThan(4)
    app.allowArtwork(4)
    await openSettings(page, 'Display')
    await page.locator('#saveOfflineArtwork').click()
    await expect(page.locator('#offlineArtworkStatus')).toContainText('download paused')
    const savedCount = () => page.evaluate(async () => (await (await caches.open('kithmoot-display-artwork-v1')).keys()).length)
    expect(await savedCount()).toBe(4)
    app.setAvailable(false)
    expect((await fetch(app.base)).status).toBe(503)
    await page.reload()
    await expect(page.locator('#home')).toBeVisible()
    expect(await savedCount()).toBe(4)
    app.setAvailable(true)
    // Only the remaining files can be downloaded. Fetching any saved file a
    // second time would exhaust this allowance before the pack completes.
    app.allowArtwork(packFiles.length - 4)
    await openSettings(page, 'Display')
    await page.locator('#saveOfflineArtwork').click()
    await expect(page.locator('#offlineArtworkStatus')).toContainText('complete artwork pack is saved', { timeout: 120_000 })
    // WebKit's offline emulation rejects even literal worker responses:
    // https://github.com/microsoft/playwright/issues/42775
    // Stopping the origin proves the real outage path in every browser.
    await app.close()
    await expect(fetch(app.base)).rejects.toThrow()
    await page.reload()
    const checks = packFiles.map(output => ({
      path: output.path,
      url: new URL(output.path.slice('app/public/'.length), app.base).href,
      bytes: output.bytes,
      sha256: output.sha256,
    }))
    const failures = await page.evaluate(async checks => {
      const failures: string[] = []
      const cache = await caches.open('kithmoot-display-artwork-v1')
      const hex = (bytes: ArrayBuffer): string => [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('')
      for (let start = 0; start < checks.length; start += 8) {
        await Promise.all(checks.slice(start, start + 8).map(async check => {
          try {
            const response = await cache.match(check.url, { ignoreSearch: true })
            if (!response) throw new Error('missing from downloaded pack')
            if (!(response.headers.get('content-type') ?? '').includes('image/webp')) throw new Error(`MIME ${response.headers.get('content-type')}`)
            const bytes = await response.arrayBuffer()
            if (bytes.byteLength !== check.bytes) throw new Error(`bytes ${bytes.byteLength}, expected ${check.bytes}`)
            const digest = await crypto.subtle.digest('SHA-256', bytes)
            if (hex(digest) !== check.sha256) throw new Error('SHA-256 mismatch')
          } catch (error) { failures.push(`${check.path}: ${error instanceof Error ? error.message : String(error)}`) }
        }))
      }
      return failures
    }, checks)
    expect(failures).toEqual([])
    const representatives = [new URL('chat-art/coffee.animated.webp', app.base).href, new URL('emoji/happy.webp', app.base).href]
    const rendered = await page.evaluate(async paths => {
      let thumbnail = ''
      for (const name of await caches.keys()) {
        if (!name.startsWith('workbox-precache-')) continue
        const cache = await caches.open(name)
        for (const request of await cache.keys()) if (/\/600-moon-64-[^/]+\.webp/.test(request.url)) thumbnail = request.url
      }
      if (!thumbnail) throw new Error('The hashed 600 thumbnail is not precached.')
      const rendered: Array<{ src: string; width: number }> = []
      for (const path of [...paths, thumbnail]) {
        const image = new Image(), ready = new Promise<void>((resolve, reject) => {
          image.addEventListener('load', () => resolve(), { once: true })
          image.addEventListener('error', () => reject(new Error('image load failed')), { once: true })
        })
        image.width = 64; image.height = 64; image.src = path
        document.body.append(image)
        await ready
        rendered.push({ src: image.currentSrc, width: image.naturalWidth })
      }
      return rendered
    }, representatives)
    expect(rendered).toHaveLength(3)
    expect(rendered.every(image => image.width > 0 && image.src.includes('.webp'))).toBe(true)
    expect(external).toEqual([])
  } finally { await app.close(); await context.close() }
})

for (const size of [{ width: 390, height: 844 }, { width: 1280, height: 800 }, { width: 844, height: 390 }]) test(`composer artwork tray keeps browsing and draft usable at ${size.width}x${size.height}`, async ({ browser, baseURL }) => {
  const touch = size.width === 390 || size.height === 390
  const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: size, hasTouch: touch })
  const relay = new URL('/__test-relay', baseURL); relay.protocol = 'wss:'
  await context.routeWebSocket(url => url.href !== relay.href, socket => socket.close())
  await context.route('**/turn', route => route.fulfill({ status: 503, body: '' }))
  const link = encodeRoomLink(baseURL!, { secret: generateRoomSecret(), name: 'Artwork tray', relays: [relay.href], iceUrls: [] })
  try {
    const page = await context.newPage(); await openRoomUrl(page, link)
    await page.locator('#displayName').fill('Ada'); await page.locator('#join').click()
    await expect(page.locator('#roomArea')).toBeVisible()
    const input = page.locator('#chatInput')
    if (size.width === 390) expect((await input.boundingBox())!.width).toBeGreaterThan(180)
    await input.fill('hello world')
    await input.evaluate((field: HTMLTextAreaElement) => field.setSelectionRange(6, 6))
    await page.locator('#emojiToggle').click()
    const picker = page.locator('.chatArtPicker')
    await expect(picker).toBeVisible()
    if (touch) expect(await picker.evaluate(element => document.activeElement?.tagName !== 'INPUT' && document.activeElement?.tagName !== 'TEXTAREA' && element.contains(document.activeElement))).toBe(true)
    await page.locator('.emojiGrid button').filter({ has: page.locator('.familiarEmoji', { hasText: '👍' }) }).first().click()
    await page.locator('.emojiGrid button').filter({ has: page.locator('.familiarEmoji', { hasText: '👎' }) }).first().click()
    await expect(picker).toBeVisible()
    await expect(input).toHaveValue('hello 👍👎world')
    await page.screenshot({ path: test.info().outputPath(`art-tray-${size.width}x${size.height}.png`) })
    const close = page.getByRole('button', { name: 'Close emoji picker', exact: true })
    const before = await close.boundingBox()
    await picker.locator('.chatArtPickerScroll').evaluate(element => { element.scrollTop = element.scrollHeight })
    expect(await picker.locator('.chatArtPickerScroll').evaluate(element => element.scrollTop)).toBeGreaterThan(0)
    await expect(close).toBeVisible()
    const after = await close.boundingBox()
    expect(Math.abs(after!.y - before!.y)).toBeLessThan(2)
    const bounds = await picker.boundingBox()
    expect(bounds!.x).toBeGreaterThanOrEqual(0)
    expect(bounds!.y).toBeGreaterThanOrEqual(0)
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(size.width + 1)
    expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(size.height + 1)
    await close.click()
    await expect(input).toHaveValue('hello 👍👎world')
    await expect(input).toBeFocused()
    await page.keyboard.type('!')
    await expect(input).toHaveValue('hello 👍👎!world')
    await page.keyboard.press('Backspace')
    await page.locator('#emojiToggle').click()
    const recents = picker.getByRole('button', { name: 'Recents', exact: true })
    if (!(await recents.isVisible())) await picker.getByRole('button', { name: 'Emoji collections', exact: true }).click()
    await recents.click()
    await expect(picker.locator('.emojiGrid button')).toHaveCount(2)
    await picker.getByRole('tab', { name: 'Stickers', exact: true }).click()
    // Stickers offer every original; GIFs only the animated ones.
    await expect(picker.locator('.chatArtPickerMediaCard')).toHaveCount(ORIGINAL_ART.length)
    await picker.getByRole('tab', { name: 'GIFs', exact: true }).click()
    await expect(picker.locator('.chatArtPickerMediaCard')).toHaveCount(ORIGINAL_ART.filter(item => item.animated).length)
    const preview = picker.getByRole('button', { name: 'Preview Coffee.gif', exact: true })
    await preview.click()
    await expect(picker.locator('.chatArtPickerPreview img')).toHaveAttribute('src', /\/chat-art\/coffee\.gif$/)
    await expectCurrentSrc(picker.locator('.chatArtPickerPreview img'), '/j/chat-art/coffee.animated.webp')
    await expect(input).toHaveValue('hello 👍👎world')
    await expect(page.locator('#attachStaged .attachChip')).toHaveCount(0)
    await picker.getByRole('button', { name: 'Back to choices', exact: true }).click()
    await expect(preview).toBeFocused()
    await picker.getByRole('button', { name: 'Close media picker', exact: true }).click()
    await expect(input).toHaveValue('hello 👍👎world')
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  } finally { await context.close() }
})
