import { CompositorMarks } from './compositor-marks.mjs'
import { ShareArea, AREA_URL } from './share-area.mjs'
import { Redaction, BOX_WINDOW, boxId } from './redaction.mjs'
import { MarksOverlay, MARKS_URL, MARKS_WINDOW, MARKS_TOOLS_URL, MARKS_TOOLS_WINDOW } from './marks-overlay.mjs'
import { createDesktopUpdater, macCopiesRunning } from './updater.mjs'
import { createPackageUpdater, packageVersionFile, readPackageVersion } from './package-updater.mjs'
import { UPDATE_ORIGIN, createArchiveUpdater } from './archive-updater.mjs'
import { createMacStager } from './mac-feed.mjs'
import { clearRestoreMarker, consumeRestoreMarker, createPolicyReader, decideAutomaticApply, relayIdle, writeRestoreMarker } from './auto-apply.mjs'
import { buildContextMenuTemplate } from './context-menu.mjs'
import { buildAppMenuTemplate, sanitiseRoomMenuState, MENU_COMMANDS, EMPTY_STATE } from './app-menu.mjs'
import { createRelayHost, createHostingQuitGuard, relayEnabled } from './relay-host.mjs'
import { createRelayIdentity } from './relay-identity.mjs'
import { createRelaySettings } from './relay-settings.mjs'
import { registerRelayIpc } from './relay-ipc.mjs'
import { createPreviewRelayHost, previewFromEnvironment } from './relay-preview.mjs'
import { SPRY_MANIFEST, helperKey, verifiedHelper } from './spry-bundle.mjs'
import { keepSpellingLocal, usesSystemSpellchecker } from './spellcheck.mjs'
import { AttachmentWindows, attachmentViewerAsset, registerAttachmentScheme } from './attachment-window.mjs'
import { applyLocalAddressPolicy } from './local-address-policy.mjs'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { app, autoUpdater, BrowserWindow, screen, session, net, Menu, dialog, shell, systemPreferences, desktopCapturer, ipcMain, powerSaveBlocker, powerMonitor, Notification, clipboard, nativeImage, nativeTheme, protocol, safeStorage, Tray, webContents } from 'electron'
import { access, readFile } from 'node:fs/promises'
import { accessSync, constants, readFileSync, writeFileSync } from 'node:fs'
import { restoreBounds, readWindowState, watchMacWorkArea } from './window-state.mjs'
import { dirname, extname, join, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DesktopNotices } from './notifications.mjs'
import { HOME, ORIGIN, CSP, appContentPolicy, bundledCacheControl, checkedModuleDigest, invitationTarget, isAppUrl, isExternalUrl, localAsset, allowedPermissions, windowOpenAction } from './policy.mjs'
import { PROTECTED_SHARE_URL, SCREEN_SETTINGS_URL, answerDisplayRequest, displayChoice, screenAccessGranted, refuse } from './screen-share.mjs'
import { createLinuxAppAudio } from './linux-app-audio.mjs'
import { attachNearbyBluetooth } from './nearby-bluetooth.mjs'
import { WaylandWindowCapture } from './wayland-window-capture.mjs'
import platformFeatures from './platform-features.cjs'
import { applyReducedUserAgent } from './user-agent.mjs'

const here = fileURLToPath(new URL('.', import.meta.url))
registerAttachmentScheme(protocol)
// A sandboxed preload can require only electron, so the platform decision
// is made here and handed over as a switch.
// Unpackaged runs may force the Wayland preview so it can be exercised off Linux.
const forcedAreaMode = !app.isPackaged && ['frame', 'preview'].includes(process.env.KITHMOOT_DESKTOP_AREA_MODE) && process.env.KITHMOOT_DESKTOP_AREA_MODE
const areaMode = forcedAreaMode || platformFeatures.shareAreaMode()
const preloadArguments = areaMode ? [`${platformFeatures.SHARE_AREA_SWITCH}=${areaMode}`] : []
let waylandWindows
if (process.platform === 'linux' && areaMode === 'preview') {
  const resources = app.isPackaged ? process.resourcesPath : join(here, 'artifacts', 'wayland-window-helper', process.arch)
  const executable = join(resources, 'wayland-window-helper', 'wayland-window')
  try {
    accessSync(executable, constants.X_OK)
    waylandWindows = new WaylandWindowCapture(executable)
  } catch { /* portable and unpackaged copies may omit the native helper */ }
}
// macOS hides the title bar; only the main window is told, so the page can
// make room for the traffic lights. Child windows keep their own frames.
const titleBarStyle = platformFeatures.titleBarStyle()
const mainPreloadArguments = [...preloadArguments, '--kithmoot-nearby-bluetooth']
if (titleBarStyle) mainPreloadArguments.push(`${platformFeatures.TITLE_BAR_SWITCH}=inset`)
if (waylandWindows) mainPreloadArguments.push('--kithmoot-wayland-window-capture')
// Automation always uses a disposable profile, never the user's account.
const testProfile = !app.isPackaged && process.env.KITHMOOT_DESKTOP_TEST_PROFILE
const profileArgument = app.commandLine.getSwitchValue('user-data-dir')
if (profileArgument && isAbsolute(profileArgument)) app.setPath('userData', profileArgument)
if (testProfile) app.setPath('userData', testProfile)
app.setName('KithMoot')
// No app or Electron version on the wire: Electron's default User-Agent names
// both. Set before ready so the page, its WebSockets and net.fetch inherit it.
const wireUserAgent = applyReducedUserAgent(app)
if (process.platform === 'linux') app.setDesktopName('dev.forgesworn.kithmoot.desktop')
let unreadCount = 0
const applyUnreadBadge = () => app.setBadgeCount(unreadCount)
const notices = new DesktopNotices({
  supported: () => Notification.isSupported(),
  shown: applyUnreadBadge,
  create: options => new Notification({ ...options, icon: join(here, 'web/pwa-512x512.png') }),
  open: roomId => { revealMainWindow()?.webContents.send('desktop:open-room', roomId) },
})
let win
let nearbyBluetooth
let backgroundTray
let suspended = false
// The built-in call relay (docs/design/2026-10-28-built-in-relay.md). It is
// reached from the page's own settings (the page asks first) and is released
// to everyone: it stays off until the person turns it on, and
// KITHMOOT_DESKTOP_RELAY=off hides it entirely. A development run
// can show any state of the page with KITHMOOT_DESKTOP_RELAY_PREVIEW
// (relay-preview.mjs); a packaged build ignores it.
async function relayExecutable() {
  if (app.isPackaged) {
    const manifest = JSON.parse(await readFile(join(app.getAppPath(), SPRY_MANIFEST), 'utf8'))
    return verifiedHelper({ resourcesPath: process.resourcesPath, manifest })
  }
  // Unpackaged: a helper staged by scripts/spry-helper.mjs, or one named here.
  const path = process.env.KITHMOOT_DESKTOP_SPRY_NODE
    || join(here, 'artifacts', 'spry', helperKey(), 'spry', process.platform === 'win32' ? 'spry-node.exe' : 'spry-node')
  if (!isAbsolute(path)) throw new Error('No call relay helper')
  await access(path)
  return path
}
const relayView = () => ({ state: hosting.state(), pairing: hosting.pairing() ?? null })
function sendRelayState() { if (win && !win.isDestroyed()) win.webContents.send('desktop:spry-relay-state', relayView()) }
const relayChanged = () => { if (app.isReady()) applyAppMenu(); sendRelayState() }
const relayPreview = previewFromEnvironment({ env: process.env, packaged: app.isPackaged })
const hosting = relayPreview
  ? createPreviewRelayHost({ ...relayPreview, changed: relayChanged, log: (...line) => console.warn(...line) })
  : createRelayHost({
    enabled: relayEnabled(process.env),
    identity: createRelayIdentity({ dir: join(app.getPath('userData'), 'call-relay'), safeStorage }),
    settings: createRelaySettings({ dir: join(app.getPath('userData'), 'call-relay') }),
    executable: relayExecutable,
    changed: relayChanged,
  })
async function hostingStopFailure() {
  await dialog.showMessageBox({ type: 'error', message: 'The call relay has not stopped', detail: 'KithMoot will remain open because native process exit has not been confirmed. Try Stop again before closing.', buttons: ['OK'] })
}
const hostingQuit = createHostingQuitGuard({ stop: options => hosting.stop(options), quit: () => app.quit(), failed: hostingStopFailure })
function cancelHostingQuit() {
  if (!hosting.state().available) return
  hostingQuit.cancel()
  if (!suspended) void hosting.resume({ restart: true })
}
const updateNotify = state => { if (win && !win.isDestroyed()) win.webContents.send('desktop:update-state', state) }
const updateLog = error => console.warn('Desktop update failed:', error?.message ?? 'Unknown error')
// Installed from the Debian package, apt upgrades this copy in place; the
// app only notices and offers the restart.
const versionStamp = app.isPackaged && process.platform === 'linux' ? packageVersionFile(process.resourcesPath) : undefined
const packageManaged = versionStamp !== undefined && readPackageVersion(versionStamp) !== undefined
const updates = packageManaged
  ? createPackageUpdater({
    currentVersion: app.getVersion(), installedVersion: () => readPackageVersion(versionStamp),
    relaunch: () => { app.relaunch(); app.quit() }, notify: updateNotify, log: updateLog,
  })
  : process.platform === 'darwin'
    ? createDesktopUpdater({
      currentVersion: app.getVersion(), anotherCopyRunning: macCopiesRunning,
      attemptFile: join(app.getPath('userData'), 'desktop-update-requested'),
      autoUpdater, platform: process.platform, arch: process.arch, packaged: app.isPackaged,
      userAgent: wireUserAgent, notify: updateNotify, log: updateLog,
      // This process reads the signed manifest and downloads the zip, then
      // serves Squirrel a feed and that file from loopback, so Squirrel's own
      // requests never carry the app's version off the machine.
      stage: createMacStager({
        fetch: (url, options) => net.fetch(url, options), updatesDir: join(app.getPath('userData'), 'updates', 'mac'),
        origin: UPDATE_ORIGIN, arch: process.arch, currentVersion: app.getVersion(), log: updateLog,
      }),
    })
    // The Windows ZIP and the Linux tarball: a signed manifest, a verified
    // download, and a swap on restart.
    : createArchiveUpdater({
      platform: process.platform, arch: process.arch, packaged: app.isPackaged,
      currentVersion: app.getVersion(), installDir: dirname(process.execPath),
      updatesDir: join(app.getPath('userData'), 'updates'),
      fetch: (url, options) => net.fetch(url, options),
      quit: () => app.quit(),
      // Given an execPath, Electron starts it with no arguments unless told:
      // keep the flags this copy was started with, such as --ozone-platform.
      relaunch: execPath => { app.relaunch({ execPath, args: process.argv.slice(1) }); app.quit() },
      notify: updateNotify, log: updateLog,
    })
// Applying a ready update without being asked: the page says the person is
// idle, this process decides from the window, the relay and the signed
// manifest as it stands (desktop/auto-apply.mjs). The Mac follows the same rules.
const updateRestoreFile = join(app.getPath('userData'), 'update-restore.json')
const restoredAfterUpdate = consumeRestoreMarker(updateRestoreFile)
const policyReader = createPolicyReader({ fetch: (url, options) => net.fetch(url, options), origin: UPDATE_ORIGIN })
const automaticAttempts = new Set()
const shareArea = new ShareArea(() => win, areaMode)
// Redaction boxes need a window placed on the real screen, which Wayland
// forbids: there the preview area share is the way to keep things private.
const redaction = areaMode === 'frame' ? new Redaction(() => win) : undefined
// Marks over the selected native window or display use the recorded capture
// source. Native Wayland uses the opt-in compositor companion instead.
const marksOverlay = redaction ? new MarksOverlay(() => redaction.capture) : undefined
if (marksOverlay) marksOverlay.changed = drawing => { if (win && !win.isDestroyed()) win.webContents.send('desktop:marks-drawing', drawing) }
const compositorMarks = areaMode === 'preview' ? new CompositorMarks(join(process.env.XDG_STATE_HOME || join(app.getPath('home'), '.local/state'), 'kithmoot')) : undefined
let compositorLease
const marksLease = value => typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value)
// Unpackaged automation stands in for the capture source, which a synthetic
// presentation never asks the main process to choose.
if (testProfile) globalThis.kithmootTest = { redaction, shareArea, marksOverlay, assetDigests: [] }
let configureDisplayCapture
let callActive = false
let callGeneration = 0
let powerBlock
let localNetworkAllowed = false
const networkPermissions = new Set(['local-network', 'loopback-network', 'local-network-access'])
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.wasm': 'application/wasm', '.webmanifest': 'application/manifest+json' }
const trusted = (contents) => contents && contents === win?.webContents && isAppUrl(contents.getURL())

let linuxShareFrame
const linuxAudio = process.platform === 'linux' ? createLinuxAppAudio({
  ownPids: () => app.getAppMetrics().map(({ pid }) => pid),
  choose: options => new Promise(resolve => {
    Menu.buildFromTemplate([
      { label: 'Choose an app to share its sound', enabled: false },
      ...options.map(option => ({ label: option.label, click: () => resolve(option) })),
      { type: 'separator' },
      { label: 'Cancel', click: () => resolve(null) },
    ]).popup({ window: win, callback: () => setTimeout(() => resolve(null), 250) })
  }),
  send: (lease, pcm) => {
    if (trusted(win?.webContents) && win.webContents.mainFrame === linuxShareFrame)
      win.webContents.send('desktop:linux-app-audio:data', lease, pcm)
  },
}) : undefined

function releaseCall() {
  linuxShareFrame = undefined
  linuxAudio?.stop()
  shareArea.close()
  redaction?.closeAll()
  marksOverlay?.close()
  compositorLease = undefined
  void compositorMarks?.stop().catch(error => console.warn('Drawing companion cleanup failed:', error.message))
  callActive = false
  if (powerBlock !== undefined) powerSaveBlocker.stop(powerBlock)
  powerBlock = undefined
}
async function external(url) {
  if (!isExternalUrl(url) || !win) return
  const { response } = await dialog.showMessageBox(win, {
    type: 'question', message: 'Open this link in your browser?', detail: url,
    buttons: ['Cancel', 'Open link'], defaultId: 0, cancelId: 0,
  })
  if (response === 1) await shell.openExternal(url)
}
/** An invitation that arrived before there was a window to open it in. */
let pendingInvitation
let pendingSpryPairing
let spryPairingReady = false
/** Where to go back to if the page keeps itself open after an invitation moved its address. */
let invitationRevert

/**
 * Open an invitation link handed to the app by the system: `kithmoot://join`
 * from a browser, or a join link on the command line. A live call is asked
 * about first; unsent work is guarded by the page itself, as on any reload.
 */
async function openInvitation(link) {
  const target = invitationTarget(link)
  if (!target) return
  if (!revealMainWindow()) { pendingInvitation = target; return }
  const pairingHash = new URL(target).hash
  if (pairingHash.startsWith('#spry=') && pairingHash.length <= 4096 && /^#spry=[A-Za-z0-9_-]+$/.test(pairingHash)) {
    // Pairing is an approval in the current app, not a room navigation.
    // Wait for a renderer subscription, including the gap between window
    // creation and its first load. Never lose a code in an empty window.
    pendingSpryPairing = pairingHash
    if (spryPairingReady && !win.webContents.isLoadingMainFrame()) {
      win.webContents.send('desktop:pair-spry', pendingSpryPairing)
      pendingSpryPairing = undefined
    }
    return
  }
  if (callActive && !confirmClose('Leave the call and open the invitation?', 'The call on this device will end. Your other devices and everyone else stay connected.', 'Leave call and open')) return
  const current = win.webContents.getURL()
  // A link that differs only after the # is a same-document change, which
  // the page does not watch for: reload so it arrives as a fresh visit.
  const sameDocument = current.split('#')[0] === target.split('#')[0]
  try {
    await win.webContents.loadURL(target)
    if (sameDocument) { invitationRevert = current; win.webContents.reload() }
  } catch { /* A superseded load: the newer one wins. */ }
}
const invitationIn = argv => argv.find(arg => invitationTarget(arg))

function confirmClose(message, detail, proceed = 'Close KithMoot') {
  return dialog.showMessageBoxSync(win, {
    type: 'question', message, detail, buttons: ['Stay', proceed], defaultId: 0, cancelId: 0,
  }) === 1
}

// Electron builds no right-click menu of its own; every window gets the
// standard editing menu, wired to that window's own webContents so a
// spelling fix or a paste lands where the click happened. The main window's
// contents reach both callers: `web-contents-created` fires inside
// `new BrowserWindow()`, before `win` is assigned, so its guard cannot tell.
const withContextMenu = new WeakSet()
function attachContextMenu(contents) {
  if (withContextMenu.has(contents)) return
  withContextMenu.add(contents)
  contents.on('context-menu', (_event, params) => {
    const template = buildContextMenuTemplate(params, {
      replaceMisspelling: word => contents.replaceMisspelling(word),
      copyLink: url => clipboard.writeText(url),
      openLink: url => void external(url),
    })
    if (template.length) Menu.buildFromTemplate(template).popup({ window: BrowserWindow.fromWebContents(contents) })
  })
}

let roomMenuState = { ...EMPTY_STATE }
let roomMenuKey = ''
/** A menu item was chosen: tell the page which one, by name from a fixed list. */
function runMenuCommand(command) {
  if (MENU_COMMANDS.includes(command)) revealMainWindow()?.webContents.send('desktop:menu-command', command)
}
function revealMainWindow() {
  if (!win || win.isDestroyed()) return
  const hidden = !win.isVisible()
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
  // A restored Mac window can be visible before Electron emits "show".
  if (hidden && win.isVisible()) mainWindowShown()
  return win
}
function clearBackgroundTray() {
  backgroundTray?.destroy()
  backgroundTray = undefined
}
function mainWindowShown() {
  clearBackgroundTray()
  applyUnreadBadge()
  applyAppMenu()
}
function canKeepListening(relayState, { startedHidden = false } = {}) {
  return Boolean(win && !win.isDestroyed() && (startedHidden || win.isVisible()) && !win.webContents.isCrashed()
    && !callActive && !suspended && !hostingQuit.quitting && !relayState.wanted
    && !['starting', 'running', 'stopping'].includes(relayState.status))
}
function keepListening({ startedHidden = false } = {}) {
  if (backgroundTray || !canKeepListening(hosting.state(), { startedHidden })) return
  try {
    const icon = nativeImage.createFromPath(join(here, 'web/pwa-512x512.png')).resize({ width: 18, height: 18 })
    if (icon.isEmpty()) throw new Error('Missing tray icon')
    backgroundTray = new Tray(icon)
    backgroundTray.setToolTip('KithMoot is listening for calls')
    backgroundTray.setContextMenu(Menu.buildFromTemplate([
      // Showing or quitting destroys the tray. Leave the native menu callback first.
      { label: 'Open KithMoot', click: () => setImmediate(revealMainWindow) },
      { label: 'Quit KithMoot', click: () => setImmediate(() => app.quit()) },
    ]))
  } catch (error) {
    clearBackgroundTray()
    console.warn('Background call tray unavailable:', error.message)
    // An update that restarted a hidden copy must not leave it with no way back.
    if (startedHidden) revealMainWindow()
    else dialog.showErrorBox('Could not keep listening in the background', 'Keep KithMoot open or minimise it to receive calls.')
    return
  }
  // The existing room watchers stay in this window, with background throttling off.
  win.hide()
  applyAppMenu()
}
function showAbout() {
  void dialog.showMessageBox(win, {
    message: `KithMoot desktop ${app.getVersion()}`, detail: 'Desktop preview. Signed updates download quietly. On the Mac, Windows and the Linux tar.gz, an update can restart KithMoot by itself after a 10-second countdown that Cancel stops, only when nothing could be lost, and never while your call relay is running; on Debian and Ubuntu, updates arrive with your system updates and offer the same restart. Sign in here using your Nostr account or remote signer; browser extensions are not available. Calls, messages and room sync use the same KithMoot protocol.',
  })
}
async function openTorOnly() {
  if (callActive || ['starting', 'running', 'stopping'].includes(hosting.state().status)) {
    await dialog.showMessageBox(win, { message: 'Finish the call and stop the call relay before switching to Tor-only.' })
    return
  }
  const { response } = await dialog.showMessageBox(win, {
    message: 'Switch to a Tor-only room?',
    detail: 'KithMoot will restart with a temporary room identity. Start a local Tor SOCKS service first.',
    buttons: ['Switch to Tor-only', 'Cancel'], defaultId: 1, cancelId: 1,
  })
  if (response !== 0 || callActive || ['starting', 'running', 'stopping'].includes(hosting.state().status)) return
  app.relaunch({ args: [...process.argv.slice(1), '--tor-only'] })
  app.quit()
}

function applyAppMenu() {
  const relayState = hosting.state()
  Menu.setApplicationMenu(Menu.buildFromTemplate(buildAppMenuTemplate({
    platform: process.platform, appName: app.name, state: roomMenuState, run: runMenuCommand,
    openTorOnly: () => { void openTorOnly() },
    backgroundCalls: { enabled: canKeepListening(relayState), hide: keepListening },
    ...(relayState.available ? {
      hostingState: relayState,
      hostingStop: () => { void hosting.stop().then(stopped => { if (!stopped) void hostingStopFailure() }) },
    } : {}),
    about: showAbout, reportAbuse: () => void external('https://kithmoot.forgesworn.dev/report/'),
  })))
}

const DESKTOP_PARTITION = 'persist:kithmoot-desktop-v1'
const attachments = new AttachmentWindows({ icon: join(here, 'web/pwa-512x512.png') })
let protectedShareWindow
const protectedShareContents = contents => Boolean(contents && contents === protectedShareWindow?.webContents
  && contents.getURL() === PROTECTED_SHARE_URL)

async function desktopStartupFailed(error) {
  console.error('Desktop startup failed:', error.message)
  try { await hosting.stop({ block: true }) } finally { app.exit(1) }
}

async function createWindow({ startHidden = false } = {}) {
  const ses = session.fromPartition(DESKTOP_PARTITION)
  if (!ses.__kithmootConfigured) {
    ses.__kithmootConfigured = true
    ses.protocol.handle('https', async request => {
      const viewer = attachmentViewerAsset(request.url)
      const file = viewer === undefined ? localAsset(request.url, join(here, 'web')) : viewer === null ? null : viewer.path
      if (file === undefined) return net.fetch(request, { bypassCustomProtocolHandlers: true })
      if (file === null || !['GET', 'HEAD'].includes(request.method)) return new Response('Not found', { status: 404 })
      try {
        let body = null
        if (request.method === 'HEAD') await access(file)
        else {
          body = await readFile(file)
          const checked = checkedModuleDigest(request.url, body)
          if (testProfile) {
            // Local protocol responses can be invisible to browser network events.
            const { pathname, search } = new URL(request.url)
            if (pathname.startsWith('/j/vmls-wasm') || pathname.startsWith('/j/link-web/')) {
              globalThis.kithmootTest.assetDigests.push([pathname + search, checked ?? createHash('sha256').update(body).digest('hex')])
            }
          }
        }
        return new Response(body, { headers: {
          'Content-Type': viewer?.type ?? mime[extname(file)] ?? 'application/octet-stream',
          'Content-Security-Policy': testProfile ? appContentPolicy(request.url).replace("connect-src 'self'", "connect-src ws://127.0.0.1:* 'self'") : appContentPolicy(request.url),
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': viewer ? 'no-store' : bundledCacheControl(request.url),
        } })
      } catch { return new Response('Not found', { status: 404 }) }
    })
    ses.setPermissionCheckHandler((contents, permission, origin, details) => {
      if (permission === 'display-capture' && protectedShareContents(contents) && details.isMainFrame !== false) return true
      if (contents === shareArea.window?.webContents && ['media', 'display-capture'].includes(permission) && details.isMainFrame !== false) return true
      try { origin = new URL(origin).origin } catch { return false }
      if (permission === 'notifications') return origin === ORIGIN && (!contents || trusted(contents))
      if (origin !== ORIGIN || !trusted(contents) || details.isMainFrame === false) return false
      if (networkPermissions.has(permission)) return Boolean(testProfile) || localNetworkAllowed
      // Media requests go through macOS consent below. Clipboard reads remain denied.
      return allowedPermissions.has(permission)
    })
    ses.setPermissionRequestHandler(async (contents, permission, callback, details) => {
      if (protectedShareContents(contents) && details.isMainFrame === true) {
        // Electron also reports getDisplayMedia as a media request with
        // no device types. Camera and microphone requests have device types.
        return callback(permission === 'display-capture'
          || (permission === 'media' && details.mediaTypes?.length === 0))
      }
      if (contents === shareArea.window?.webContents && ['media', 'display-capture'].includes(permission) && details.isMainFrame !== false) return callback(true)
      if (!trusted(contents) || !isAppUrl(details.requestingUrl) || details.isMainFrame === false || (!allowedPermissions.has(permission) && !networkPermissions.has(permission))) return callback(false)
      try {
        if (permission === 'media' && process.platform === 'darwin' && !testProfile) {
          for (const type of details.mediaTypes ?? []) {
            const device = type === 'audio' ? 'microphone' : type === 'video' ? 'camera' : undefined
            if (!device || !await systemPreferences.askForMediaAccess(device)) return callback(false)
          }
        }
        if (networkPermissions.has(permission)) {
          if (testProfile || localNetworkAllowed) return callback(true)
          const { response } = await dialog.showMessageBox(win, {
            message: 'Allow connections on your local network?',
            detail: 'This lets KithMoot connect to relays and services on this network.',
            buttons: ['Not now', 'Allow'], defaultId: 0, cancelId: 0,
          })
          localNetworkAllowed = response === 1
          return callback(localNetworkAllowed)
        }
        callback(true)
      } catch { callback(false) }
    })
    const hasScreenAccess = () => screenAccessGranted({
        platform: testProfile ? 'test' : process.platform,
        status: () => systemPreferences.getMediaAccessStatus('screen'),
        listSources: () => desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } }),
        askToOpenSettings: async () => (await dialog.showMessageBox(win, {
          type: 'info', message: 'Let KithMoot share your screen',
          detail: 'macOS has not allowed KithMoot to record the screen. In System Settings, open Privacy & Security, then Screen & System Audio Recording, and turn KithMoot on. Quit and reopen KithMoot afterwards.',
          buttons: ['Not now', 'Open System Settings'], defaultId: 1, cancelId: 0,
        })).response === 1,
        openSettings: () => shell.openExternal(SCREEN_SETTINGS_URL),
      })
    configureDisplayCapture = (area = false, windowPick) => ses.setDisplayMediaRequestHandler(async (request, callback) => {
      const areaFrame = area && request.frame === shareArea.window?.webContents.mainFrame
      const mainFrame = request.frame === win?.webContents.mainFrame && isAppUrl(request.frame?.url ?? '')
      const protectedFrame = protectedShareWindow && request.frame === protectedShareWindow.webContents.mainFrame
        && protectedShareContents(protectedShareWindow.webContents)
      if (!request.frame || !(areaFrame || mainFrame || protectedFrame) || !request.userGesture) return refuse(callback)
      // The browser request proves this frame has a fresh user gesture.
      // Only the portal helper may choose and open the window for this request.
      if (mainFrame && waylandWindows?.consume(request.frame)) return refuse(callback)
      linuxShareFrame = undefined
      linuxAudio?.stop()
      if (windowPick) {
        if (!mainFrame) return refuse(callback)
        configureDisplayCapture()
      }
      if (area && !protectedFrame) {
        configureDisplayCapture()
        try {
          if (!await hasScreenAccess()) return refuse(callback)
          // The area's own monitor is what the page crops, and so what any
          // redaction box has to be mapped onto.
          await shareArea.capture(request, selection => {
            if (selection?.video) redaction?.capturedDisplay(shareArea.display)
            callback(selection)
          })
        } catch { refuse(callback) }
        return
      }
      await answerDisplayRequest(request, callback, displayChoice({
        request, platform: process.platform, areaMode, redaction: protectedFrame || windowPick ? undefined : redaction,
        allowWindow: protectedFrame || windowPick ? source => {
          // Never preview a window that can contain the preview itself or any
          // other KithMoot surface. This check is repeated when the menu is picked.
          return (windowPick ? mainFrame && !redaction?.anyOn() && !windowPick.excluded.has(source.id) : protectedShareContents(protectedShareWindow?.webContents)
            && request.frame === protectedShareWindow.webContents.mainFrame)
            && !BrowserWindow.getAllWindows().some(window => !window.isDestroyed() && window.getMediaSourceId() === source.id)
        } : undefined,
        windowOnly: !!windowPick,
        onSelection: id => {
          if (windowPick) windowPick.selected = id
          else if (linuxAudio && mainFrame && !protectedFrame) linuxShareFrame = request.frame
        },
        screenAccessGranted: hasScreenAccess,
        listSources: () => desktopCapturer.getSources({ types: protectedFrame || windowPick ? ['window'] : ['screen', 'window'], thumbnailSize: { width: 120, height: 75 } }),
        showMenu: (items, cancel) => Menu.buildFromTemplate([
          ...items.map(({ source, ...item }) => source ? { ...item, icon: source.thumbnail.resize({ width: 80 }) } : item),
          { type: 'separator' }, { label: 'Cancel', click: cancel },
        ]).popup({ window: protectedFrame ? protectedShareWindow : win, callback: () => setTimeout(cancel, 250) }),
      }))
    // The native macOS picker withholds the chosen window's identity. Use
    // our source chooser so the renderer can safely preview another app's
    // window without also enabling recursive previews of KithMoot itself.
    }, { useSystemPicker: !area && !redaction })
    configureDisplayCapture()
    ses.on('will-download', (_event, item) => {
      // Chromium's save dialog provides a destination for attachments.
      item.setSaveDialogOptions({ title: 'Save attachment' })
    })
  }
  // Size and position come back from the last close (a file in the profile,
  // not localStorage); anything unreadable or off every screen means defaults.
  const windowStateFile = join(app.getPath('userData'), 'window-state.json')
  let savedWindow
  try { savedWindow = readWindowState(JSON.parse(readFileSync(windowStateFile, 'utf8'))) } catch { savedWindow = undefined }
  win = new BrowserWindow({
    title: 'KithMoot', ...restoreBounds(savedWindow, screen.getAllDisplays()), minWidth: 900, minHeight: 640,
    ...(titleBarStyle ? { titleBarStyle, trafficLightPosition: { x: 14, y: 13 } } : {}),
    icon: join(here, 'web/pwa-512x512.png'),
    // Follows the OS rather than always dark: the two --bg values from
    // app/src/style.css, so a light-mode launch shows no dark flash before
    // the first paint (finding 17).
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0f1215' : '#ffffff', show: !testProfile && !startHidden,
    webPreferences: {
      session: ses, preload: join(here, 'preload.cjs'), additionalArguments: mainPreloadArguments,
      nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true,
      // Chromium leaves Web Bluetooth experimental on Linux.
      ...(process.platform === 'linux' ? { enableBlinkFeatures: 'WebBluetooth' } : {}),
      backgroundThrottling: false, spellcheck: usesSystemSpellchecker(),
    },
  })
  // Before any navigation or peer connection, including a recreated window,
  // packaged or not: local network addresses never go into a call. A window
  // whose policy Electron will not confirm is refused rather than run.
  try {
    applyLocalAddressPolicy(win.webContents)
  } catch (error) {
    win.destroy()
    win = undefined
    throw error
  }
  nearbyBluetooth = attachNearbyBluetooth(win.webContents, trusted)
  if (process.platform === 'darwin') watchMacWorkArea(win, screen)
  if (savedWindow?.maximized === true) win.maximize()
  // The page drops the title-bar band in full screen, where the lights hide.
  const sendWindowState = fullScreen => {
    if (win && !win.isDestroyed()) win.webContents.send('desktop:window-state', { fullScreen })
  }
  if (titleBarStyle) {
    win.on('enter-full-screen', () => sendWindowState(true))
    win.on('leave-full-screen', () => sendWindowState(false))
  }
  // A link goes to the person's browser, never to a window of ours. The one
  // exception is the app opening an empty window and writing the share
  // viewer into it itself (app/src/share-viewer.ts's "Pop out"): there is no
  // address to hand over, so denying it left the button doing nothing at all
  // in the packaged app while it worked in a tab. An empty window inherits
  // this window's own sandbox and preload, and carries no remote content.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (redaction && boxId(url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          ...BOX_WINDOW, title: 'Hidden from share',
          webPreferences: {
            session: ses, preload: join(here, 'preload.cjs'), additionalArguments: preloadArguments,
            nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true,
            backgroundThrottling: false,
          },
        },
      }
    }
    if (marksOverlay && (url === MARKS_URL || url === MARKS_TOOLS_URL)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          ...(url === MARKS_URL ? MARKS_WINDOW : MARKS_TOOLS_WINDOW), title: 'Marks on your screen',
          webPreferences: {
            session: ses, preload: join(here, 'preload.cjs'), additionalArguments: preloadArguments,
            nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true,
            backgroundThrottling: false,
          },
        },
      }
    }
    if (url === PROTECTED_SHARE_URL) {
      if (protectedShareWindow) return { action: 'deny' }
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          title: 'Prepare a protected share', autoHideMenuBar: true,
          webPreferences: { session: ses, nodeIntegration: false, contextIsolation: true, sandbox: true,
            webSecurity: true, backgroundThrottling: false },
        },
      }
    }
    if (url === AREA_URL || windowOpenAction(url) === 'own-window') {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          title: 'KithMoot', backgroundColor: '#0f1215', autoHideMenuBar: true,
          ...(url === AREA_URL && areaMode === 'preview' ? { title: 'Share an area', minWidth: 460, minHeight: 320 } : {}),
          ...(url === AREA_URL && areaMode !== 'preview' ? { transparent: true, backgroundColor: '#00000000', frame: false, alwaysOnTop: true, hasShadow: false, resizable: false, minWidth: 460, minHeight: 200 } : {}),
          webPreferences: {
            session: ses, preload: join(here, 'preload.cjs'), additionalArguments: preloadArguments,
            nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true,
            backgroundThrottling: false,
          },
        },
      }
    }
    void external(url)
    return { action: 'deny' }
  })
  win.webContents.on('did-create-window', (child, details) => {
    if (details.url === PROTECTED_SHARE_URL) {
      protectedShareWindow = child
      child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      child.webContents.on('will-navigate', event => event.preventDefault())
      child.webContents.on('will-redirect', event => event.preventDefault())
      child.once('closed', () => { if (protectedShareWindow === child) protectedShareWindow = undefined })
    }
    if (details.url === AREA_URL) shareArea.attach(child)
    const id = boxId(details.url)
    if (id && redaction) redaction.attach(child, id)
    if (details.url === MARKS_URL && marksOverlay) marksOverlay.attach(child)
    if (details.url === MARKS_TOOLS_URL && marksOverlay) marksOverlay.attachTools(child)
  })
  win.webContents.on('will-navigate', (event, url) => {
    if (!isAppUrl(url)) { event.preventDefault(); void external(url) }
  })
  win.webContents.on('will-redirect', (event, url) => { if (!isAppUrl(url)) event.preventDefault() })
  win.webContents.on('will-attach-webview', event => event.preventDefault())
  attachContextMenu(win.webContents)
  let hostingCloseReady = false
  let hostingClosePending = false
  let closeGeneration = 0
  let confirmedCall
  win.webContents.on('will-prevent-unload', event => {
    const leave = invitationRevert
      ? confirmClose('Open the invitation with unsent work?', 'Your current draft or unfinished work may be lost.', 'Open invitation')
      : confirmClose('Close with unsent work?', 'Your current draft or unfinished work may be lost.')
    if (!leave) { closeGeneration++; confirmedCall = undefined; cancelHostingQuit() }
    if (leave) event.preventDefault()
    else if (invitationRevert) void win.webContents.loadURL(invitationRevert).catch(() => {})
    invitationRevert = undefined
  })
  win.webContents.on('did-finish-load', () => { invitationRevert = undefined; if (titleBarStyle) sendWindowState(win.isFullScreen()) })
  win.on('close', event => {
    if (callActive && (!hosting.state().available || confirmedCall !== callGeneration)) {
      if (!confirmClose('Leave the call and close KithMoot?', 'The call on this device will end. Your other devices and everyone else stay connected.')) { event.preventDefault(); closeGeneration++; confirmedCall = undefined; cancelHostingQuit(); return }
      confirmedCall = callGeneration
    }
    if (hosting.state().available && !hostingCloseReady) {
      event.preventDefault()
      if (hostingClosePending) return
      hostingClosePending = true
      const closingWindow = win
      const closeToken = closeGeneration
      void hosting.stop({ block: true }).then(async stopped => {
        hostingClosePending = false
        if (closeToken !== closeGeneration) return
        if (!stopped) { cancelHostingQuit(); await hostingStopFailure(); return }
        if (!closingWindow.isDestroyed()) {
          // The page still owns its unsaved-work guard on this second close.
          hostingCloseReady = true
          if (!hostingQuit.quitting && !suspended) await hosting.resume()
          if (closeToken === closeGeneration && !closingWindow.isDestroyed()) closingWindow.close()
          hostingCloseReady = false
        }
      })
      return
    }
    try { writeFileSync(windowStateFile, JSON.stringify({ ...win.getNormalBounds(), maximized: win.isMaximized() })) } catch { /* the next launch opens at the default size */ }
  })
  win.on('focus', applyUnreadBadge)
  win.on('show', mainWindowShown)
  win.on('closed', () => {
    clearBackgroundTray()
    protectedShareWindow?.destroy()
    waylandWindows?.stopAll()
    releaseCall()
    notices.clear()
    unreadCount = 0
    applyUnreadBadge()
    win = undefined
    applyAppMenu()
  })
  win.webContents.on('render-process-gone', () => {
    waylandWindows?.stopAll()
    releaseCall()
    if (backgroundTray) revealMainWindow()
    applyAppMenu()
    void hosting.stop()
  })
  if (waylandWindows) {
    win.webContents.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => {
      if (isMainFrame && !isSameDocument) waylandWindows.stopAll()
    })
  }
  win.webContents.on('dom-ready', () => {
    waylandWindows?.stopAll()
    linuxShareFrame = undefined
    linuxAudio?.stop()
  })
  applyAppMenu()
  const start = pendingInvitation ?? HOME
  pendingInvitation = undefined
  await win.loadURL(start)
}

if (!testProfile && !app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', (_event, argv) => {
    const invitation = invitationIn(argv)
    if (invitation) void openInvitation(invitation)
    else revealMainWindow()
  })
  // macOS hands a clicked link over by event, possibly before the app is ready.
  app.on('open-url', (event, url) => { event.preventDefault(); void openInvitation(url) })
  // Windows and Linux start a closed app with the link as an argument.
  pendingInvitation = invitationTarget(invitationIn(process.argv) ?? '')
  app.whenReady().then(async () => {
    ipcMain.on('desktop:pairing-ready', event => {
      if (!trusted(event.sender) || event.senderFrame !== win?.webContents.mainFrame) return
      spryPairingReady = true
      if (pendingSpryPairing) {
        win.webContents.send('desktop:pair-spry', pendingSpryPairing)
        pendingSpryPairing = undefined
      }
    })
    // First, before any window: no spelling dictionaries from Google.
    for (const ses of [session.defaultSession, session.fromPartition(DESKTOP_PARTITION)]) keepSpellingLocal(ses)
    const trustedMainFrame = event => trusted(event.sender) && event.senderFrame === win?.webContents.mainFrame
    ipcMain.handle('desktop:nearby-bluetooth:arm', (event, id) =>
      trustedMainFrame(event) && marksLease(id) && !suspended && nearbyBluetooth.arm(id, event.senderFrame))
    ipcMain.handle('desktop:nearby-bluetooth:choose', (event, id, deviceId) =>
      trustedMainFrame(event) && marksLease(id) && nearbyBluetooth.choose(id, event.senderFrame, deviceId))
    if (waylandWindows) {
      // The pointer choice is checked again by arm, which refuses anything
      // but shown, larger or hidden.
      ipcMain.handle('desktop:wayland-window:arm', (event, lease, pointer) => {
        if (!trustedMainFrame(event) || !marksLease(lease) || suspended) return false
        const { sender, senderFrame: frame } = event
        const current = () => !sender.isDestroyed() && trusted(sender) && sender.mainFrame === frame && !frame.detached
        return waylandWindows.arm(lease, frame, current, message => {
          if (!current()) return false
          try { frame.send('desktop:wayland-window:data', lease, message); return true } catch { return false }
        }, pointer)
      })
      ipcMain.on('desktop:wayland-window:disarm-unused', (event, lease) => {
        if (trustedMainFrame(event) && marksLease(lease)) waylandWindows.disarmIfUnused(lease, event.senderFrame)
      })
      ipcMain.on('desktop:wayland-window:ack', (event, lease) => {
        if (trustedMainFrame(event) && marksLease(lease)) waylandWindows.acknowledge(lease, event.senderFrame)
      })
      ipcMain.on('desktop:wayland-window:stop', (event, lease) => {
        if (trustedMainFrame(event) && marksLease(lease)) waylandWindows.stop(lease, event.senderFrame)
      })
    }
    if (linuxAudio) {
      const fromShare = event => trustedMainFrame(event) && callActive && event.senderFrame === linuxShareFrame
      ipcMain.handle('desktop:linux-app-audio:open', (event, lease) =>
        fromShare(event) && marksLease(lease) ? linuxAudio.open(lease, () => fromShare(event)) : null)
      ipcMain.on('desktop:linux-app-audio:stop', (event, lease) => {
        if (trustedMainFrame(event) && marksLease(lease)) linuxAudio.stop(lease)
      })
      ipcMain.on('desktop:linux-app-audio:ack', (event, lease) => {
        if (fromShare(event) && marksLease(lease)) linuxAudio.ack(lease)
      })
    }
    ipcMain.handle('desktop:attachment-begin', (event, metadata) => trustedMainFrame(event) ? attachments.begin(event.sender, metadata) : null)
    ipcMain.handle('desktop:attachment-write', (event, id, chunk, finish) => trustedMainFrame(event) && attachments.write(event.sender, id, chunk, finish))
    ipcMain.on('desktop:attachment-close', (event, id) => { if (trustedMainFrame(event)) attachments.close(event.sender, id) })
    ipcMain.on('desktop:attachment-close-all', event => { if (trustedMainFrame(event)) attachments.closeOwner(event.sender) })
    // The profile's single-instance lock excludes other processes. The
    // main window must also be the sole room client in this session.
    ipcMain.handle('desktop:bothy-room-window-ready', event => {
      if (!trustedMainFrame(event)) return false
      const owner = event.sender
      return webContents.getAllWebContents().every(contents =>
        contents === owner || contents.session !== owner.session || !isAppUrl(contents.getURL()))
    })
    let windowPick
    ipcMain.handle('desktop:window-only', (event, excluded) => {
      if (!trustedMainFrame(event) || areaMode !== 'frame') return null
      if (excluded === null) {
        const selected = windowPick?.selected ?? null
        windowPick = undefined
        configureDisplayCapture()
        return selected
      }
      if (!Array.isArray(excluded) || excluded.length > 4 || excluded.some(id => typeof id !== 'string' || !/^window:\d+:\d+$/.test(id))) return null
      windowPick = { excluded: new Set(excluded) }
      configureDisplayCapture(false, windowPick)
      return true
    })
    ipcMain.handle('desktop:area-arm', event => { if (!trusted(event.sender) || !shareArea.window) return false; configureDisplayCapture(true); return true })
    ipcMain.handle('desktop:area-state', event => trusted(event.sender) ? shareArea.state() : null)
    ipcMain.handle('desktop:area-check', event => trusted(event.sender) ? shareArea.check() : null)
    // A refused share reads the same to the page whether macOS withheld
    // Screen Recording or the person cancelled the picker, so the page asks.
    // Every capture id a window of this app answers to, so the page can tell a
    // share of KithMoot itself, which would film its own preview, from a share
    // of somebody else's window. See mayShowItself in app/src/self-mirror-guard.ts.
    ipcMain.handle('desktop:own-capture-ids', event => trusted(event.sender)
      ? BrowserWindow.getAllWindows().filter(window => !window.isDestroyed()).map(window => window.getMediaSourceId())
      : [])
    ipcMain.handle('desktop:device-settings', async (event, kind) => {
      if (!trustedMainFrame(event) || !['microphone', 'camera', 'sound'].includes(kind)) return false
      if (process.platform === 'linux') {
        if (kind === 'camera') return false
        const desktop = process.env.XDG_CURRENT_DESKTOP?.toLowerCase().split(':') ?? []
        const command = desktop.includes('gnome') ? ['gnome-control-center', 'sound']
          : desktop.includes('kde') ? ['systemsettings', 'kcm_pulseaudio'] : undefined
        if (!command) return false
        return new Promise(resolve => {
          const settings = spawn(command[0], command.slice(1), { stdio: 'ignore', detached: true })
          settings.once('error', () => resolve(false))
          settings.once('spawn', () => { settings.unref(); resolve(true) })
        })
      }
      const urls = process.platform === 'darwin'
        ? { microphone: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
          camera: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Camera',
          sound: 'x-apple.systempreferences:com.apple.Sound-Settings.extension' }
        : process.platform === 'win32'
          ? { microphone: 'ms-settings:privacy-microphone', camera: 'ms-settings:privacy-webcam', sound: 'ms-settings:sound' } : {}
      const url = Object.hasOwn(urls, kind) ? urls[kind] : undefined
      if (typeof url !== 'string') return false
      try { await shell.openExternal(url); return true } catch { return false }
    })
    ipcMain.handle('desktop:screen-access', event => !trusted(event.sender) ? 'unknown' : process.platform === 'darwin' && !testProfile ? systemPreferences.getMediaAccessStatus('screen') : 'granted')
    ipcMain.handle('desktop:update-state', event => trusted(event.sender) && event.senderFrame === win.webContents.mainFrame ? updates.state() : { phase: 'disabled' })
    ipcMain.handle('desktop:update-install', async event => {
      if (!trusted(event.sender) || event.senderFrame !== win.webContents.mainFrame || callActive) return false
      if (!await hosting.stop({ block: true })) { await hostingStopFailure(); return false }
      if (!trusted(event.sender) || event.senderFrame !== win.webContents.mainFrame || callActive || suspended || hostingQuit.quitting) {
        if (!suspended && !hostingQuit.quitting) await hosting.resume({ restart: true })
        return false
      }
      const installed = await updates.install()
      if (!installed && !suspended && !hostingQuit.quitting) await hosting.resume({ restart: true })
      return installed
    })
    const updateSender = event => trusted(event.sender) && event.senderFrame === win?.webContents.mainFrame
    // The staged update's signed policy, read from the site at most every five
    // minutes for the page's questions; applying always reads it afresh.
    let cachedPolicy
    const stagedPolicy = async ({ fresh = false } = {}) => {
      const state = updates.state()
      if (state.phase !== 'ready') return { staged: undefined, policy: undefined }
      const staged = state.version
      if (!fresh && cachedPolicy?.staged === staged && Date.now() - cachedPolicy.at < 5 * 60_000) return { staged, policy: cachedPolicy.policy }
      const policy = await policyReader()
      if (!fresh || policy) cachedPolicy = { staged, at: Date.now(), policy }
      return { staged, policy }
    }
    const decisionNow = (staged, policy) => decideAutomaticApply({
      platform: process.platform, staged, policy, now: Date.now(), relay: hosting.state(), callActive, suspended,
      quitting: hostingQuit.quitting, window: { exists: Boolean(win && !win.isDestroyed()), visible: win?.isVisible() === true, focused: win?.isFocused() === true },
      attempted: automaticAttempts,
    })
    // What the signed manifest says about applying this staged update, for the page's countdown.
    ipcMain.handle('desktop:update-policy', async event => {
      if (!updateSender(event)) return undefined
      const { staged, policy } = await stagedPolicy()
      if (!policy || policy.version !== staged) return undefined
      return { applyWhenIdle: policy.applyWhenIdle }
    })
    // Would the main process apply this now? 'later' for things that pass (the
    // window behind another, a relay in use), 'never' for this release otherwise.
    ipcMain.handle('desktop:update-preflight', async event => {
      if (!updateSender(event)) return 'never'
      const { staged, policy } = await stagedPolicy()
      const decision = decisionNow(staged, policy)
      if (decision.ok) return 'ok'
      return ['visible-not-focused', 'relay-busy', 'call', 'closing', 'no-window'].includes(decision.reason) ? 'later' : 'never'
    })
    // Apply without being asked. The signed manifest is fetched again right
    // now, and the relay, call and window are read at the moment of deciding.
    ipcMain.handle('desktop:update-install-automatic', async event => {
      if (!updateSender(event)) return false
      const { staged, policy } = await stagedPolicy({ fresh: true })
      if (!updateSender(event)) return false
      const decision = decisionNow(staged, policy)
      if (!decision.ok) return false
      // One automatic attempt per version per launch, whatever happens next.
      automaticAttempts.add(staged)
      const resume = async () => { if (!suspended && !hostingQuit.quitting) await hosting.resume({ restart: true }) }
      // The relay was stopped when this was decided. If it has started since, the update waits: it never stops a relay.
      if (!relayIdle(hosting.state())) return false
      // Nothing is running, so this only keeps a relay from starting during the restart.
      if (!await hosting.stop({ block: true })) { await resume(); return false }
      // The archive updater keeps looking: a newer release may have been staged while this waited.
      const still = updates.state()
      if (!updateSender(event) || callActive || suspended || hostingQuit.quitting || still.phase !== 'ready' || still.version !== staged) { await resume(); return false }
      try { writeRestoreMarker(updateRestoreFile, { version: staged, ...decision.restore }) } catch { /* the restart still works; the relay stays as the person last set it */ }
      const installed = await updates.install()
      if (!installed) { clearRestoreMarker(updateRestoreFile); await resume() }
      return installed
    })
    ipcMain.handle('desktop:redaction-begin', event => {
      if (!trusted(event.sender) || !redaction) return null
      redaction.begin()
      configureDisplayCapture()
      return redaction.state()
    })
    ipcMain.handle('desktop:redaction-state', event => trusted(event.sender) && redaction ? redaction.state() : null)
    ipcMain.on('desktop:redaction-action', (event, id, action, value) => {
      if (!trusted(event.sender) || !redaction || typeof action !== 'string' || (id !== null && typeof id !== 'string')) return
      redaction.action(id, action, value)
    })
    ipcMain.on('desktop:marks-action', (event, action, value) => { if (trusted(event.sender)) marksOverlay?.action(action, value) })
    const marksSender = event => trusted(event.sender) && event.senderFrame === win?.webContents.mainFrame
    ipcMain.handle('desktop:compositor-marks-begin', async (event, lease, kind) => {
      if (!marksSender(event) || !callActive || !compositorMarks || !marksLease(lease) || !['window', 'screen'].includes(kind)) return false
      compositorLease = lease
      try {
        const started = await compositorMarks.start(kind, command => {
          if (compositorLease === lease && callActive && trusted(event.sender)) event.sender.send('desktop:compositor-mark', lease, command)
        })
        if (!started || compositorLease !== lease || !callActive) return false
        void compositorMarks.waitForCompanion().then(async available => {
          if (compositorLease !== lease || !callActive) return
          if (available) {
            const notice = 'Focus your shared window and press Super+Shift+D, or use Super+Shift+S for the shared display. Escape returns to normal use; Super+Shift+C clears drawings.'
            if (Notification.isSupported()) new Notification({ title: 'Drawings on your share', body: notice }).show()
            return
          }
          const { response } = await dialog.showMessageBox(win, {
            type: 'info', message: 'Set up drawings on Wayland',
            detail: 'Direct drawings need the opt-in GNOME Shell or KDE Plasma companion. Your share is running. Open the setup instructions to install and enable it, then focus the shared window and press Super+Shift+D.',
            buttons: ['Open setup instructions', 'Keep sharing'], defaultId: 0, cancelId: 1,
          })
          if (response === 0) await shell.openPath(join(app.isPackaged ? join(process.resourcesPath, 'drawing') : join(here, 'compositors'), 'README.md'))
        }).catch(error => console.warn('Drawing companion setup failed:', error.message))
        return true
      } catch (error) { console.warn('Drawing companion could not start:', error.message); return false }
    })
    ipcMain.on('desktop:compositor-marks-paint', (event, lease, strokes) => {
      if (marksSender(event) && callActive && compositorLease === lease) compositorMarks?.render(strokes)
    })
    ipcMain.on('desktop:compositor-marks-end', (event, lease) => {
      if (!marksSender(event) || compositorLease !== lease) return
      compositorLease = undefined
      void compositorMarks?.stop().catch(error => console.warn('Drawing companion cleanup failed:', error.message))
    })
    ipcMain.on('desktop:area-action', (event, action, value) => { if (trusted(event.sender)) { shareArea.action(action, value); if (action === 'close') configureDisplayCapture() } })
    ipcMain.on('desktop:unread', (event, count) => {
      if (!trusted(event.sender) || event.senderFrame !== win.webContents.mainFrame || !Number.isSafeInteger(count) || count < 0 || count > 1_000_000) return
      unreadCount = count
      applyUnreadBadge()
      if (count === 0) notices.clear()
    })
    ipcMain.on('desktop:notify', (event, content) => {
      if (!trusted(event.sender) || event.senderFrame !== win.webContents.mainFrame) return
      notices.show(content)
    })
    // A room that self-destructed takes its banners with it.
    ipcMain.on('desktop:notify-clear-room', (event, roomId) => {
      if (!trusted(event.sender) || event.senderFrame !== win.webContents.mainFrame) return
      notices.clearRoom(roomId)
    })
    // A ring answered on another of this person's devices takes its banner.
    ipcMain.on('desktop:notify-clear', (event, tag) => {
      if (!trusted(event.sender) || event.senderFrame !== win.webContents.mainFrame) return
      notices.clearTag(tag)
    })
    ipcMain.on('desktop:call-state', (event, active) => {
      if (!trusted(event.sender) || event.senderFrame !== win.webContents.mainFrame || typeof active !== 'boolean') return
      const changed = active !== callActive
      if (active && !callActive) callGeneration++
      callActive = active
      if (active && powerBlock === undefined) powerBlock = powerSaveBlocker.start('prevent-app-suspension')
      if (!active && changed) waylandWindows?.stopAll()
      if (!active) releaseCall()
      if (changed) applyAppMenu()
    })
    // What the room on screen allows, as the page last said (see app-menu.mjs).
    // The Room menu's items are disabled with no room open and follow the same
    // rules as the ⋯ menu in the page.
    ipcMain.on('desktop:room-menu-state', (event, state) => {
      if (!trusted(event.sender) || event.senderFrame !== win.webContents.mainFrame) return
      const next = sanitiseRoomMenuState(state)
      const key = JSON.stringify(next)
      if (key === roomMenuKey) return
      roomMenuKey = key
      roomMenuState = next
      applyAppMenu()
    })
    // The account on screen and its relays, for the call relay's identity; the
    // relay's state and own pairing back to the page; and the page's own
    // Turn on, Stop, Start it when KithMoot opens and Remove keys (relay-ipc.mjs).
    registerRelayIpc({
      ipcMain, hosting, view: relayView,
      allowed: event => trusted(event.sender) && event.senderFrame === win?.webContents.mainFrame,
    })
    powerMonitor.on('suspend', () => {
      suspended = true
      nearbyBluetooth?.stop()
      waylandWindows?.stopAll()
      applyAppMenu()
      void hosting.stop({ block: true })
    })
    // Waking brings back a relay the person had on, once there is a network.
    powerMonitor.on('resume', () => { suspended = false; applyAppMenu(); if (!hostingQuit.quitting) void hosting.resume({ restart: true }) })
    applyAppMenu()
    // The share pop-out is a window of ours the app writes into, so it never
    // navigates anywhere. Attachment viewers keep their own stricter rules.
    // Every other window inherits the main one: a link leaves for the person's
    // browser, nothing else opens a window, and nothing navigates remotely.
    app.on('web-contents-created', (_event, contents) => {
      if (contents === win?.webContents || attachments.manages(contents)) return
      contents.setWindowOpenHandler(({ url }) => { void external(url); return { action: 'deny' } })
      attachContextMenu(contents)
      contents.on('will-navigate', (event, url) => {
        if (contents === win?.webContents && isAppUrl(url)) return
        event.preventDefault()
        if (!isAppUrl(url)) void external(url)
      })
      contents.on('will-redirect', (event, url) => {
        if (contents !== win?.webContents || !isAppUrl(url)) event.preventDefault()
      })
      contents.on('will-attach-webview', event => event.preventDefault())
    })
    // Browsers hand kithmoot://join links to the installed app. Never from
    // a development run or an automation profile, which would take the
    // scheme away from the real installation.
    if (app.isPackaged && !testProfile) app.setAsDefaultProtocolClient('kithmoot')
    // After an automatic update: back into the tray if it was there, and the
    // relay on again if it was on. Neither happens after any other launch.
    const startHidden = restoredAfterUpdate?.visible === false
    await createWindow({ startHidden })
    if (startHidden) {
      keepListening({ startedHidden: true })
      if (!backgroundTray) revealMainWindow()
    }
    if (restoredAfterUpdate?.hosting) hosting.restore?.()
    updates.start()
    // On a Mac the app outlives its window, and closing the window stopped the
    // relay: a relay the person had on starts again when the window is back.
    app.on('activate', () => {
      if (revealMainWindow()) return
      void createWindow().then(() => { if (!suspended && !hostingQuit.quitting) hosting.reopen() }).catch(desktopStartupFailed)
    })
  }).catch(desktopStartupFailed)
  app.on('before-quit', event => {
    if (hosting.state().available && !hostingQuit.confirmed) {
      event.preventDefault()
      void hostingQuit.request()
      return
    }
    attachments.closeAll()
    waylandWindows?.stopAll()
    updates.stop?.()
  })
  app.on('window-all-closed', () => { if (hostingQuit.quitting || process.platform !== 'darwin') app.quit() })
}
