import { test, expect, type Page } from '@playwright/test'
import { PUBLIC_FILE_SERVERS } from '../app/src/public-file-servers.js'
import { createRoom, join, leaveRoom, newDeviceContext, open } from './browser.js'

// A deployed site, after a deploy: `npm run test:live-site`. Two visitors in a
// throwaway room send each other a file through the real default file server,
// the way a new device does it: held with the notice, and Send is the act.
// Each then leaves and tidies up, which deletes their file from the server.
// Anyone else's server is weather too: `node scripts/check-public-file-servers.mjs`
// says whether it is the server or the app.

const server = PUBLIC_FILE_SERVERS[0]!

async function send(page: Page, name: string, text: string, words: string): Promise<string> {
  await page.locator('#attachFile').setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(text) })
  await expect(page.locator('#attachStaged .attachChip')).toContainText(name)
  await expect(page.locator('#fileNotice')).toContainText(new URL(server.origin).host)
  await page.locator('#chatInput').fill(words)
  const upload = page.waitForResponse(response => response.request().method() === 'PUT' && new URL(response.url()).origin === server.origin)
  await page.locator('#chatForm button[type=submit]').click()
  const response = await upload
  expect(response.ok(), `${server.origin} answered ${response.status()}`).toBe(true)
  await expect(page.locator('#attachStaged .attachChip')).toHaveCount(0, { timeout: 60_000 })
  return (await response.json() as { url: string }).url
}

async function opens(page: Page, name: string, words: string): Promise<void> {
  await expect(page.locator('#chatLog')).toContainText(words, { timeout: 90_000 })
  const attachment = page.locator('#chatLog .attachment', { hasText: name })
  await attachment.getByRole('button', { name: 'Show' }).click()
  await expect(attachment).toContainText(`Save ${name}`, { timeout: 60_000 })
}

/** Leave and delete what was sent. False when the app stopped short of the
 *  file: it does while one of the room's relays gives no answer, and that is
 *  weather. */
async function tidyUp(page: Page): Promise<boolean> {
  const removed: number[] = []
  page.on('response', response => { if (response.request().method() === 'DELETE' && new URL(response.url()).origin === server.origin) removed.push(response.status()) })
  await leaveRoom(page, { tidy: true })
  await page.locator('#tidyUpRun').click()
  await expect(page.locator('#tidyUpRun')).toBeHidden()
  await expect(page.locator('#tidyUpDone:visible, #tidyUpCancel:visible').first()).toBeVisible({ timeout: 180_000 })
  const said = await page.locator('#tidyUpDialog').innerText()
  if (!await page.locator('#tidyUpDone').isVisible()) {
    expect(said).toMatch(/nothing was deleted|Tidy-up paused/)
    test.info().annotations.push({ type: 'files left on the server', description: said })
    return false
  }
  expect(removed.some(status => status < 300), said).toBe(true)
  return true
}

test('two visitors to the deployed site send each other a file through the default public server', async ({ browser, baseURL }) => {
  const stamp = new Date().toISOString().slice(11, 19).replaceAll(':', '')
  const adaContext = await newDeviceContext(browser, baseURL!), rowanContext = await newDeviceContext(browser, baseURL!)
  try {
    const ada = await adaContext.newPage()
    const url = await createRoom(ada, baseURL!, undefined, 'Ada')
    await join(ada)
    const rowan = await rowanContext.newPage()
    await open(rowan, url, 'Rowan')
    await join(rowan)
    const files: string[] = []
    const first = await send(ada, `ada-${stamp}.txt`, 'from Ada', `first ${stamp}`)
    await opens(rowan, `ada-${stamp}.txt`, `first ${stamp}`)
    const second = await send(rowan, `rowan-${stamp}.txt`, 'from Rowan', `second ${stamp}`)
    await opens(ada, `rowan-${stamp}.txt`, `second ${stamp}`)
    if (await tidyUp(ada)) files.push(first)
    if (await tidyUp(rowan)) files.push(second)
    for (const file of files) await expect.poll(async () => (await fetch(`${file}?gone=${Date.now()}`)).status, { timeout: 30_000 }).toBe(404)
  } finally { await adaContext.close(); await rowanContext.close() }
})
