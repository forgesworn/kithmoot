// Local signalling capacity only. No peer connections, TURN allocations,
// capture, encoded frames, personal accounts or public services.
import { strict as assert } from 'node:assert'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from '@playwright/test'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { readNodeRoom, signNodeRoom } from '@forgesworn/fold-kit/node-room'
import { deriveRoom } from '../dist/src/room.js'
import { sealRtpDecisions } from '../dist/src/realtime/rtp-decision.js'
import { signRtpPlan } from '../dist/src/realtime/rtp-admission.js'
import { trialAudience } from './rtp-stage.keeper.mjs'
import { localNodeRelay } from './rtp-stage.relay.mjs'
import { trialServer } from './rtp-stage.server.mjs'

const size = Number(process.env.RTP_CLIENTS ?? 3)
assert([3, 4, 6, 8, 12, 16, 24, 32].includes(size))
const hex = n => randomBytes(n).toString('hex')
const now = () => Math.floor(Date.now() / 1000)
const invitation = hex(32), call = hex(16)
const authoritySk = generateSecretKey(), operatorKey = getPublicKey(generateSecretKey())
const node = readNodeRoom(signNodeRoom({ authoritySk, room: deriveRoom(Buffer.from(invitation, 'hex')).roomId,
  serviceKey: getPublicKey(generateSecretKey()), origin: 'https://forwarded.example', now: now() }), now())
assert(node)
const server = await trialServer()
let browser, signalling
const metrics = { clients: size, grants: size * (size - 1) }
const start = performance.now()
const mark = () => Math.round(performance.now() - start)
let phase = 'startup'
try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  browser = await chromium.launch()
  metrics.chromium = browser.version()
  const page = await browser.newPage()
  const url = 'http://127.0.0.1:' + server.address().port + '/control'
  await page.route(url, r => r.fulfill({ contentType: 'text/html', body: '<!doctype html>' }))
  await page.goto(url)
  // One isolated worker and one room device key per synthetic participant.
  await page.evaluate(n => {
    const devices = Array.from({ length: n }, () => {
      const worker = new Worker('/worker.js', { type: 'module' })
      let reply, retired = false
      worker.onmessage = ({ data }) => {
        if (data === 'revoked') { retired = true; return }
        reply?.(data)
      }
      worker.onerror = worker.onmessageerror = () => reply?.('failed')
      return async (method, arg) => {
        if (reply) throw Error('Concurrent device command')
        if (method === 'retired') return retired
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => reply('failed'), 25_000)
          reply = data => {
            clearTimeout(timer)
            reply = undefined
            if (data === 'failed') reject(Error('Device command failed'))
            else resolve(data)
          }
          worker.postMessage({ method, arg })
        })
      }
    })
    window.run = ({ method, values }) =>
      Promise.all(values.map((arg, index) => devices[index](method, arg)))
  }, size)
  function execute(method, values = Array(size).fill(null)) {
    return page.evaluate(args => window.run(args), { method, values })
  }
  const first = async (method, arg) => (await execute(method, [arg]))[0]
  async function wait(method, pred) {
    const end = performance.now() + 25_000
    do {
      const rows = await execute(method)
      if (rows.every(pred)) return rows
      if (method === 'status') {
        metrics.minAccepted = Math.min(...rows.map(r => r.accepted))
        metrics.maxRejected = Math.max(...rows.map(r => r.rejected))
      }
      if (method === 'present') metrics.minPresent = Math.min(...rows)
      await delay(80)
    } while (performance.now() < end)
    throw Error('Incomplete stage')
  }
  const ids = await execute('device')
  assert.equal(new Set(ids).size, size)
  signalling = await localNodeRelay(node, ids)
  phase = 'membership'
  const joined = await execute('identity', ids.map(() => ({ node, operatorKey, invitation, call,
    url: signalling.url, token: randomBytes(32).toString('base64url') })))
  await wait('present', n => n === size)
  assert.equal(signalling.count(), size)
  metrics.joinedMs = mark()
  phase = 'challenges'
  const round = { room: node.room, epoch: 0, call, operator: operatorKey, nonce: hex(16), serial: 1 }
  const keeper = trialAudience(node, round, ids, await first('roster'), joined, authoritySk)
  await first('distribute', keeper.challenges)
  await wait('status', row => row.invited === 1)
  phase = 'requests'
  await execute('request', ids.map((_, i) => ({ presenter: i < 2 })))
  const plan = keeper.collect(await first('declarations'))
  metrics.requestsMs = mark()
  phase = 'decisions'
  const issued = now()
  const permit = signRtpPlan(node, plan, authoritySk, issued, issued + 180)
  await first('distribute', sealRtpDecisions(node, plan, permit, authoritySk))
  await wait('status', row => row.serial === 1)
  const slots = await execute('layout')
  const width = size * 2 + 4
  assert(slots.every(row => row.length === width))
  assert.equal(new Set(slots[0].map(s => s.id)).size, width)
  metrics.decisionMs = mark()
  phase = 'grants'
  await execute('publish')
  const statuses = await wait('status', row => row.accepted === size - 1 && row.rejected === 0 && row.buffered === 0)
  metrics.minAccepted = Math.min(...statuses.map(s => s.accepted))
  metrics.maxRejected = Math.max(...statuses.map(s => s.rejected))
  metrics.grantsMs = mark()
  metrics.logins = signalling.logins()
  assert.equal(metrics.logins, size * 2)
  phase = 'retirement'
  await first('depart')
  await wait('retired', Boolean)
  metrics.retiredMs = mark()
  assert((await execute('withdraw')).every(Boolean))
  console.log(JSON.stringify({ result: 'pass', ...metrics }))
} catch {
  console.error(JSON.stringify({ result: 'failed', phase, stoppedMs: mark(), ...metrics }))
  process.exitCode = 1
} finally {
  authoritySk.fill(0)
  await browser?.close()
  await signalling?.close()
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
}
