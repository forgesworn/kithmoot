import { expect, test, type Page } from '@playwright/test'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { encrypt, getConversationKey } from 'nostr-tools/nip44'
import { encodeRoomLink } from '../src/link.js'
import { deriveRoom, generateRoomSecret } from '../src/room.js'
import { NostrRelayPool } from '../src/relay-pool.js'
import { accountDevice, signInAccount } from './nostr-account.js'
import { TEST_RELAY_WS } from './relays.js'

test('chat groups, artwork, group order, assignments and pins mirror another signed-in device', async ({ browser, baseURL }) => {
  test.setTimeout(90_000)
  const secret = generateSecretKey()
  const account = getPublicKey(secret)
  const key = getConversationKey(secret, account)
  const relay = new NostrRelayPool([TEST_RELAY_WS])
  const first = await accountDevice(browser, baseURL!, secret)
  const second = await accountDevice(browser, baseURL!, secret)
  const manage = (page: Page) => page.getByRole('button', { name: 'Manage chat groups' })
  const bars = (page: Page) => page.locator('#roomList .chatGroupBar > span:first-child')
  const dialog = (page: Page) => page.getByRole('dialog', { name: 'Chat groups' })
  try {
    for (const name of ['River', 'Garden']) {
      const roomSecret = generateRoomSecret(), { roomId } = deriveRoom(roomSecret)
      const at = Math.floor(Date.now() / 1000)
      const link = encodeRoomLink(baseURL!, { secret: roomSecret, name, relays: [], iceUrls: [] })
      await relay.publish(finalizeEvent({ kind: 30078, created_at: at,
        tags: [['d', 'kithmoot.rooms.v1.' + crypto.randomUUID()], ['l', 'kithmoot.rooms.v1']],
        content: encrypt(JSON.stringify({ roomId, at: at * 1000, room: { roomId, openedAt: at, name, link } }), key),
      }, secret))
    }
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
