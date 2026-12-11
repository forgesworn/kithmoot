import { _electron as electron, expect } from '@playwright/test'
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
    executablePath: process.env.DESKTOP_EXECUTABLE,
    args: ['--user-data-dir=' + profile],
    env: { ...process.env, KITHMOOT_DESKTOP_TEST_PROFILE: profile },
    timeout: 30000,
  })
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
  page.setDefaultTimeout(15000)
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'canShare', {value: () => true})
    Object.defineProperty(navigator, 'share', {value: async ({text}) => {
      document.body.dataset.sharedPoll = text
    }})
  })
  await page.goto(room)
  await page.reload()
  await page.locator('#displayName').fill(displayName)
  await page.locator('#join').click()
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
  await dialog.getByRole('button', {name: 'Post poll'}).click()
  const poll = page => page.getByRole('region', {name: 'Poll: Shall we meet on Friday?'})
  await rowan.bringToFront()
  await poll(rowan).getByRole('button', {name: 'No 0 votes'}).click()
  await expect(poll(ada).getByRole('button', {name: 'No 1 vote'})).toBeVisible()
  await poll(rowan).getByRole('button', {name: 'Yes 0 votes'}).click()
  await expect(poll(ada).getByRole('button', {name: 'Yes 1 vote'})).toBeVisible()
  await expect(poll(ada).getByRole('button', {name: 'No 0 votes'})).toBeVisible()
  await ada.bringToFront()
  await poll(ada).getByRole('button', {name: 'Share results'}).click()
  await expect(ada.locator('body')).toHaveAttribute('data-shared-poll',
    'Shall we meet on Friday?\nYes: 1\nNo: 0\nResults from the votes loaded in chat.')
  console.log('PASS: two Desktop 0.1.254 clients exchanged the poll, changed a vote and shared the tally.')
} finally {
  fixture.kill('SIGTERM')
  for (const {app, profile} of nativeApps) {
    await stopIsolatedApp(app, profile)
    await rm(profile, {recursive: true, force: true})
  }
}
