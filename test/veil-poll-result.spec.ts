import { readFile } from 'node:fs/promises'
import { test, expect } from '@playwright/test'
import { finalizeEvent, generateSecretKey, getPublicKey, type Event, type EventTemplate } from 'nostr-tools/pure'
import { pollResultUrl } from '../app/src/veil-poll-result.js'

const result = { question: 'Approve the café agenda?', ayes: 6, noes: 2, closesAt: 1796810000 }

test('a moderator can download and share a results-only copy from a narrow browser', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 320, height: 740 })
  const offsite: string[] = []
  await page.route('**/*', async route => {
    if (new URL(route.request().url()).origin === new URL(baseURL!).origin) return route.continue()
    offsite.push(route.request().url())
    await route.abort()
  })
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: async () => { throw new DOMException('Clipboard denied', 'NotAllowedError') },
    } })
    Object.defineProperty(navigator, 'canShare', { value: (data: ShareData) => data.files?.[0]?.type === 'image/png' })
    Object.defineProperty(navigator, 'share', { value: async (data: ShareData) => {
      document.body.dataset.sharedFile = data.files?.[0]?.name
    } })
  })
  const url = pollResultUrl(baseURL!, result)
  await page.goto(url)
  await expect(page.getByRole('heading', { name: 'Share poll result' })).toBeVisible()
  await expect(page.getByRole('img', { name: /Approve the café agenda\? 6 votes for Yes and 2 for No/ })).toBeVisible()
  const caption = page.getByLabel('Caption', { exact: true })
  await expect(caption).toHaveValue(/^Approve the café agenda\?\n6 Yes · 2 No · 8 votes\nClosed .+ UTC$/)
  await expect(page.getByLabel('Results-only link')).toHaveValue(url)
  await page.getByRole('button', { name: 'Copy alt text' }).click()
  await expect(page.getByRole('textbox', { name: 'Image alt text' })).toBeFocused()
  await expect(page.locator('#shareResultStatus')).toHaveText('Alt text selected. Copy it to share.')
  const draft = new URL((await page.getByRole('link', { name: 'Open X draft' }).getAttribute('href'))!)
  expect(draft.origin + draft.pathname).toBe('https://x.com/intent/tweet')
  expect(draft.searchParams.get('text')).toBe(await caption.inputValue())
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: 'Download PNG' }).click()])
  expect(download.suggestedFilename()).toBe('kithmoot-poll-result.png')
  const png = await readFile((await download.path())!)
  expect(png.slice(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
  expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1080, 1080])
  await page.getByRole('button', { name: 'Share image' }).click()
  await expect(page.locator('body')).toHaveAttribute('data-shared-file', 'kithmoot-poll-result.png')
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)
  expect(offsite).toEqual([])
})

test('a moderator explicitly signs and retries the same public Nostr post', async ({ page, baseURL }) => {
  const secret = generateSecretKey(), pubkey = getPublicKey(secret)
  const posts: Event[] = []
  let signingRequests = 0
  await page.exposeFunction('pollTestPubkey', () => pubkey)
  await page.exposeFunction('pollTestSign', (draft: EventTemplate) => {
    signingRequests++
    return finalizeEvent(draft, secret)
  })
  await page.addInitScript(() => {
    const browser = window as typeof window & { pollTestPubkey: () => Promise<string>; pollTestSign: (draft: EventTemplate) => Promise<Event> }
    Object.defineProperty(window, 'nostr', { value: {
      getPublicKey: () => browser.pollTestPubkey(),
      signEvent: (draft: EventTemplate) => browser.pollTestSign(draft),
    } })
  })
  await page.routeWebSocket('wss://relay.example/', socket => {
    socket.onMessage(frame => {
      const [verb, event] = JSON.parse(String(frame)) as [string, Event]
      expect(verb).toBe('EVENT')
      posts.push(event)
      // Neither another post's receipt nor a truthy string confirms ours.
      socket.send(JSON.stringify(['OK', 'a'.repeat(64), true, '']))
      socket.send(JSON.stringify(['OK', event.id, 'true', '']))
      socket.send(JSON.stringify(['OK', event.id, posts.length > 1, '']))
    })
  })
  try {
    await page.goto(pollResultUrl(baseURL!, result))
    await page.getByText('Post to Nostr', { exact: true }).click()
    const publish = page.getByRole('button', { name: 'Publish public post' })
    await expect(publish).toBeDisabled()
    await page.getByRole('button', { name: 'Choose browser signer' }).click()
    await expect(page.locator('#shareResultNostrAccount')).toContainText('Posting as npub')
    expect(signingRequests).toBe(0)
    expect(posts).toEqual([])
    const content = await page.getByLabel('Post text').inputValue()
    expect(content).toContain('6 Yes · 2 No · 8 votes')
    await page.getByLabel('Public relay URL').fill('wss://relay.example/')
    await publish.click()
    await expect(page.locator('#shareResultNostrStatus')).toHaveText('The relay declined the post.')
    expect(posts).toHaveLength(1)
    expect(posts[0]).toMatchObject({ kind: 1, pubkey, content, tags: [] })
    await publish.click()
    await expect(page.locator('#shareResultNostrStatus')).toHaveText('The relay accepted your post.')
    expect(signingRequests).toBe(1)
    expect(posts).toEqual([posts[0], posts[0]])
    await expect(publish).toBeDisabled()
  } finally {
    secret.fill(0)
  }
})
