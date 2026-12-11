import { app, BrowserWindow, dialog, ipcMain, Menu, session } from 'electron'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const title = 'KithMoot · Tor-only room'
const page = new URL('./room.html', import.meta.url)
const localFiles = new Set([page.href, new URL('./room.css', page).href, new URL('./room.js', page).href])
const data = mkdtempSync(join(tmpdir(), 'kithmoot-tor-'))
app.setPath('userData', data)
app.setPath('sessionData', data)
app.commandLine.appendSwitch('disable-background-networking')
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND')

let window
let opening
let closing
let shuttingDown = false
let quitReady = false

async function leave({ abort = false } = {}) {
  if (closing) return closing
  const entry = opening
  opening = undefined
  if (abort || !entry?.room) entry?.controller.abort()
  if (!entry?.room) return
  closing = entry.room.close()
  try { await closing } finally { closing = undefined }
}

function inRoomWindow(event) {
  return window && event.sender === window.webContents &&
    event.senderFrame === window.webContents.mainFrame && event.senderFrame?.url === page.href
}

app.on('window-all-closed', () => app.quit())
app.on('before-quit', event => {
  if (quitReady) return
  event.preventDefault()
  if (shuttingDown) return
  shuttingDown = true
  void leave({ abort: true }).catch(() => {}).finally(() => {
    quitReady = true
    app.quit()
  })
})
app.on('will-quit', () => {
  try { rmSync(data, { recursive: true, force: true }) } catch { /* OS scratch cleanup may retry. */ }
})

app.whenReady().then(async () => {
  const { openTorRoom } = createRequire(import.meta.url)('../web/tor-room-runtime.cjs')
  const isolated = session.fromPartition('kithmoot-tor-window', { cache: false })
  isolated.webRequest.onBeforeRequest((details, respond) => respond({ cancel: !localFiles.has(details.url) }))
  isolated.setPermissionRequestHandler((_contents, _permission, respond) => respond(false))
  isolated.setPermissionCheckHandler(() => false)
  isolated.on('will-download', event => event.preventDefault())
  window = new BrowserWindow({ width: 640, height: 690, minWidth: 380, minHeight: 510, title, show: false,
    webPreferences: { session: isolated, preload: fileURLToPath(new URL('./preload.cjs', page)),
      sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false } })
  window.webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
  window.webContents.on('will-navigate', event => event.preventDefault())
  window.webContents.on('will-frame-navigate', event => event.preventDefault())
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('render-process-gone', () => app.quit())
  window.on('closed', () => { window = undefined })

  ipcMain.handle('tor:open', async (event, input) => {
    if (!inRoomWindow(event) || shuttingDown || opening || closing) throw new Error('Close the current room first.')
    const entry = { controller: new AbortController(), room: undefined }
    opening = entry
    try {
      entry.room = await openTorRoom(input, update => {
        if (shuttingDown || opening !== entry || !window) return
        window.webContents.send('tor:update', update)
        if (update.type === 'closed') opening = undefined
      }, entry.controller.signal)
      if (opening !== entry) {
        await entry.room.close()
        throw new Error('The room was closed.')
      }
      return { invite: entry.room.invite }
    } catch (error) {
      if (opening === entry) opening = undefined
      return { error: error instanceof Error ? error.message : 'Could not open the room.' }
    }
  })
  ipcMain.handle('tor:send', async (event, text) => {
    if (!inRoomWindow(event) || shuttingDown || !opening?.room) throw new Error('Open a room first.')
    try { await opening.room.send(text); return true } catch { return false }
  })
  ipcMain.handle('tor:leave', async event => {
    if (inRoomWindow(event)) await leave()
  })

  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'KithMoot', submenu: [
      { label: 'Return to KithMoot', click: () => {
        app.relaunch({ args: process.argv.slice(1).filter(value => value !== '--tor-only') })
        app.quit()
      } },
      { role: 'quit' },
    ] },
    { role: 'editMenu' },
  ]))
  window.once('ready-to-show', () => window?.show())
  await window.loadFile(fileURLToPath(page))
}).catch(() => {
  dialog.showErrorBox(title, 'The Tor-only room window could not start.')
  app.quit()
})
