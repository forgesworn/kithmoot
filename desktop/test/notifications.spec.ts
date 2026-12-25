import { _electron as electron, test, expect } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deriveRoom, generateRoomSecret } from '../../src/room.js'
import { encodeRoomLink } from '../../src/link.js'
import { RoomAgent } from '../../src/agent.js'
import { localIdentity } from '../../src/identity.js'
import { encodeCallBellEvent } from '../../src/call-bell.js'
import { generateSecretKey } from 'nostr-tools/pure'
import { Relay } from 'nostr-tools/relay'
import { openRoomUrl } from '../../test/relays.js'
import { stopIsolatedApp } from './isolated-app.mjs'
import { HOME } from '../policy.mjs'
const desktop = fileURLToPath(new URL('../', import.meta.url))
const relay = 'ws://127.0.0.1:17777'

test('a saved room rings with the window hidden and the same window can reopen', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'kithmoot-background-calls-'))
  const rooms = ['Studio', 'Workshop'].map(name => {
    const secret = generateRoomSecret()
    return { name, ...deriveRoom(secret), link: encodeRoomLink(HOME, { secret, name, relays: [relay], iceUrls: [] }) }
  })
  const [open, saved] = rooms as [typeof rooms[number], typeof rooms[number]]
  const app = await electron.launch({ executablePath: join(desktop, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'), args: [desktop],
    env: { ...process.env, KITHMOOT_DESKTOP_TEST_PROFILE: profile } })
  let sender: Relay | undefined
  try {
    await app.evaluate(({ ipcMain, Tray }) => {
      const notices: unknown[] = []
      const originalMenu = Tray.prototype.setContextMenu
      Tray.prototype.setContextMenu = function (menu) {
        Object.assign(globalThis, { backgroundCallTray: menu })
        originalMenu.call(this, menu)
      }
      Object.assign(globalThis, { backgroundCallNotices: notices })
      ipcMain.removeAllListeners('desktop:notify')
      ipcMain.on('desktop:notify', (_event, content) => notices.push(content))
    })
    await app.context().routeWebSocket(relay, socket => { socket.connectToServer() })
    const page = await app.firstWindow()
    await app.evaluate(({ app }) => { app.emit('activate') })
    await page.addInitScript(({ room, relay }) => {
      localStorage.setItem('kithmoot.room.' + room.roomId, JSON.stringify({ ...room, openedAt: Date.now() / 1000, readAt: 0 }))
      localStorage.setItem('kithmoot.relays.v1', JSON.stringify({ default: [{ url: relay, read: true, write: true }] }))
      localStorage.setItem('kithmoot.notify', 'true')
    }, { room: { roomId: saved.roomId, name: saved.name, link: saved.link }, relay })
    await openRoomUrl(page, open.link)
    await page.locator('#displayName').fill('Synthetic desktop recipient')
    await page.locator('#join').click()
    await expect(page.locator('#roomTitle')).toHaveText(open.name)
    const hidden = await app.evaluate(({ Menu, BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!
      const menu = Menu.getApplicationMenu()?.items.find(item => item.label === 'File')
      const action = menu?.submenu?.items.find(item => item.label === 'Keep listening for calls')
      if (!action?.enabled) throw new Error('Background call menu is unavailable')
      action.click()
      return { id: window.id, visible: window.isVisible() }
    })
    expect(hidden.visible).toBe(false)
    sender = await Relay.connect(relay)
    const now = Math.floor(Date.now() / 1000)
    const call = { id: 'ab'.repeat(16), since: now }
    await sender.publish(encodeCallBellEvent({ roomId: saved.roomId, key: saved.roomKey,
      deviceSk: generateSecretKey(), state: 'start', call, createdAt: now }))
    await expect.poll(() => app.evaluate(() => (globalThis as typeof globalThis & { backgroundCallNotices: unknown[] }).backgroundCallNotices))
      .toContainEqual(expect.objectContaining({ roomId: saved.roomId, title: saved.name, body: 'Somebody is calling',
        tag: `kithmoot:${saved.roomId}:call:${call.id}`, silent: false }))
    await app.evaluate(() => {
      const { backgroundCallTray } = globalThis as typeof globalThis & { backgroundCallTray: Electron.Menu }
      const open = backgroundCallTray.items.find(item => item.label === 'Open KithMoot')
      if (!open) throw new Error('The background call tray has no Open action')
      open.click()
    })
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => {
      return BrowserWindow.getAllWindows().map(window => ({ id: window.id, visible: window.isVisible() }))
    })).toEqual([{ id: hidden.id, visible: true }])
    await expect.poll(() => app.evaluate(({ Menu }) =>
      Menu.getApplicationMenu()?.items.find(item => item.label === 'File')?.submenu?.items
        .find(item => item.label === 'Keep listening for calls')?.enabled,
    )).toBe(true)
    await expect(page.locator('#roomTitle')).toHaveText(open.name)
  } finally {
    sender?.close()
    await stopIsolatedApp(app, profile)
    await rm(profile, { recursive: true, force: true })
  }
})

test('background saved room delivery, private notification clicks and unread badge track reading rather than focus', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'kithmoot-notify-'))
  const app = await electron.launch({ executablePath: join(desktop, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'), args: [desktop,
    '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--allow-loopback-in-peer-connection', '--disable-audio-output',
  ], env: { ...process.env, KITHMOOT_DESKTOP_TEST_PROFILE: profile } })
  const rooms = ['Studio', 'Workshop'].map(name => {
    const secret = generateRoomSecret()
    return { name, roomId: deriveRoom(secret).roomId, link: encodeRoomLink(HOME, { secret, name, relays: [relay], iceUrls: [] }), openedAt: Date.now() / 1000, readAt: 0 }
  })
  let writer: RoomAgent | undefined
  try {
    // Capture native boundaries without showing banners or making sounds on the user's Mac.
    await app.evaluate(({ ipcMain }) => {
      ;(globalThis as any).banners = []; (globalThis as any).badge = 0
      ipcMain.removeAllListeners('desktop:notify')
      ipcMain.on('desktop:notify', (_event, content) => (globalThis as any).banners.push(content))
      ipcMain.on('desktop:unread', (_event, count) => { (globalThis as any).badge = count })
    })
    // Proxy the synthetic relay through Playwright, avoiding macOS local-network
    // permission state in this isolated desktop test. Production sockets are unchanged.
    await app.context().routeWebSocket(relay, socket => { socket.connectToServer() })
    const page = await app.firstWindow()
    const errors: string[] = []
    page.on('pageerror', error => {
      // Playwright's routed WebSocket throws on send-after-close, whereas native
      // WebSocket discards sends in CLOSING/CLOSED. Room changes close subscriptions.
      // Keep this exact fixture-only exception separate from renderer errors.
      if (error.message !== 'WebSocket is already in CLOSING or CLOSED state.') errors.push(error.message)
    })
    await page.addInitScript(({ rooms, relay }) => {
      ;(window as any).testFocused = true
      document.hasFocus = () => (window as any).testFocused
      Object.defineProperty(document, 'visibilityState', { get: () => 'visible' })
      Object.defineProperty(document, 'hidden', { get: () => false })
      const fetchOriginal = window.fetch.bind(window)
      window.fetch = (input, init) => new URL(input instanceof Request ? input.url : String(input), location.href).pathname === '/turn' ? Promise.resolve(new Response('', { status: 503 })) : fetchOriginal(input, init)
      for (const room of rooms) localStorage.setItem('kithmoot.room.' + room.roomId, JSON.stringify(room))
      localStorage.setItem('kithmoot.relays.v1', JSON.stringify({ default: [{ url: relay, read: true, write: true }] }))
      localStorage.setItem('kithmoot.notify', 'true')
      localStorage.setItem('kithmoot.desktop-bell', 'false')
    }, { rooms, relay })
    await openRoomUrl(page, rooms[0]!.link)
    await page.locator('#displayName').fill('Synthetic desktop reader')
    await page.locator('#join').click()
    await expect(page.locator('#roomArea')).toBeVisible()
    writer = await RoomAgent.join({ link: rooms[1]!.link, identity: localIdentity(generateSecretKey()), relays: [relay], name: 'Synthetic sender', agent: false })
    await writer.chat.send('Private content must stay out of the banner')
    await expect.poll(() => app.evaluate(() => (globalThis as any).badge)).toBe(1)
    await expect(page).toHaveTitle('(1) KithMoot')
    await expect.poll(() => app.evaluate(({ app }) => app.getBadgeCount())).toBe(1)
    await expect.poll(() => app.evaluate(({ app }) => app.dock?.getBadge())).toBe('1')
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    expect(await app.evaluate(() => (globalThis as any).badge)).toBe(1)
    const banners = await app.evaluate(() => (globalThis as any).banners)
    expect(banners).toHaveLength(1)
    expect(banners[0].body).not.toContain('Private content')
    expect(banners[0].roomId).toBe(rooms[1]!.roomId)
    expect(banners[0]).not.toHaveProperty('url')
    await app.evaluate(({ BrowserWindow }, roomId) => BrowserWindow.getAllWindows()[0]!.webContents.send('desktop:open-room', roomId), rooms[1]!.roomId)
    await expect(page.locator('#roomTitle')).toHaveText('Workshop')
    await expect(page.locator('#chatLog')).toContainText('Private content')
    await expect.poll(() => app.evaluate(() => (globalThis as any).badge)).toBe(0)
    await page.evaluate(() => { (window as any).testFocused = false })
    await writer.chat.send('Second unread message')
    await writer.chat.send('Third unread message')
    await expect.poll(() => app.evaluate(() => (globalThis as any).badge)).toBe(2)
    await page.evaluate(() => { (window as any).testFocused = true; window.dispatchEvent(new Event('focus')) })
    await expect.poll(() => app.evaluate(() => (globalThis as any).badge)).toBe(0)
    await expect(page).toHaveTitle('KithMoot')
    await expect.poll(() => app.evaluate(({ app }) => app.getBadgeCount())).toBe(0)
    await expect.poll(() => app.evaluate(({ app }) => app.dock?.getBadge())).toBe('')

    // Focused does not mean read when a call has hidden its conversation.
    await page.locator('#callToggle').click()
    await page.locator('#toggleCamera').click()
    await expect(page.locator('html')).toHaveAttribute('data-call-first', '')
    if (await page.locator('#callChatToggle').getAttribute('aria-expanded') === 'true') await page.locator('#callChatToggle').click()
    await expect(page.locator('#chatLog')).toBeHidden()
    await writer.chat.send('Still unread behind the gallery')
    await expect.poll(() => app.evaluate(() => (globalThis as any).badge)).toBe(1)
    await expect.poll(() => app.evaluate(({ app }) => app.getBadgeCount())).toBe(1)
    await expect.poll(() => app.evaluate(({ app }) => app.dock?.getBadge())).toBe('1')
    const workshop = page.getByRole('listitem').filter({
      has: page.getByRole('button', { name: 'Open Workshop', exact: true }),
    })
    await expect(workshop.locator('.unread:not(.agent)')).toHaveText('1')
    await page.locator('#callChatToggle').click()
    await expect(page.locator('#chatLog')).toBeVisible()
    await expect.poll(() => app.evaluate(() => (globalThis as any).badge)).toBe(0)
    await expect.poll(() => app.evaluate(({ app }) => app.dock?.getBadge())).toBe('')

    await page.locator('#roomIdentity').click()
    await expect(page.locator('#roomSheet')).toBeVisible()
    await writer.chat.send('Still unread behind Room details')
    await expect.poll(() => app.evaluate(() => (globalThis as any).badge)).toBe(1)
    await expect.poll(() => app.evaluate(({ app }) => app.dock?.getBadge())).toBe('1')
    await page.keyboard.press('Escape')
    await expect(page.locator('#roomSheet')).toBeHidden()
    await expect.poll(() => app.evaluate(() => (globalThis as any).badge)).toBe(0)
    await expect.poll(() => app.evaluate(({ app }) => app.dock?.getBadge())).toBe('')
    expect(errors).toEqual([])
  } finally {
    await writer?.leave()
    await app.evaluate(({ BrowserWindow }) => { for (const window of BrowserWindow.getAllWindows()) window.destroy() }).catch(() => {})
    await app.close().catch(() => {})
    await rm(profile, { recursive: true, force: true })
  }
})

test('muting from the Room menu leaves the room out of the dock badge and the banners, and Unmute brings them back', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'kithmoot-mute-'))
  const app = await electron.launch({ executablePath: join(desktop, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'), args: [desktop,
    '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--allow-loopback-in-peer-connection', '--disable-audio-output',
  ], env: { ...process.env, KITHMOOT_DESKTOP_TEST_PROFILE: profile } })
  const secret = generateRoomSecret()
  const room = { name: 'Studio', roomId: deriveRoom(secret).roomId, link: encodeRoomLink(HOME, { secret, name: 'Studio', relays: [relay], iceUrls: [] }), openedAt: Date.now() / 1000, readAt: 0 }
  let writer: RoomAgent | undefined
  try {
    await app.evaluate(({ ipcMain }) => {
      ;(globalThis as any).banners = []
      ipcMain.removeAllListeners('desktop:notify')
      ipcMain.on('desktop:notify', (_event, content) => (globalThis as any).banners.push(content))
    })
    await app.context().routeWebSocket(relay, socket => { socket.connectToServer() })
    const page = await app.firstWindow()
    await page.addInitScript(({ room, relay }) => {
      ;(window as any).testFocused = false
      document.hasFocus = () => (window as any).testFocused
      Object.defineProperty(document, 'visibilityState', { get: () => 'visible' })
      Object.defineProperty(document, 'hidden', { get: () => false })
      localStorage.setItem('kithmoot.room.' + room.roomId, JSON.stringify(room))
      localStorage.setItem('kithmoot.relays.v1', JSON.stringify({ default: [{ url: relay, read: true, write: true }] }))
      localStorage.setItem('kithmoot.notify', 'true')
      localStorage.setItem('kithmoot.desktop-bell', 'false')
    }, { room, relay })
    await openRoomUrl(page, room.link)
    await page.locator('#displayName').fill('Synthetic desktop reader')
    await page.locator('#join').click()
    await expect(page.locator('#roomArea')).toBeVisible()
    writer = await RoomAgent.join({ link: room.link, identity: localIdentity(generateSecretKey()), relays: [relay], name: 'Synthetic sender', agent: false })
    // Room › Notifications › the item, by its words, as the menu itself offers it.
    const choose = (label: string) => app.evaluate(({ Menu }, label) => {
      const notifications = Menu.getApplicationMenu()?.items.find(item => item.label === 'Room')?.submenu?.items.find(item => item.label === 'Notifications')
      const item = notifications?.submenu?.items.find(entry => entry.label === label)
      if (!item?.enabled) return false
      item.click()
      return true
    }, label)
    await expect.poll(() => choose('Mute for 8 hours')).toBe(true)
    await expect(page.locator('#roomMutedText')).toContainText('Muted until')
    await writer.chat.send('Said while muted')
    await expect(page.locator('#chatLog')).toContainText('Said while muted')
    await page.waitForTimeout(1500)
    expect(await app.evaluate(({ app }) => app.getBadgeCount())).toBe(0)
    expect(await app.evaluate(() => (globalThis as any).banners)).toHaveLength(0)
    expect(await page.title()).toBe('KithMoot')
    // The menu now offers Unmute and no lengths.
    await expect.poll(() => app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.items.find(item => item.label === 'Room')?.submenu?.items.find(item => item.label === 'Notifications')?.submenu?.items.map(item => item.label).join('|')))
      .toBe('Every message|Only mentions and replies|Nothing|Use my default||Unmute')
    await expect.poll(() => choose('Unmute')).toBe(true)
    await expect(page.locator('#roomMuted')).toBeHidden()
    await expect.poll(() => app.evaluate(({ app }) => app.getBadgeCount())).toBe(1)
    await writer.chat.send('Said after Unmute')
    await expect.poll(() => app.evaluate(({ app }) => app.getBadgeCount())).toBe(2)
  } finally {
    await writer?.leave()
    await app.evaluate(({ BrowserWindow }) => { for (const window of BrowserWindow.getAllWindows()) window.destroy() }).catch(() => {})
    await app.close().catch(() => {})
    await rm(profile, { recursive: true, force: true })
  }
})

test('zen bell renders a soft decaying tone without clipping, through the preview control', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'kithmoot-bell-'))
  const app = await electron.launch({ executablePath: join(desktop, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'), args: [desktop], env: { ...process.env, KITHMOOT_DESKTOP_TEST_PROFILE: profile } })
  try {
    const page = await app.firstWindow()
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await page.locator('#settingsRownotifications').click()
    await expect(page.getByRole('button', { name: 'Preview sound', exact: true })).toBeVisible()
    const tone = await page.evaluate(async () => {
      // Exercise the actual preview handler and oscillator envelope, entirely offline.
      const offline = new OfflineAudioContext(1, 48000 * 3, 48000)
      Object.defineProperty(offline, 'state', { get: () => 'running' })
      ;(window as any).AudioContext = class { constructor() { return offline } }
      document.getElementById('previewNotifyBell')!.click()
      await Promise.resolve()
      const buffer = await offline.startRendering()
      const samples = buffer.getChannelData(0)
      const rms = (start: number, end: number) => Math.sqrt(samples.slice(start, end).reduce((sum, value) => sum + value * value, 0) / (end - start))
      return { peak: samples.reduce((max, value) => Math.max(max, Math.abs(value)), 0), early: rms(1000, 8000), late: rms(90000, 100000), end: rms(120000, 144000) }
    })
    expect(tone.peak).toBeGreaterThan(0.05)
    expect(tone.peak).toBeLessThan(0.2)
    expect(tone.early).toBeGreaterThan(tone.late * 20)
    expect(tone.end).toBe(0)
    console.log('Offline zen bell envelope:', tone)
  } finally { await app.close(); await rm(profile, { recursive: true, force: true }) }
})
