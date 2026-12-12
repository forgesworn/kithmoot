import { _electron as electron, expect } from '@playwright/test'
import assert from 'node:assert/strict'
import { encodeRoomLink, generateRoomSecret } from '@forgesworn/fold-kit'
import WebSocket from 'ws'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stopIsolatedApp } from './isolated-app.mjs'

const origin = 'https://kithmoot.forgesworn.dev'
const relay = origin.replace('https:', 'wss:') + '/__packaged-poll'
const relayPort = '17784'
const version = '0.1.264'
const arch = process.env.EXPECTED_DESKTOP_ARCH ?? process.arch
const executablePath = process.env.DESKTOP_EXECUTABLE
assert(executablePath, 'Set DESKTOP_EXECUTABLE to the binary from the verified archive.')
const testArgs = process.env.KITHMOOT_POLL_TEST_NO_SANDBOX === '1' ? ['--no-sandbox'] : []
const room = encodeRoomLink(origin + '/j/', {
  secret: generateRoomSecret(), name: 'Packaged poll test', relays: [relay], iceUrls: [],
})
const nativeApps = []
const fixture = spawn(process.execPath, ['test/ws-relay.mjs'], {
  env: { ...process.env, RELAY_HOST: '127.0.0.1', RELAY_PORT: relayPort },
  stdio: ['ignore', 'pipe', 'inherit'],
})

async function joinRoom(displayName) {
  const profile = await mkdtemp(join(tmpdir(), 'kithmoot-packaged-poll-'))
  const native = { profile, app: undefined }
  nativeApps.push(native)
  native.app = await electron.launch({
    executablePath,
    args: ['--user-data-dir=' + profile, ...testArgs],
    env: { ...process.env, KITHMOOT_DESKTOP_TEST_PROFILE: profile },
    timeout: 30000,
  })
  assert.deepEqual(await native.app.evaluate(({ app }) => ({
    version: app.getVersion(), platform: process.platform, arch: process.arch,
  })), { version, platform: process.platform, arch })
  const context = native.app.context()
  await context.routeWebSocket('**/*', socket => {
    if (socket.url() !== relay) return socket.close()
    const local = new WebSocket('ws://127.0.0.1:' + relayPort)
    const pending = []
    socket.onMessage(message => local.readyState === WebSocket.OPEN
      ? local.send(message) : pending.push(message))
    local.on('open', () => { for (const message of pending) local.send(message) })
    local.on('message', data => socket.send(data.toString()))
    local.on('error', () => socket.close())
    socket.onClose(() => local.close())
  })
  await context.route('**/turn', route => route.fulfill({status: 503, body: ''}))
  const page = await native.app.firstWindow()
  page.setDefaultTimeout(30000)
  page.on('pageerror', error => console.error('Packaged renderer error:', error.message))
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'canShare', {value: () => false})
  })
  await page.goto(room)
  await page.reload()
  assert.equal(await page.evaluate(() => typeof navigator.bluetooth?.requestDevice), 'function')
  await page.bringToFront()
  await page.locator('#displayName').fill(displayName)
  const joinButton = page.locator('#join')
  try {
    await joinButton.click()
  } catch (error) {
    console.error('Room door at click failure:', await joinButton.evaluate(button => ({
      disabled: button.disabled,
      hidden: button.hidden,
      insideInert: Boolean(button.closest('[inert]')),
      visibility: getComputedStyle(button).visibility,
      display: getComputedStyle(button).display,
      windowWidth: innerWidth,
      windowHeight: innerHeight,
      documentVisibility: document.visibilityState,
      text: button.textContent,
    })).catch(() => null))
    throw error
  }
  return page
}

try {
  await Promise.race([
    once(fixture.stdout, 'data'),
    once(fixture, 'exit').then(() => { throw new Error('The test relay exited before listening') }),
    new Promise((_, reject) => setTimeout(() => reject(new Error('Relay startup timed out')), 10000).unref()),
  ])
  const ada = await joinRoom('Ada')
  const rowan = await joinRoom('Rowan')
  await ada.bringToFront()
  await ada.getByRole('button', {name: 'Create a poll'}).click()
  const dialog = ada.getByRole('dialog', {name: 'Create a poll'})
  await dialog.getByRole('textbox', {name: 'Question'}).fill('Shall we meet on Friday?')
  await dialog.getByRole('button', {name: 'Use Yes and No'}).click()
  await expect(dialog.getByRole('textbox', {name: 'Option 1'})).toHaveValue('Yes')
  await dialog.getByRole('textbox', {name: 'Option 2'}).fill('Saturday instead')
  await dialog.getByRole('button', {name: 'Add option'}).click()
  await dialog.getByRole('textbox', {name: 'Option 3'}).fill('Monday')
  await dialog.getByRole('button', {name: 'Post poll'}).click()
  const poll = page => page.getByRole('region', {name: 'Poll: Shall we meet on Friday?'})
  await rowan.bringToFront()
  await poll(rowan).getByRole('button', {name: 'Saturday instead 0 votes'}).click()
  await expect(poll(ada).getByRole('button', {name: 'Saturday instead 1 vote'})).toBeVisible()
  await poll(rowan).getByRole('button', {name: 'Yes 0 votes'}).click()
  const voted = poll(rowan).getByRole('button', {name: 'Yes 1 vote'})
  await expect(voted).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(() => voted.locator('.chatPollMeter').evaluate(meter =>
    getComputedStyle(meter).getPropertyValue('--vote-share').trim())).toBe('100%')
  await expect(poll(ada).getByRole('button', {name: 'Saturday instead 0 votes'})).toBeVisible()
  await expect(poll(ada).getByText('1 vote total')).toBeVisible()
  await ada.bringToFront()
  await poll(ada).getByRole('button', {name: 'Share results'}).click()
  await expect(poll(ada).getByRole('status')).toHaveText('Results copied.')
  const clipboardApp = nativeApps[0].app
  await expect.poll(async () => (await clipboardApp.evaluate(({ clipboard }) => clipboard.readText()))
    .replaceAll('\r\n', '\n')).toBe(
    'Shall we meet on Friday?\nYes: 1\nSaturday instead: 0\nMonday: 0\nResults from the votes loaded in chat.')
  console.log(`PASS: two Desktop ${version} clients on ${process.platform}/${arch} exchanged the poll, changed a vote and copied the exact tally.`)
} finally {
  fixture.kill('SIGTERM')
  for (const {app, profile} of nativeApps) {
    await stopIsolatedApp(app, profile)
    await rm(profile, {recursive: true, force: true})
  }
}
