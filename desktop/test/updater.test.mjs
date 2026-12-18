import { EventEmitter } from 'node:events'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDesktopUpdater, macCopiesRunning, UPDATE_FEED } from '../updater.mjs'

function fixture(overrides = {}) {
  const native = new EventEmitter()
  const calls = { feed: [], checks: 0, installs: 0, logged: [], notified: [] }
  native.setFeedURL = value => calls.feed.push(value)
  native.checkForUpdates = () => { calls.checks++; return Promise.resolve() }
  native.quitAndInstall = () => { calls.installs++ }
  const timeouts = new Map(); const delays = []; let timer = 0; let draw = 0.5
  const updater = createDesktopUpdater({
    currentVersion: '0.1.10', autoUpdater: native, platform: 'darwin', arch: 'arm64', packaged: true,
    notify: value => calls.notified.push(value), log: error => calls.logged.push(error),
    setTimeoutFn: (callback, ms) => { const id = ++timer; timeouts.set(id, callback); delays.push(ms); return id },
    clearTimeoutFn: id => timeouts.delete(id),
    random: () => draw,
    ...overrides,
  })
  const fireInitial = () => {
    const [id, callback] = timeouts.entries().next().value
    timeouts.delete(id); callback()
  }
  const intervals = { get size() { return timeouts.size } }
  return { updater, native, calls, timeouts, intervals, fireInitial, delays, setDraw: value => { draw = value } }
}

test('only a packaged Apple Silicon Mac configures the signed update feed', () => {
  for (const override of [{ packaged: false }, { platform: 'linux' }, { arch: 'x64' }]) {
    const { updater, calls, timeouts } = fixture(override)
    assert.equal(updater.start(), false); assert.equal(updater.state().phase, 'disabled')
    assert.deepEqual(calls.feed, []); assert.equal(timeouts.size, 0)
  }
  const { updater, calls, timeouts } = fixture()
  assert.equal(updater.start(), true); assert.equal(updater.start(), false)
  assert.deepEqual(calls.feed, [{ url: UPDATE_FEED, serverType: 'json' }])
  const withAgent = fixture({ userAgent: 'Mozilla/5.0 (Macintosh) Chrome/152.0.0.0 Safari/537.36' })
  withAgent.updater.start()
  assert.deepEqual(withAgent.calls.feed, [{ url: UPDATE_FEED, serverType: 'json', headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh) Chrome/152.0.0.0 Safari/537.36' } }])
  assert.equal(timeouts.size, 1)
})

test('checks once after the delay then schedules one non-overlapping interval', () => {
  const { updater, calls, intervals, fireInitial } = fixture()
  updater.start(); fireInitial()
  assert.equal(calls.checks, 1); assert.equal(intervals.size, 1)
  assert.equal(updater.check(), false)
  updater.state().phase = 'idle'
  assert.equal(updater.state().phase, 'checking', 'state snapshots cannot mutate coordinator state')
})

test('native events expose fresh, bounded states and ready stops checks', () => {
  const { updater, native, calls, timeouts, intervals, fireInitial } = fixture()
  updater.start(); fireInitial()
  native.emit('update-available')
  assert.equal(updater.state().phase, 'downloading')
  native.emit('update-downloaded', {}, 'notes', '0.1.11')
  assert.deepEqual(updater.state(), { phase: 'ready', version: '0.1.11' })
  assert.equal(timeouts.size, 0); assert.equal(intervals.size, 0)
  assert.equal(updater.check(), false)
  native.emit('update-not-available')
  assert.equal(updater.state().phase, 'ready')
  calls.notified.at(-1).phase = 'tampered'
  assert.equal(updater.state().phase, 'ready')
})

test('feed setup failure leaves the app running with a retryable error state', () => {
  const { updater, native, calls, timeouts } = fixture()
  native.setFeedURL = () => { throw new Error('configuration failed') }
  assert.equal(updater.start(), false)
  assert.equal(updater.state().phase, 'error')
  assert.equal(calls.logged.length, 1); assert.equal(timeouts.size, 0)
  native.setFeedURL = value => calls.feed.push(value)
  assert.equal(updater.start(), true); assert.equal(timeouts.size, 1)
})

test('a rejected check becomes retryable without exposing its error', async () => {
  const { updater, native, calls } = fixture()
  native.checkForUpdates = () => { calls.checks++; return Promise.reject(new Error('private path')) }
  updater.start(); assert.equal(updater.check(), true)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(updater.state(), { phase: 'error', message: 'Could not check for updates. KithMoot will try again.' })
  assert.equal(calls.logged.length, 1)
  native.checkForUpdates = () => { calls.checks++; return Promise.resolve() }
  assert.equal(updater.check(), true); native.emit('update-not-available')
  assert.deepEqual(updater.state(), { phase: 'idle' })
})

test('a downloaded update installs once and only after it is ready', () => {
  const { updater, native, calls } = fixture()
  updater.start(); assert.equal(updater.install(), false)
  native.emit('update-downloaded', {}, '', '0.1.11')
  assert.equal(updater.install(), true); assert.equal(updater.install(), false)
  assert.equal(calls.installs, 1)
})

test('an update refused for its code signature is flagged as unverified, other failures are not', () => {
  const refused = fixture()
  refused.updater.start(); refused.fireInitial()
  refused.native.emit('error', new Error('Code signature at URL file:///tmp/KithMoot.app/ did not pass validation: code failed to satisfy specified code requirement(s)'))
  assert.equal(refused.updater.state().phase, 'error')
  assert.equal(refused.updater.state().unverified, true)
  const offline = fixture()
  offline.updater.start(); offline.fireInitial()
  offline.native.emit('error', new Error('net::ERR_INTERNET_DISCONNECTED'))
  assert.equal(offline.updater.state().phase, 'error')
  assert.equal(offline.updater.state().unverified, undefined)
})

test('reopening on the installed version ignores stale downloads and still finds the next version', () => {
  const { updater, native, calls, intervals, fireInitial } = fixture({ currentVersion: '0.1.100' })
  updater.start(); fireInitial()
  for (const version of ['0.1.100', '0.1.99']) {
    native.emit('update-available')
    native.emit('update-downloaded', {}, '', version)
    assert.equal(updater.state().phase, 'idle')
    assert.equal(updater.install(), false)
    assert.equal(intervals.size, 1)
  }
  assert.equal(calls.notified.some(s => s.phase === 'ready'), false)
  native.emit('update-downloaded', {}, '', '0.1.101')
  assert.deepEqual(updater.state(), { phase: 'ready', version: '0.1.101' })
})

test('only another running copy holds up restart, and a retry works when it quits', () => {
  let other = true
  const { updater, native, calls } = fixture({ anotherCopyRunning: () => other })
  updater.start()
  native.emit('update-downloaded', {}, '', '0.1.11')
  assert.equal(updater.install(), false)
  assert.equal(updater.state().otherCopy, true)
  assert.equal(calls.installs, 0)
  other = false
  assert.equal(updater.install(), true)
  assert.equal(calls.installs, 1)
})

test('only a matching interrupted installation is announced as a retry on relaunch', t => {
  const dir = mkdtempSync(join(tmpdir(), 'kithmoot-update-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const attemptFile = join(dir, 'requested')
  function open(currentVersion, target) {
    const next = fixture({ currentVersion, attemptFile })
    next.updater.start()
    next.native.emit('update-downloaded', {}, '', target)
    return next.updater
  }
  const first = open('0.1.10', '0.1.11')
  assert.equal(existsSync(attemptFile), false)
  assert.equal(first.install(), true)
  assert.equal(readFileSync(attemptFile, 'utf8'), '0.1.11')
  const retry = open('0.1.10', '0.1.11')
  assert.deepEqual(retry.state(), { phase: 'ready', version: '0.1.11', interrupted: true })
  assert.deepEqual(open('0.1.10', '0.1.12').state(), { phase: 'ready', version: '0.1.12' })
  assert.equal(retry.install(), true)
  assert.deepEqual(open('0.1.11', '0.1.11').state(), { phase: 'idle' })
  assert.equal(existsSync(attemptFile), false)
})

test('an unidentified download never requests a restart', () => {
  const { updater, native } = fixture()
  updater.start()
  native.emit('update-downloaded', {}, '', '')
  assert.equal(updater.state().phase, 'error')
  assert.equal(updater.install(), false)
})

test('Launch Services checks only the KithMoot bundle and tolerates an unavailable lookup', () => {
  const app = 'ASN:0x0-0x123-"KithMoot":'
  assert.equal(macCopiesRunning(() => app), false)
  assert.equal(macCopiesRunning((path, args) => {
    assert.equal(path, '/usr/bin/lsappinfo')
    assert.deepEqual(args, ['find', 'bundleid=dev.forgesworn.kithmoot.desktop'])
    return app + ' ASN:0x0-0x456-"KithMoot":'
  }), true)
  assert.equal(macCopiesRunning(() => { throw new Error('unavailable') }), false)
})

test('the Mac checks every ten minutes with jitter, backs off while downloads fail and stops once an update is ready', () => {
  const { updater, native, timeouts, delays, setDraw, fireInitial } = fixture()
  updater.start()
  assert.deepEqual(delays, [30_000])
  setDraw(0)
  fireInitial()
  assert.equal(delays.at(-1), 480_000, 'ten minutes, 20% early at the extreme')
  const fireNext = () => { const [id, callback] = timeouts.entries().next().value; timeouts.delete(id); callback() }
  setDraw(0.5)
  native.emit('error', new Error('net::ERR_FAILED'))
  fireNext()
  assert.equal(delays.at(-1), 1_200_000)
  native.emit('error', new Error('net::ERR_FAILED'))
  native.emit('update-not-available')
  fireNext()
  assert.equal(delays.at(-1), 600_000, 'a successful check resets it')
  native.emit('update-downloaded', {}, '', '0.1.11')
  assert.equal(timeouts.size, 0, 'a ready update stops the checks')
})
