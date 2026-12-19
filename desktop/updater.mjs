import { execFileSync } from 'node:child_process'
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { compareVersions } from './update-manifest.mjs'
import { createTicker } from './update-schedule.mjs'

export const UPDATE_FEED = 'https://kithmoot.forgesworn.dev/downloads/updates/darwin/arm64/RELEASES.json'

const genericError = 'Could not check for updates. KithMoot will try again.'
const unverifiedError = 'An update was offered that KithMoot could not verify, so it was not installed.'

// ShipIt cancels the swap if a second copy is still running. The Electron
// profile lock alone cannot see a copy running with a different profile.
export function macCopiesRunning(run = execFileSync) {
  try {
    const result = run('/usr/bin/lsappinfo', ['find', 'bundleid=dev.forgesworn.kithmoot.desktop'],
      { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] })
    return (result.match(/\bASN:0x/g) ?? []).length > 1
  } catch { return false } // Leave the final check to ShipIt.
}

export function createDesktopUpdater({
  autoUpdater,
  platform,
  arch,
  packaged,
  currentVersion,
  attemptFile,
  userAgent,
  stage,
  anotherCopyRunning = () => false,
  notify = () => {},
  log = () => {},
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  random = Math.random,
  initialDelayMs = 30_000,
  intervalMs = 10 * 60_000,
  maxIntervalMs = 60 * 60_000,
}) {
  const enabled = packaged && platform === 'darwin' && arch === 'arm64'
  let current = { phase: enabled ? 'idle' : 'disabled' }
  let started = false
  let failures = 0
  let installRequested = false
  let interrupted
  // Only the target version is kept. This marker changes the explanation,
  // never the update source, verification, permission or install decision.
  const forget = () => {
    if (attemptFile) try { unlinkSync(attemptFile) } catch { /* best effort */ }
  }

  const state = () => ({ ...current })
  const transition = (phase, details = {}) => {
    current = { phase, ...details }
    notify(state())
  }
  // Every ten minutes, jittered, backed off while checks or downloads fail.
  // With `stage` (the signed path, below) it keeps asking while an update is
  // ready, so a newer release replaces a staged one. Without it, the old
  // feed, it stops once an update is ready: Squirrel keeps one downloaded
  // update and what a second check does to it is not known here.
  let busy = false
  let feed
  const closeFeed = () => { try { feed?.close() } catch { /* already closed */ } feed = undefined }
  const ticker = createTicker({
    run: () => check(),
    initialDelayMs, intervalMs, maxIntervalMs, random, setTimeoutFn, clearTimeoutFn,
    failures: () => failures,
  })
  const fail = error => {
    if (current.phase === 'ready' || current.phase === 'error') return
    failures++
    log(error instanceof Error ? error : new Error('Unknown updater error'))
    // Squirrel refuses an update whose code signature does not satisfy this
    // app's requirement: the one failure worth telling the person about.
    if (/code signature|did not pass validation|code requirement/i.test(error?.message ?? '')) {
      transition('error', { message: unverifiedError, unverified: true })
    } else transition('error', { message: genericError })
  }
  // The signed path: this process reads the signed manifest, downloads and
  // verifies the zip, and serves Squirrel a feed and that file from loopback
  // (mac-feed.mjs). Squirrel's own requests never leave this machine, so the
  // app's version never reaches the network except through the reduced
  // User-Agent of this process's own fetches.
  const checkStaged = async () => {
    if (!enabled || !started || busy || installRequested || ['checking', 'downloading'].includes(current.phase)) return false
    busy = true
    // While ready, the visible state never moves until a newer one is itself
    // downloaded: a failed or empty check must not hide "ready".
    const holding = current.phase === 'ready'
    try {
      if (!holding) transition('checking')
      closeFeed()
      let next
      try { next = await stage({ readyVersion: holding ? current.version : undefined }) }
      catch (error) {
        failures++
        if (holding) { log(error instanceof Error ? error : new Error('Unknown updater error')); return false }
        if (error?.unverified) { log(error); transition('error', { message: unverifiedError, unverified: true }); return false }
        fail(error)
        return false
      }
      if (!next) { failures = 0; if (!holding) transition('idle'); return false }
      failures = 0
      feed = next
      expected = next.version
      if (!holding) transition('downloading', { version: next.version })
      try {
        autoUpdater.setFeedURL({ url: next.feedUrl, serverType: 'json' })
        await autoUpdater.checkForUpdates()
      } catch (error) { closeFeed(); next.discard?.(); fail(error); if (holding) failures++; return false }
      return true
    } finally { busy = false }
  }
  let expected
  const check = () => {
    if (stage) return checkStaged()
    if (!enabled || !started || ['checking', 'downloading', 'ready'].includes(current.phase)) return false
    transition('checking')
    let result
    try { result = autoUpdater.checkForUpdates() }
    catch (error) { fail(error); return false }
    Promise.resolve(result).catch(fail)
    return true
  }
  const install = () => {
    if (current.phase !== 'ready' || installRequested) return false
    if (anotherCopyRunning()) {
      transition('ready', { version: current.version, otherCopy: true })
      return false
    }
    installRequested = true
    if (attemptFile) {
      try { writeFileSync(attemptFile, current.version, { mode: 0o600 }) }
      catch { /* A read-only profile must not prevent an update. */ }
    }
    try { autoUpdater.quitAndInstall() }
    catch (error) {
      installRequested = false
      forget()
      log(error instanceof Error ? error : new Error('Unknown updater install error'))
      transition('error', { message: 'The update could not restart KithMoot. Try again.' })
      return false
    }
    return true
  }
  const start = () => {
    if (!enabled || started) return false
    if (attemptFile) {
      try {
        const target = readFileSync(attemptFile, 'utf8')
        if (compareVersions(target, currentVersion) > 0) interrupted = target
        else forget()
      } catch { /* No usable record of a previous attempt. */ }
    }
    started = true
    // With `stage`, Squirrel is only ever pointed at the loopback feed of a
    // staged update, from checkStaged. Otherwise the feed request carries the
    // reduced User-Agent; Squirrel's zip request cannot (docs/updates.md).
    if (!stage) {
      try { autoUpdater.setFeedURL({ url: UPDATE_FEED, serverType: 'json', ...(userAgent && { headers: { 'User-Agent': userAgent } }) }) }
      catch (error) { started = false; fail(error); return false }
    }
    autoUpdater.on('checking-for-update', () => { if (current.phase !== 'ready') transition('checking') })
    autoUpdater.on('update-available', () => { if (current.phase !== 'ready') transition('downloading') })
    autoUpdater.on('update-not-available', () => { failures = 0; if (current.phase !== 'ready') transition('idle') })
    autoUpdater.on('error', error => { closeFeed(); fail(error) })
    autoUpdater.on('update-downloaded', (_event, _notes, releaseName) => {
      const version = typeof releaseName === 'string' ? releaseName.trim() : ''
      if (stage) {
        // Squirrel has its own copy now. A newer release may replace a ready one.
        closeFeed()
        try {
          if (compareVersions(version, currentVersion) <= 0 || (expected && version !== expected)) { if (current.phase !== 'ready') transition('idle'); return }
          if (current.phase === 'ready' && compareVersions(version, current.version) <= 0) return
        } catch { fail(new Error('Invalid desktop release version')); return }
        failures = 0
        transition('ready', { version, ...(version === interrupted && { interrupted: true }) })
        return
      }
      if (current.phase === 'ready') return
      // Our signed app's feed uses the exact x.y.z release name. An old
      // event must not stop the polling timer or offer a sideways restart.
      try {
        if (compareVersions(version, currentVersion) <= 0) { transition('idle'); return }
      } catch { fail(new Error('Invalid desktop release version')); return }
      failures = 0
      ticker.stop()
      transition('ready', { version, ...(version === interrupted && { interrupted: true }) })
    })
    transition('idle')
    ticker.start()
    return true
  }

  const stop = () => { ticker.stop(); closeFeed() }
  return Object.freeze({ start, check, install, state, stop })
}
