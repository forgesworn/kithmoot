// The product's call engine and keeper, in real browsers, on a paired node
// that forwards the call itself. People join, leave, share and are removed,
// and each change is measured as the silence that the others hear.
// Generated media only.
//
//   E2E_NODE_SPRY_BINARY=... E2E_NODE_SHELTER_BINARY=... node test/rtp-call.mjs
//
// RTP_SECONDS: how long to hold the call at the end. Relay logins last 300 s
// and approvals 210 s, so 330 or more crosses a renewal of both.
// RTP_ROUNDS: how many more times somebody leaves and returns.
import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from '@playwright/test'
import { generateSecretKey } from 'nostr-tools/pure'
import { deriveRoom } from '../dist/src/room.js'
import { trialServer } from './rtp-stage.server.mjs'
import { pairedRoom } from './rtp-stage.paired.mjs'

const seconds = Number(process.env.RTP_SECONDS ?? 10), rounds = Number(process.env.RTP_ROUNDS ?? 3), size = 4
assert(Number.isInteger(seconds) && seconds >= 5 && seconds <= 700 && Number.isInteger(rounds) && rounds >= 0 && rounds <= 50)
const children = [], pages = [], devices = [], authoritySk = generateSecretKey(), started = performance.now()
const now = () => Math.floor(Date.now() / 1000), since = from => Math.round(performance.now() - from)
const log = (stage, value = {}) => console.log(JSON.stringify({ s: Math.round((performance.now() - started) / 100) / 10, stage, ...value }))
const call = (i, method, arg) => pages[i].evaluate(({ method, arg }) => window.page[method](arg), { method, arg })
const all = (who, method, arg) => Promise.all(who.map(i => call(i, method, arg)))
const hz = i => 600 + i * 150
const near = (got, want) => Math.abs(got - want) < 40
const forwarders = () => {
  try { return execFileSync('pgrep', ['-P', String(process.pid), '-f', 'rtp-forwarder/child.js'], { encoding: 'utf8' }).trim().split('\n').map(Number) } catch { return [] }
}
/** Everybody in `who` hears the voice and sees the camera of everybody else,
 * in one audience of exactly these people, over the node's relay. */
function together(rows, who, { muted = [], sharing = [] } = {}) {
  const want = JSON.stringify(who.map(i => devices[i]).sort())
  return rows.every((row, at) => {
    if (row.phase !== 'connected' || !row.relay || JSON.stringify([...row.members].sort()) !== want) return false
    return who.every(i => i === who[at] || (muted.includes(i) ? row.heard[devices[i] + ' mic'] === 0 : near(row.heard[devices[i] + ' mic'], hz(i))) &&
      row.pictures[devices[i] + ' camera'] > 0 && (!sharing.includes(i) || row.pictures[devices[i] + ' screen'] > 0 && near(row.heard[devices[i] + ' screen-audio'], hz(i) + 1500)))
  })
}
async function settle(who, label, options = {}, ms = 25000) {
  const from = performance.now()
  for (;;) {
    const rows = await all(who, 'sample')
    if (together(rows, who, options)) return rows
    if (performance.now() - from > ms) {
      console.error(JSON.stringify({ label, rows, keeper: await call(0, 'keeper'), trails: await all(who, 'trail') }, null, 1))
      throw Error('Timed out: ' + label)
    }
    await delay(50)
  }
}
/** Do something, and report how long each of `stay` went without hearing any
 * of the others. */
async function change(label, stay, who, act, options) {
  await all(stay, 'quiet')
  const before = await all(stay, 'sample'), from = performance.now()
  await act()
  const rows = await settle(who, label, options), ms = since(from)
  await delay(700)
  const quiet = await all(stay, 'quiet')
  const silence = stay.map((i, at) => Math.max(0, ...stay.filter(j => j !== i).map(j => quiet[at][devices[j] + ' mic'])))
  const audiences = rows.filter((_, at) => stay.includes(who[at])).map((row, at) => row.status.audiences - before[at].status.audiences)
  log(label, { ms, silenceMs: silence, audiences, timing: rows.map(r => r.status.last) })
  return { rows, silence, audiences }
}

const http = await trialServer({ browser: 'test/rtp-call.page.ts', frames: 'app/src/forwarded-rtp.worker.ts' })
children.push(() => new Promise(resolve => { http.close(resolve); http.closeAllConnections() }))
try {
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  const refusals = {}, requests = {}
  for (let i = 0; i < size; i++) {
    const browser = await chromium.launch({ args: ['--disable-audio-output', '--autoplay-policy=no-user-gesture-required'] })
    children.push(() => browser.close())
    const page = await browser.newPage()
    page.on('pageerror', e => console.error('Page ' + i + ' failed: ' + e.message))
    await page.goto('http://127.0.0.1:' + http.address().port)
    await page.waitForFunction(() => 'page' in window)
    pages.push(page)
    devices.push(await call(i, 'device'))
  }
  const invitation = randomBytes(32), callId = randomBytes(16).toString('hex')
  const desk = await pairedRoom({ room: deriveRoom(invitation).roomId, authoritySk, children, pages, events: true, forwarderGrant: true, nodeForwarder: true })
  const { node, fetcher } = desk
  for (const [i, page] of pages.entries()) await page.exposeFunction('nodeFetch', async ({ path, body, authorization }) => {
    const kind = i + ' ' + path.split('/').at(-1)
    requests[kind] = (requests[kind] ?? 0) + 1
    const response = await fetcher(node.origin + path, { method: 'POST', body, headers: { 'Content-Type': 'application/json', Authorization: authorization } })
    const text = await response.text()
    if (!response.ok) { const key = i + ' ' + path.split('/').at(-1) + ' ' + response.status + ' ' + (/"error":"([a-z0-9-]+)"/.exec(text)?.[1] ?? ''); refusals[key] = (refusals[key] ?? 0) + 1 }
    return { status: response.status, body: text }
  })
  const signalling = await desk.signalling(devices)
  children.push(signalling.close)
  const people = await Promise.all(pages.map(async (_, i) => call(i, 'open', { url: signalling.url, invitation: invitation.toString('hex'), call: callId, node, hz: hz(i), ...await desk.admit(i, devices[i]) })))
  const grants = until => Object.fromEntries(devices.map((d, i) => [d, until?.[i] ?? node.endsAt]))

  let from = performance.now()
  await call(0, 'keep', { authority: Array.from(authoritySk), access: grants() })
  await all([0, 1], 'join')
  const first = await settle([0, 1], 'two people')
  log('two people', { ms: since(from), timing: first.map(r => r.status.last), trails: await all([0, 1], 'trail') })
  assert.equal(forwarders().length, 1)
  await delay(1500)

  await change('a third joins', [0, 1], [0, 1, 2], () => call(2, 'join'))
  await change('a share with sound starts', [0, 1, 2], [0, 1, 2], () => call(1, 'share', true), { sharing: [1] })
  let result = await change('one person mutes', [0, 1, 2], [0, 1, 2], () => call(2, 'mute', true), { sharing: [1], muted: [2] })
  assert(result.audiences.every(n => n === 0), 'Muting replaced the audience')
  result = await change('and speaks again', [0, 1], [0, 1, 2], () => call(2, 'mute', false), { sharing: [1] })
  assert(result.audiences.every(n => n === 0) && result.silence.every(ms => ms < 100), 'Unmuting interrupted others')
  result = await change('the share stops', [0, 1, 2], [0, 1, 2], () => call(1, 'share', false))
  assert(result.audiences.every(n => n === 0) && result.silence.every(ms => ms < 100), 'Stopping a share interrupted speech')

  // Nobody else may notice somebody who never answers.
  await all([0, 1, 2], 'quiet')
  await call(3, 'join', { absent: true })
  for (let i = 0; ; i++) {
    if ((await call(0, 'keeper')).outside[devices[3]] === 'no-answer') break
    assert(i < 200, 'The keeper still waits for an absent device')
    await delay(50)
  }
  await delay(1000)
  const ignored = await all([0, 1, 2], 'quiet')
  const worst = Math.max(...[0, 1, 2].flatMap(i => [0, 1, 2].filter(j => j !== i).map(j => ignored[i][devices[j] + ' mic'])))
  log('somebody never answers', { silenceMs: worst })
  assert(worst < 100, 'An absent device interrupted the call')
  await call(3, 'leave')

  // Somebody whose connection never works may not keep interrupting the rest.
  await all([0, 1, 2], 'quiet')
  const steady = await all([0, 1, 2], 'sample')
  await call(3, 'join', { dead: true })
  await delay(75_000)
  const spoiled = await all([0, 1, 2], 'sample'), bad = await call(3, 'sample')
  const interruptions = spoiled.map((r, i) => r.status.audiences - steady[i].status.audiences)
  log('somebody never connects', { seconds: 75, interruptions, theirs: { phase: bad.phase, trouble: bad.trouble, failures: bad.status.failures } })
  assert(bad.status.last === undefined && interruptions.every(n => n >= 1 && n <= 4), 'One bad connection kept interrupting the call')
  await call(3, 'leave')
  await settle([0, 1, 2], 'the rest carry on')

  await change('the third leaves', [0, 1], [0, 1], () => call(2, 'leave'))
  await change('and comes back', [0, 1], [0, 1, 2], () => call(2, 'join'))
  await change('their access is about to end', [0, 1], [0, 1], () => call(0, 'access', grants({ 2: now() + 20 })))
  await change('and is extended', [0, 1], [0, 1, 2], () => call(0, 'access', grants()))
  await change('the forwarder is killed', [0, 1, 2], [0, 1, 2], async () => {
    const [pid] = forwarders()
    process.kill(pid, 'SIGKILL')
    for (let i = 0; forwarders().includes(pid); i++) { assert(i < 100); await delay(20) }
    // Its last sound can still be playing.
    await delay(300)
  })
  for (let i = 0; i < rounds; i++) {
    await change('leaves again', [0, 1], [0, 1], () => call(2, 'leave'))
    await change('returns again', [0, 1], [0, 1, 2], () => call(2, 'join'))
  }

  // Hold the call through renewals.
  await all([0, 1, 2], 'quiet')
  const logins = [0, 1, 2].map(i => requests[i + ' credentials'])
  const held = await all([0, 1, 2], 'sample'), until = performance.now() + seconds * 1000
  while (performance.now() < until) {
    await delay(Math.min(5000, Math.max(0, until - performance.now())))
    assert(together(await all([0, 1, 2], 'sample'), [0, 1, 2]), 'Lost somebody: ' + JSON.stringify(await all([0, 1, 2], 'sample')))
  }
  const after = await all([0, 1, 2], 'sample'), quiet = await all([0, 1, 2], 'quiet')
  log('held', { seconds, longestQuietMs: quiet.map((row, i) => Math.max(...[0, 1, 2].filter(j => j !== i).map(j => row[devices[j] + ' mic']))),
    lost: after.map(r => r.lost), audiences: after.map((r, i) => r.status.audiences - held[i].status.audiences), logins: logins.map((n, i) => requests[i + ' credentials'] - n) })
  assert(after.every((r, i) => r.status.audiences === held[i].status.audiences), 'A renewal replaced the audience')
  if (seconds >= 330) assert(logins.every((n, i) => requests[i + ' credentials'] > n), 'No relay login was renewed')

  // Remove the third without asking. Their grant goes first.
  await change('the third is removed', [0, 1], [0, 1], async () => { await desk.withdraw(2); await call(0, 'remove', people[2].participant) })
  // Its relay closed first, so nothing has told this page why. In the
  // application its next check of its access does.
  const gone = await call(2, 'sample')
  await delay(1500)
  const later = await call(2, 'sample')
  assert(!Object.values(gone.heard).some(Boolean) && !Object.values(later.heard).some(Boolean) && later.received <= gone.received,
    'The removed person still receives media: ' + JSON.stringify([gone, later]))
  log('the removed person', { phase: later.phase, trouble: later.trouble, received: later.received - gone.received })
  await call(0, 'end')
  for (let i = 0; i < 150 && forwarders().length; i++) await delay(100)
  assert.equal(forwarders().length, 0, 'The forwarder outlived its call')
  assert((await all([0, 1], 'sample')).every(r => r.captures.length === 2 && r.captures.every(c => c.endsWith('live'))), 'The call stopped somebody\'s capture')
  const traffic = signalling.roomTraffic()
  assert.equal(traffic.refused, 0, 'The room relay refused messages: ' + JSON.stringify(traffic.refusals))
  log('passed', { refusals, requests, traffic })
} catch (error) {
  console.error('Trial stopped: ' + error.stack)
  process.exitCode = 1
} finally {
  authoritySk.fill(0)
  for (const stop of children.reverse()) await Promise.race([Promise.resolve().then(stop).catch(() => {}), delay(5000)])
  process.exit()
}
