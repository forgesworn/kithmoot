import { _electron as electron, test, expect, type WebSocketRoute } from '@playwright/test'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import {
  chooseCallMore, closeSettings, createRoom, expectToSeeAndHear, inbound, INSTRUMENT, join as joinRoom,
  open, openCall, openSettings, roomMenuItem, SYNTHETIC_MIC, SYNTHETIC_SCREEN, turnOnMedia,
} from '../../test/browser.js'
import { callAndroid } from '../../test/call-android.js'
import { rtpLab } from '../../test/rtp-stage.lab.mjs'
import { localAsset, HOME } from '../policy.mjs'
const desktop = fileURLToPath(new URL('../', import.meta.url))
const relays = ['wss://call-relay.invalid']
process.env.E2E_RELAYS = relays.join(',')

function launchDesktop(profile: string) {
  return electron.launch({
    executablePath: process.env.DESKTOP_EXECUTABLE ?? process.env.ELECTRON_EXECUTABLE ?? join(desktop, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'),
    args: [...(process.env.DESKTOP_EXECUTABLE ? [] : [desktop]), `--user-data-dir=${profile}`, '--disable-audio-output', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--allow-loopback-in-peer-connection', '--autoplay-policy=no-user-gesture-required'],
    env: { ...process.env, KITHMOOT_DESKTOP_TEST_PROFILE: profile },
  })
}

function connectLocalRelay(socket: WebSocketRoute, sockets?: Set<WebSocket>, reachable = () => true) {
  if (!reachable()) return socket.close()
  const backend = new WebSocket('ws://127.0.0.1:17777')
  const pending: Array<string | Buffer> = []
  socket.onMessage(message => {
    if (backend.readyState === WebSocket.OPEN) backend.send(message)
    else if (backend.readyState === WebSocket.CONNECTING) pending.push(message)
  })
  backend.on('open', () => {
    if (!reachable()) return backend.terminate()
    sockets?.add(backend)
    for (const message of pending.splice(0)) backend.send(message)
  })
  backend.on('message', message => socket.send(message.toString()))
  backend.on('error', () => socket.close())
  backend.on('close', () => { sockets?.delete(backend); socket.close() })
  socket.onClose(() => backend.close())
}

test('Mac desktop and browser retain video, audio and chat through a desktop signalling interruption and leave independently', async ({ browser }, info) => {
  const profile = await mkdtemp(join(tmpdir(), 'kithmoot-desktop-call-'))
  const native = await launchDesktop(profile)
  const context = await browser.newContext({ permissions: ['camera', 'microphone', 'local-network-access'] })
  try {
    const desktopSockets = new Set<WebSocket>()
    let desktopReachable = true
    // Keep the renderer on WSS and send synthetic relay traffic to the local fixture.
    for (const isolated of [native.context(), context]) {
      await isolated.routeWebSocket(url => url.origin === relays[0], socket => {
        const isDesktop = isolated === native.context()
        return connectLocalRelay(socket, isDesktop ? desktopSockets : undefined, () => !isDesktop || desktopReachable)
      })
    }
    await context.route('https://kithmoot.forgesworn.dev/**', async route => {
      const path = localAsset(route.request().url(), join(desktop, 'web'))
      if (!path) return route.fulfill({ status: 404, body: 'Not found' })
      const types: Record<string, string> = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml', '.png': 'image/png', '.wasm': 'application/wasm' }
      await route.fulfill({ body: await readFile(path), contentType: types[extname(path)] ?? 'application/octet-stream' })
    })
    const mac = await native.firstWindow()
    // The development test profile starts hidden. Minimise a real, visible
    // window so the Dock sends the same restore event as in the packaged app.
    await native.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.show())
    const web = await context.newPage()
    for (const page of [mac, web]) {
      await page.addInitScript(INSTRUMENT)
      await page.addInitScript(SYNTHETIC_MIC)
      await page.addInitScript(SYNTHETIC_SCREEN)
      await page.addInitScript(urls => localStorage.setItem('kithmoot.relays.v1', JSON.stringify({ default: urls.map(url => ({ url, read: true, write: true })) })), relays)
    }
    mac.on('console', message => { if (message.type() === 'error') console.log('MAC:', message.text()) })
    web.on('console', message => { if (message.type() === 'error') console.log('WEB:', message.text()) })
    // Exercise the Electron renderer and its real worker policy with only
    // one end requiring signed media. The other end keeps its defaults.
    const required = process.env.E2E_DESKTOP_FLEETWING
    if (required) {
      expect(['desktop', 'browser']).toContain(required)
      const page = required === 'desktop' ? mac : web
      await page.goto(HOME)
      await openSettings(page, 'Calls')
      await page.getByRole('checkbox', { name: /Require Fleetwing/ }).check()
      await closeSettings(page)
    }
    console.log('Creating room')
    const url = await createRoom(mac, HOME, relays, 'Desktop test')
    for (const [page, name] of [[mac, 'Desktop test'], [web, 'Browser test']] as const) {
      await open(page, url, name)
      await joinRoom(page)
      if (page === web) await expect(page.locator('#callToggle')).toHaveText('Join call')
      await openCall(page)
      await expect(page.locator('#toggleMic')).toHaveAttribute('data-on', 'true')
      await turnOnMedia(page)
    }
    console.log('Checking media')
    await expectToSeeAndHear(mac, 'Mac desktop')
    await expectToSeeAndHear(web, 'Browser')
    const checkSigned = async () => {
      if (!required) return
      for (const page of [mac, web]) {
        await expect(page.locator('#fleetwingCall')).toContainText('Received signed media')
        const signed = await page.evaluate(() => {
          const { __pcs } = window as unknown as { __pcs: RTCPeerConnection[] }
          return __pcs.filter(pc => pc.connectionState === 'connected')
            .flatMap(pc => pc.getTransceivers().map(t => !!t.sender.transform && !!t.receiver.transform))
        })
        expect(signed.length).toBeGreaterThan(0)
        expect(signed.every(Boolean)).toBe(true)
      }
    }
    await checkSigned()
    for (const [page, peer] of [[mac, 'Browser test'], [web, 'Desktop test']] as const) {
      const gallery = page.locator('#room')
      await expect(gallery.getByRole('heading', { name: /[(]you[)]/ })).toBeVisible()
      await expect(gallery.getByRole('heading', { name: peer, exact: true })).toBeVisible()
      const meters = gallery.locator('.audioSignalInTile[data-speaking]')
      await expect(meters).toHaveCount(2)
      for (const meter of await meters.all()) await expect(meter.locator('.audioSignalState')).toBeVisible()
    }
    await mac.locator('#chatInput').fill('Synthetic desktop hello')
    await mac.locator('#chatInput').press('Enter')
    await expect(web.locator('#chatLog')).toContainText('Synthetic desktop hello')
    await web.locator('#chatInput').fill('Synthetic browser reply')
    await web.locator('#chatInput').press('Enter')
    await expect(mac.locator('#chatLog')).toContainText('Synthetic browser reply')
    // Disconnect only the desktop's signalling path during the call. The
    // direct media path remains available while the room relay is unreachable.
    // Use new messages and increasing media counters following reconnection.
    expect(desktopSockets.size).toBeGreaterThan(0)
    desktopReachable = false
    for (const backend of desktopSockets) backend.terminate()
    await expect.poll(() => desktopSockets.size).toBe(0)
    await new Promise(resolve => setTimeout(resolve, 4_000))
    desktopReachable = true
    await expect.poll(() => desktopSockets.size, { timeout: 30_000 }).toBeGreaterThan(0)
    for (const [sender, receiver, message] of [
      [mac, web, 'Desktop after relay recovery'], [web, mac, 'Browser after relay recovery'],
    ] as const) {
      await sender.locator('#chatInput').fill(message)
      await sender.locator('#chatInput').press('Enter')
      await expect(receiver.locator('#chatLog')).toContainText(message)
    }
    await Promise.all([mac, web].map(async page => {
      const before = await page.evaluate(inbound)
      await expect.poll(async () => {
        const now = await page.evaluate(inbound)
        return now.framesDecoded > before.framesDecoded && now.audioEnergy > before.audioEnergy
      }, { message: 'Both participants must receive fresh camera frames and microphone audio' }).toBe(true)
    }))
    await checkSigned()
    for (const [page, remote, label] of [[mac, web, 'Browser'], [web, mac, 'Mac desktop']] as const) {
      const camera = page.locator('#toggleCamera')
      await camera.click()
      await expect(camera).toHaveAttribute('data-on', 'false')
      await camera.click()
      await expect(camera).toHaveAttribute('data-on', 'true')
      await expectToSeeAndHear(remote, label)
      console.log(label, 'receives camera again')
    }
    for (const [width, height] of [[1320, 852], [1024, 700], [900, 612]]) {
      await native.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]!.setContentSize(size[0]!, size[1]!), [width, height])
      await expect.poll(() => mac.evaluate(() => {
        const ids = ['chatInput', 'leaveCall']
        return ids.every(id => {
          const rect = document.getElementById(id)!.getBoundingClientRect()
          return rect.width > 0 && rect.height > 0 && rect.top >= 0 && rect.bottom <= innerHeight && rect.right <= innerWidth
        })
      }), { message: `Composer and Leave call must fit ${width}x${height}` }).toBe(true).catch(async error => {
        console.log('Native layout bounds', await mac.evaluate(() => ({width: innerWidth, height: innerHeight, elements: ['chatInput', 'leaveCall', 'callSurface', 'roomArea'].map(id => ({id, bounds: document.getElementById(id)?.getBoundingClientRect().toJSON()}))})))
        await mac.screenshot({path: info.outputPath('boards-call-layout-failure.png'), fullPage: true})
        throw error
      })
    }
    await native.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(1320, 852))
    await mac.screenshot({ path: info.outputPath('call.png') })
    // Exercise the actual floating frame and its pointer controls without
    // granting access to or capturing any pixels from the user's desktop.
    const popupReady = native.waitForEvent('window')
    await chooseCallMore(mac, 'Share an area')
    const area = await popupReady
    const areaBounds = () => native.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(window => window.webContents.getURL().includes('kithmoot-share-area'))!.getBounds())
    await expect(area.getByRole('button', { name: 'Start sharing', exact: true })).toBeEnabled()
    // A frame hanging off its screen cannot be shared. It says so, and Start
    // is off, before anyone presses it: it used to close without a word.
    const screenEdge = await native.evaluate(({ screen }) => { const { x, y, width } = screen.getPrimaryDisplay().bounds; return { x: x + width - 300, y: y + 100 } })
    await native.evaluate(({ BrowserWindow }, at) => BrowserWindow.getAllWindows().find(window => window.webContents.getURL().includes('kithmoot-share-area'))!.setBounds({ ...at, width: 900, height: 600 }), screenEdge)
    await expect(area.getByRole('button', { name: 'Start sharing', exact: true })).toBeDisabled()
    await expect(area.locator('footer')).toHaveText('Move the whole frame onto one screen to share it')
    await native.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(window => window.webContents.getURL().includes('kithmoot-share-area'))!.setBounds({ x: 100, y: 100, width: 900, height: 600 }))
    await expect(area.getByRole('button', { name: 'Start sharing', exact: true })).toBeEnabled()
    await expect(area.locator('footer')).toHaveText('Drag the bar to move · Drag a corner to resize')
    const original = await areaBounds()
    const corner = area.getByRole('button', { name: 'Resize sharing area from bottom right', exact: true })
    const handle = (await corner.boundingBox())!
    expect(handle.width).toBeGreaterThanOrEqual(28)
    await area.mouse.move(handle.x + 10, handle.y + 10)
    await area.mouse.down()
    await area.mouse.move(handle.x + 70, handle.y + 50, { steps: 5 })
    await area.mouse.up()
    await expect.poll(async () => (await areaBounds()).width).toBe(original.width + 60)
    await expect.poll(async () => (await areaBounds()).height).toBe(original.height + 40)
    const moved = area.getByLabel('Move sharing area with arrow keys')
    await moved.press('ArrowRight')
    await expect.poll(async () => (await areaBounds()).x).toBe(original.x + 10)
    // Dragging the bar follows the real cursor, which synthetic mouse events
    // do not move, so stand in for it in the main process.
    const beforeDrag = await areaBounds()
    const grip = (await moved.boundingBox())!
    // The renderer sends move-start asynchronously. Advance the fake
    // cursor only after the main process has read the starting position.
    await native.evaluate(({ screen, ipcMain }, { x, y }) => {
      let point = { x: x + 40, y: y + 20 }
      screen.getCursorScreenPoint = () => point
      const advance = (_event: unknown, action: string) => {
        if (action !== 'move-start') return
        ipcMain.off('desktop:area-action', advance)
        point = { x: x + 80, y: y + 50 }
      }
      ipcMain.on('desktop:area-action', advance)
    }, beforeDrag)
    await area.mouse.move(grip.x + 20, grip.y + 10)
    await area.mouse.down()
    await area.mouse.move(grip.x + 30, grip.y + 15)
    await area.mouse.up()
    await expect.poll(async () => (await areaBounds()).x).toBe(beforeDrag.x + 40)
    expect(await areaBounds()).toEqual({ ...beforeDrag, x: beforeDrag.x + 40, y: beforeDrag.y + 30 })
    const northwest = area.getByRole('button', { name: 'Resize sharing area from top left', exact: true })
    const beforeNorthwest = await areaBounds()
    await northwest.press('ArrowLeft')
    await expect.poll(async () => (await areaBounds()).width).toBe(beforeNorthwest.width + 10)
    expect((await areaBounds()).x + (await areaBounds()).width).toBe(beforeNorthwest.x + beforeNorthwest.width)
    expect(await native.evaluate(({ BrowserWindow }) => {
      const frame = BrowserWindow.getAllWindows().find(window => window.webContents.getURL().includes('kithmoot-share-area'))!
      return frame.isAlwaysOnTop() && frame.isVisibleOnAllWorkspaces() && frame.getParentWindow() === null
    })).toBe(true)
    await native.evaluate(({ BrowserWindow }) => new Promise<void>(resolve => {
      const owner = BrowserWindow.getAllWindows().find(window => !window.webContents.getURL().includes('kithmoot-share-area'))!
      owner.once('minimize', () => resolve())
      owner.minimize()
    }))
    await area.getByRole('button', { name: 'Show KithMoot', exact: true }).click()
    await expect.poll(() => native.evaluate(({ BrowserWindow }) => {
      const owner = BrowserWindow.getAllWindows().find(window => !window.webContents.getURL().includes('kithmoot-share-area'))!
      return owner.isVisible() && !owner.isMinimized() && owner.isAlwaysOnTop()
    })).toBe(true)
    const validBounds = await areaBounds()
    await mac.evaluate(() => (window as any).kithmootDesktop.shareAreaAction('bounds', { x: NaN, y: 100, width: 700, height: 400 }))
    expect(await areaBounds()).toEqual(validBounds)
    const geometry = await area.locator('canvas').evaluate(canvas => {
      const r = canvas.getBoundingClientRect()
      return { left: r.left, top: r.top, right: innerWidth - r.right, bottom: innerHeight - r.bottom }
    })
    expect(geometry).toEqual({ left: 8, top: 52, right: 8, bottom: 40 })
    await area.screenshot({ path: info.outputPath('share-area-controls.png') })
    await area.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect.poll(() => native.windows().length).toBe(1)
    console.log('PASS: native sharing frame pointer resize, keyboard move, opposite-corner anchoring, always-on-top/workspaces, invalid IPC rejection and capture insets')
    // Native close must offer to stay, without dropping this live call.
    await native.evaluate(({ dialog, BrowserWindow }) => {
      const original = dialog.showMessageBoxSync
      dialog.showMessageBoxSync = () => 0
      BrowserWindow.getAllWindows()[0]!.close()
      dialog.showMessageBoxSync = original
    })
    await expect(mac.locator('#leaveCall')).toBeVisible()
    await mac.locator('#leaveCall').click()
    await expect(mac.locator('#roomArea')).toBeVisible()
    await expect(web.locator('#toggleCamera')).toHaveAttribute('data-on', 'true')
    await expect(web.locator('#toggleMic')).toHaveAttribute('data-on', 'true')
    await mac.locator('#chatInput').fill('Still here after leaving the call')
    await mac.locator('#chatInput').press('Enter')
    await expect(web.locator('#chatLog')).toContainText('Still here after leaving the call')
    console.log('PASS: native/browser bidirectional moving video, synthetic audio, chat, cancel-close, leave-call and continuing chat')
    await web.locator('#leaveCall').click()
    await expect(mac.locator('html')).toHaveAttribute('data-call-pane', 'resting')
    await mac.locator('#chatInput').fill('A draft kept while resizing the desktop')
    const expectFullWidthChat = async () => {
      await expect.poll(() => mac.evaluate(() => {
        const room = document.getElementById('roomArea')!.getBoundingClientRect()
        const chat = document.getElementById('chatLog')!.getBoundingClientRect()
        const composer = document.getElementById('chatForm')!.getBoundingClientRect()
        return Math.abs(chat.right - room.right) <= 4 && Math.abs(composer.right - room.right) <= 4
          && chat.width / room.width > .95 && composer.width / room.width > .95
          && composer.bottom <= innerHeight && composer.left >= 0
      }), { message: 'Chat and composer must fill the native room without leaving the window' }).toBe(true)
      await expect(mac.locator('#chatInput')).toHaveValue('A draft kept while resizing the desktop')
    }
    for (const [width, height] of [[1920, 1120], [1320, 880], [1100, 700], [1920, 1120]]) {
      await native.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]!.setContentSize(size[0]!, size[1]!), [width, height])
      await expectFullWidthChat()
    }
    await mac.screenshot({ path: info.outputPath('chat-wide.png') })
    const chatListWidth = mac.getByRole('separator', { name: 'Resize chats list' })
    await chatListWidth.press('End')
    await expect(chatListWidth).toHaveAttribute('aria-valuenow', '480')
    await expectFullWidthChat()
    await roomMenuItem(mac, 'New task…')
    await expect(mac.locator('#assignmentPanel')).toBeVisible()
    await expectFullWidthChat()
    await mac.locator('#assignmentClose').click()
    await chatListWidth.press('Home')
    await expect(chatListWidth).toHaveAttribute('aria-valuenow', '300')
    await expectFullWidthChat()
  } finally {
    await native.evaluate(({ BrowserWindow }) => { for (const window of BrowserWindow.getAllWindows()) window.destroy() }).catch(() => {})
    await native.close().catch(() => {})
    await context.close()
    await rm(profile, { recursive: true, force: true })
  }
})

for (const required of ['browser', 'android'] as const) test(`Electron and Android keep chat and signed calls on partial relays with only ${required} requiring signatures`, async () => {
  const serial = process.env.E2E_FLEETWING_EMULATOR
  test.skip(!serial, 'Opt in with a disposable Android call probe emulator')
  test.setTimeout(150_000)
  const profile = await mkdtemp(join(tmpdir(), 'kithmoot-desktop-android-'))
  const native = await launchDesktop(profile)
  const children: Array<() => Promise<void>> = []
  try {
    const { spry } = rtpLab({ binary: process.env.E2E_SPRY_RELAY_BINARY ?? '', children, maxWait: 18_000 })
    const issue = await spry()
    const turn = { desktop: await issue('desktop'), android: await issue('android') }
    // One relay asks for authentication, two are unreachable. The three
    // working sockets share a fixture. Android has just one path to it.
    const urls = ['private', 'down1', 'shared', 'down2', 'spare1', 'spare2'].map(name => `wss://${name}.invalid/`)
    await native.context().routeWebSocket(() => true, socket => {
      const host = new URL(socket.url()).hostname
      if (host === 'private.invalid') {
        socket.onMessage(raw => {
          const [op, value] = JSON.parse(String(raw))
          if (op === 'REQ') socket.send(JSON.stringify(['CLOSED', value, 'auth-required: private']))
          if (op === 'EVENT') socket.send(JSON.stringify(['OK', value.id, false, 'auth-required: private']))
        })
        return
      }
      if (['shared.invalid', 'spare1.invalid', 'spare2.invalid'].includes(host)) return connectLocalRelay(socket)
      return socket.close()
    })
    const mac = await native.firstWindow()
    await native.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.show())
    await mac.addInitScript(INSTRUMENT)
    const checkHistory = async () => {
      await expect(mac.locator('#chatCatchUpDetail')).toContainText('3 of 6 relays checked')
      await expect(mac.locator('#chatCatchUpMissing')).toContainText('private.invalid (authentication required)')
      for (const down of ['down1.invalid', 'down2.invalid']) await expect(mac.locator('#chatCatchUpMissing')).toContainText(down)
      await expect(mac.locator('#chatInput')).toBeEditable()
    }
    await callAndroid(mac, HOME, required, serial!, '17777', urls, { checkHistory, turn })
    await expect(mac.locator('#chatCatchUpDetail')).toContainText('3 of 6 relays checked')
  } finally {
    await Promise.allSettled(children.map(stop => stop()))
    await native.evaluate(({ BrowserWindow }) => { for (const window of BrowserWindow.getAllWindows()) window.destroy() }).catch(() => {})
    await native.close().catch(() => {})
    await rm(profile, { recursive: true, force: true })
  }
})
