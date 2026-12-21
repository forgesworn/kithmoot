import { test, expect, type BrowserContext, type Page, type TestInfo } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { RoomAgent } from '../src/agent.js'
import { parseRoomLink } from '../src/link.js'
import { join, newDeviceContext, open, openCall, openRoomInfoPage, requestAdmission, startRoom } from './browser.js'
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
    feedback: root.locator('[data-dial-clipboard]'),
    toggle: root.getByRole('switch', { name: 'Ask before letting people in' }),
    toggleNote: root.locator('[data-dial-switch-note]'),
  }
}

/** The room on screen's privacy dial, at the step about who can join. */
async function joinStep(page: Page): Promise<ReturnType<typeof dial>> {
  await openRoomInfoPage(page, 'Privacy and connection')
  const d = dial(page)
  await d.level(2)
  await expect(d.heading).toHaveText('Decide who can join')
  return d
}

/** Hold this device's room rekeys on their way to the relays until released. */
async function holdRekeys(context: BrowserContext, relays: string[]): Promise<{ hold(on: boolean): void; held(): number; sendHeld(): void; release(): void }> {
  let holding = false
  const held: Array<() => void> = []
  for (const relay of relays) {
    await context.routeWebSocket(relay, ws => {
      const upstream = ws.connectToServer()
      ws.onMessage(raw => {
        const frame = JSON.parse(String(raw)) as [string, { kind?: number }]
        // 1462: a room rekey.
        if (holding && frame[0] === 'EVENT' && frame[1]?.kind === 1462) { held.push(() => upstream.send(raw)); return }
        upstream.send(raw)
      })
      upstream.onMessage(raw => ws.send(raw))
    })
  }
  return {
    hold: on => { holding = on },
    held: () => held.length,
    sendHeld: () => { for (const send of held.splice(0)) send() },
    release: () => { holding = false; for (const send of held.splice(0)) send() },
  }
}

/** Keep links' retirements from reaching this browser, as an app that
 *  ignores them would: what stops it then is who answers, not the tombstone. */
async function hideRetirements(context: BrowserContext, relays: string[]): Promise<void> {
  for (const relay of relays) {
    await context.routeWebSocket(relay, ws => {
      const upstream = ws.connectToServer()
      ws.onMessage(raw => upstream.send(raw))
      upstream.onMessage(raw => {
        const frame = JSON.parse(String(raw)) as [string, string?, { kind?: number }?]
        // 1461: a link's retirement.
        if (frame[0] === 'EVENT' && frame[2]?.kind === 1461) return
        ws.send(raw)
      })
    })
  }
}

/** How far Rowan's clock runs behind in the room that changes in place:
 *  inside what presence and chat accept, and long enough to ask in. */
const ROWAN_BEHIND_MS = 45_000

async function sendChat(page: Page, text: string): Promise<void> {
  await page.locator('#chatInput').fill(text)
  await page.locator('#chatForm button[type=submit]').click()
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
    // A keeper with no admins says it cannot ask first: the switch is shown
    // locked, saying who can change that, and nothing else to do here.
    await expect(d.toggle).toBeDisabled({ timeout: 30_000 })
    await expect(d.toggle).not.toBeChecked()
    await expect(d.toggleNote).toHaveText('This room’s keeper can’t ask first. Whoever runs it can change that.')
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

test('a browser room’s host has the switch on the step itself, and turning it on checks first', async ({ browser, baseURL }, info) => {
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
    await expect(d.how).toHaveText('Turn it on to approve everyone who joins.')
    await expect(d.toggle).not.toBeChecked()
    await expect(d.toggle).toBeEnabled()
    // The switch is the fix: no button that leads to another page.
    await expect(d.action).toBeHidden()
    await shot(page, info, 'browser-level2')

    // Turning it on asks first, and a no changes nothing.
    await d.toggle.click()
    const confirm = page.getByRole('alertdialog', { name: 'Ask before letting people in?' })
    await expect(confirm).toContainText('Only you can let people in, from this device and any of yours that had the room open when it changed. Nobody new can join while none of them has it open.')
    await expect(confirm).toContainText('This room gets a new link, and the old one stops letting people in.')
    await confirm.getByRole('button', { name: 'Cancel' }).click()
    await expect(d.toggle).not.toBeChecked()

    // The owner configures storage in the same sheet, outside the dial.
    await d.level(5)
    await expect(d.how).toHaveText('Open Files and voice notes to choose a server, who can use it and an upload limit per device. If you already set this up, use the same device.')
    const storage = page.locator('#roomStorageSettings')
    await storage.locator('summary').click()
    const audience = storage.getByRole('combobox', { name: 'Who can use your storage?' })
    await expect(audience).toHaveValue('')
    await expect(audience).toHaveAccessibleDescription(/Link Signet contacts and request tiers and checks/)
    await expect(d.action).toBeHidden()
  } finally { await context.close() }
})

test('the maker turns on asking first in place: members stay, the old link lets nobody in, and only the maker lets people in', async ({ browser, baseURL }, info) => {
  test.setTimeout(420_000)
  const relays = testRelays()
  test.skip(!relays?.length, 'needs the offline test relay')
  const contexts = await Promise.all(Array.from({ length: 4 }, () => newDeviceContext(browser, baseURL!, { viewport: { width: 1280, height: 860 } })))
  const [hostContext, memberContext, oldLinkContext, newcomerContext] = contexts as [BrowserContext, BrowserContext, BrowserContext, BrowserContext]
  try {
    const rekeys = await holdRekeys(hostContext, relays!)
    await hideRetirements(oldLinkContext, relays!)
    await hostContext.addInitScript(urls => localStorage.setItem('kithmoot.relays.v1', JSON.stringify({ default: urls.map(url => ({ url, read: true, write: true })) })), relays!)
    const host = await hostContext.newPage()
    await openRoomCreationPage(host, baseURL!)
    await startRoom(host, { name: 'Ada', ask: true })
    await expect.poll(() => host.locator('#shareUrl').inputValue()).not.toBe('')
    const oldLink = await host.locator('#shareUrl').inputValue()

    // Rowan is let in on the old link, as any member is, and their device
    // can answer it too.
    const member = await memberContext.newPage()
    await member.addInitScript(() => localStorage.setItem('kithmoot.name', 'Rowan'))
    await member.goto(oldLink)
    await requestAdmission(member)
    const rowanAsks = host.locator('#approvals .approvalCard.knock')
    await expect(rowanAsks).toContainText('Rowan wants to join', { timeout: 60_000 })
    await rowanAsks.getByRole('button', { name: 'Let in', exact: true }).click()
    await join(member)
    await expect(member.locator('#roomArea')).toBeVisible()
    await sendChat(host, 'Said before the change')
    await expect(member.locator('#chatLog')).toContainText('Said before the change', { timeout: 30_000 })
    // Both on a call, which the change must not end.
    await openCall(host)
    await openCall(member)

    const d = await joinStep(host)
    await expect(d.toggle).not.toBeChecked()
    await shot(host, info, 'switch-off')
    const m = await joinStep(member)
    await expect(m.toggle).toBeDisabled()
    await expect(m.toggleNote).toHaveText('Only the person who made this room can change this.')

    // The maker turns it on. Until the room's relays take the change, the
    // switch says it is under way and cannot be turned again.
    rekeys.hold(true)
    await d.toggle.click()
    await host.getByRole('alertdialog', { name: 'Ask before letting people in?' }).getByRole('button', { name: 'Ask first', exact: true }).click()
    await expect.poll(() => rekeys.held(), { timeout: 30_000 }).toBeGreaterThan(0)
    await expect(d.toggle).toBeChecked()
    await expect(d.toggle).toHaveAttribute('aria-busy', 'true')
    await expect(d.toggleNote).toHaveText('Changing…')
    await shot(host, info, 'switch-pending')
    // The room leaves its first key; then Rowan's app hears the new link,
    // and shuts its desk, before the rekey that ends the change exists,
    // which is held here until then.
    rekeys.sendHeld()
    await expect.poll(async () => parseRoomLink(await member.locator('#shareUrl').inputValue()).invitation?.ownerApprovedRoom, { timeout: 60_000 })
      .toMatch(/^[0-9a-f]{64}$/)
    await expect.poll(() => rekeys.held(), { timeout: 30_000 }).toBeGreaterThan(0)
    await expect(d.toggle).toHaveAttribute('aria-busy', 'true')
    rekeys.release()
    await expect(d.toggle).toHaveAttribute('aria-busy', 'false', { timeout: 30_000 })
    await expect(d.toggle).toBeChecked()
    await expect(d.toggleNote).toBeHidden()
    await expect(d.evidence).toHaveText('Joining needs your approval. This device lets people in while the room is open on it.')
    await expect(host.locator('#roomPrivacyDial [data-dial-status]')).toContainText('Configured')
    await shot(host, info, 'switch-on')
    const newLink = await host.locator('#shareUrl').inputValue()
    const parsed = parseRoomLink(newLink)
    expect(parsed.secret).toBeUndefined()
    expect(parsed.invitation?.ownerApprovedRoom).toMatch(/^[0-9a-f]{64}$/)
    expect(parsed.invitation?.inviter).toBe(parseRoomLink(oldLink).invitation?.inviter)

    // Rowan stays in, on the call, and their app follows: it shares the new
    // link, and shows the switch on, read-only.
    await expect(member.locator('#chatLog')).toContainText('This room asks before letting people in now', { timeout: 60_000 })
    await expect.poll(async () => parseRoomLink(await member.locator('#shareUrl').inputValue()).invitation?.ownerApprovedRoom, { timeout: 30_000 })
      .toBe(parsed.invitation?.ownerApprovedRoom)
    await expect(m.toggle).toBeChecked({ timeout: 30_000 })
    await expect(m.toggle).toBeDisabled()
    await expect(m.evidence).toHaveText('Joining needs approval from the person who made this room.')
    await shot(member, info, 'member-read-only')
    await expect(host.locator('#deviceControls')).toBeVisible()
    await expect(member.locator('#deviceControls')).toBeVisible()
    await sendChat(member, 'Still here after the change')
    await expect(host.locator('#chatLog')).toContainText('Still here after the change', { timeout: 30_000 })
    await sendChat(host, 'And the maker too')
    await expect(member.locator('#chatLog')).toContainText('And the maker too', { timeout: 30_000 })

    // The old link lets nobody in. Sam's app never hears it was retired, and
    // asks anyway: nobody answers, not the maker and not Rowan's device,
    // which used to answer it too.
    const late = await oldLinkContext.newPage()
    await late.addInitScript(() => localStorage.setItem('kithmoot.name', 'Sam'))
    await late.goto(oldLink)
    await requestAdmission(late)
    await expect(late.locator('#admissionPreviewStatus')).toContainText('Waiting for a member who can admit guests', { timeout: 30_000 })
    await late.waitForTimeout(10_000)
    await expect(late.locator('#roomArea')).toBeHidden()
    await expect(late.locator('#join')).toBeHidden()
    await expect(host.locator('#approvals .approvalCard')).toHaveCount(0)
    await expect(member.locator('#approvals .approvalCard')).toHaveCount(0)
    await late.screenshot({ path: info.outputPath('old-link.png') })

    // The new link knocks on the maker alone, and waits until the maker lets them in.
    const newcomer = await newcomerContext.newPage()
    await newcomer.addInitScript(() => localStorage.setItem('kithmoot.name', 'Tess'))
    await newcomer.goto(newLink)
    await requestAdmission(newcomer)
    const tessAsks = host.locator('#approvals .approvalCard.knock')
    await expect(tessAsks).toContainText('Tess wants to join', { timeout: 60_000 })
    await expect(member.locator('#approvals .approvalCard.knock')).toHaveCount(0)
    await expect(newcomer.locator('#roomArea')).toBeHidden()
    await expect(newcomer.locator('#join')).toBeHidden()
    // The card is on the room, under the sheet the maker has open.
    await host.locator('#roomSheetClose').click()
    await expect(host.locator('#roomSheet')).toBeHidden()
    await tessAsks.getByRole('button', { name: 'Let in', exact: true }).click()
    await join(newcomer)
    await expect(newcomer.locator('#chatLog')).toContainText('And the maker too', { timeout: 30_000 })
    // What was said before the change stays readable to somebody let in after it.
    await expect(newcomer.locator('#chatLog')).toContainText('Said before the change')

    // Off: the maker's device lets people in without asking. The link stays the one that knocks.
    await joinStep(host)
    await d.toggle.click()
    await expect(host.getByRole('alertdialog', { name: 'Ask before letting people in?' })).toBeHidden()
    await expect(d.toggle).not.toBeChecked({ timeout: 30_000 })
    await expect(d.evidence).toHaveText('Anyone with the link can join. This device lets them straight in.')
    await expect(m.toggle).not.toBeChecked({ timeout: 30_000 })
    await expect(m.evidence).toHaveText('Anyone with the link can join. The person who made this room lets them straight in.')
    expect(await host.locator('#shareUrl').inputValue()).toBe(newLink)
    const third = await (await newDeviceContext(browser, baseURL!)).newPage()
    try {
      await third.addInitScript(() => localStorage.setItem('kithmoot.name', 'Uma'))
      await third.goto(newLink)
      await requestAdmission(third)
      await join(third)
      await expect(third.locator('#roomArea')).toBeVisible()
      await expect(host.locator('#approvals .approvalCard.knock')).toHaveCount(0)
    } finally { await third.context().close() }
  } finally { await Promise.all(contexts.map(context => context.close())) }
})

test('a room anyone with the link walked into changes in place: a member away comes back, the old key reads nothing new, and it survives reloads', async ({ browser, baseURL }) => {
  test.setTimeout(420_000)
  const relays = testRelays()
  test.skip(!relays?.length, 'needs the offline test relay')
  const contexts = await Promise.all(Array.from({ length: 5 }, () => newDeviceContext(browser, baseURL!, { viewport: { width: 1280, height: 860 } })))
  const [hostContext, memberContext, awayContext, oldKeyContext, newcomerContext] = contexts as [BrowserContext, BrowserContext, BrowserContext, BrowserContext, BrowserContext]
  try {
    await hideRetirements(oldKeyContext, relays!)
    await hostContext.addInitScript(urls => localStorage.setItem('kithmoot.relays.v1', JSON.stringify({ default: urls.map(url => ({ url, read: true, write: true })) })), relays!)
    const host = await hostContext.newPage()
    await openRoomCreationPage(host, baseURL!)
    await startRoom(host, { name: 'Ada' })
    await expect.poll(() => host.locator('#shareUrl').inputValue()).not.toBe('')
    const oldLink = await host.locator('#shareUrl').inputValue()
    // The default room: its link carries the room's key, and lets anybody in.
    expect(parseRoomLink(oldLink).invitation?.persistent).toBe(true)

    const member = await memberContext.newPage()
    // Rowan's clock runs behind the maker's, so Rowan's app hears the new
    // link before it can keep it.
    await member.clock.install({ time: Date.now() - ROWAN_BEHIND_MS })
    await open(member, oldLink, 'Rowan')
    await join(member)
    await expect(member.locator('#roomArea')).toBeVisible()
    const away = await awayContext.newPage()
    await open(away, oldLink, 'Pat')
    await join(away)
    await expect(away.locator('#roomArea')).toBeVisible()
    await sendChat(host, 'Before the change')
    await expect(member.locator('#chatLog')).toContainText('Before the change', { timeout: 30_000 })
    await expect(away.locator('#chatLog')).toContainText('Before the change', { timeout: 30_000 })
    // Pat is away while the room changes.
    await away.close()

    const d = await joinStep(host)
    await d.toggle.click()
    await host.getByRole('alertdialog', { name: 'Ask before letting people in?' }).getByRole('button', { name: 'Ask first', exact: true }).click()
    await expect(d.toggle).toHaveAttribute('aria-busy', 'false', { timeout: 30_000 })
    await expect(d.toggle).toBeChecked()
    await expect(d.evidence).toHaveText('Joining needs your approval. This device lets people in while the room is open on it.')
    const newLink = await host.locator('#shareUrl').inputValue()
    const roomId = parseRoomLink(newLink).invitation?.ownerApprovedRoom
    expect(roomId).toMatch(/^[0-9a-f]{64}$/)
    await host.locator('#roomSheetClose').click()
    await sendChat(host, 'After the change')
    await expect(member.locator('#chatLog')).toContainText('After the change', { timeout: 30_000 })

    // Sam holds the old link, and so the room's old key, and never hears it
    // was retired. What was said before is Sam's to read; nothing after is,
    // because no member's device hands on the new key, and nobody is asked.
    // Sam asks while Rowan's app is still waiting to take the new link.
    const sam = await oldKeyContext.newPage()
    await open(sam, oldLink, 'Sam')
    await join(sam)
    await sam.waitForTimeout(12_000)
    await expect(sam.locator('#chatLog')).not.toContainText('After the change')
    await expect(host.locator('#approvals .approvalCard')).toHaveCount(0)
    await expect(member.locator('#approvals .approvalCard')).toHaveCount(0)
    await expect(member.locator('#chatLog')).not.toContainText('This room asks before letting people in now')

    // Once Rowan's clock catches up, Rowan shares the new link.
    await expect(member.locator('#chatLog')).toContainText('This room asks before letting people in now', { timeout: ROWAN_BEHIND_MS + 60_000 })
    await expect.poll(async () => parseRoomLink(await member.locator('#shareUrl').inputValue()).invitation?.ownerApprovedRoom, { timeout: 30_000 }).toBe(roomId)

    // Pat comes back on the old link, as a member, with no card, and reads both sides of the change.
    const back = await awayContext.newPage()
    await back.goto(oldLink)
    await join(back)
    await expect(back.locator('#chatLog')).toContainText('After the change', { timeout: 60_000 })
    await expect(back.locator('#chatLog')).toContainText('Before the change')
    await expect.poll(async () => parseRoomLink(await back.locator('#shareUrl').inputValue()).invitation?.ownerApprovedRoom, { timeout: 30_000 }).toBe(roomId)
    await expect(host.locator('#approvals .approvalCard')).toHaveCount(0)
    await expect(sam.locator('#chatLog')).not.toContainText('After the change')

    // The maker reloads: still asking, and still the one who lets people in.
    await host.reload()
    await join(host)
    await expect(host.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
    const again = await joinStep(host)
    await expect(again.toggle).toBeChecked()
    await expect(again.toggle).toBeEnabled()
    await host.locator('#roomSheetClose').click()
    const newcomer = await newcomerContext.newPage()
    await newcomer.addInitScript(() => localStorage.setItem('kithmoot.name', 'Tess'))
    await newcomer.goto(newLink)
    await requestAdmission(newcomer)
    const asks = host.locator('#approvals .approvalCard.knock')
    await expect(asks).toContainText('Tess wants to join', { timeout: 60_000 })
    await asks.getByRole('button', { name: 'Let in', exact: true }).click()
    await join(newcomer)
    await expect(newcomer.locator('#chatLog')).toContainText('After the change', { timeout: 30_000 })
    await expect(newcomer.locator('#chatLog')).toContainText('Before the change')

    // Rowan reloads and is still in.
    await member.reload()
    await join(member)
    await expect(member.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
    await sendChat(member, 'Rowan after a reload')
    await expect(host.locator('#chatLog')).toContainText('Rowan after a reload', { timeout: 30_000 })
  } finally { await Promise.all(contexts.map(context => context.close())) }
})
