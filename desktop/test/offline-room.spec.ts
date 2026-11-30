import { _electron as electron, test, expect, type ElectronApplication } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openNewRoomForm, nameCreator } from '../../test/browser.js'
import { timeSavedRoom } from '../../test/offline-room-timing.js'
import { stopIsolatedApp } from './isolated-app.mjs'
import { HOME } from '../policy.mjs'

test('Electron quits and reopens its bundled conversation with the network unavailable', async () => {
  const desktop = fileURLToPath(new URL('../', import.meta.url))
  const profile = await mkdtemp(join(tmpdir(), 'kithmoot-offline-electron-'))
  const relay = 'ws://127.0.0.1:17777'
  const executable = process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : process.platform === 'win32' ? 'electron.exe' : 'electron'
  const launch = (offline = false) => electron.launch({
    executablePath: process.env.ELECTRON_EXECUTABLE ?? join(desktop, 'node_modules/electron/dist', executable),
    args: [desktop, ...(offline ? ['--proxy-server=http://127.0.0.1:1', '--proxy-bypass-list=<-loopback>'] : [])],
    env: { ...process.env, KITHMOOT_DESKTOP_TEST_PROFILE: profile },
  })
  test.setTimeout(95_000)
  let app: ElectronApplication | undefined
  try {
    app = await launch()
    await app.context().routeWebSocket(url => url.href !== relay + '/', socket => socket.close())
    const page = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.showInactive())
    page.setDefaultTimeout(15_000)
    console.info('Electron fixture opened', page.url())
    await page.addInitScript(relay => localStorage.setItem('kithmoot.relays.v1', JSON.stringify({ default: [{ url: relay, read: true, write: true }] })), relay)
    await page.goto(HOME, { waitUntil: 'domcontentloaded' })
    console.info('Bundled desktop loaded')
    await openNewRoomForm(page)
    await page.locator('#roomName').fill('Train chat')
    console.info('Room creation form ready')
    await nameCreator(page, 'Desktop reader')
    await page.locator('#create').click()
    await expect(page.locator('#roomArea')).toBeVisible()
    await page.locator('#chatInput').fill('This exchange is on my desktop')
    await page.locator('#chatInput').press('Enter')
    await expect(page.locator('#chatLog .msg')).toHaveCount(1)
    await stopIsolatedApp(app, profile)
    const launchStarted = Date.now()
    app = await launch(true)
    const again = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.showInactive())
    again.setDefaultTimeout(15_000)
    console.info('Electron restarted offline')
    await expect(again.getByRole('button', { name: 'Open Train chat', exact: true })).toBeVisible()
    const timing = timeSavedRoom(again, launchStarted, 'Open Train chat')
    await again.getByRole('button', { name: 'Open Train chat', exact: true }).click()
    await expect(again.locator('#savedChatStatus')).toContainText('Last connected')
    await expect(again.locator('#chatLog')).toContainText('This exchange is on my desktop')
    console.info('Bundled Electron offline', await timing)
    expect(await app.evaluate(({ app }) => app.getPath('userData'))).toBe(profile)
    await app.evaluate(async ({ session }) => { await session.fromPartition('persist:kithmoot-desktop-v1').setProxy({ mode: 'direct' }) })
    await expect(again.locator('#savedChatStatus')).toBeHidden({ timeout: 45_000 })
    await expect(again.locator('#chatLog .msg')).toHaveCount(1)
  } finally {
    if (app) await stopIsolatedApp(app, profile)
    await rm(profile, { recursive: true, force: true })
  }
})
