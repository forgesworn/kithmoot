import { rm } from 'node:fs/promises'
import { timeSavedRoom } from './offline-room-timing.js'
import { createRoomInvitation, deriveInvitationId } from '../src/invitation.js'
import { RoomAgent } from '../src/agent.js'
import { encodeRoomLink } from '../src/link.js'
import { generateRoomSecret } from '../src/room.js'
import { KINDS } from '../src/kinds.js'
import { bytesToHex } from '@noble/hashes/utils'
import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { openNewRoomForm, requestAdmission, openRoomDetails, leaveRoom, TEST_RELAY_WS, leaveToChats, openRoomInfoPage, nameCreator } from './browser.js'
import { parseRoomLink } from '../src/link.js'
import { agentRelaysFor, openRoomUrl } from './relays.js'
import { getPublicKey, type Event } from 'nostr-tools/pure'
import { hexToBytes } from '@noble/hashes/utils'
import WebSocket from 'ws'

/** Everything the local test relay holds for a filter, read straight off it. */
function relayHolds(filter: Record<string, unknown>): Promise<Event[]> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(TEST_RELAY_WS)
    const events: Event[] = []
    socket.on('open', () => socket.send(JSON.stringify(['REQ', 'held', filter])))
    socket.on('message', raw => {
      const frame = JSON.parse(String(raw))
      if (frame[0] === 'EVENT' && frame[1] === 'held') events.push(frame[2])
      if (frame[0] === 'EOSE' && frame[1] === 'held') { socket.close(); resolve(events) }
    })
    socket.on('error', reject)
  })
}

/** Real WebSocket relay and built app; every creator socket is closed
 * before the next device opens its first invitation. */
async function device(browser: Browser, baseURL: string, storageState?: Awaited<ReturnType<BrowserContext['storageState']>>) {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block', storageState, viewport: { width: 390, height: 740 } })
  await isolateRoomNetwork(context, baseURL)
  return context
}

async function isolateRoomNetwork(context: BrowserContext, baseURL: string) {
  const relay = new URL('/__test-relay', baseURL); relay.protocol = 'wss:'
  await context.addInitScript(relay => {
    const Native = window.WebSocket
    window.WebSocket = class extends Native {
      constructor(url: string | URL, protocols?: string | string[]) {
        const defaults = ['wss://relay.trotters.cc', 'wss://nostr.mom', 'wss://nos.lol', 'wss://relay.primal.net', 'wss://purplepag.es', 'wss://relay.damus.io', 'wss://nostr.oxtr.dev', 'wss://relay.ditto.pub', 'wss://nostr.data.haus', 'wss://offchain.pub']
        const target = defaults.includes(String(url).replace(/\/$/, '')) ? relay : String(url)
        if (target !== relay) throw new Error('External relay blocked by group acceptance test')
        super(target, protocols)
      }
    }
  }, relay.href)
  await context.route('**/turn', route => route.fulfill({ status: 503, body: '' }))
}

async function enter(page: Page, link: string, name: string) {
  await openRoomUrl(page, link)
  // A room this device has joined opens by itself; an invitation gets the door.
  await expect(page.locator('#join:visible, #roomArea:visible').first()).toBeVisible()
  if (await page.locator('#roomArea').isVisible()) return
  await page.locator('#displayName').fill(name)
  await page.locator('#join').click()
  await expect(page.locator('#roomArea')).toBeVisible()
}

async function create(page: Page, baseURL: string, temporary = false) {
  await page.goto(baseURL)
  await openNewRoomForm(page)
  await page.locator('#roomName').fill('Our group')
  if (temporary) {
    const host = createRoomInvitation(false)
    const secret = generateRoomSecret()
    const relay = new URL('/__test-relay', baseURL); relay.protocol = 'wss:'
    const link = encodeRoomLink(baseURL, { invitation: host.invitation, relays: [relay.href], iceUrls: [], name: 'Our group' })
    await page.evaluate(({ key, record }) => localStorage.setItem(key, JSON.stringify(record)), {
      key: 'kithmoot.invitation-owner.v1.' + deriveInvitationId(host.invitation),
      record: { roomSecret: bytesToHex(secret), inviterSk: bytesToHex(host.inviterSk), createdAt: Math.floor(Date.now() / 1000) },
    })
    await openRoomUrl(page, link)
    await expect(page.locator('#join')).toBeVisible()
    return link
  }
  await nameCreator(page, 'Creator')
  await page.locator('#create').click()
  await expect(page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
  return page.locator('#shareUrl').inputValue()
}

test('a group invitation can be retried after its relay goes quiet', async ({ browser, baseURL }) => {
  const relay = agentRelaysFor(baseURL!)
  const guest = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block' })
  let owner: RoomAgent | undefined
  let answerInvitation = false
  let invitationQueries = 0
  try {
    owner = await RoomAgent.create({
      base: baseURL!, name: 'Host', ...relay,
      state: { secret: generateRoomSecret(), inviterSk: generateRoomSecret(), bearer: generateRoomSecret(), persistent: true },
    })
    const link = owner.url
    const invitation = parseRoomLink(link).invitation!
    const filter = { kinds: [KINDS.GROUP_INVITATION], '#d': [deriveInvitationId(invitation)] }
    await expect.poll(async () => (await relayHolds(filter)).length).toBeGreaterThan(0)
    await guest.routeWebSocket('**', socket => {
      if (!relay.relays.includes(socket.url())) { socket.close(); return }
      const upstream = socket.connectToServer()
      socket.onMessage(raw => {
        const frame = JSON.parse(String(raw))
        if (frame[0] === 'REQ' && frame[2]?.kinds?.includes(KINDS.GROUP_INVITATION)) {
          invitationQueries++
          if (!answerInvitation) return
        }
        upstream.send(raw)
      })
    })
    const page = await guest.newPage()
    await page.goto(link)
    await expect.poll(() => invitationQueries).toBeGreaterThan(0)
    await expect(page.locator('#arrivalTitle')).toHaveText('The invite link could not be loaded')
    await expect(page.locator('#arrivalLead')).toContainText('Check your connection and choose Try the link again.')
    await expect(page.locator('#joinRoomForm')).toBeHidden()
    answerInvitation = true
    await page.getByRole('button', { name: 'Try the link again' }).click()
    await page.locator('#displayName').fill('Guest')
    await page.locator('#join').click()
    await expect(page.locator('#roomArea')).toBeVisible()
  } finally { await Promise.all([guest.close(), owner?.leave()]) }
})

test('a new member joins two days after everyone leaves, then both members return after restarting', async ({ browser, baseURL }) => {
  const contexts: BrowserContext[] = []
  try {
    const owner = await device(browser, baseURL!); contexts.push(owner)
    const page = await owner.newPage()
    const link = await create(page, baseURL!)
    expect(parseRoomLink(link).invitation?.persistent).toBe(true)
    expect(parseRoomLink(link).secret).toBeUndefined()
    await page.locator('#chatInput').fill('See you later')
    await page.locator('#chatInput').press('Enter')
    await expect(page.locator('#chatLog')).toContainText('See you later')
    const ownerState = await owner.storageState()
    await owner.close()

    const visitor = await device(browser, baseURL!); contexts.push(visitor)
    const arrival = await visitor.newPage()
    await arrival.clock.setFixedTime(new Date(Date.now() + 2 * 86400_000))
    await enter(arrival, link, 'Visitor')
    await expect(arrival.locator('#chatLog')).toContainText('See you later')
    await openRoomInfoPage(arrival, 'Invite link')
    await expect(arrival.locator('#toggleKeep')).toHaveAttribute('aria-pressed', 'true')
    await expect(arrival.locator('#invitationAvailability')).toContainText('everyone closes the app')
    await expect(arrival.locator('#rotateShare')).toBeHidden()
    const visitorState = await visitor.storageState()
    await visitor.close()

    const returning = await device(browser, baseURL!, visitorState); contexts.push(returning)
    const back = await returning.newPage()
    await back.clock.setFixedTime(new Date(Date.now() + 4 * 86400_000))
    await back.goto(baseURL!)
    await expect(back.locator('#roomList .roomName')).toHaveText('Our group')
    await back.locator('#roomList button.open').click()
    await expect(back.locator('#roomArea')).toBeVisible()
    await expect(back.locator('#chatLog')).toContainText('See you later')
    await back.locator('#chatInput').fill('Back after the weekend')
    await back.locator('#chatInput').press('Enter')
    await expect(back.locator('#chatLog')).toContainText('Back after the weekend')
    await returning.close()

    const restored = await device(browser, baseURL!, ownerState); contexts.push(restored)
    const creator = await restored.newPage()
    await creator.clock.setFixedTime(new Date(Date.now() + 4 * 86400_000))
    await enter(creator, link, 'Creator')
    await expect(creator.locator('#chatLog')).toContainText('Back after the weekend')
    await openRoomInfoPage(creator, 'Invite link')
    await expect(creator.locator('#rotateShare')).toBeVisible()
  } finally { await Promise.all(contexts.map(context => context.close())) }
})

test('the creator ends a browser room for everyone: members are taken out, the old link is refused, and both lists say it ended', async ({ browser, baseURL }) => {
  const contexts: BrowserContext[] = []
  try {
    const owner = await device(browser, baseURL!); contexts.push(owner)
    const page = await owner.newPage()
    const link = await create(page, baseURL!)

    const member = await device(browser, baseURL!); contexts.push(member)
    const other = await member.newPage()
    await enter(other, link, 'Member')
    await other.locator('#chatInput').fill('Member here')
    await other.locator('#chatInput').press('Enter')
    await expect(page.locator('#chatLog')).toContainText('Member here')
    await openRoomDetails(other)
    await expect(other.locator('#endRoom')).toBeHidden()
    await other.locator('#roomSheetClose').click()

    await openRoomDetails(page)
    await expect(page.locator('#endRoomNote')).toBeVisible()
    await page.locator('#endRoom').click()
    await expect(page.getByRole('alertdialog')).toContainText('People keep what they already received.')
    await page.locator('#actionConfirm').click()
    await expect(page.locator('#status')).toContainText('You ended this room for everyone')
    await expect(page.locator('#roomArea')).toBeHidden()

    await expect(other.locator('#status')).toContainText('ended by the person who started it', { timeout: 20_000 })
    await expect(other.locator('#roomArea')).toBeHidden()
    await openRoomUrl(other, link)
    const join = other.locator('#join')
    const ended = other.locator('#status, #arrivalTitle').filter({ hasText: /ended/i }).first()
    await expect.poll(async () => await join.isVisible() || await ended.isVisible()).toBe(true)
    if (await join.isVisible()) await join.click()
    await expect(other.locator('#roomArea')).toBeHidden()
    await expect(ended).toBeVisible()

    const newcomer = await device(browser, baseURL!); contexts.push(newcomer)
    const arrival = await newcomer.newPage()
    await arrival.goto(link)
    await expect(arrival.locator('#arrivalTitle')).toHaveText('This room has ended')
    await expect(arrival.locator('#join')).toBeHidden()

    for (const who of [page, other]) {
      await who.goto(baseURL!)
      await expect(who.locator('#roomList .roomRow')).toHaveCount(1)
      await expect(who.locator('#roomList .roomPreview')).toContainText('Ended')
    }
  } finally { await Promise.all(contexts.map(context => context.close())) }
})

test('the creator ends the room and tidies up in one action: members are taken out and the link keys hold nothing on the relay', async ({ browser, baseURL }) => {
  const contexts: BrowserContext[] = []
  try {
    const owner = await device(browser, baseURL!); contexts.push(owner)
    const page = await owner.newPage()
    const link = await create(page, baseURL!)
    const member = await device(browser, baseURL!); contexts.push(member)
    const other = await member.newPage()
    await enter(other, link, 'Member')
    await other.locator('#chatInput').fill('Member here')
    await other.locator('#chatInput').press('Enter')
    await expect(page.locator('#chatLog')).toContainText('Member here')

    const inviterPub = await page.evaluate(async () => {
      const owner = Object.keys(localStorage).find(key => key.startsWith('kithmoot.invitation-owner.v1.'))!
      return JSON.parse(localStorage.getItem(owner)!).inviterSk as string
    }).then(sk => getPublicKey(hexToBytes(sk)))

    await leaveRoom(page, { tidy: true })
    await expect(page.locator('#tidyUpTombstoneRow')).toBeHidden()
    await page.locator('#tidyUpEnd').check()
    await expect(page.locator('#tidyUpSteps li').first()).toContainText('End the room for everyone')
    await page.locator('#tidyUpRun').click()
    await expect(page.locator('#tidyUpDone')).toBeVisible({ timeout: 60_000 })
    await expect(page.locator('#tidyUpResults')).toContainText('Tidied up')
    await expect(page.locator('#tidyUpSteps li[data-step="retirement"]')).toContainText('accepted')

    await expect(other.locator('#status')).toContainText('ended by the person who started it', { timeout: 20_000 })
    await expect(other.locator('#roomArea')).toBeHidden()
    expect((await relayHolds({ authors: [inviterPub] })).map(event => event.kind).filter(kind => kind !== 5 && kind !== 1462)).toEqual([])

    await page.locator('#tidyUpDone').click()
    await expect(page.locator('#roomList .roomRow')).toHaveCount(0)
  } finally { await Promise.all(contexts.map(context => context.close())) }
})

test('replacing a group invitation rejects fresh arrivals on the old link while existing members can return', async ({ browser, baseURL }) => {
  const contexts: BrowserContext[] = []
  try {
    const owner = await device(browser, baseURL!); contexts.push(owner)
    const page = await owner.newPage()
    const link = await create(page, baseURL!)
    const member = await device(browser, baseURL!); contexts.push(member)
    await enter(await member.newPage(), link, 'Member')
    const saved = await member.storageState()
    await member.close()
    await openRoomInfoPage(page, 'Invite link')
    await page.locator('#rotateShare').click()
    await page.locator('#actionConfirm').click()
    await expect.poll(() => page.locator('#shareUrl').inputValue()).not.toBe(link)
    const replacement = await page.locator('#shareUrl').inputValue()
    await owner.close()
    const newcomer = await device(browser, baseURL!); contexts.push(newcomer)
    const arrival = await newcomer.newPage()
    await arrival.goto(link)
    await expect(arrival.locator('#arrivalTitle')).toHaveText('This invite link is no longer valid')
    await expect(arrival.locator('#join')).toBeHidden()
    await enter(arrival, replacement, 'New member')
    await newcomer.close()
    const returning = await device(browser, baseURL!, saved); contexts.push(returning)
    await enter(await returning.newPage(), link, 'Member')
  } finally { await Promise.all(contexts.map(context => context.close())) }
})

test('after New link the creator still ends the room for a member who joined with the old link', async ({ browser, baseURL }) => {
  const contexts: BrowserContext[] = []
  try {
    const owner = await device(browser, baseURL!); contexts.push(owner)
    const page = await owner.newPage()
    const link = await create(page, baseURL!)
    const member = await device(browser, baseURL!); contexts.push(member)
    const other = await member.newPage()
    await enter(other, link, 'Member')
    await other.locator('#chatInput').fill('Member here')
    await other.locator('#chatInput').press('Enter')
    await expect(page.locator('#chatLog')).toContainText('Member here')

    await openRoomInfoPage(page, 'Invite link')
    await page.locator('#rotateShare').click()
    await page.locator('#actionConfirm').click()
    await expect.poll(() => page.locator('#shareUrl').inputValue()).not.toBe(link)
    const replacement = await page.locator('#shareUrl').inputValue()

    // Opened again later, from the link the creator now keeps.
    await enter(page, replacement, 'Creator')
    await openRoomDetails(page)
    await page.locator('#endRoom').click()
    await page.locator('#actionConfirm').click()
    await expect(page.locator('#status')).toContainText('You ended this room for everyone')
    await expect(other.locator('#status')).toContainText('ended by the person who started it', { timeout: 20_000 })
    await expect(other.locator('#roomArea')).toBeHidden()
    // Why it works: the new link keeps the inviter, which is the room's
    // authority, and changes only the bearer.
    expect(parseRoomLink(replacement).invitation?.inviter).toBe(parseRoomLink(link).invitation?.inviter)
  } finally { await Promise.all(contexts.map(context => context.close())) }
})

test('the creator can turn an existing temporary meeting into a group without changing its conversation', async ({ browser, baseURL }) => {
  const contexts: BrowserContext[] = []
  try {
    const owner = await device(browser, baseURL!); contexts.push(owner)
    const page = await owner.newPage()
    const temporary = await create(page, baseURL!, true)
    const member = await device(browser, baseURL!); contexts.push(member)
    const arrival = await member.newPage()
    await page.locator('#join').click()
    await expect(page.locator('#roomArea')).toBeVisible()
    await arrival.addInitScript(() => localStorage.setItem('kithmoot.name', 'Existing member'))
    await openRoomUrl(arrival, temporary)
    await requestAdmission(arrival)
    const decision = page.locator('#approvals .approvalCard.knock')
    await expect(decision).toContainText('Existing member wants to join')
    await expect(arrival.locator('#join')).toBeHidden()
    await expect(arrival.locator('#roomArea')).toBeHidden()
    await decision.getByRole('button', { name: 'Let in', exact: true }).click()
    await expect(arrival.locator('#join')).toBeVisible()
    await arrival.locator('#join').click()
    await expect(arrival.locator('#roomArea')).toBeVisible()
    await page.locator('#chatInput').fill('Keep this conversation')
    await page.locator('#chatInput').press('Enter')
    await expect(page.locator('#chatLog')).toContainText('Keep this conversation')
    await openRoomInfoPage(page, 'Invite link')
    await page.locator('#makePersistent').click()
    await expect(page.locator('#makePersistent')).toBeHidden()
    const link = await page.locator('#shareUrl').inputValue()
    expect(parseRoomLink(link).invitation?.persistent).toBe(true)
    expect(parseRoomLink(link).invitation?.inviter).toBe(parseRoomLink(temporary).invitation?.inviter)
    expect(parseRoomLink(link).invitation?.bearer).not.toEqual(parseRoomLink(temporary).invitation?.bearer)
    await owner.close()
    await enter(arrival, link, 'Existing member')
    await expect(arrival.locator('#chatLog')).toContainText('Keep this conversation')
    expect(await arrival.evaluate(() => Object.keys(localStorage)
      .filter(key => key.startsWith('kithmoot.admission-kept.'))
      .map(key => JSON.parse(localStorage.getItem(key)!)).some(record => record.persistent === true))).toBe(true)
    await leaveToChats(arrival)
    await arrival.locator('#roomList .rowMenu').click()
    await arrival.getByRole('menuitem', { name: 'Forget this room' }).click()
    await arrival.locator('#actionConfirm').click()
    await expect.poll(() => arrival.evaluate(() => Object.keys(localStorage).some(key => key.startsWith('kithmoot.admission-kept.')))).toBe(false)
    await expect.poll(() => arrival.evaluate(() => Object.keys(sessionStorage).some(key => key.startsWith('kithmoot.admission.v1.')))).toBe(false)
  } finally { await Promise.all(contexts.map(context => context.close())) }
})

test('failed relay publication leaves creation retryable and never presents a ready group link', async ({ browser, baseURL }) => {
  const context = await device(browser, baseURL!)
  try {
    await context.routeWebSocket('**', socket => {
      socket.onMessage(raw => {
        const message = JSON.parse(String(raw))
        if (message[0] === 'EVENT') socket.send(JSON.stringify(['OK', message[1].id, false, 'blocked: test rejection']))
        if (message[0] === 'REQ') socket.send(JSON.stringify(['EOSE', message[1]]))
      })
    })
    const page = await context.newPage()
    await page.goto(baseURL!)
    await openNewRoomForm(page)
    await nameCreator(page, 'Ada')
    await page.locator('#create').click()
    // M6: every relay rejecting the event collapses to the plain network
    // instruction rather than the relay's own reason ("blocked: test rejection").
    await expect(page.locator('#createError')).toContainText('Could not reach the network')
    await expect(page.locator('#create')).toBeEnabled()
    await expect(page.locator('#home:visible, #rooms:visible').first()).toBeVisible()
    expect(new URL(page.url()).hash).toBe('')
    await expect(page.locator('#shareUrl')).toHaveValue('')
  } finally { await context.close() }
})

test('a kept room reopens from Chats after an offline browser restart and reconciles at the reading place', async ({ browser, browserName, baseURL }, info) => {
  test.skip(browserName !== 'chromium', 'The persistent offline profile and certificate flags exercise Chromium.')
  const profile = info.outputPath('offline-room-profile')
  const launch = async () => {
    const context = await browser.browserType().launchPersistentContext(profile, {
      ignoreHTTPSErrors: true, serviceWorkers: 'allow', viewport: { width: 1100, height: 650 },
      args: ['--ignore-certificate-errors'],
    })
    await isolateRoomNetwork(context, baseURL!)
    return context
  }
  const firstVisible = (page: Page) => page.locator('#chatLog').evaluate(log => {
    const edge = log.getBoundingClientRect().top
    const row = [...log.querySelectorAll<HTMLElement>('[data-message-id]')].find(el => el.getBoundingClientRect().bottom > edge)
    return { id: row?.dataset.messageId, offset: row ? Math.round(row.getBoundingClientRect().top - edge) : 0 }
  })
  let context = await launch()
  const peer = await device(browser, baseURL!)
  try {
    const page = await context.newPage()
    const link = await create(page, baseURL!)
    const other = await peer.newPage()
    await enter(other, link, 'Other reader')
    for (let i = 1; i <= 20; i++) {
      await page.locator('#chatInput').fill('Saved exchange ' + i)
      await page.locator('#chatInput').press('Enter')
      await expect(page.locator('#chatLog .msg')).toHaveCount(i)
    }
    await page.evaluate(async () => { await navigator.serviceWorker.ready })
    const log = page.locator('#chatLog')
    await log.hover()
    await page.mouse.wheel(0, -360)
    await expect.poll(() => log.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeGreaterThan(80)
    const place = await firstVisible(page)
    await expect.poll(() => page.evaluate(() => Object.keys(localStorage).some(key => key.startsWith('kithmoot.room.') && !!JSON.parse(localStorage.getItem(key)!).readingPlace))).toBe(true)
    await page.locator('#chatInput').fill('Still writing on the train')
    await context.close()
    const offlineStarted = Date.now()
    context = await launch()
    const again = await context.newPage()
    await context.setOffline(true)
    const navigation = await again.goto(baseURL!)
    expect(navigation?.fromServiceWorker()).toBe(true)
    expect(await again.evaluate(async () => {
      try { await fetch('/__uncached_connectivity_probe', { cache: 'no-store' }); return true } catch { return false }
    })).toBe(false)
    const offlineTiming = timeSavedRoom(again, offlineStarted, 'Open Our group')
    await again.getByRole('button', { name: 'Open Our group', exact: true }).click()
    console.info('Persistent Chromium offline', await offlineTiming)
    await expect(again.locator('#savedChatStatus')).toContainText(/Offline.*Last connected/)
    await expect(again.locator('#chatLog .msg')).toHaveCount(20)
    await expect.poll(async () => (await firstVisible(again)).id).toBe(place.id)
    await expect(again.locator('#chatLog')).toContainText('Saved exchange 20')
    await expect(again.locator('#chatInput')).toHaveValue('Still writing on the train')
    await again.locator('#chatInput').fill('Finished offline')
    await again.locator('#chatInput').press('Enter')
    await expect(again.locator('#chatLog .msg')).toHaveCount(20)
    await other.locator('#chatInput').fill('New while you were away')
    await other.locator('#chatInput').press('Enter')
    await expect(other.locator('#chatLog')).toContainText('New while you were away')
    // Move within the disconnected reader. Live admission must honour the
    // message now on screen even if its local archive read finishes later.
    const offlinePlace = await again.locator('#chatLog').evaluate((log, previous) => {
      const rows = [...log.querySelectorAll<HTMLElement>('[data-message-id]')]
      const target = rows[4]!.dataset.messageId === previous ? rows[6]! : rows[4]!
      log.scrollTop += target.getBoundingClientRect().top - log.getBoundingClientRect().top + 3
      return target.dataset.messageId
    }, place.id)
    await expect.poll(async () => (await firstVisible(again)).id).toBe(offlinePlace)
    await context.setOffline(false)
    await expect(again.locator('#savedChatStatus')).toBeHidden()
    await expect(again.locator('#chatLog .msg')).toHaveCount(21)
    await expect(again.locator('#chatInput')).toHaveValue('Finished offline')
    await expect.poll(async () => (await firstVisible(again)).id).toBe(offlinePlace)
    await again.locator('#chatInput').fill('Connected again')
    await again.locator('#chatInput').press('Enter')
    await expect(again.locator('#chatLog .msg')).toHaveCount(22)
    await expect(again.locator('#chatLog')).toContainText('Connected again')
    await expect(other.locator('#chatLog')).toContainText('Connected again')
    await context.close()
    const slowStarted = Date.now()
    context = await launch()
    const slow = await context.newPage()
    const cdp = await context.newCDPSession(slow)
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 750, downloadThroughput: 32 * 1024, uploadThroughput: 16 * 1024 })
    await slow.goto(baseURL!)
    const slowTiming = timeSavedRoom(slow, slowStarted, 'Open Our group')
    await slow.getByRole('button', { name: 'Open Our group', exact: true }).click()
    await expect(slow.locator('#chatLog')).toContainText('Connected again')
    console.info('Persistent Chromium at 750 ms, 256/128 kbit/s', await slowTiming)

    // The private-invitations account mode permits local reads only.
    await slow.evaluate(() => localStorage.setItem('kithmoot.account-network.v1', 'private-invitations'))
    await slow.close()
    const paused = await context.newPage()
    const sockets: string[] = []
    paused.on('websocket', socket => sockets.push(socket.url()))
    await paused.goto(baseURL!)
    await paused.getByRole('button', { name: 'Open Our group', exact: true }).click()
    await expect(paused.locator('#savedChatStatus')).toContainText('Public sync paused')
    await expect(paused.locator('#chatLog')).toContainText('Connected again')
    expect(sockets).toEqual([])

    // Another identity has retained this device's old archive and pass.
    // The room record alone cannot put this identity inside the saved view.
    await paused.evaluate(() => {
      const key = Object.keys(localStorage).find(key => key.startsWith('kithmoot.room.') && JSON.parse(localStorage.getItem(key)!).name === 'Our group')!
      const held = JSON.parse(localStorage.getItem(key)!)
      localStorage.setItem(key, JSON.stringify({ ...held, joinedAs: 'f'.repeat(64) }))
    })
    await paused.goto(baseURL!)
    await paused.getByRole('button', { name: 'Open Our group', exact: true }).click()
    await expect(paused.locator('#status')).toContainText(/Account network|public Nostr/)
    await expect(paused.locator('#savedChatStatus')).toBeHidden()
    await expect(paused.locator('#chatLog')).not.toContainText('Connected again')
  } finally {
    await peer.close()
    await context.close()
    await rm(profile, { recursive: true, force: true })
  }
})
