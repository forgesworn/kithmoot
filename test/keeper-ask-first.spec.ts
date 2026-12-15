import { test, expect, type Browser, type BrowserContext, type Page, type TestInfo } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { bytesToHex } from '@noble/hashes/utils'
import { RoomAgent } from '../src/agent.js'
import { CONTROL_CHANNEL } from '../src/control.js'
import { KINDS } from '../src/kinds.js'
import { parseRoomLink } from '../src/link.js'
import { join, leaveRoom, newDeviceContext, open, openRoomInfoPage, requestAdmission } from './browser.js'
import { agentRelaysFor } from './relays.js'

/**
 * A keeper room that asks before letting people in, in the web app. A real
 * keeper (`RoomAgent`, in process, on the test relay) runs the room; the
 * browsers are its admins, members and guests. The admin's identity is
 * chosen before the keeper is made, so the keeper can name it an admin.
 * `KEEPER_SHOTS=<folder>` keeps the pictures by name.
 */

const LETS_IN = 'Anyone with the link can join. This room’s keeper lets them in.'
const ONLY_ADMINS = 'Only this room’s admins can change this.'
const WAITING = 'Waiting for this room’s keeper…'
const NOBODY_ANSWERED = 'Nobody who can let you in answered in time. Try again when the room’s admins are around.'

async function shot(page: Page, info: TestInfo, name: string, area = '#roomSheet'): Promise<void> {
  const folder = process.env.KEEPER_SHOTS
  if (folder) mkdirSync(folder, { recursive: true })
  await page.mouse.move(2, 2)
  const path = folder ? `${folder}/${name}.png` : info.outputPath(`${name}.png`)
  if (area === 'page') await page.screenshot({ path })
  else await page.locator(area).screenshot({ path })
}

interface Person { context: BrowserContext; page: Page; holdChat(on: boolean): void; releaseChat(): void }

/** A browser for one person: their name typed in, their identity chosen
 *  beforehand when given, and their chat held on its way out on request. */
async function person(browser: Browser, baseURL: string, name: string, relays: string[], sk?: Uint8Array): Promise<Person> {
  const context = await newDeviceContext(browser, baseURL, { viewport: { width: 1280, height: 860 } })
  if (sk) await context.addInitScript((hex) => localStorage.setItem('kithmoot.participant', hex as string), bytesToHex(sk))
  await context.addInitScript((typed) => localStorage.setItem('kithmoot.name', typed as string), name)
  let holding = false
  const held: Array<() => void> = []
  for (const relay of relays) {
    await context.routeWebSocket(relay, (ws) => {
      const upstream = ws.connectToServer()
      ws.onMessage((raw) => {
        const frame = JSON.parse(String(raw)) as [string, { kind?: number }]
        if (holding && frame[0] === 'EVENT' && frame[1]?.kind === KINDS.CHAT) { held.push(() => upstream.send(raw)); return }
        upstream.send(raw)
      })
      upstream.onMessage((raw) => ws.send(raw))
    })
  }
  const page = await context.newPage()
  return {
    context, page,
    holdChat: (on) => { holding = on },
    releaseChat: () => { holding = false; for (const send of held.splice(0)) send() },
  }
}

function keeper(baseURL: string, over: { askFirst?: boolean; admins?: string[]; roomName?: string } = {}): Promise<RoomAgent> {
  return RoomAgent.create({
    base: baseURL, name: 'Keeper', roomName: over.roomName ?? 'Ask room', agent: false, ...agentRelaysFor(baseURL),
    ...(over.askFirst ? { askFirst: true } : {}), admins: over.admins ?? [],
  })
}

/** Into a room whose link knocks: asked, and let in. */
async function knockIn(page: Page, link: string): Promise<void> {
  await page.goto(link)
  await requestAdmission(page)
  await join(page)
  await expect(page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
}

/** Into a room whose link carries its key. */
async function walkIn(page: Page, link: string, name: string): Promise<void> {
  await open(page, link, name)
  await join(page)
  await expect(page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
}

async function knock(page: Page, link: string): Promise<void> {
  await page.goto(link)
  await requestAdmission(page)
  // The guest's waiting page.
  await expect(page.locator('#arrivalTitle')).toHaveText('Waiting to be admitted', { timeout: 30_000 })
}

function dial(page: Page) {
  const root = page.locator('#roomPrivacyDial')
  return {
    root,
    heading: root.locator('[data-dial-heading]'),
    evidence: root.locator('[data-dial-evidence]'),
    how: root.locator('[data-dial-how]'),
    action: root.locator('[data-dial-action]'),
    status: root.locator('[data-dial-status]'),
    toggle: root.getByRole('switch', { name: 'Ask before letting people in' }),
    toggleNote: root.locator('[data-dial-switch-note]'),
  }
}

async function joinStep(page: Page): Promise<ReturnType<typeof dial>> {
  await openRoomInfoPage(page, 'Privacy and connection')
  const d = dial(page)
  await d.root.locator('[data-level="2"]').click()
  await expect(d.heading).toHaveText('Decide who can join')
  return d
}

async function say(page: Page, text: string): Promise<void> {
  await page.locator('#chatInput').fill(text)
  await page.locator('#chatForm button[type=submit]').click()
}

const relaysOf = (link: string): string[] => parseRoomLink(link).relays

test.describe('a keeper room that asks before letting people in', () => {
  test.beforeEach(({}, info) => { test.skip(info.project.name !== 'chromium' && info.project.name !== 'chromium-desktop', 'one engine drives the keeper') })

  test('a guest waits; an admin is asked and lets them in or turns them away; a member is never asked', async ({ browser, baseURL }, info) => {
    test.setTimeout(240_000)
    const adminSk = generateSecretKey()
    const k = await keeper(baseURL!, { askFirst: true, admins: [getPublicKey(adminSk)] })
    const relays = relaysOf(k.url)
    const ada = await person(browser, baseURL!, 'Ada', relays, adminSk)
    const bob = await person(browser, baseURL!, 'Bob', relays)
    const rowan = await person(browser, baseURL!, 'Rowan', relays)
    try {
      // An admin comes straight in.
      await knockIn(ada.page, k.url)

      // Bob knocks and waits; Ada is asked, and lets him in.
      await knock(bob.page, k.url)
      const bobAsks = ada.page.locator('#approvals .approvalCard.knock')
      await expect(bobAsks).toContainText('Bob wants to join.', { timeout: 60_000 })
      await bobAsks.getByRole('button', { name: 'Let in', exact: true }).click()
      await join(bob.page)
      await expect(bob.page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
      await expect(ada.page.locator('#chatLog')).toContainText('You let Bob in.', { timeout: 30_000 })
      await expect(bobAsks).toHaveCount(0)

      // Rowan knocks: the card is Ada's, with who they proved they are, and nobody else's.
      await knock(rowan.page, k.url)
      await shot(rowan.page, info, 'guest-waiting', 'page')
      const card = ada.page.locator('#approvals .approvalCard.knock')
      await expect(card).toContainText('Rowan wants to join.', { timeout: 60_000 })
      await expect(card.locator('.knockEvidence')).toHaveText(/^Signed in as npub1\S+…\S{6}$/)
      await expect(card.getByRole('button', { name: 'Let in', exact: true })).toBeVisible()
      await expect(card.getByRole('button', { name: 'Not now', exact: true })).toBeVisible()
      await shot(ada.page, info, 'knock-card', 'page')
      await bob.page.waitForTimeout(2_000)
      await expect(bob.page.locator('#approvals .approvalCard')).toHaveCount(0)
      await expect(bob.page.locator('#awayKnocks .approvalCard')).toHaveCount(0)

      // Not now: Rowan is told, the card goes, and Bob hears nothing of it.
      await card.getByRole('button', { name: 'Not now', exact: true }).click()
      await expect(rowan.page.locator('#arrivalTitle')).toHaveText('Your request was declined', { timeout: 60_000 })
      await expect(card).toHaveCount(0)
      await expect(ada.page.locator('#chatLog')).toContainText('You declined Rowan.')
      await expect(bob.page.locator('#chatLog')).not.toContainText('Rowan')

      // A knock whose name nobody checked says so.
      const expiresAt = Math.floor(Date.now() / 1000) + 60
      await k.channel(CONTROL_CHANNEL).send(JSON.stringify({
        op: 'approval-request', id: 'knock-0123456789abcdef', text: 'Sam wants to join', options: ['let in', 'not now'], expiresAt, knock: { name: 'Sam', verified: false },
      }))
      const sam = ada.page.locator('#approvals .approvalCard.knock')
      await expect(sam).toContainText('Sam wants to join.', { timeout: 30_000 })
      await expect(sam.locator('.knockEvidence')).toHaveText('Name not checked')
      await expect(bob.page.locator('#approvals .approvalCard')).toHaveCount(0)
    } finally {
      await Promise.all([ada, bob, rowan].map((p) => p.context.close()))
      await k.leave().catch(() => {})
    }
  })

  test('an admin in another room gets the card there, and Let in opens the room and lets the guest in', async ({ browser, baseURL }, info) => {
    test.setTimeout(240_000)
    const adminSk = generateSecretKey()
    const k = await keeper(baseURL!, { askFirst: true, admins: [getPublicKey(adminSk)] })
    const other = await keeper(baseURL!, { roomName: 'Elsewhere' })
    const relays = relaysOf(k.url)
    const ada = await person(browser, baseURL!, 'Ada', relays, adminSk)
    const rowan = await person(browser, baseURL!, 'Rowan', relays)
    try {
      await knockIn(ada.page, k.url)
      await say(ada.page, 'Before Rowan')
      // Ada moves to another room; the room that asks stays on her list.
      await walkIn(ada.page, other.url, 'Ada')

      await knock(rowan.page, k.url)
      const away = ada.page.locator('#awayKnocks .approvalCard.knock')
      await expect(away).toContainText('Rowan wants to join Ask room.', { timeout: 60_000 })
      await expect(away.locator('.knockEvidence')).toHaveText(/^Signed in as npub1/)
      await expect(ada.page.locator('#approvals .approvalCard.knock')).toHaveCount(0)
      await shot(ada.page, info, 'away-card', 'page')

      await away.getByRole('button', { name: 'Let in', exact: true }).click()
      // Opening the room says Let in there, and Rowan is in.
      await join(rowan.page)
      await expect(rowan.page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
      await expect(rowan.page.locator('#chatLog')).toContainText('Before Rowan', { timeout: 30_000 })
      await expect(ada.page.locator('#chatLog')).toContainText('Before Rowan', { timeout: 30_000 })
      await expect(ada.page.locator('#awayKnocks .approvalCard.knock')).toHaveCount(0)
      await expect(ada.page.locator('#approvals .approvalCard.knock')).toHaveCount(0)
    } finally {
      await Promise.all([ada, rowan].map((p) => p.context.close()))
      await k.leave().catch(() => {})
      await other.leave().catch(() => {})
    }
  })

  test('nobody who can let a guest in answers: the guest is told so, and can try again', async ({ browser, baseURL }, info) => {
    test.setTimeout(120_000)
    const k = await keeper(baseURL!, { askFirst: true, admins: [getPublicKey(generateSecretKey())] })
    const rowan = await person(browser, baseURL!, 'Rowan', relaysOf(k.url))
    try {
      await rowan.page.clock.install()
      await knock(rowan.page, k.url)
      await rowan.page.clock.fastForward(90_001)
      await expect(rowan.page.locator('#arrivalTitle')).toHaveText('Nobody answered in time', { timeout: 30_000 })
      await expect(rowan.page.locator('#arrivalLead')).toHaveText(NOBODY_ANSWERED)
      await expect(rowan.page.locator('#retryArrival')).toBeVisible()
      await shot(rowan.page, info, 'nobody-answered', 'page')
    } finally {
      await rowan.context.close()
      await k.leave().catch(() => {})
    }
  })

  test('an admin turns the switch on: it waits for the keeper, the room then asks, and a member sees it locked', async ({ browser, baseURL }, info) => {
    test.setTimeout(240_000)
    const adminSk = generateSecretKey()
    const k = await keeper(baseURL!, { admins: [getPublicKey(adminSk)] })
    const relays = relaysOf(k.url)
    const ada = await person(browser, baseURL!, 'Ada', relays, adminSk)
    const bob = await person(browser, baseURL!, 'Bob', relays)
    try {
      await walkIn(ada.page, k.url, 'Ada')
      await walkIn(bob.page, k.url, 'Bob')

      // Off, from the keeper's signed word: the admin has the switch, on the step.
      const d = await joinStep(ada.page)
      await expect(d.evidence).toHaveText(LETS_IN, { timeout: 30_000 })
      await expect(d.toggle).toBeEnabled({ timeout: 30_000 })
      await expect(d.toggle).not.toBeChecked()
      await expect(d.how).toHaveText('Turn it on to approve everyone who joins.')
      await expect(d.action).toBeHidden()
      await shot(ada.page, info, 'keeper-switch-off')

      // A member sees it locked, saying who can change it.
      const m = await joinStep(bob.page)
      await expect(m.evidence).toHaveText(LETS_IN, { timeout: 30_000 })
      await expect(m.toggle).toBeDisabled({ timeout: 30_000 })
      await expect(m.toggle).not.toBeChecked()
      await expect(m.toggleNote).toHaveText(ONLY_ADMINS)
      await expect(m.action).toBeHidden()
      await shot(bob.page, info, 'member-locked')

      // On: it checks first, then waits for the keeper's word.
      ada.holdChat(true)
      await d.toggle.click()
      const confirm = ada.page.getByRole('alertdialog', { name: 'Ask before letting people in?' })
      await expect(confirm).toContainText('This room gets a new link, and the old one stops letting people in. Everyone already here stays in. Anyone who had the old link can still read messages from before the switch.')
      await confirm.getByRole('button', { name: 'Ask first', exact: true }).click()
      await expect(d.toggle).toHaveAttribute('aria-busy', 'true')
      await expect(d.toggleNote).toHaveText(WAITING)
      await shot(ada.page, info, 'keeper-switch-pending')
      ada.releaseChat()

      // Met from the keeper's signed state, with the admin's evidence.
      await expect(d.toggle).toHaveAttribute('aria-busy', 'false', { timeout: 60_000 })
      await expect(d.toggle).toBeChecked()
      await expect(d.evidence).toHaveText('Joining needs approval. This room’s keeper asks you about everyone new.')
      await expect(d.status).toContainText('Configured')
      await shot(ada.page, info, 'keeper-switch-on')

      // The member's view follows, locked, with the member's evidence.
      await expect(m.toggle).toBeChecked({ timeout: 60_000 })
      await expect(m.toggle).toBeDisabled()
      await expect(m.evidence).toHaveText('Joining needs approval. This room’s keeper asks its admins about everyone new.')

      // Both apps share the room's new link, which knocks.
      for (const p of [ada.page, bob.page]) {
        await expect.poll(async () => parseRoomLink(await p.locator('#shareUrl').inputValue()).invitation?.ownerApprovedRoom, { timeout: 60_000 })
          .toBe(k.roomId)
      }
      // Room details has the same one switch for the admin, and nothing for the member.
      await openRoomInfoPage(ada.page, 'Invite link')
      await expect(ada.page.locator('#toggleAskFirst')).toBeVisible()
      await expect(ada.page.locator('#toggleAskFirst')).toHaveAttribute('data-on', 'true')
      await expect(ada.page.locator('#toggleKnock')).toBeHidden()
      await openRoomInfoPage(bob.page, 'Invite link')
      await expect(bob.page.locator('#askFirstRow')).toBeHidden()

      // Bob's app keeps the room as the keeper changed it: when the room left
      // its first key, as the keeper signed it, and that only the keeper's
      // desk brings this device up to date from now on.
      const kept = await bob.page.evaluate((room) => {
        const key = Object.keys(localStorage).find((name) => name.startsWith(`kithmoot.rotated-room.v1.${room}.`))
        return key ? JSON.parse(localStorage.getItem(key)!) as { rotatedAt: number; desk?: string } : null
      }, k.roomId)
      expect(kept?.rotatedAt).toBe(k.keeperState!.rotatedAt)
      expect(kept?.desk).toBe('authority')

      // Everybody stays in, on the new key, and after a reload too.
      await say(bob.page, 'Still here after the switch')
      await expect(ada.page.locator('#chatLog')).toContainText('Still here after the switch', { timeout: 60_000 })
      await bob.page.reload()
      await join(bob.page)
      await expect(bob.page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
      await say(bob.page, 'Back after a reload')
      await expect(ada.page.locator('#chatLog')).toContainText('Back after a reload', { timeout: 60_000 })
    } finally {
      await Promise.all([ada, bob].map((p) => p.context.close()))
      await k.leave().catch(() => {})
    }
  })

  test('after a removal, a guest who left and missed the rekey comes back in without knocking again', async ({ browser, baseURL }) => {
    test.setTimeout(240_000)
    const adminSk = generateSecretKey()
    const k = await keeper(baseURL!, { askFirst: true, admins: [getPublicKey(adminSk)] })
    const relays = relaysOf(k.url)
    const ada = await person(browser, baseURL!, 'Ada', relays, adminSk)
    const rowan = await person(browser, baseURL!, 'Rowan', relays)
    try {
      await knockIn(ada.page, k.url)
      await knock(rowan.page, k.url)
      const card = ada.page.locator('#approvals .approvalCard.knock')
      await expect(card).toContainText('Rowan wants to join.', { timeout: 60_000 })
      await card.getByRole('button', { name: 'Let in', exact: true }).click()
      await join(rowan.page)
      await expect(rowan.page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
      await say(ada.page, 'Before the removal')
      await expect(rowan.page.locator('#chatLog')).toContainText('Before the removal', { timeout: 30_000 })

      // Rowan leaves, so is off the roster when somebody is removed: the
      // removal's new key has no copy for Rowan's device.
      await leaveRoom(rowan.page)
      await expect(rowan.page.locator('#roomArea')).toBeHidden({ timeout: 30_000 })
      const before = k.session.epoch
      await k.session.rekey({ authoritySk: k.keeperState!.inviterSk, removed: [getPublicKey(generateSecretKey())] })
      expect(k.session.epoch).toBe(before + 1)
      await say(ada.page, 'After the removal')

      // Back by the link: the keeper hands the new key to somebody it let in.
      await rowan.page.goto(k.url)
      await join(rowan.page)
      await expect(rowan.page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
      await expect(rowan.page.locator('#chatLog')).toContainText('After the removal', { timeout: 60_000 })
      await expect(ada.page.locator('#approvals .approvalCard.knock')).toHaveCount(0)
    } finally {
      await Promise.all([ada, rowan].map((p) => p.context.close()))
      await k.leave().catch(() => {})
    }
  })
})
