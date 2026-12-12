import { test, expect } from '@playwright/test'
import { encodeRoomLink } from '../src/link.js'
import { generateRoomSecret } from '../src/room.js'

test('a room member can post a poll, vote in chat, change their vote and share the results', async ({ browser, baseURL }) => {
  const relay = new URL('/__test-relay', baseURL)
  relay.protocol = 'wss:'
  const link = encodeRoomLink(baseURL!, { secret: generateRoomSecret(), name: 'Poll workshop', relays: [relay.href], iceUrls: [] })
  const desktop = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block' })
  const phone = await browser.newContext({
    ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: { width: 390, height: 844 }, hasTouch: true,
  })
  try {
    for (const context of [desktop, phone]) {
      await context.routeWebSocket(url => url.href !== relay.href, ws => ws.close())
      await context.route('**/turn', route => route.fulfill({ status: 503, body: '' }))
    }
    const ada = await desktop.newPage()
    const rowan = await phone.newPage()
    await ada.addInitScript(() => {
      Object.defineProperty(navigator, 'canShare', { value: () => true })
      Object.defineProperty(navigator, 'share', { value: async ({ text }: ShareData) => {
        document.body.dataset.sharedPoll = text
      } })
    })
    await Promise.all([ada.goto(link), rowan.goto(link)])
    for (const [page, name] of [[ada, 'Ada'], [rowan, 'Rowan']] as const) {
      await page.locator('#displayName').fill(name)
      await page.locator('#join').click()
    }

    // On a phone the composer row keeps room to type: Poll… is under +.
    await expect(rowan.locator('#chatInput')).toBeVisible()
    await expect(rowan.getByRole('button', { name: 'Create a poll' })).toBeHidden()
    const composerMenu = rowan.getByRole('button', { name: 'Add a file or poll', exact: true })
    await expect(composerMenu).toHaveAttribute('aria-haspopup', 'menu')
    await expect(composerMenu).toHaveAttribute('data-tip', 'Add a file or poll')
    await composerMenu.click()
    await expect(rowan.getByRole('menuitem')).toHaveText(['Photo or file…', 'Poll…'])
    await rowan.getByRole('menuitem', { name: 'Poll…' }).click()
    const phoneDialog = rowan.getByRole('dialog', { name: 'Create a poll' })
    await expect(phoneDialog).toBeVisible()
    await phoneDialog.getByRole('button', { name: 'Add option' }).click()
    const focusedOption = phoneDialog.getByRole('textbox', { name: 'Option 3' })
    await expect(focusedOption).toBeFocused()

    // The iOS keyboard shrinks and can move the visual viewport while the layout viewport stays full-height.
    await rowan.evaluate(() => {
      const viewport = window.visualViewport!
      Object.defineProperty(viewport, 'height', { configurable: true, value: 285 })
      Object.defineProperty(viewport, 'offsetTop', { configurable: true, value: 104 })
      viewport.dispatchEvent(new Event('resize'))
    })

    await rowan.setViewportSize({ width: 800, height: 390 })
    await expect(rowan.getByRole('button', { name: 'Add a file', exact: true })).toBeVisible()
    await expect(rowan.getByRole('button', { name: 'Create a poll' })).toBeVisible()
    await rowan.setViewportSize({ width: 390, height: 844 })
    await expect(composerMenu).toBeVisible()
    await expect(rowan.getByRole('button', { name: 'Create a poll' })).toBeHidden()
    const phoneSubmit = phoneDialog.getByRole('button', { name: 'Post poll' })
    await expect.poll(async () => {
      const [submitBounds, fieldBounds] = await Promise.all([phoneSubmit.boundingBox(), focusedOption.boundingBox()])
      return !!submitBounds && !!fieldBounds && fieldBounds.y >= 104
        && fieldBounds.y + fieldBounds.height <= submitBounds.y && submitBounds.y + submitBounds.height <= 389
    }).toBe(true)
    expect(await phoneDialog.locator('.chatPollEditor').evaluate(editor => editor.scrollHeight > editor.clientHeight)).toBe(true)

    await rowan.keyboard.press('Escape')
    await expect(phoneDialog).toBeHidden()
    await rowan.evaluate(() => {
      const viewport = window.visualViewport!
      Reflect.deleteProperty(viewport, 'height')
      Reflect.deleteProperty(viewport, 'offsetTop')
      viewport.dispatchEvent(new Event('resize'))
    })
    await expect(ada.getByRole('button', { name: 'Create a poll' })).toBeVisible()

    await ada.locator('#chatInput').fill('A separate draft')
    await ada.getByRole('button', { name: 'Create a poll' }).click()
    const dialog = ada.getByRole('dialog', { name: 'Create a poll' })
    await dialog.getByRole('textbox', { name: 'Question' }).fill('Where should we meet?')
    await dialog.getByRole('button', { name: 'Use Yes and No' }).click()
    await expect(dialog.getByRole('textbox', { name: 'Option 1' })).toHaveValue('Yes')
    await expect(dialog.getByRole('textbox', { name: 'Option 2' })).toHaveValue('No')
    await dialog.getByRole('textbox', { name: 'Option 1' }).fill('Library')
    await dialog.getByRole('textbox', { name: 'Option 2' }).fill('Park')
    await dialog.getByRole('button', { name: 'Add option' }).click()
    await dialog.getByRole('textbox', { name: 'Option 3' }).fill('Cafe')
    await dialog.getByRole('button', { name: 'Post poll' }).click()
    await expect(dialog).toBeHidden()
    await expect(ada.locator('#chatInput')).toHaveValue('A separate draft')

    const poll = (page: typeof ada) => page.getByRole('region', { name: 'Poll: Where should we meet?' })
    await rowan.bringToFront()
    await poll(rowan).getByRole('button', { name: 'Cafe 0 votes' }).click()
    await expect(poll(rowan).getByRole('button', { name: 'Cafe 1 vote' })).toHaveAttribute('aria-pressed', 'true')
    await expect(poll(ada).getByRole('button', { name: 'Cafe 1 vote' })).toHaveAttribute('aria-pressed', 'false')
    await expect(poll(rowan)).toContainText('1 vote total')
    await expect(poll(rowan).getByRole('button', { name: 'Cafe 1 vote' }).locator('.chatPollMeter'))
      .toHaveCSS('--vote-share', '100%')
    await expect(poll(rowan).getByRole('button', { name: 'Library 0 votes' }).locator('.chatPollMeter'))
      .toHaveCSS('--vote-share', '0%')
    const fitsWithinChat = await poll(rowan).evaluate(card => {
      const chat = card.closest('#chatLog')
      if (!chat) return false
      const { left, right } = card.getBoundingClientRect()
      const bounds = chat.getBoundingClientRect()
      return card.scrollWidth <= card.clientWidth && left >= bounds.left && right <= bounds.right
    })
    expect(fitsWithinChat).toBe(true)
    await poll(rowan).getByRole('button', { name: 'Park 0 votes' }).click()
    await expect(poll(ada).getByRole('button', { name: 'Park 1 vote' })).toBeVisible()
    await expect(poll(ada).getByRole('button', { name: 'Cafe 0 votes' })).toBeVisible()
    await expect(ada.locator('#chatLog')).not.toContainText('Voted in a room poll.')

    await ada.bringToFront()
    await poll(ada).getByRole('button', { name: 'Share results' }).click()
    await expect(ada.locator('body')).toHaveAttribute('data-shared-poll',
      'Where should we meet?\nLibrary: 0\nPark: 1\nCafe: 0\nResults from the votes loaded in chat.')
  } finally {
    await Promise.all([desktop.close(), phone.close()])
  }
})
