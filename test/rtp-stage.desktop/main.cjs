// Disposable desktop trial. No application profile, capture, playback,
// preload, Node integration or external navigation.
const { app, BrowserWindow, session } = require('electron')
const origin = process.env.KITHMOOT_RTP_FIXTURE_ORIGIN
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) || !app.isPackaged) throw Error('Start from the local RTP test')
app.commandLine.appendSwitch('disable-audio-output')
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')
// Playwright launches the isolated presenter as a child. An external
// test timeout may kill the parent before it can close this window.
const controller = process.ppid
if (controller <= 1) throw Error('Missing presenter controller')
setInterval(() => {
  if (process.ppid !== controller) app.exit(1)
}, 1000).unref()
app.dock?.hide()
let win
app.whenReady().then(() => {
  const local = session.fromPartition('rtp-trial')
  local.setPermissionCheckHandler(() => false)
  local.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  win = new BrowserWindow({ show: false, width: 1280, height: 800,
    webPreferences: { session: local, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } })
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', event => event.preventDefault())
  return win.loadURL(origin)
}).catch(() => app.exit(1))
app.on('window-all-closed', () => app.quit())
