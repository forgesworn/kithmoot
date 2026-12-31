import { test, expect, type Browser } from '@playwright/test'
import { deriveRoom, encodeJoinUrl, generateRoomSecret } from '../src/room.js'
import { RoomAgent } from '../src/agent.js'
import { KINDS } from '../src/kinds.js'
import { withRelays, TEST_RELAY_WS } from './relays.js'
import { requestAdmission, openNewRoomForm, roomMenuItem, openRoomInfoPage, nameCreator } from './browser.js'

async function device(browser: Browser, baseURL: string) {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: { width: 390, height: 740 } })
  const relay = new URL('/__test-relay', baseURL); relay.protocol = 'wss:'
  await context.addInitScript(relay => {
    const sockets: WebSocket[] = []
    ;(window as typeof window & { testSockets: WebSocket[] }).testSockets = sockets
    const Native = window.WebSocket
    window.WebSocket = class extends Native {
      constructor(url: string | URL, protocols?: string | string[]) {
        const defaults = ['wss://nostr.mom', 'wss://nos.lol', 'wss://relay.primal.net', 'wss://purplepag.es', 'wss://relay.damus.io', 'wss://nostr.oxtr.dev', 'wss://relay.ditto.pub', 'wss://nostr.data.haus', 'wss://offchain.pub']
        const target = defaults.includes(String(url).replace(/\/$/, '')) ? relay : String(url)
        if (target !== relay) throw new Error('External relay blocked by test')
        super(target, protocols)
        sockets.push(this)
      }
    }
  }, relay.href)
  await context.route('**/turn', route => route.fulfill({ status: 503, body: '' }))
  return { context, relay: relay.href }
}

test('the home page leads with room actions, fits both themes and starts a named room from the keyboard', async ({ browser, baseURL }, testInfo) => {
  const { context } = await device(browser, baseURL!)
  try {
    const page = await context.newPage()
    await page.goto(baseURL!)
    await expect(page.locator('#home:visible, #rooms:visible').first()).toBeVisible()
    await expect(page.locator('#displayName')).toBeHidden()
    await expect(page.locator('#notify')).toBeHidden()
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme })
      for (const width of [320, 390, 768, 1440]) {
        await page.setViewportSize({ width, height: 740 })
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
        const start = await page.locator('#newRoom').boundingBox()
        const signIn = await page.locator('#homeSignIn').boundingBox()
        expect(start!.y).toBeLessThan(signIn!.y)
      }
    }
    // Landscape phone, the hardest layout: Start a room fits above the fold
    // with no scrolling, and the header carries no more than the short case.
    await page.setViewportSize({ width: 844, height: 390 })
    const landscapeStart = await page.locator('#newRoom').boundingBox()
    expect(landscapeStart!.y + landscapeStart!.height).toBeLessThanOrEqual(390)
    await page.setViewportSize({ width: 390, height: 740 })
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%' })
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.evaluate(() => { document.documentElement.style.fontSize = '' })
    await page.setViewportSize({ width: 390, height: 540 })
    const start = await page.locator('#newRoom').boundingBox()
    expect(start!.y + start!.height).toBeLessThanOrEqual(540)
      await openNewRoomForm(page)
      await page.locator('#roomName').fill('Saturday workshop')
    await page.locator('#roomName').press('Enter')
    // The form asks for the one thing it needs, the name people here will see.
    await expect(page.locator('#newRoomYourNameError')).toHaveText('Type the name people here will see.')
    await expect(page.locator('#newRoomYourName')).toBeFocused()
    await page.setViewportSize({ width: 320, height: 540 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.screenshot({ path: testInfo.outputPath('new-room-your-name-320x540.png') })
    await page.setViewportSize({ width: 390, height: 740 })
    await page.locator('#newRoomYourName').fill('Ada')
    await page.locator('#newRoomYourName').press('Enter')
    // And then the room: no door for the person who started it.
    await expect(page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
    await expect(page.locator('#home')).toBeHidden()
    await expect(page.locator('#joinRoomForm')).toBeHidden()
    await expect(page.locator('#roomTitle')).toHaveText('Saturday workshop')
    await expect(page.locator('#toggleMic')).toHaveAttribute('data-on', 'false')
    await expect(page.locator('#toggleCamera')).toHaveAttribute('aria-pressed', 'false')
    // Exercise the desktop CSS in every engine, including WebKit, without
    // requiring that engine's test runner to expose a synthetic camera.
    await page.setViewportSize({ width: 1440, height: 740 })
    await page.locator('#room .participant').evaluate(participant => {
      const media = document.createElement('div')
      media.className = 'media'
      media.append(document.createElement('video'))
      participant.append(media)
      document.getElementById('whoIsHere')!.hidden = false
      // This layout stand-in bypasses the session render that reveals the
      // permanent surface when a real camera arrives.
      document.getElementById('callSurface')!.hidden = false
    })
    // Firefox and WebKit apply the new desktop media-query layout on their
    // next render after a viewport resize. Poll the visible geometry instead
    // of assuming the synchronous DOM mutation has already painted it.
    // One readable tile. It used to be capped at a fixed camera width; the
    // call stage (app/src/call-stage.ts) now gives a face the room it has,
    // so the floor is what matters, and the page must not scroll sideways.
    const readableTileWidth = async () =>
      (await page.locator('#room .participant').boundingBox())?.width ?? 0
    await expect.poll(readableTileWidth).toBeGreaterThanOrEqual(256)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    // Revealing the gallery can move both panels between browser requests.
    // Measure them in one frame and wait for the final layout, retaining the
    // same one-pixel allowance and requiring both panels to have visible area.
    await expect.poll(() => page.evaluate(() => {
      const tools = document.querySelector('.conversationTools')!.getBoundingClientRect()
      const chat = document.querySelector('#chatViewport')!.getBoundingClientRect()
      if (!chat.width || !chat.height) return Infinity
      // The row of tools has nothing in it unless there is an unread pill or a
      // way back to search results, and then it takes no room at all.
      if (!tools.width || !tools.height) return 0
      return tools.bottom - chat.top
    })).toBeLessThanOrEqual(1)
  } finally { await context.close() }
})

test('relay-only network privacy joins the room without a TURN allocation and refuses only the call', async ({ browser, baseURL }) => {
  const { context } = await device(browser, baseURL!)
  const guest = await device(browser, baseURL!)
  try {
    const page = await context.newPage()
    await page.goto(baseURL!)
    await openNewRoomForm(page)
    await nameCreator(page, 'Ada')
    await page.locator('#create').click()
    await expect(page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
    const link = await page.locator('#shareUrl').inputValue()

    // The choice is on the door of the person who is invited: a creator goes straight in.
    const other = await guest.context.newPage()
    await other.goto(link)
    await other.locator('#displayName').fill('Rowan')
    await other.locator('#joinNetworkPrivacy > summary').click()
    await other.locator('#joinRelayOnly').check()
    await other.locator('#join').click()

    // The room opens (chat works); only a call is refused.
    await expect(other.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
    await expect(other.locator('#relayMissingNote')).toBeHidden()
    // Record every peer connection's configuration from here on, so the
    // privacy promise is checked on what the browser was actually given.
    await other.evaluate(() => {
      const w = window as unknown as { __iceConfigs: unknown[] }
      w.__iceConfigs = []
      const Native = window.RTCPeerConnection
      window.RTCPeerConnection = class extends Native {
        constructor(configuration?: RTCConfiguration) { super(configuration); w.__iceConfigs.push(configuration ?? null) }
      } as typeof RTCPeerConnection
    })
    await other.locator('#callToggle').click()
    await expect(other.locator('#status')).toContainText('no usable TURN relay')
    await expect(other.locator('#status')).toContainText('No call relay is set up on this device')
    await expect(other.locator('#relayMissingNote')).not.toHaveAttribute('hidden', /.*/)
    const configs = await other.evaluate(() => (window as unknown as { __iceConfigs: unknown[] }).__iceConfigs)
    // Nothing was built without relay-only; a built one has no non-relay server.
    for (const config of configs as Array<RTCConfiguration | null>) {
      expect(config?.iceTransportPolicy).toBe('relay')
      for (const server of config?.iceServers ?? []) for (const url of [server.urls].flat()) expect(url).toMatch(/^turns?:/i)
    }
    await expect(other.locator('#micIndicator')).not.toContainText('connected')
    await other.locator('#relayFindBeforeCall').click()
    await expect(other.locator('#publicRelaysOn')).toBeVisible()
    await expect(other.locator('#publicRelaysOn')).not.toBeChecked()
    await expect(other.locator('#publicRelaysNote')).toContainText('IP address')
    await expect(other.locator('#publicRelaysPicker')).toBeHidden()
  } finally { await context.close(); await guest.context.close() }
})

test('invalid links stay beside their field and a complete invitation from another host opens in this app', async ({ browser, baseURL }) => {
  const { context, relay } = await device(browser, baseURL!)
  try {
    const page = await context.newPage()
    await page.goto(baseURL!)
    await page.locator('#homeOpenLink').click()
    for (const value of ['', 'javascript:window.badLink=true', 'https://example.com/ordinary-page', 'https://example.com/#bad']) {
      await page.locator('#url').fill(value)
      await page.locator('#url').press('Enter')
      await expect(page.locator('#linkError')).toBeVisible()
      await expect(page.locator('#url')).toHaveAttribute('aria-invalid', 'true')
      await expect(page.locator('#url')).toBeFocused()
      expect(page.url()).toBe(baseURL!)
    }
    expect(await page.evaluate(() => 'badLink' in window)).toBe(false)
    const link = encodeJoinUrl('https://another-host.example/rooms/', generateRoomSecret(), [relay])
    await page.locator('#url').fill(link)
    await expect(page.locator('#linkError')).toBeHidden()
    await page.locator('#url').press('Enter')
    await expect(page.locator('#join')).toBeVisible()
    expect(new URL(page.url()).origin).toBe(new URL(baseURL!).origin)
    expect(new URL(page.url()).hash).toBe(new URL(link).hash)
    await page.locator('#displayName').fill('Visitor')
    await page.locator('#displayName').press('Enter')
    await expect(page.locator('#roomArea')).toBeVisible()
  } finally { await context.close() }
})

test('saved rooms can be searched and refreshed without losing the selected room action', async ({ browser, baseURL }) => {
  const { context, relay } = await device(browser, baseURL!)
  // Find a room only appears at 8 rooms or more (spec section 6), so the
  // fixture pads out past that threshold with filler rooms nothing here
  // searches for.
  const names = ['Saturday workshop', 'Workshop notes', 'Garden group', 'Filler one', 'Filler two', 'Filler three', 'Filler four', 'Filler five']
  const rooms = names.map((name, index) => {
    const secret = generateRoomSecret()
    return { roomId: deriveRoom(secret).roomId, name, link: encodeJoinUrl(baseURL!, secret, [relay]), openedAt: 100 + index, readAt: 0 }
  })
  await context.addInitScript(rooms => {
    for (const room of rooms) localStorage.setItem(`kithmoot.room.${room.roomId}`, JSON.stringify(room))
  }, rooms)
  try {
    const page = await context.newPage()
    await page.clock.install()
    await page.goto(baseURL!)
    await expect(page.locator('#roomList .roomRow')).toHaveCount(8)
    await expect(page.locator('#homeRoomSearch')).toBeVisible()
    await page.locator('#homeRoomQuery').fill('WORKSHOP')
    await expect(page.locator('#roomList .roomRow')).toHaveCount(2)
    const open = page.getByRole('button', { name: 'Open Saturday workshop', exact: true })
    await open.focus()
    await page.clock.runFor(5100)
    await expect(open).toBeFocused()
    await expect(page.locator('#homeRoomQuery')).toHaveValue('WORKSHOP')
    await page.locator('#homeRoomQuery').fill('No such room')
    await expect(page.locator('#homeRoomResults')).toContainText('No chats match')
    await expect(page.locator('#roomList .roomRow')).toHaveCount(0)
    await page.locator('#clearHomeRoomQuery').click()
    await expect(page.locator('#homeRoomQuery')).toBeFocused()
    await expect(page.locator('#roomList .roomRow')).toHaveCount(8)
    await page.locator('#homeRoomQuery').fill(rooms[0]!.roomId.slice(0, 12))
    await expect(page.locator('#roomList .roomRow')).toHaveCount(1)
    await open.click()
    await expect(page.locator('#roomArea')).toBeVisible()
    expect(new URL(page.url()).hash).toBe(new URL(rooms[0]!.link).hash)
    expect(await page.evaluate(() => Object.values(localStorage).some(value => value.includes('No such room')))).toBe(false)
  } finally { await context.close() }
})

test('an incomplete invitation has a clear way back to rooms', async ({ browser, baseURL }) => {
  const { context } = await device(browser, baseURL!)
  try {
    const page = await context.newPage()
    await page.goto(baseURL! + '#bad')
    await expect(page.locator('#arrivalTitle')).toHaveText('This invite link is incomplete')
    await expect(page.locator('#joinRoomForm')).toBeHidden()
    await expect(page.locator('#retryArrival')).toBeHidden()
    await expect(page.locator('#setup')).toBeHidden()
    await page.locator('#arrivalHome').click()
    await expect(page.locator('#home:visible, #rooms:visible').first()).toBeVisible()
    expect(new URL(page.url()).hash).toBe('')
  } finally { await context.close() }
})

test('an unanswered invitation can be retried without losing the name already entered', async ({ browser, baseURL }) => {
  const host = await RoomAgent.create({ base: baseURL!, name: 'Host', state: { secret: generateRoomSecret(), inviterSk: generateRoomSecret(), bearer: generateRoomSecret() }, relays: [TEST_RELAY_WS] })
  const { context, relay } = await device(browser, baseURL!)
  let ignoreGrants = true
  await context.routeWebSocket(relay, ws => {
    const upstream = ws.connectToServer()
    upstream.onMessage(raw => {
      const frame = JSON.parse(String(raw))
      if (ignoreGrants && frame[0] === 'EVENT' && frame[2]?.kind === KINDS.INVITATION_GRANT) return
      ws.send(raw)
    })
  })
  try {
    const page = await context.newPage()
    await page.clock.install()
    await page.goto(withRelays(host.url, [relay]))
    await expect(page.locator('#requestAdmission')).toBeVisible()
    await page.locator('#displayName').fill('Keep my name')
    await requestAdmission(page)
    await expect(page.locator('#admissionPreviewStatus')).toContainText('Your request reached a relay')
    // Two minutes: long enough for a person in the room to read a card and
    // press Let in, which is what a link now waits for.
    await page.clock.fastForward(121_000)
    await expect(page.locator('#arrivalTitle')).toHaveText('The room has not answered')
    await expect(page.locator('#retryArrival')).toBeVisible()
    await expect(page.locator('#joinRoomForm')).toBeHidden()
    ignoreGrants = false
    await page.clock.setSystemTime(new Date())
    await page.locator('#retryArrival').click()
    await expect(page.locator('#requestAdmission')).toBeVisible()
    await expect(page.locator('#displayName')).toHaveValue('Keep my name')
    await expect(page.locator('#arrivalActions')).toBeHidden()
    await requestAdmission(page)
    await expect(page.locator('#join')).toBeVisible()
    await page.locator('#join').click()
    await expect(page.locator('#roomArea')).toBeVisible()
  } finally { await host.leave(); await context.close() }
})

test('a retired invitation asks for a current link and does not offer a pointless retry', async ({ browser, baseURL }) => {
  const host = await RoomAgent.create({ base: baseURL!, name: 'Host', relays: [TEST_RELAY_WS] })
  const { context, relay } = await device(browser, baseURL!)
  try {
    const oldLink = withRelays(host.url, [relay])
    await host.closeRoom()
    const page = await context.newPage()
    await page.goto(oldLink)
    await expect(page.locator('#arrivalTitle')).toHaveText('This invite link is no longer valid')
    await expect(page.locator('#arrivalLead')).toContainText('current invite link')
    await expect(page.locator('#retryArrival')).toBeHidden()
    await expect(page.locator('#joinRoomForm')).toBeHidden()
    await page.locator('#arrivalHome').click()
    await expect(page.locator('#home:visible, #rooms:visible').first()).toBeVisible()
  } finally { await host.leave(); await context.close() }
})

test('a rejected join closes its relay connection and can be retried from the name field', async ({ browser, baseURL }) => {
  const { context, relay } = await device(browser, baseURL!)
  let reject = true
  await context.routeWebSocket(relay, ws => {
    const upstream = ws.connectToServer()
    const roster = new Set<string>()
    ws.onMessage(raw => {
      const frame = JSON.parse(String(raw))
      if (frame[0] === 'EVENT' && frame[1].kind === KINDS.ROSTER) roster.add(frame[1].id)
      upstream.send(raw)
    })
    upstream.onMessage(raw => {
      const frame = JSON.parse(String(raw))
      if (reject && frame[0] === 'OK' && roster.has(frame[1])) ws.send(JSON.stringify(['OK', frame[1], false, 'try again']))
      else ws.send(raw)
    })
  })
  try {
    const page = await context.newPage()
    await page.goto(encodeJoinUrl(baseURL!, generateRoomSecret(), [relay]))
    await page.locator('#displayName').fill('Ada')
    await page.locator('#displayName').press('Enter')
    // M6: a relay's own rejection text ("try again") never reaches the room;
    // it collapses to the same plain instruction every unreachable relay does.
    await expect(page.locator('#status')).toContainText('Could not reach the network')
    await expect(page.locator('#join')).toBeEnabled()
    await expect(page.locator('#joinRoomForm')).not.toHaveAttribute('aria-busy')
    await expect.poll(() => page.evaluate(() => (window as typeof window & { testSockets: WebSocket[] }).testSockets.filter(socket => socket.readyState < WebSocket.CLOSING).length)).toBe(0)
    await expect(page.locator('#displayName')).toHaveValue('Ada')
    reject = false
    await page.locator('#displayName').press('Enter')
    await expect(page.locator('#roomArea')).toBeVisible()
    await expect(page.locator('#status')).toBeEmpty()
  } finally { await context.close() }
})

test('a new room exposes invitations directly, confirms copying honestly and admits a second person', async ({ browser, baseURL }, testInfo) => {
  const { context } = await device(browser, baseURL!)
  const guest = await device(browser, baseURL!)
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { (window as any).copiedInvite = text } } })
    Object.defineProperty(navigator, 'share', { configurable: true, value: undefined })
  })
  try {
    const page = await context.newPage()
    await page.goto(baseURL!)
    await openNewRoomForm(page)
    await page.locator('#roomName').fill('The workshop')
    await nameCreator(page, 'Ada')
    await page.locator('#create').click()
    // The creator goes straight in: no door, no name form, and a room to start from.
    await expect(page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
    await expect(page.locator('#joinRoomForm')).toBeHidden()
    await expect(page.locator('#roomMenu')).toBeVisible()
    await expect(page.locator('#chatLog')).toContainText('Write a message below to start the conversation.')
    await page.locator('#chatInput').fill('Keep this unfinished welcome')
    // By keyboard: Enter on the ⋯ opens the menu, the item is chosen with Enter.
    await page.locator('#roomMenu').focus()
    await page.locator('#roomMenu').press('Enter')
    await page.locator('#roomMoreMenu').getByRole('menuitem', { name: 'Invite people…', exact: true }).focus()
    await page.keyboard.press('Enter')
    const dialog = page.getByRole('dialog', { name: 'Invite people', exact: true })
    await expect(dialog).toBeVisible()
    await expect(page.locator('#roomSheet')).not.toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Copy link', exact: true })).toBeFocused()
    await expect(page.locator('#invitationAvailability')).toContainText('everyone closes the app')
    await dialog.getByRole('button', { name: 'Copy link', exact: true }).click()
    await expect(page.locator('#inviteStatus')).toHaveText('Link copied. Share it with the people you want to invite.')
    const link = await page.locator('#shareUrl').inputValue()
    expect(await page.evaluate(() => (window as any).copiedInvite)).toBe(link)
    const other = await guest.context.newPage()
    await other.goto(link)
    await other.locator('#displayName').fill('Rowan')
    await other.locator('#join').click()
    await expect(other.locator('#roomTitle')).toHaveText('The workshop')
    await expect(other.locator('#roomArea')).toBeVisible()
    await expect(page.locator('#presenceNotice')).toHaveText('Rowan came in.')
    await expect(page.locator('#presenceNotice')).not.toHaveAttribute('hidden', '')
    await expect(page.locator('#chatLog')).toContainText('Rowan came in.')
    await other.locator('#chatInput').fill('I followed your invitation.')
    await other.locator('#chatInput').press('Enter')
    await expect(page.locator('#chatLog')).toContainText('I followed your invitation.')
    await expect(dialog).toBeVisible()
    // A rejected browser clipboard and an unavailable fallback must not say copied.
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('Unavailable') } } })
      document.execCommand = () => false
    })
    await dialog.getByRole('button', { name: 'Copy link', exact: true }).click()
    await expect(page.locator('#inviteStatus')).toContainText('Automatic copy was unavailable')
    await page.screenshot({ path: testInfo.outputPath('invite-copy-failed.png') })
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { (window as any).copiedInvite = text } } })
    })
    await dialog.getByRole('button', { name: 'Copy link', exact: true }).click()
    await expect(page.locator('#inviteStatus')).toContainText('Link copied.')
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme })
      for (const width of [320, 390, 1440]) {
        await page.setViewportSize({ width, height: 740 })
        expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
        await page.screenshot({ path: testInfo.outputPath(`invite-${colorScheme}-${width}.png`) })
      }
    }
    await page.locator('#shareQrDetails summary').click()
    await expect.poll(() => page.locator('#shareQr').evaluate((canvas: HTMLCanvasElement) => canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data.some(value => value !== 0))).toBe(true)
    await expect(page.locator('#shareQr')).toBeVisible()
    await page.locator('#shareQrDetails summary').click()
    await page.setViewportSize({ width: 320, height: 540 })
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%' })
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    await page.keyboard.press('Escape')
    await expect(dialog).not.toBeVisible()
    await expect(page.locator('#roomMenu')).toBeFocused()
    await expect(page.locator('#chatInput')).toHaveValue('Keep this unfinished welcome')
    await page.evaluate(() => { document.documentElement.style.fontSize = '' })
    await roomMenuItem(page, 'Invite people…')
    await expect(dialog).toBeVisible()
    await expect(page.locator('#copyShare')).toBeFocused()
    await page.mouse.click(1, 1)
    await expect(dialog).not.toBeVisible()
    await openRoomInfoPage(page, 'Invite link')
    await expect(page.locator('#roomSheet #shareUrl')).toHaveValue(link)
    expect(await page.locator('#shareUrl').count()).toBe(1)
    await expect(page.locator('#toggleMic')).toHaveAttribute('data-on', 'false')
    await expect(other.locator('#toggleMic')).toHaveAttribute('data-on', 'false')
  } finally { await context.close(); await guest.context.close() }
})

test('the "Ask me before anyone joins" checkbox starts unticked on a fresh visit', async ({ browser, baseURL }) => {
  const { context } = await device(browser, baseURL!)
  try {
    const page = await context.newPage()
    await page.goto(baseURL!)
    await openNewRoomForm(page)
    await expect(page.locator('#roomAsk')).not.toBeChecked()
    await expect(page.locator('#roomAskHint')).toBeHidden()
    await page.locator('#roomAsk').check()
    await expect(page.locator('#roomAskHint')).toBeVisible()
    await expect(page.locator('#roomAskHint')).toContainText('someone has to be in the room when they arrive')
  } finally { await context.close() }
})
