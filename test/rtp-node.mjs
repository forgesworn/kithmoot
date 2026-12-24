// Three browsers in a call that a paired node forwards by itself. Every
// instruction, description and page choice is a signed request to the node's
// TLS front, handled by the forwarder process that the node started, with
// logins the node issued. Generated media only. Nothing here can see or
// steer the forwarder, so each result is what a listener received.
//
//   E2E_NODE_SPRY_BINARY=... E2E_NODE_SHELTER_BINARY=... node test/rtp-node.mjs
//
// RTP_SECONDS: how long to hold the call before the removal. Logins last
// 300 s, so 380 or more crosses a renewal at both ends.
import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from '@playwright/test'
import { generateSecretKey } from 'nostr-tools/pure'
import { localIdentity } from '../dist/src/identity.js'
import { nodeCallKeeper } from '../dist/src/node-calls.js'
import { deriveRoom } from '../dist/src/room.js'
import { trialServer } from './rtp-stage.server.mjs'
import { pairedRoom } from './rtp-stage.paired.mjs'

const seconds = Number(process.env.RTP_SECONDS ?? 20), size = 3
assert(Number.isInteger(seconds) && seconds >= 5 && seconds <= 840)
const children = [], pages = [], authoritySk = generateSecretKey(), started = performance.now()
const log = (stage, value = {}) => console.log(JSON.stringify({ s: Math.round((performance.now() - started) / 100) / 10, stage, ...value }))
const call = (page, method, arg) => page.evaluate(({ method, arg }) => window.trial[method](arg), { method, arg })
const on = clients => (method, arg) => Promise.all(clients.map(page => call(page, method, arg)))
async function until(method, ok, label, clients = pages, ms = 15000) {
  const from = performance.now()
  for (;;) {
    const rows = await on(clients)(method)
    if (ok(rows)) return Math.round(performance.now() - from)
    if (performance.now() - from > ms) { console.error(JSON.stringify(rows)); throw Error('Timed out waiting for ' + label) }
    await delay(40)
  }
}
const forwarders = () => {
  // The fixture's node runs in this process, so its forwarders are our children.
  try { return execFileSync('pgrep', ['-P', String(process.pid), '-f', 'rtp-forwarder/child.js'], { encoding: 'utf8' }).trim().split('\n').length } catch { return 0 }
}

const http = await trialServer()
children.push(() => new Promise(resolve => { http.close(resolve); http.closeAllConnections() }))
try {
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  const refusals = {}
  for (let i = 0; i < size; i++) {
    const browser = await chromium.launch({ args: ['--disable-audio-output', '--autoplay-policy=no-user-gesture-required'] })
    children.push(() => browser.close())
    const page = await browser.newPage()
    page.on('pageerror', e => console.error('Browser failure', e.message))
    page.on('console', m => { if (/^RTP (transform|route|stopped|confirmed|renewal) /.test(m.text())) log('page', { client: i, text: m.text() }) })
    await page.goto('http://127.0.0.1:' + http.address().port)
    await page.waitForFunction(() => !!window.trial)
    pages.push(page)
  }
  const invitation = randomBytes(32), id = deriveRoom(invitation).roomId, callId = randomBytes(16).toString('hex')
  const desk = await pairedRoom({ room: id, authoritySk, children, pages, events: true, forwarderGrant: true, nodeForwarder: true })
  const { node, operator, fetcher } = desk
  let number = Date.now()
  const keeper = nodeCallKeeper(node, localIdentity(authoritySk), () => ++number, { fetcher })
  let digest
  const instructions = {
    async open({ routes, devices }) { await keeper.open(routes, devices); digest = routes.digest },
    renew: ({ digest, expires }) => keeper.renew(digest, expires),
  }
  for (const [i, page] of pages.entries()) {
    await page.exposeFunction('trialNode', async ({ path, body, authorization }) => {
      const response = await fetcher(node.origin + path, { method: 'POST', body, headers: { 'Content-Type': 'application/json', Authorization: authorization } })
      const text = await response.text()
      if (!response.ok) { const key = i + ' ' + path.split('/').at(-1) + ' ' + response.status + ' ' + (/"error":"([a-z0-9-]+)"/.exec(text)?.[1] ?? ''); refusals[key] = (refusals[key] ?? 0) + 1 }
      return { status: response.status, body: text }
    })
    await page.exposeFunction('trialKeeper', async ({ action, value }) => {
      assert.equal(i, 0)
      try { await instructions[action](value); return true } catch (error) { log('keeper refused', { action, code: error.code, reason: error.reason }); return false }
    })
  }
  const devices = await on(pages)('device')
  const signalling = await desk.signalling(devices)
  children.push(signalling.close)
  const joined = await Promise.all(pages.map(async (page, i) => call(page, 'identity', { url: signalling.url, invitation: invitation.toString('hex'), call: callId,
    pairedTone: false, node, operatorKey: operator, throughNode: true, ...await desk.admit(i, devices[i]) })))
  await until('present', rows => rows.every(n => n === size), 'the room roster')
  assert.equal(forwarders(), 0)

  // Two people share a screen with sound; everyone has a microphone and
  // camera. Offer order is by person, sound before picture.
  const owner = slot => slot < 8 ? Math.floor(slot / 4) : 2 + Math.floor((slot - 8) / 2)
  const received = rows => rows.every((row, client) => row.state === 'connected' && row.relay && row.media.every((m, slot) =>
    !m.rejected && (owner(slot) === client || (slot % 2 ? m.visible > 0 : m.audible))))
  async function enter(clients, label) {
    const from = performance.now()
    const slots = await on(clients)('layout')
    assert(slots.every(n => n === 2 * clients.length + 4), JSON.stringify(slots))
    const timing = await Promise.all(clients.map((page, i) => call(page, 'enter', desk.memberRoute(i))))
    const heard = await until('sample', received, label, clients)
    log(label, { timing, heardMs: heard, totalMs: Math.round(performance.now() - from) })
  }

  await call(pages[0], 'inviteMeeting', { key: Array.from(authoritySk), devices })
  await until('status', rows => rows.every(v => v.invited === 1), 'the keeper\'s invitation')
  await Promise.all(pages.map((page, i) => call(page, 'request', { presenter: i < 2 })))
  await call(pages[0], 'approveMeeting', Array.from(authoritySk))
  await until('status', rows => rows.every(v => v.serial === 1), 'the keeper\'s approval')
  await on(pages)('publish')
  await until('status', rows => rows.every(v => v.accepted === size - 1 && !v.rejected), 'media keys')
  assert.equal(forwarders(), 1)
  await enter(pages, 'joined')

  // Hold the call. Renew the permit well inside its 210 s as a keeper would.
  await on(pages)('continuity', 'reset')
  const until0 = performance.now() + seconds * 1000
  let renewed = performance.now(), renewals = 0
  while (performance.now() < until0) {
    await delay(Math.min(5000, Math.max(0, until0 - performance.now())))
    if (performance.now() - renewed > 120_000) {
      await call(pages[0], 'renewMeeting', Array.from(authoritySk))
      await until('status', rows => rows.every(v => v.renewals === renewals + 1), 'the renewed permit')
      renewed = performance.now(); renewals++
    }
    const rows = await on(pages)('sample')
    assert(received(rows), 'Lost sound or picture: ' + JSON.stringify(rows))
  }
  const quiet = await on(pages)('continuity', 'report'), rotation = await on(pages)('rotation')
  const lost = (await on(pages)('sample')).map(row => row.media.reduce((n, m) => n + (m.lost ?? 0), 0))
  log('held', { seconds, renewals, rotation, longestQuietMs: quiet.map(rows => Math.max(...rows.map(r => r.longestMs))), lost, logins: desk.proof.memberLogins })
  if (seconds >= 380) assert(rotation.every(r => r.rotations >= 1 && !r.failure), 'No proven login renewal')

  // Remove the guest without asking them. Their grant goes first.
  const guest = pages[2], stay = pages.slice(0, 2)
  await Promise.all(stay.map((page, i) => call(page, 'arm', [4, 0][i])))
  const last = digest, removedAt = performance.now()
  await desk.withdraw(2)
  await call(pages[0], 'remove', { key: Array.from(authoritySk), participant: joined[2].participant })
  await until('retired', rows => rows.every(Boolean), 'the old audience to end', stay)
  await on(stay)('next', { call: callId, serial: 2, removed: true, publishOnApproval: true })
  await call(pages[0], 'recover', Array.from(authoritySk))
  assert.notEqual(digest, last)
  await until('status', rows => rows.every(v => v.serial === 2 && v.accepted === 1 && !v.rejected), 'the smaller audience', stay)
  await enter(stay, 'after removal')
  const outage = await on(stay)('outage')
  log('removal', { totalMs: Math.round(performance.now() - removedAt), quietMs: outage.map(o => o.quietMs) })
  const before = await call(guest, 'incoming')
  await delay(1500)
  const after = await call(guest, 'incoming')
  assert.deepEqual(after.received, before.received, 'The removed guest still receives media')
  const refused = await fetcher(node.origin + '/node/v1/call/withdraw', { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } })
  assert(refused.status >= 400)
  assert.equal(forwarders(), 1)
  await keeper.withdraw(digest)
  await until('sample', rows => rows.every(r => !r.media.some(m => m.audible)), 'silence after withdrawal', stay, 5000)
  // The node keeps it a little longer in case the same people carry on.
  for (let i = 0; i < 150 && forwarders(); i++) await delay(100)
  assert.equal(forwarders(), 0, 'Forwarder outlived its call')
  log('passed', { refusals })
} catch (error) {
  console.error('Trial stopped: ' + error.stack)
  process.exitCode = 1
} finally {
  authoritySk.fill(0)
  for (const stop of children.reverse()) await Promise.race([Promise.resolve().then(stop).catch(() => {}), delay(5000)])
  process.exit()
}
