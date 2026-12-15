import { test, expect, type Page, type TestInfo } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { RoomAgent } from '../src/agent.js'
import { newDeviceContext, open, openRoomInfoPage, startRoom } from './browser.js'
import { openRoomCreationPage } from './room-creation-startup.js'
import { agentRelaysFor, testRelays } from './relays.js'

/**
 * The room privacy dial never offers a button that opens a page with nothing
 * this person can change. Each open step either changes something here or says
 * plainly who can. `DIAL_SHOTS=<folder>` keeps the level-2 pictures by name.
 */

async function shot(page: Page, info: TestInfo, name: string): Promise<void> {
  const folder = process.env.DIAL_SHOTS
  if (folder) mkdirSync(folder, { recursive: true })
  await page.mouse.move(2, 2)
  await page.locator('#roomSheet').screenshot({ path: folder ? `${folder}/${name}.png` : info.outputPath(`${name}.png`) })
}

function dial(page: Page) {
  const root = page.locator('#roomPrivacyDial')
  return {
    root,
    level: (level: number) => root.locator(`[data-level="${level}"]`).click(),
    heading: root.locator('[data-dial-heading]'),
    evidence: root.locator('[data-dial-evidence]'),
    how: root.locator('[data-dial-how]'),
    action: root.locator('[data-dial-action]'),
    feedback: root.getByRole('status'),
  }
}

test('a keeper room says who decides who joins and where files go, with no button that leads nowhere', async ({ browser, baseURL }, info) => {
  test.setTimeout(150_000)
  const keeper = await RoomAgent.create({ base: baseURL!, name: 'Keeper', roomName: 'Keeper room', agent: false, ...agentRelaysFor(baseURL!) })
  const context = await newDeviceContext(browser, baseURL!, { viewport: { width: 1280, height: 860 } })
  try {
    const page = await context.newPage()
    await open(page, keeper.url, 'Ada')
    await page.locator('#join').click()
    await expect(page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
    await openRoomInfoPage(page, 'Privacy and connection')
    const d = dial(page)
    await d.level(2)
    await expect(d.heading).toHaveText('Decide who can join')
    // The keeper's signed announcement says it is a keeper room; it can arrive after the room opens.
    await expect(d.evidence).toHaveText('Anyone with the link can join. This room’s keeper lets them in.', { timeout: 30_000 })
    await expect(d.how).toHaveText('Only whoever runs this room’s keeper can change who can join.')
    await expect(d.action).toBeHidden()
    await expect(d.root.getByRole('button', { name: 'Review invitations' })).toHaveCount(0)
    await shot(page, info, 'keeper-level2')

    await d.level(5)
    await expect(d.heading).toHaveText('Agree where room files go')
    await expect(d.how).toHaveText('Only whoever runs this room’s keeper can choose shared storage for everyone. You choose where your own files go in Settings.')
    await expect(d.action).toBeHidden()
  } finally {
    await context.close()
    await keeper.leave().catch(() => {})
  }
})

test('a browser room’s host asks first right in the dial, and is told other devices answer the link too', async ({ browser, baseURL }, info) => {
  test.setTimeout(120_000)
  const relays = testRelays()
  test.skip(!relays?.length, 'needs the offline test relay')
  const context = await newDeviceContext(browser, baseURL!, { viewport: { width: 1280, height: 860 } })
  try {
    await context.addInitScript(urls => localStorage.setItem('kithmoot.relays.v1', JSON.stringify({ default: urls.map(url => ({ url, read: true, write: true })) })), relays!)
    const page = await context.newPage()
    await openRoomCreationPage(page, baseURL!)
    await startRoom(page, { name: 'Ada', ask: true })
    await page.locator('#roomPrivacyScore').click()
    await expect(page.locator('#roomSheetTitle')).toHaveText('Privacy and connection')
    const d = dial(page)
    await expect(d.heading).toHaveText('Decide who can join')
    await expect(d.evidence).toHaveText('This device asks you before letting anyone in. Other members’ devices answer the link too and may let people straight in.')
    await expect(d.how).toHaveText('To approve everyone who joins, pair your KithMoot node, then move this room to it.')
    await expect(d.action).toHaveText('Pair your node')
    await shot(page, info, 'browser-level2')

    // With the switch off on the invite page, the dial offers it back in place.
    await openRoomInfoPage(page, 'Invite link')
    await page.locator('#toggleKnock').click()
    await expect(page.locator('#toggleKnock')).toHaveAttribute('data-on', 'false')
    await openRoomInfoPage(page, 'Privacy and connection')
    await d.level(2)
    await expect(d.evidence).toHaveText('Anyone with the link can join. This device lets them straight in.')
    await expect(d.action).toHaveText('Ask me before letting people in')
    await shot(page, info, 'browser-level2-open')
    await d.action.click()
    await expect(d.feedback).toHaveText('Saved on this device.')
    await expect(d.evidence).toHaveText('This device asks you before letting anyone in. Other members’ devices answer the link too and may let people straight in.')
    await expect(d.action).toHaveText('Pair your node')
    await expect(page.locator('#toggleKnock')).toHaveAttribute('data-on', 'true')

    // Nobody in a room without a keeper can choose shared storage: it says so, with no button.
    await d.level(5)
    await expect(d.how).toHaveText('Each person here chooses where their own files go, in Settings. Only a room with a keeper can share one place for everyone.')
    await expect(d.action).toBeHidden()

    // The maker's way to approve everyone opens the node pairing page itself.
    await d.level(2)
    await d.action.click()
    await expect(page.locator('[data-settings-page="callNode"]')).toBeVisible()
    await expect(page.locator('#nodeAccountNote')).toBeVisible()
  } finally { await context.close() }
})
