import { test, expect, type Browser, type BrowserContext, type BrowserContextOptions, type Page, type TestInfo } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { bytesToHex } from '@noble/hashes/utils'
import { RoomAgent } from '../src/agent.js'
import { CONTROL_CHANNEL } from '../src/control.js'
import { KINDS } from '../src/kinds.js'
import { parseRoomLink } from '../src/link.js'
import { join, leaveRoom, leaveToChats, newDeviceContext, open, openBoardsDestination, openRoomDetails, openRoomInfoPage, requestAdmission, switchToRoom } from './browser.js'
import { accountDevice, signInAccount } from './nostr-account.js'
import { agentRelaysFor } from './relays.js'
import type { SessionTiming } from '../src/session.js'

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

interface Person { context: BrowserContext; page: Page; holdChat(on: boolean): void; releaseChat(): void; dropEvents(on: boolean): void }

/** A browser for one person: their name typed in, their identity chosen
 *  beforehand when given, their chat held on its way out on request, and
 *  everything they publish lost on the way, also on request. */
async function person(browser: Browser, baseURL: string, name: string, relays: string[], sk?: Uint8Array): Promise<Person> {
  const context = await newDeviceContext(browser, baseURL, { viewport: { width: 1280, height: 860 } })
  if (sk) await context.addInitScript((hex) => localStorage.setItem('kithmoot.participant', hex as string), bytesToHex(sk))
  await context.addInitScript((typed) => localStorage.setItem('kithmoot.name', typed as string), name)
  let holding = false, dropping = false
  const held: Array<() => void> = []
  for (const relay of relays) {
    await context.routeWebSocket(relay, (ws) => {
      const upstream = ws.connectToServer()
      ws.onMessage((raw) => {
        const frame = JSON.parse(String(raw)) as [string, { kind?: number }]
        if (dropping && frame[0] === 'EVENT') return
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
    dropEvents: (on) => { dropping = on },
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

/** The keeper again, from what it saved: a restart. */
function restarted(baseURL: string, state: NonNullable<RoomAgent['keeperState']>, admins: string[], timing?: SessionTiming): Promise<RoomAgent> {
  return RoomAgent.create({ base: baseURL, name: 'Keeper', agent: false, ...agentRelaysFor(baseURL), admins, state, ...(timing ? { timing } : {}) })
}

/** Until the app follows the keeper to the link that knocks. */
async function followsTheSwitch(page: Page, roomId: string): Promise<void> {
  await expect.poll(async () => parseRoomLink(await page.locator('#shareUrl').inputValue()).invitation?.ownerApprovedRoom, { timeout: 60_000 })
    .toBe(roomId)
}

/** Records, for the test, any moment the page says the room has closed on
 *  this device and needs its host again, and with `roomArea` any moment the
 *  room, once shown, goes. Install it before the page first loads;
 *  `watchingForClosing` says it is running in the page. */
async function watchForClosing(context: BrowserContext, roomArea = false): Promise<void> {
  await context.addInitScript((watchArea) => {
    (window as unknown as { watchingForClosing?: boolean }).watchingForClosing = true
    let shown = false
    const look = (): void => {
      const said = ['arrivalTitle', 'arrivalLead', 'status', 'epochNotice'].map((id) => document.getElementById(id)?.textContent ?? '').join(' ')
      if (/approve this device again|has a new key|has been replaced|declined/.test(said)) localStorage.setItem('test.roomClosed', said)
      const area = document.getElementById('roomArea')
      if (!watchArea || !area) return
      if (!area.hidden) shown = true
      else if (shown) localStorage.setItem('test.roomClosed', 'The room closed.')
    }
    document.addEventListener('DOMContentLoaded', () => {
      new MutationObserver(look).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['hidden'] })
      look()
    })
  }, roomArea)
}

async function stayedOpen(page: Page): Promise<void> {
  expect(await page.evaluate(() => (window as unknown as { watchingForClosing?: boolean }).watchingForClosing)).toBe(true)
  expect(await page.evaluate(() => localStorage.getItem('test.roomClosed'))).toBeNull()
}

/** A signed-in account's browser, desktop-sized, its signer in Node. */
async function accountPerson(browser: Browser, baseURL: string, sk: Uint8Array): Promise<{ context: BrowserContext; page: Page }> {
  const desktop = { newContext: (options?: BrowserContextOptions) => browser.newContext({ ...options, viewport: { width: 1280, height: 860 } }) }
  const context = await accountDevice(desktop, baseURL, sk)
  const page = await context.newPage()
  await signInAccount(page, baseURL)
  return { context, page }
}

/** In by a link as the signed-in account: through the door, or straight in. */
async function enterAsAccount(page: Page, link: string): Promise<void> {
  // Through a blank page, so this is a full load: from the start page a
  // link differs only in its fragment, a same-document navigation.
  await page.goto('about:blank')
  await page.goto(link)
  await expect(page.locator('#roomArea:visible, #join:visible, #requestAdmission:visible').first()).toBeVisible({ timeout: 60_000 })
  if (await page.locator('#requestAdmission').isVisible()) await requestAdmission(page)
  if (!await page.locator('#roomArea').isVisible()) {
    await expect(page.locator('#roomArea:visible, #join:visible').first()).toBeVisible({ timeout: 60_000 })
    if (await page.locator('#displayName').isVisible()) await page.locator('#displayName').fill('Ada')
    if (await page.locator('#join').isVisible()) await page.locator('#join').click()
  }
  await expect(page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
}

async function channelShown(page: Page, name: string): Promise<void> {
  await openRoomInfoPage(page, 'Conversations')
  await expect(page.locator(`#channelBar button[data-channel="${name}"]`)).toBeVisible({ timeout: 60_000 })
  await page.locator('#roomSheetClose').click()
}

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

      const oldLink = k.url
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

      // The old link, opened by somebody new, says it no longer works.
      const carol = await person(browser, baseURL!, 'Carol', relays)
      try {
        await carol.page.goto(oldLink)
        await expect(carol.page.locator('#arrivalTitle')).toHaveText('This invite link is no longer valid', { timeout: 60_000 })
        await expect(carol.page.locator('#arrivalLead')).toHaveText('Ask somebody in the room for its current invite link.')
      } finally { await carol.context.close() }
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

  test('a guest the keeper no longer knows, back after missing a rekey, is asked about again and comes in, and the room never closes', async ({ browser, baseURL }) => {
    test.setTimeout(300_000)
    const adminSk = generateSecretKey(), rowanSk = generateSecretKey()
    const admins = [getPublicKey(adminSk)], rowanPk = getPublicKey(rowanSk)
    let k = await keeper(baseURL!, { admins })
    const relays = relaysOf(k.url)
    const ada = await person(browser, baseURL!, 'Ada', relays, adminSk)
    const rowan = await person(browser, baseURL!, 'Rowan', relays, rowanSk)
    await watchForClosing(rowan.context)
    try {
      await walkIn(ada.page, k.url, 'Ada')
      // The room changes to asking first, and Rowan is let in after.
      await k.setAskFirst(true)
      await followsTheSwitch(ada.page, k.roomId)
      await knock(rowan.page, k.url)
      const card = ada.page.locator('#approvals .approvalCard.knock')
      await expect(card).toContainText('Rowan wants to join.', { timeout: 60_000 })
      await card.getByRole('button', { name: 'Let in', exact: true }).click()
      await join(rowan.page)
      await expect(rowan.page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
      await say(ada.page, 'Before the removal')
      await expect(rowan.page.locator('#chatLog')).toContainText('Before the removal', { timeout: 30_000 })
      await leaveRoom(rowan.page)
      await expect(rowan.page.locator('#roomArea')).toBeHidden({ timeout: 30_000 })

      // A keeper proven let somebody in knows them for good, so this is a
      // keeper restored from an older copy of its state, from before it let
      // Rowan in. Its desk no longer knows Rowan.
      const state = k.keeperState!
      expect(state.known).toContain(rowanPk)
      await k.leave()
      k = await restarted(baseURL!, { ...state, known: state.known!.filter((p) => p !== rowanPk) }, admins)
      await expect.poll(() => k.session.participants().some((v) => v.participant === admins[0]), { timeout: 60_000 }).toBe(true)
      // Somebody is removed while Rowan is away: the new key has no copy for Rowan.
      const before = k.session.epoch
      await k.session.rekey({ authoritySk: k.keeperState!.inviterSk, removed: [getPublicKey(generateSecretKey())] })
      expect(k.session.epoch).toBe(before + 1)
      await say(ada.page, 'After the removal')

      // Back, Rowan's app asks the admins again, quietly, and says so.
      await rowan.page.evaluate(() => localStorage.removeItem('test.roomClosed'))
      await rowan.page.goto(k.url)
      await join(rowan.page)
      await expect(rowan.page.locator('#status')).toContainText('needs to let this device in again', { timeout: 60_000 })
      await expect(card).toContainText('Rowan wants to join.', { timeout: 60_000 })
      await card.getByRole('button', { name: 'Let in', exact: true }).click()
      await expect(rowan.page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
      await expect(rowan.page.locator('#chatLog')).toContainText('After the removal', { timeout: 60_000 })
      await say(rowan.page, 'Back in')
      await expect(ada.page.locator('#chatLog')).toContainText('Back in', { timeout: 60_000 })
      await stayedOpen(rowan.page)
    } finally {
      await Promise.all([ada, rowan].map((p) => p.context.close()))
      await k.leave().catch(() => {})
    }
  })

  test('guests in the room the keeper no longer knows miss a rekey: the room stays open and asks its admins, who let one in and turn one away', async ({ browser, baseURL }) => {
    test.setTimeout(420_000)
    const adminSk = generateSecretKey(), rowanSk = generateSecretKey(), samSk = generateSecretKey()
    const admins = [getPublicKey(adminSk)], guests = [getPublicKey(rowanSk), getPublicKey(samSk)]
    let k = await keeper(baseURL!, { admins })
    const relays = relaysOf(k.url)
    const ada = await person(browser, baseURL!, 'Ada', relays, adminSk)
    const rowan = await person(browser, baseURL!, 'Rowan', relays, rowanSk)
    const sam = await person(browser, baseURL!, 'Sam', relays, samSk)
    await watchForClosing(rowan.context, true)
    const cardFor = (name: string) => ada.page.locator('#approvals .approvalCard.knock', { hasText: `${name} wants to join.` })
    try {
      // The room changes to asking first, and both guests are let in after.
      await walkIn(ada.page, k.url, 'Ada')
      await k.setAskFirst(true)
      await followsTheSwitch(ada.page, k.roomId)
      for (const [guest, name] of [[rowan, 'Rowan'], [sam, 'Sam']] as const) {
        await knock(guest.page, k.url)
        await cardFor(name).getByRole('button', { name: 'Let in', exact: true }).click({ timeout: 60_000 })
        await join(guest.page)
        await expect(guest.page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
      }
      await say(ada.page, 'Before the removal')
      for (const guest of [rowan, sam]) await expect(guest.page.locator('#chatLog')).toContainText('Before the removal', { timeout: 30_000 })

      // Both guests stay in the room, but nothing they send arrives. The
      // keeper is restored from an older copy of its state, from before it
      // let them in, and is quick to see who has gone quiet.
      rowan.dropEvents(true)
      sam.dropEvents(true)
      const state = k.keeperState!
      expect(state.known).toEqual(expect.arrayContaining(guests))
      await k.leave()
      k = await restarted(baseURL!, { ...state, known: state.known!.filter((p) => !guests.includes(p)) }, admins, { presenceTtlSeconds: 45 })
      await expect.poll(() => {
        const here = k.session.participants().map((v) => v.participant)
        return here.includes(admins[0]) && !guests.some((p) => here.includes(p))
      }, { timeout: 150_000 }).toBe(true)
      // Somebody is removed: the new key has no copy for either guest.
      const before = k.session.epoch
      await k.session.rekey({ authoritySk: k.keeperState!.inviterSk, removed: [getPublicKey(generateSecretKey())] })
      expect(k.session.epoch).toBe(before + 1)
      rowan.dropEvents(false)
      sam.dropEvents(false)
      await say(ada.page, 'After the removal')

      // Each guest's room stays on screen and asks the admins, and says so.
      for (const guest of [rowan, sam]) {
        await expect(guest.page.locator('#epochNotice')).toContainText('needs to let this device in again', { timeout: 90_000 })
        await expect(guest.page.locator('#roomArea')).toBeVisible()
      }
      // Not now: Sam is told so.
      await cardFor('Sam').getByRole('button', { name: 'Not now', exact: true }).click({ timeout: 60_000 })
      await expect(sam.page.locator('#status')).toContainText('declined your request to come back in', { timeout: 60_000 })
      // Let in: Rowan catches up in place, and the room never closed.
      await cardFor('Rowan').getByRole('button', { name: 'Let in', exact: true }).click({ timeout: 60_000 })
      await expect(rowan.page.locator('#epochNotice')).toBeHidden({ timeout: 60_000 })
      await expect(rowan.page.locator('#chatLog')).toContainText('After the removal', { timeout: 60_000 })
      await say(rowan.page, 'Still here')
      await expect(ada.page.locator('#chatLog')).toContainText('Still here', { timeout: 60_000 })
      await stayedOpen(rowan.page)
    } finally {
      await Promise.all([ada, rowan, sam].map((p) => p.context.close()))
      await k.leave().catch(() => {})
    }
  })

  test('a member back while the keeper is away waits for it, and comes in once it is back', async ({ browser, baseURL }) => {
    test.setTimeout(300_000)
    const adminSk = generateSecretKey()
    const admins = [getPublicKey(adminSk)]
    let k = await keeper(baseURL!, { askFirst: true, admins })
    const ada = await person(browser, baseURL!, 'Ada', relaysOf(k.url), adminSk)
    try {
      await knockIn(ada.page, k.url)
      await leaveRoom(ada.page)
      await expect(ada.page.locator('#roomArea')).toBeHidden({ timeout: 30_000 })
      // A removal while Ada is away, then the keeper goes too.
      await k.session.rekey({ authoritySk: k.keeperState!.inviterSk, removed: [getPublicKey(generateSecretKey())] })
      await k.session.chat.send('Said before the keeper went')
      const state = k.keeperState!
      await k.leave()

      // Ada comes back: nobody can bring her app up to date, and it says
      // who it is waiting for, and keeps asking.
      await ada.page.goto(k.url)
      await join(ada.page)
      await expect(ada.page.locator('#status')).toContainText(/Waiting for the room.s keeper/, { timeout: 90_000 })
      await ada.page.waitForTimeout(30_000)
      await expect(ada.page.locator('#roomArea')).toBeHidden()

      // The keeper restarts, and Ada is in with no card and nothing pressed.
      k = await restarted(baseURL!, state, admins)
      await expect(ada.page.locator('#roomArea')).toBeVisible({ timeout: 90_000 })
      await expect(ada.page.locator('#chatLog')).toContainText('Said before the keeper went', { timeout: 60_000 })
      await say(ada.page, 'Back with the keeper')
      await expect.poll(() => k.session.chat.messages().some((m) => m.text === 'Back with the keeper'), { timeout: 60_000 }).toBe(true)
    } finally {
      await ada.context.close()
      await k.leave().catch(() => {})
    }
  })

  test('a room that changes to asking first keeps its place in Workspace, its unread count and its channels', async ({ browser, baseURL }) => {
    test.setTimeout(300_000)
    const adaSk = generateSecretKey(), adaPk = getPublicKey(adaSk)
    const k = await keeper(baseURL!, { admins: [adaPk] })
    await k.setChannel('design', true)
    const { context, page } = await accountPerson(browser, baseURL!, adaSk)
    const row = page.locator('#roomList .roomRow', { has: page.getByRole('button', { name: 'Open Ask room', exact: true }) })
    const needsYou = (text: string) => page.locator('#workspaceWorkCards .workspaceWorkCard').filter({ hasText: text })
    const workspace = async () => {
      await openBoardsDestination(page)
      await page.locator('#workspaceInboxTab').click()
    }
    try {
      await enterAsAccount(page, k.url)
      await expect.poll(() => k.session.participants().some((v) => v.participant === adaPk), { timeout: 60_000 }).toBe(true)
      await channelShown(page, 'design')

      // Before: away from the room, a message for Ada is unread on the list
      // and waits for her in Workspace.
      await leaveToChats(page)
      await k.session.chat.send('Ada, before the change', { mentions: [adaPk] })
      await expect(row.locator('.unread:not(.agent)')).toHaveText('1', { timeout: 60_000 })
      await workspace()
      await expect(needsYou('Ada, before the change')).toContainText('Mentioned you', { timeout: 60_000 })
      const entry = await needsYou('Ada, before the change').locator('.workMeta').textContent()
      expect(entry).toContain('Ask room')

      // The change, with Ada in the room.
      await switchToRoom(page, 'Ask room')
      await join(page)
      await expect(page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
      await k.setAskFirst(true)
      await followsTheSwitch(page, k.roomId)

      // After: the same row, the same count, the same place in Workspace.
      await leaveToChats(page)
      await k.session.chat.send('Ada, after the change', { mentions: [adaPk] })
      await expect(row.locator('.unread:not(.agent)')).toHaveText('1', { timeout: 60_000 })
      await workspace()
      await expect(needsYou('Ada, after the change')).toContainText('Mentioned you', { timeout: 60_000 })
      await expect(needsYou('Ada, after the change').locator('.workMeta')).toHaveText(entry!)
      await expect(page.locator('#workspaceWorkStatus')).not.toContainText('opening')
      // And its channels.
      await switchToRoom(page, 'Ask room')
      await join(page)
      await expect(page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
      await channelShown(page, 'design')
    } finally {
      await context.close()
      await k.leave().catch(() => {})
    }
  })

  test('a draft and the account’s bookmark come through the change to asking first', async ({ browser, baseURL }) => {
    test.setTimeout(300_000)
    const adaSk = generateSecretKey(), adaPk = getPublicKey(adaSk)
    const k = await keeper(baseURL!, { admins: [adaPk] })
    const first = await accountPerson(browser, baseURL!, adaSk)
    let second: { context: BrowserContext; page: Page } | undefined
    try {
      const page = first.page
      await enterAsAccount(page, k.url)
      await page.locator('#chatInput').fill('Half a thought')
      await k.setAskFirst(true)
      await followsTheSwitch(page, k.roomId)
      await expect(page.locator('#chatInput')).toHaveValue('Half a thought')
      // Kept on this device: still there after leaving and a reload.
      await leaveToChats(page)
      await page.reload()
      await switchToRoom(page, 'Ask room')
      await join(page)
      await expect(page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
      await expect(page.locator('#chatInput')).toHaveValue('Half a thought', { timeout: 30_000 })
      await say(page, 'From the first device, after the change')

      // The account's other browser has the room from its bookmark, and gets in.
      second = await accountPerson(browser, baseURL!, adaSk)
      const other = second.page
      await expect(other.locator('#roomList').getByRole('button', { name: 'Open Ask room', exact: true })).toBeVisible({ timeout: 60_000 })
      await other.locator('#roomList').getByRole('button', { name: 'Open Ask room', exact: true }).click()
      await expect(other.locator('#roomArea:visible, #join:visible, #requestAdmission:visible').first()).toBeVisible({ timeout: 60_000 })
      if (await other.locator('#requestAdmission').isVisible()) await requestAdmission(other)
      await join(other)
      await expect(other.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
      await expect(other.locator('#chatLog')).toContainText('From the first device, after the change', { timeout: 60_000 })
    } finally {
      await first.context.close()
      await second?.context.close()
      await k.leave().catch(() => {})
    }
  })
})

test.describe('the people an admin can remove', () => {
  test.beforeEach(({}, info) => { test.skip(info.project.name !== 'chromium' && info.project.name !== 'chromium-desktop', 'one engine drives the keeper') })

  test('a person’s buttons stay put while somebody else changes', async ({ browser, baseURL }) => {
    test.setTimeout(180_000)
    const adminSk = generateSecretKey()
    const k = await keeper(baseURL!, { admins: [getPublicKey(adminSk)], roomName: 'Steady room' })
    const relays = relaysOf(k.url)
    const ada = await person(browser, baseURL!, 'Ada', relays, adminSk)
    const bob = await person(browser, baseURL!, 'Bob', relays)
    try {
      await walkIn(ada.page, k.url, 'Ada')
      await walkIn(bob.page, k.url, 'Bob')
      const { page } = ada
      await openRoomDetails(page)
      await expect(page.locator('#hostPanel')).toBeVisible({ timeout: 60_000 })
      await page.locator('#hostPanel > summary').click()
      const rows = page.locator('#hostList .hostRow')
      const remove = rows.filter({ hasText: 'Bob' }).getByRole('button', { name: 'Remove', exact: true })
      const keeperIs = async (name: string): Promise<void> => {
        await k.session.setDisplayName(name)
        // The list has been drawn again.
        await expect(rows.filter({ hasText: 'looks after this room' })).toContainText(name, { timeout: 30_000 })
      }

      // Under the keyboard.
      await remove.focus()
      await keeperIs('Second name')
      await expect(remove).toBeFocused()

      // Under the pointer, between down and up.
      await remove.hover()
      await page.mouse.down()
      await keeperIs('Third name')
      await page.mouse.up()
      await expect(page.locator('#actionConfirm')).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(page.locator('#actionConfirm')).not.toBeVisible()

      // The keeper's row was drawn again each time, not added again.
      await expect(rows).toHaveCount(2)
    } finally {
      await ada.context.close()
      await bob.context.close()
      await k.leave().catch(() => {})
    }
  })
})

test.describe('a removal the keeper cannot get out', () => {
  test.beforeEach(({}, info) => { test.skip(info.project.name !== 'chromium' && info.project.name !== 'chromium-desktop', 'one engine drives the keeper') })

  test('the admin is told it was not confirmed, and can ask again', async ({ browser, baseURL }, info) => {
    test.setTimeout(240_000)
    const adminSk = generateSecretKey()
    const k = await keeper(baseURL!, { admins: [getPublicKey(adminSk)], roomName: 'Removal room' })
    const relays = relaysOf(k.url)
    const ada = await person(browser, baseURL!, 'Ada', relays, adminSk)
    const bob = await person(browser, baseURL!, 'Bob', relays)
    try {
      await walkIn(ada.page, k.url, 'Ada')
      await walkIn(bob.page, k.url, 'Bob')
      const { page } = ada
      const row = page.locator('#hostList .hostRow').filter({ hasText: 'Bob' })
      await openRoomDetails(page)
      await expect(page.locator('#hostPanel')).toBeVisible({ timeout: 60_000 })
      await page.locator('#hostPanel > summary').click()
      const remove = async (): Promise<void> => {
        await row.getByRole('button', { name: 'Remove', exact: true }).click()
        await page.locator('#actionConfirm').click()
      }

      // No relay takes the keeper's key change.
      let tried = 0
      k.session.rekey = async () => { tried++; throw new Error('no relay answered in time') }
      await page.clock.install()
      await remove()
      await expect(row.locator('.removalNote')).toHaveText('Waiting for the keeper to confirm.')
      await expect.poll(() => tried).toBe(1)
      await page.clock.fastForward(61_000)
      await expect(row.locator('.removalNote')).toHaveText('Not confirmed. They may still be able to read this room. Press Remove again.')
      const line = page.locator('#chatLog .system').filter({ hasText: 'Removing Bob was not confirmed. They may still be able to read this room. Press Remove again in Room info.' })
      await expect(line).toHaveCount(1)
      await row.scrollIntoViewIfNeeded()
      await shot(page, info, 'removal-not-confirmed', 'page')
      await page.setViewportSize({ width: 390, height: 844 })
      await row.scrollIntoViewIfNeeded()
      await shot(page, info, 'removal-not-confirmed-phone', 'page')
      await page.setViewportSize({ width: 1280, height: 860 })
      // Bob was told nothing, and can indeed still read the room.
      await expect(bob.page.locator('#chatLog')).not.toContainText('not confirmed')
      await k.session.chat.send('Still here')
      await expect(bob.page.locator('#chatLog')).toContainText('Still here', { timeout: 30_000 })

      // He goes offline. He is still not removed, so he can still be.
      await leaveRoom(bob.page)
      await expect.poll(() => k.roster().some((v) => v.name === 'Bob'), { timeout: 60_000 }).toBe(false)
      await expect(row.locator('.removalNote')).toContainText('Not confirmed.')
      await expect(row.getByRole('button', { name: 'Mute' })).toHaveCount(0)

      // The relays are back.
      delete (k.session as { rekey?: unknown }).rekey
      await row.getByRole('button', { name: 'Remove', exact: true }).click()
      await expect(page.locator('#chatLog .system').filter({ hasText: 'Bob was removed' })).toHaveCount(1, { timeout: 30_000 })
      await expect(row).toHaveCount(0)
      expect(k.session.epoch).toBe(1)
      await page.clock.fastForward(61_000)
      await expect(line).toHaveCount(1)
    } finally {
      await ada.context.close()
      await bob.context.close()
      await k.leave().catch(() => {})
    }
  })
})
