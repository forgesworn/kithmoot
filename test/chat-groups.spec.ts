import { expect, test, type Locator, type Page } from '@playwright/test'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { encrypt, getConversationKey } from 'nostr-tools/nip44'
import { encodeRoomLink } from '../src/link.js'
import { deriveRoom, generateRoomSecret } from '../src/room.js'
import { NostrRelayPool } from '../src/relay-pool.js'
import { accountDevice, signInAccount } from './nostr-account.js'
import { TEST_RELAY_WS } from './relays.js'

async function publishChat(relay: NostrRelayPool, baseURL: string, secret: Uint8Array, name: string): Promise<void> {
  const account = getPublicKey(secret), key = getConversationKey(secret, account)
  const roomSecret = generateRoomSecret(), { roomId } = deriveRoom(roomSecret)
  const at = Math.floor(Date.now() / 1000)
  const link = encodeRoomLink(baseURL, { secret: roomSecret, name, relays: [], iceUrls: [] })
  await relay.publish(finalizeEvent({ kind: 30078, created_at: at,
    tags: [['d', 'kithmoot.rooms.v1.' + crypto.randomUUID()], ['l', 'kithmoot.rooms.v1']],
    content: encrypt(JSON.stringify({ roomId, at: at * 1000, room: { roomId, openedAt: at, name, link } }), key),
  }, secret))
}

test('chat groups, artwork, group order, assignments and pins mirror another signed-in device', async ({ browser, baseURL }) => {
  test.setTimeout(90_000)
  const secret = generateSecretKey()
  const relay = new NostrRelayPool([TEST_RELAY_WS])
  const first = await accountDevice(browser, baseURL!, secret)
  const second = await accountDevice(browser, baseURL!, secret)
  const manage = (page: Page) => page.getByRole('button', { name: 'Manage chat groups' })
  const bars = (page: Page) => page.locator('#roomList .chatGroupBar > span:first-child')
  const dialog = (page: Page) => page.getByRole('dialog', { name: 'Chat groups' })
  try {
    for (const name of ['River', 'Garden']) await publishChat(relay, baseURL!, secret, name)
    const a = await first.newPage(), b = await second.newPage()
    await Promise.all([signInAccount(a, baseURL!), signInAccount(b, baseURL!)])
    await expect(a.getByRole('button', { name: 'Open River' })).toBeVisible()
    await expect(b.getByRole('button', { name: 'Open Garden' })).toBeVisible()
    await manage(a).click()
    for (const group of ['Work', 'Friends']) {
      await dialog(a).getByLabel('Group name').fill(group)
      await dialog(a).getByRole('button', { name: 'Add group' }).click()
    }
    await expect(bars(b)).toHaveText(['Work', 'Friends'])
    await dialog(a).getByRole('button', { name: 'Move Friends up' }).click()
    await dialog(a).getByRole('button', { name: 'Customise Friends' }).click()
    await dialog(a).getByLabel('Group name').fill('Close friends')
    await dialog(a).getByLabel('Background').fill('#19324d')
    await dialog(a).getByLabel('Text', { exact: true }).fill('#e0f0fc')
    const png = await a.evaluate(() => {
      const canvas = document.createElement('canvas')
      canvas.width = 80; canvas.height = 32
      const draw = canvas.getContext('2d')!
      draw.fillStyle = '#273a51'; draw.fillRect(0, 0, 80, 32)
      return canvas.toDataURL().split(',')[1]
    })
    await dialog(a).getByLabel('Header image').setInputFiles({ name: 'header.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') })
    await expect(dialog(a).getByRole('button', { name: 'Remove image' })).toBeVisible()
    await dialog(a).getByRole('button', { name: 'Save group' }).click()
    await dialog(a).getByRole('button', { name: 'Done' }).click()
    await expect(bars(b)).toHaveText(['Close friends', 'Work'])
    const styled = b.getByRole('button', { name: 'Close friends' })
    await expect(styled).toHaveCSS('background-color', 'rgb(25, 50, 77)')
    await expect(styled).toHaveCSS('color', 'rgb(224, 240, 252)')
    await expect(styled).toHaveCSS('background-image', /data:image\//)

    await a.getByRole('button', { name: 'More for River' }).click()
    await a.getByRole('menuitem', { name: 'Move to group…' }).click()
    await a.getByLabel('Destination group').selectOption({ label: 'Close friends' })
    await a.getByRole('button', { name: 'Move chat' }).click()
    await expect(styled.locator('xpath=ancestor::li/following-sibling::li[1]')).toContainText('River')
    await a.getByRole('button', { name: 'More for River' }).click()
    await a.getByRole('menuitem', { name: 'Pin', exact: true }).click()
    await expect(b.locator('#roomList').locator('li').first()).toHaveText('Pinned')
    await expect(b.locator('#roomList .roomName').first()).toHaveText('River')

    await b.reload()
    await expect(bars(b)).toHaveText(['Close friends', 'Work'])
    await expect(b.locator('#roomList .roomName').first()).toHaveText('River')
  } finally {
    await Promise.all([first.close(), second.close()])
    relay.close()
  }
})

async function midpoint(locator: Locator): Promise<{ x: number; y: number }> {
  let midpoint: { x: number; y: number } = { x: 0, y: 0 }
  await expect(async () => {
    await locator.scrollIntoViewIfNeeded({ timeout: 1_000 })
    const bounds = await locator.boundingBox({ timeout: 1_000 })
    expect(bounds).not.toBeNull()
    if (bounds) {
      midpoint = { x: Math.round(bounds.x + bounds.width / 2), y: Math.round(bounds.y + bounds.height / 2) }
    }
  }).toPass({ timeout: 5_000 })
  return midpoint
}

async function dragChat(page: Page, from: Locator, to: Locator, feedback: string): Promise<void> {
  const start = await midpoint(from), end = await midpoint(to)
  await page.mouse.move(start.x, start.y)
  await page.mouse.down()
  await page.mouse.move(end.x, end.y, { steps: 8 })
  await expect(page.locator('.chatDragGhost')).toHaveText(feedback)
  await page.mouse.up()
  await expect(page.locator('.chatDragGhost')).toHaveCount(0)
}

test('dragging to a collapsed group moves the chat and dropping on another chat groups both across devices', async ({ browser, browserName, baseURL }) => {
  test.setTimeout(90_000)
  const secret = generateSecretKey()
  const relay = new NostrRelayPool([TEST_RELAY_WS])
  const first = await accountDevice(browser, baseURL!, secret)
  const second = await accountDevice({ newContext: options => browser.newContext({ ...options, hasTouch: browserName === 'chromium' }) }, baseURL!, secret)
  const open = (page: Page, name: string) => page.getByRole('button', { name: 'Open ' + name, exact: true })
  const header = (page: Page, name: string) => page.locator('#roomList .chatGroupBar').getByText(name, { exact: true })
  const pinned = (page: Page) => page.locator('#roomList > li').first()
  try {
    for (const name of ['River', 'Garden', 'Orchard']) await publishChat(relay, baseURL!, secret, name)
    const a = await first.newPage(), b = await second.newPage()
    await Promise.all([signInAccount(a, baseURL!), signInAccount(b, baseURL!)])
    await expect(open(a, 'Orchard')).toBeVisible()
    await expect(open(b, 'Garden')).toBeVisible()
    await a.getByRole('button', { name: 'Manage chat groups' }).click()
    await a.getByRole('dialog', { name: 'Chat groups' }).getByLabel('Group name').fill('Work')
    await a.getByRole('button', { name: 'Add group' }).click()
    await a.getByRole('button', { name: 'Done' }).click()
    await header(a, 'Work').click()
    await dragChat(a, open(a, 'River'), header(a, 'Work'), 'Move to Work')
    await expect(header(b, 'Work').locator('xpath=ancestor::li/following-sibling::li[1]')).toContainText('River')

    await a.getByRole('button', { name: 'More for River' }).click()
    await a.getByRole('menuitem', { name: 'Pin', exact: true }).click()
    await expect(pinned(b)).toHaveText('Pinned')

    await dragChat(a, open(a, 'River'), open(a, 'Garden'), 'Create group with Garden')
    const prompt = a.getByRole('dialog', { name: 'New chat group' })
    await expect(prompt.getByLabel('Group name')).toBeFocused()
    await prompt.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(prompt).toBeHidden()
    await expect(a.locator('#roomList .chatGroupBar')).toHaveCount(1)

    const grip = b.getByRole('button', { name: 'Move Orchard to a chat group' })
    if (browserName === 'chromium') {
      const cdp = await second.newCDPSession(b)
      const start = await midpoint(grip), end = await midpoint(open(b, 'Garden'))
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [end] })
      await expect(b.locator('.chatDragGhost')).toHaveText('Create group with Garden')
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    } else {
      await dragChat(b, grip, open(b, 'Garden'), 'Create group with Garden')
    }
    const create = b.getByRole('dialog', { name: 'New chat group' })
    await expect(create).toContainText('Orchard · Garden')
    await create.getByLabel('Group name').fill('Growing')
    await create.getByRole('button', { name: 'Create group' }).click()
    await expect(header(a, 'Growing').locator('xpath=ancestor::li/following-sibling::li[1]')).toContainText(/Garden|Orchard/)
    await expect(header(a, 'Growing').locator('xpath=ancestor::li/following-sibling::li[2]')).toContainText(/Garden|Orchard/)
    await expect(pinned(a)).toHaveText('Pinned')
    await expect(a.locator('#roomList .roomName').first()).toHaveText('River')

    await a.reload()
    await expect(header(a, 'Growing').locator('xpath=ancestor::button/span[2]')).toHaveText('2 ▾')
    await expect(a.locator('#roomList .roomName').first()).toHaveText('River')

    await a.getByRole('button', { name: 'Move River to a chat group' }).press('Enter')
    await a.getByLabel('Destination group').selectOption('new')
    await a.getByRole('button', { name: 'Move chat' }).press('Enter')
    await a.getByRole('combobox', { name: 'Other chat', exact: true }).selectOption({ label: 'Orchard' })
    await a.getByRole('button', { name: 'Continue', exact: true }).press('Enter')
    await expect(prompt).toContainText('River · Orchard')
    await expect(prompt.getByLabel('Group name')).toBeFocused()
    await a.keyboard.press('Escape')
    await expect(prompt).toBeHidden()
  } finally {
    await Promise.all([first.close(), second.close()])
    relay.close()
  }
})
