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
const rejoin = process.env.RTP_REJOIN === '1'
const metrics = { clients: size, rejoin, rounds: [] }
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
        if (method === 'next') retired = false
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
    window.run = ({ method, values, offset }) =>
      Promise.all(values.map((arg, index) => devices[index + offset](method, arg)))
  }, size)
  let count = size
  function execute(method, values = Array(count).fill(null), offset = 0) {
    return page.evaluate(args => window.run(args), { method, values, offset })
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
  let joined = await execute('identity', ids.map(() => ({ node, operatorKey, invitation, call,
    url: signalling.url, token: randomBytes(32).toString('base64url') })))
  const published = new Set(), digests = new Set()
  let expectedLogins = size, departed, returned
  for (const serial of rejoin ? [1, 2, 3] : [1]) {
    phase = 'membership'
    const roundStart = serial === 1 ? start : performance.now()
    const elapsed = () => Math.round(performance.now() - roundStart)
    count = serial === 2 ? size - 1 : size
    const record = { serial, count, grants: count * (count - 1) }
    metrics.rounds.push(record)
    if (serial > 1) {
      const old = joined
      joined = await execute('next', Array(size - 1).fill({ call }))
      if (serial === 3) joined.push(returned)
      assert(joined.slice(0, size - 1).every((member, i) => old[i].join === member.join && old[i].device === member.device))
      if (serial === 3) assert(joined.at(-1).join !== departed)
    }
    await wait('present', n => n === count)
    assert.equal(signalling.count(), size)
    record.joinedMs = elapsed()
    phase = 'challenges'
    const round = { room: node.room, epoch: 0, call, operator: operatorKey, nonce: hex(16), serial }
    const keeper = trialAudience(node, round, ids.slice(0, count), await first('roster'), joined, authoritySk)
    await first('distribute', keeper.challenges)
    await wait('status', row => row.invited === serial)
    phase = 'requests'
    await execute('request', joined.map((_, i) => ({ presenter: i < 2 })))
    const plan = keeper.collect(await first('declarations'))
    record.requestsMs = elapsed()
    phase = 'decisions'
    const issued = now()
    const permit = signRtpPlan(node, plan, authoritySk, issued, issued + 180)
    const decisions = sealRtpDecisions(node, plan, permit, authoritySk)
    await first('distribute', rejoin ? decisions.slice(0, -1) : decisions)
    if (rejoin) {
      phase = 'early grants'
      await wait('status', (row, i) => i === count - 1 ? row.serial < serial : row.serial === serial)
      await execute('publish', Array(count - 1).fill(null))
      const pending = await wait('status', (row, i) => i !== count - 1 ||
        (row.buffered === count - 1 && row.accepted === 0 && row.rejected === 0))
      record.buffered = pending.at(-1).buffered
      await first('distribute', decisions.slice(-1))
    }
    await wait('status', row => row.serial === serial)
    const slots = await execute('layout')
    const width = count * 2 + 4
    assert(slots.every(row => row.length === width && row.every((s, i) => s.id === slots[0][i].id)))
    for (const { id } of slots[0]) {
      assert(!published.has(id))
      published.add(id)
    }
    const bindings = await execute('binding')
    const digest = bindings[0].digest
    assert(bindings.every(b => b.digest === digest) && !digests.has(digest))
    digests.add(digest)
    record.decisionMs = elapsed()
    phase = 'grants'
    if (rejoin) await execute('publish', [null], count - 1)
    else await execute('publish')
    const statuses = await wait('status', row => row.accepted === count - 1 && row.rejected === 0 && row.buffered === 0)
    record.minAccepted = Math.min(...statuses.map(s => s.accepted))
    record.maxRejected = Math.max(...statuses.map(s => s.rejected))
    record.grantsMs = elapsed()
    record.logins = signalling.logins()
    expectedLogins += count
    assert.equal(record.logins, expectedLogins)
    phase = 'retirement'
    if (serial === 2) {
      // Only the retired device rejoins. Its fresh membership must stop
      // every continuing publisher before we can issue a new challenge.
      assert((await execute('retired', [null], size - 1))[0])
      returned = (await execute('next', [{ call }], size - 1))[0]
      assert(returned.join !== departed)
    } else {
      departed = joined.at(-1).join
      await execute('depart', [null], count - 1)
    }
    await wait('retired', Boolean)
    record.retiredMs = elapsed()
    metrics.totalMs = mark()
  }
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
