import { test, expect, type Browser, type BrowserContextOptions } from '@playwright/test'
import { testRelaysFor } from './relays.js'
import { readFile } from 'node:fs/promises'
import { createRoom, join, openInvite, openRoomInfoPage } from './browser.js'

// Real, separate browser profiles. Opening a schedule needs no media grants.
async function device(browser: Browser, baseURL: string, options: BrowserContextOptions = {}) {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, ...options })
  const relays = testRelaysFor(baseURL)
  if (relays) await context.addInitScript(urls => {
    localStorage.setItem('kithmoot.relays.v1', JSON.stringify({ default: urls.map(url => ({ url, read: true, write: true })) }))
  }, relays)
  return context
}

test('the host shares a weekly return link and a visitor can save the series before entering the room', async ({ browser, baseURL }) => {
  const host = await device(browser, baseURL!)
  const visitor = await device(browser, baseURL!, { timezoneId: 'America/New_York', locale: 'en-US', viewport: { width: 390, height: 740 } })
  try {
    const hostPage = await host.newPage()
    await createRoom(hostPage, baseURL!, testRelaysFor(baseURL!))
    await openInvite(hostPage)
    const original = await hostPage.locator('#shareUrl').inputValue()
    await hostPage.getByText('Schedule a weekly meeting', { exact: true }).click()
    await hostPage.getByLabel('Meeting name', { exact: true }).fill('Thursday show')
    // The US has changed its clocks but the UK has not.
    await hostPage.getByLabel('First meeting', { exact: true }).fill('2027-03-18T20:00')
    await hostPage.getByLabel('Host time zone').selectOption('Europe/London')
    await hostPage.getByRole('button', { name: 'Create weekly link' }).click()
    await expect(hostPage.locator('#weeklyResult')).toBeVisible()
    const weekly = await hostPage.locator('#weeklyUrl').inputValue()

    const page = await visitor.newPage()
    await page.clock.install({ time: new Date('2027-03-18T12:00:00Z') })
    const sockets: string[] = []
    page.on('websocket', socket => sockets.push(socket.url()))
    await page.goto(weekly)
    await expect(page.getByRole('heading', { name: 'Thursday show' })).toBeVisible()
    await expect(page.locator('#when')).toContainText(/4:00\s*PM/i)
    await expect(page.getByRole('link', { name: 'Open room' })).toHaveAttribute('href', original)
    const download = page.waitForEvent('download')
    await page.getByRole('button', { name: 'Download weekly calendar event' }).click()
    const data = await readFile((await (await download).path())!, 'utf8')
    expect(data).toContain('RRULE:FREQ=WEEKLY')
    expect(data).not.toContain('URL:')
    await page.clock.setSystemTime(new Date('2027-03-30T12:00:00Z'))
    await page.reload()
    await expect(page.locator('#when')).toContainText(/April 1.*3:00\s*PM/i)
    expect(sockets).toEqual([])
    // Restore contemporary time before real room admission and credential validation.
    await page.clock.setSystemTime(new Date())
    await page.getByRole('link', { name: 'Open room' }).click()
    await expect(page.locator('#displayName')).toBeVisible()
    await page.locator('#displayName').fill('Visitor')
    await join(page)
    await openInvite(page)
    await expect(page.locator('#weeklyEditor')).toBeHidden()
  } finally {
    await visitor.close()
    await host.close()
  }
})

test('replacing the room invitation retires admission through an old weekly link', async ({ browser, baseURL }) => {
  const host = await device(browser, baseURL!)
  const visitor = await device(browser, baseURL!)
  try {
    const page = await host.newPage()
    await createRoom(page, baseURL!, testRelaysFor(baseURL!))
    await openInvite(page)
    const original = await page.locator('#shareUrl').inputValue()
    await page.getByText('Schedule a weekly meeting', { exact: true }).click()
    await expect(page.locator('#weeklyZone')).not.toHaveValue('')
    await page.getByRole('button', { name: 'Create weekly link' }).click()
    await expect(page.locator('#weeklyResult')).toBeVisible()
    const weekly = await page.locator('#weeklyUrl').inputValue()
    await page.locator('#inviteClose').click()
    await openRoomInfoPage(page, 'Invite link')
    await page.locator('#rotateShare').click()
    await page.locator('#actionConfirm').click()
    await expect(page.locator('#shareUrl')).not.toHaveValue(original)
    await expect(page.locator('#weeklyUrl')).toHaveValue('')

    const arrival = await visitor.newPage()
    await arrival.goto(weekly)
    await arrival.getByRole('link', { name: 'Open room' }).click()
    await expect(arrival.locator('#arrivalTitle')).toHaveText('This invite link is no longer valid')
    await expect(arrival.locator('#join')).toBeHidden()
  } finally {
    await visitor.close()
    await host.close()
  }
})
