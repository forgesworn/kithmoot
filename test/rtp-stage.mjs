// Local-only trial of one signed WebRTC upload per publication. The operator
// handles ciphertext and the directions of the negotiated slots, never grants.
import { readNodeRoom, signNodeRoom } from '@forgesworn/fold-kit/node-room'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { audioTransport, audioWindow } from './rtp-stage.sound.mjs'
import { trialAudience } from './rtp-stage.keeper.mjs'
import { assertExclusion, verifyExclusion } from './rtp-stage.exclusion.mjs'
import { localNodeRelay } from './rtp-stage.relay.mjs'
import { buildGrant } from '../dist/src/group-grants.js'
import { deriveRoom } from '../dist/src/room.js'
import { sealRtpDecisions } from '../dist/src/realtime/rtp-decision.js'
import { projectRtpRoutes, rtpReceiverLayout } from '../dist/src/realtime/rtp-routing.js'
import { signRtpPlan } from '../dist/src/realtime/rtp-admission.js'
import { strict as assert } from 'node:assert'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { trialServer } from './rtp-stage.server.mjs'
import { rtpLab } from './rtp-stage.lab.mjs'
import { siteTraffic } from './rtp-site-traffic.mjs'
import { loopPauses } from './rtp-loop-pauses.mjs'
import { controlSpans } from './rtp-stage.trace.mjs'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { tmpdir, loadavg } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { RtpCameraBudget } from '../dist/src/realtime/rtp-gallery.js'
import { chromium, _electron } from '@playwright/test'

// Independent expectations for each receiver. The operator and the
// client each choose their own first page from the approved order.
function initialPage(slots, client) {
  return slots.flatMap(({ video, screen, owner }, i) => video && !screen && owner !== client ? [i] : []).slice(0, galleryLimit)
}

const galleryLimit = Number(process.env.RTP_GALLERY_LIMIT ?? 9)
assert(galleryLimit === 9 || galleryLimit === 4)
const host = '127.0.0.1'
// A second host may supply the last browsers over private loopback-only
// port forwards. Only those browsers use the TURN/TCP client transport.
const split = process.env.RTP_SPLIT_CLIENT && JSON.parse(process.env.RTP_SPLIT_CLIENT)
const remoteEndpoints = split ? split.browsers ?? [split.browser] : []
if (split) {
  assert(Array.isArray(remoteEndpoints) && remoteEndpoints.length >= 1 && new Set(remoteEndpoints).size === remoteEndpoints.length)
  for (const endpoint of remoteEndpoints) {
    assert(/^ws:\/\/127\.0\.0\.1:\d+\/[a-zA-Z0-9_-]+$/.test(endpoint))
    assert(Number(new URL(endpoint).port) >= 1024)
  }
  // Each remote guest can have its own loopback forward to the same
  // test TURN listener. No non-loopback server or direct peer is used.
  const turnPorts = split.turnPorts ?? []
  assert(Array.isArray(turnPorts) && (split.turnPorts === undefined || turnPorts.length === remoteEndpoints.length))
  const ports = [split.turn, split.signal, split.web, ...turnPorts, ...remoteEndpoints.map(url => Number(new URL(url).port))]
  assert(new Set(ports).size === ports.length && ports.every(n => Number.isInteger(n) && n >= 1024 && n <= 65535))
}
const paired = process.env.RTP_PAIRED_NODE === '1'
const events = process.env.RTP_NODE_EVENTS === '1'
if (events) assert(paired, 'Node signalling needs the paired fixture')
const binary = (paired ? process.env.E2E_NODE_SPRY_BINARY : process.env.E2E_SPRY_RELAY_BINARY) ?? ''
assert(isAbsolute(binary), 'Set the local Spry executable for this mode')
const size = Number(process.env.RTP_CLIENTS ?? 3)
const pinPage = process.env.RTP_PIN_PAGE === '1'
const initialHold = Number(process.env.RTP_PAGE_HOLD_MS ?? 0)
assert(!pinPage || size >= 4)
assert(Number.isSafeInteger(initialHold) && initialHold >= 0 && initialHold <= 2000)
let beforeFirstPage
const removalSizes = [3, 6, 8, 12, 16, 24, 32]
assert(size === 4 || removalSizes.includes(size))
assert(remoteEndpoints.length <= Math.floor(size / 2))
const localCount = size - remoteEndpoints.length
const separate = process.env.RTP_SEPARATE_BROWSERS === '1'
const hex = n => randomBytes(n).toString('hex')
const rejoin = process.env.RTP_REJOIN === '1'
const forced = process.env.RTP_REMOVE_MEMBER === '1'
const prepareRelay = process.env.RTP_PREPARE_RELAY === '1'
if (prepareRelay) assert(forced && paired && events)
if (forced) assert(events && !rejoin, 'Keeper removal needs the paired room and no guest return')
if (rejoin) assert(size === 3, 'Only the three-client trial re-admits a guest')
if (forced) assert(removalSizes.includes(size), 'Unsupported removal trial size')
// Only measure larger groups on a fully authenticated private node
// with a bounded page and independent browser processes.
if (size >= 16) assert(forced && separate && pinPage && galleryLimit === 4)
const continuingCount = forced ? size - 1 : 2
const seconds = Number(process.env.RTP_SECONDS ?? 8)
const extended = seconds === 2700
const rapid = process.env.RTP_RAPID === '1'
const soak = seconds === 840 || extended || rapid
assert(soak || (Number.isSafeInteger(seconds) && seconds >= 3 && seconds <= 120))
const retain = process.env.RTP_HANDOFF === '1'
const rotate = Number(process.env.RTP_ROTATE ?? 0)
assert([0, 1, 2, 3, 11].includes(rotate))
if (soak) assert(rotate === (extended || rapid ? 11 : 3) && size === 3 && !split)
const after = process.env.RTP_POST_ROTATE === '1'
if (retain) assert(rejoin && !split)
if (after) assert(retain && !rotate && seconds <= 10)
const renewalTrial = rotate || after
if (paired) {
  assert(isAbsolute(process.env.E2E_NODE_SHELTER_BINARY ?? ''), 'Set the local Shelter executable')
  assert(!renewalTrial && !soak && size <= 32, 'Paired trial uses regular short-lived logins')
  if (split) assert(forced && separate && split.turn === 34893 && split.turnPorts &&
    process.env.RTP_FORWARDER_GRANT === '1' && process.env.RTP_OPERATOR_ROOM !== '1',
  'Paired split needs separate forwards and the room-bound operator grant')
}
const operatorRotation = process.env.RTP_OPERATOR_ROTATE === '1'
// Compress the time between real login changes. Never change the
// clocks driving approval, expiry, consent, media or proof checks.
// A second change before the preceding selection's final recheck
// requires a rebuild. Leave room for that recheck on every change.
if (rapid) assert(seconds === 600 && operatorRotation)
const restartDelayMs = Number(process.env.RTP_RESTART_DELAY_MS ?? 0)
assert(restartDelayMs === 0 || (rotate && [150, 300, 2100].includes(restartDelayMs)))
// Compare the forwarder's normal restart with one that keeps sending on
// the verified pair until its replacement is ready.
const carryRestart = process.env.RTP_CARRY_RESTART === '1'
assert(!carryRestart || renewalTrial)
// The node's own forwarder in place of the trial's. It always keeps sending
// through a renewal and always takes a new login with the member.
const productForwarder = process.env.RTP_FORWARDER === 'product'
const nextTtl = issued => issued >= rotate ? 300 : rapid ? 108 : soak ? 300 : 106
if (extended) assert(operatorRotation)
// Compare simultaneous renewals with distinct initial expiry times.
// All ordinary refresh, proof and expiry checks still run. Never extend
// the normal 300 s lease. The short trial uses disposable 67-71 s logins.
const stagger = process.env.RTP_STAGGER === '1'
if (stagger) assert(soak && operatorRotation)
const initialTtl = i => !soak || rapid ? 67 + (stagger ? 2 * i : 0) : 300 - (stagger ? 2 * (size - i - 1) : 0)
if (operatorRotation) assert(rotate && !after && !split && (soak || seconds >= 68 + 46 * (rotate - 1)))
if (rotate) assert(!split && seconds >= 12 + 46 * (rotate - 1) && size === 3)
const maxWait = 15000
const children = [], pages = [], checkpoints = []
const delayed = process.env.RTP_DELAY_APPROVAL === '1'
const pressure = { initialLoad: loadavg()[0], peakLoad: 0, longestTimerMs: 0 }
let measured = performance.now()
const sampler = setInterval(() => {
  const now = performance.now()
  pressure.peakLoad = Math.max(pressure.peakLoad, loadavg()[0])
  pressure.longestTimerMs = Math.max(pressure.longestTimerMs, Math.round(now - measured))
  measured = now
}, 1000).unref()
let heartbeat, roomTraffic, sampleRelay, presenceTrace
const desktop = process.env.RTP_ELECTRON_BINARY
const soundProbe = process.env.RTP_PROBE_SOUND === '1'
const pairedTone = process.env.RTP_DUAL_TONE === '1'
const impair = process.env.RTP_IMPAIR_VIEWER === '1'
const impairUpload = process.env.RTP_IMPAIR_PUBLISHER === '1'
if (impairUpload) assert(removalSizes.includes(size) && paired && events && !split)
const automatic = process.env.RTP_AUTOMATIC === '1'
if (automatic) assert(impair, 'Autonomous feedback needs a loss and recovery phase')
const selections = []
let browser, electron, electronVersion, profile, receipt
const { spry, startOperator } = rtpLab({ binary, children, maxWait, split })

const call = (page, method, arg) => page.evaluate(({ method, arg }) => window.trial[method](arg), { method, arg })
// Diagnostic for a single host and generated sound. The file stays local
// and holds relative RTP clocks and times only. It changes no threshold.
const tracePath = process.env.RTP_AUDIO_TRACE
const spans = tracePath ? controlSpans() : undefined
const context = {}
const onPages = clients => (method, arg) => {
  const done = spans?.begin(method, clients.length)
  const work = Promise.all(clients.map(page => call(page, method, arg)))
  return done ? work.finally(done) : work
}
async function saveTrace(reason) {
  if (!tracePath || !context.operator || context.saved) return
  context.saved = true
  const settle = async work => { try { return await work } catch (error) { return { failed: error.message } } }
  const [operator, clients] = await Promise.all([context.operator.finalTrace() ?? settle(context.operator('audioTrace')),
    Promise.all(pages.map(page => settle(call(page, 'audioTrace'))))])
  await writeFile(tracePath, JSON.stringify({ reason, savedAt: performance.timeOrigin + performance.now(),
    slots: context.slots?.map(({ owner, video, screen }) => ({ owner, video: !!video, screen: !!screen })),
    pagingAt: context.pagingAt, steadyAt: context.steadyAt, samples: context.samples, missing: context.missing,
    spans: spans.rows(), operator, clients }))
}
const all = onPages(pages)
if (tracePath) assert(isAbsolute(tracePath) && !remoteEndpoints.length, 'Audio traces need one host and a local file')
async function until(method, ok, label, observe = all) {
  const start = performance.now()
  for (;;) {
    const snapshot = await observe(method)
    if (await ok(snapshot)) return snapshot
    if (performance.now() - start > maxWait) {
      console.error(JSON.stringify(snapshot))
      throw Error('Timed out waiting for ' + label)
    }
    await delay(method === 'sample' || method === 'galleryFrames' ? 40 : 15)
  }
}

// Observe the new marker as soon as the restart command reaches each
// client. Count the entire wall interval including every control reply.
// Each receiver's local times use only its own clock.
async function restartSound(index, other, owner) {
  const start = performance.now()
  const results = await Promise.all(pages.map(async (page, client) => {
    const marker = await call(page, 'change', { index, active: true, other })
    const wallMs = Math.round(performance.now() - start)
    if (client === owner) return { wallMs }
    assert(Number.isFinite(marker?.bothMs))
    return { client, wallMs, ...marker }
  }))
  const audioMs = Math.round(performance.now() - start)
  return { controlMs: results[owner].wallMs, markersMs: results.filter((_, i) => i !== owner), audioMs }
}

const http = await trialServer()
const authoritySk = generateSecretKey()
try {
  const login = paired ? undefined : await spry()
  http.listen(split?.web ?? 0, host)
  await once(http, 'listening')
  const launch = () => chromium.launch({ args: ['--disable-audio-output', '--autoplay-policy=no-user-gesture-required'] })
  async function connectBrowser(index) {
    try {
      return await chromium.connect(remoteEndpoints[index], { timeout: 8000 })
    } catch (error) {
      // Playwright embeds the control endpoint in both its message and
      // call log. Keep only the stage and remote position on failure.
      const reason = error.name === 'TimeoutError' ? 'timed out' : 'failed'
      throw Error('Remote browser ' + index + ' connection ' + reason)
    }
  }
  // Check every remote control connection before launching any local
  // fixture. Wait for all attempts so cleanup owns each opened browser.
  const controls = await Promise.allSettled(remoteEndpoints.map((_, index) => connectBrowser(index)))
  for (const item of controls) if (item.status === 'fulfilled') children.push(() => item.value.close())
  const remoteBrowsers = controls.map(item => {
    if (item.status === 'rejected') throw item.reason
    return item.value
  })
  browser = await launch()
  let allocated = false
  const origin = 'http://' + host + ':' + http.address().port
  for (let i = 0; i < size; i++) {
    let page
    if (i === 0 && desktop) {
      assert(isAbsolute(desktop))
      profile = await mkdtemp(join(tmpdir(), 'kithmoot-rtp-profile-'))
      electron = await _electron.launch({ executablePath: desktop, args: ['--user-data-dir=' + profile],
        env: { HOME: profile, TMPDIR: profile, KITHMOOT_RTP_FIXTURE_ORIGIN: origin }, timeout: 12000 })
      electronVersion = await electron.evaluate(({ app }) => app.isPackaged && process.versions.electron)
      assert(electronVersion)
      page = await electron.firstWindow()
      await page.waitForURL(origin + '/')
    } else {
      if (i >= localCount || (separate && allocated)) {
        const processBrowser = i >= localCount ? remoteBrowsers[i - localCount] : await launch()
        if (i < localCount) children.push(() => processBrowser.close())
        assert.equal(processBrowser.version(), browser.version())
        page = await processBrowser.newPage()
      } else {
        page = await browser.newPage()
        allocated = true
      }
      await page.goto(origin)
    }
    page.on('pageerror', e => console.error('Browser failure', e.message))
    page.on('console', m => {
      if (m.text().startsWith('RTP transform ') || m.text().startsWith('RTP route ') ||
          m.text().startsWith('RTP stopped ') || m.text().startsWith('RTP confirmed ') || (renewalTrial && m.text().startsWith('RTP renewal ')))
        console.error(i, m.text())
    })
    await page.waitForFunction(() => !!window.trial, undefined, { timeout: 8000 })
    pages.push(page)
  }
  const callId = hex(16)
  const workers = Number(process.env.RTP_TRANSPORT_WORKERS ?? 0)
  assert(workers === 0 || ([2, 4, 6, 8].includes(workers) && forced && !impair && !impairUpload && size >= 6))
  if (size === 32) assert(workers >= 6 && delayed && pairedTone && soundProbe && initialHold >= 1000,
    'Use the bounded worker trial with delayed approval and full sound checks for 32 clients')
  const publishSpacingMs = Number(process.env.RTP_PUBLISH_SPACING_MS ?? 0)
  assert(publishSpacingMs === 0 || (workers && [23, 43, 83].includes(publishSpacingMs)))
  const micPacketMs = Number(process.env.RTP_MIC_PACKET_MS ?? 20)
  assert(micPacketMs === 20 || ([40, 60].includes(micPacketMs) && workers && soundProbe))
  const operator = startOperator(workers, micPacketMs, !!tracePath, carryRestart, productForwarder)
  if (tracePath) context.operator = operator
  heartbeat = () => operator('heartbeat')
  const restarts = pages.map(() => 0)
  if (renewalTrial) await Promise.all(pages.map(async (page, index) => {
    let issued = 0
    await page.exposeFunction('trialRefresh', () => {
      assert(++issued <= (after ? 1 : rotate))
      return login(hex(12), false, nextTtl(issued))
    })
    await page.exposeFunction('trialRestart', async offer => {
      const ice = (operatorRotation || productForwarder) && await login(hex(12), false, nextTtl(issued))
      const reply = await operator('rotate', { index, offer, ice }).catch(error => {
        // The page sees only a refused exchange. Keep the reason here.
        console.error('Relay restart refused ' + JSON.stringify({ index, error: error.message }))
        throw error
      })
      // A loopback reply hides how long a forwarder cannot send while
      // the client is still waiting to apply the new relay answer.
      if (restartDelayMs) await delay(restartDelayMs)
      restarts[index]++
      return reply
    })
  }))
  const operatorKey = await operator('identity')
  const invitation = hex(32)
  const issued = Math.floor(Date.now() / 1000)
  const id = deriveRoom(Buffer.from(invitation, 'hex')).roomId
  const operatorRoom = process.env.RTP_OPERATOR_ROOM === '1'
  const forwarderGrant = process.env.RTP_FORWARDER_GRANT === '1'
  const roomKeeper = process.env.RTP_ROOM_KEEPER === '1'
  if (roomKeeper) assert(forwarderGrant && delayed && !rejoin && !soak)
  const audioWindowMs = Number(process.env.RTP_AUDIO_WINDOW_MS ?? 0)
  const spread = Number(process.env.RTP_PRESENCE_SPREAD_MS ?? 0)
  assert(spread === 0 || (audioWindowMs && size > 1 && [4000, 8000, 10000].includes(spread)))
  const localTiming = process.env.RTP_LOCAL_PRESENCE === '1'
  if (localTiming) assert(spread > 0)
  if (audioWindowMs) console.error('Presence spread ' + spread)
  if (localTiming) console.error('Presence timing local')
  const micFirst = process.env.RTP_MIC_FIRST === '1'
  const earlyWithdrawal = process.env.RTP_EARLY_WITHDRAWAL === '1'
  if (earlyWithdrawal) assert(forced && forwarderGrant && !retain)
  const publishOnApproval = process.env.RTP_PUBLISH_ON_APPROVAL === '1'
  if (publishOnApproval) assert(earlyWithdrawal && prepareRelay)
  const concurrentLogins = process.env.RTP_CONCURRENT_LOGINS === '1'
  if (concurrentLogins) assert(forwarderGrant && paired && forced && events && !retain && !rejoin)
  if (micFirst) assert(audioWindowMs && forced && !retain && !rejoin)
  assert(audioWindowMs === 0 || (!split && forwarderGrant && workers && initialHold >= 1000 &&
    Number.isInteger(audioWindowMs) && audioWindowMs >= 2000 && audioWindowMs <= 5000))
  if (forwarderGrant) assert(!operatorRoom && forced && paired && events)
  if (operatorRoom) assert(forced && paired && events && size === 32)
  const desk = paired && await (await import('./rtp-stage.paired.mjs')).pairedRoom({
    room: id, authoritySk, children, pages, events, operatorRoom, forwarderGrant,
    signalPort: split?.signal, forwards: split?.turnPorts,
  })
  if (desk) sampleRelay = desk.sampleRelay
  const node = desk ? desk.node : readNodeRoom(signNodeRoom({ authoritySk,
    room: id, serviceKey: getPublicKey(generateSecretKey()),
    origin: 'https://forwarded.example', now: issued }), issued)
  assert(node)
  const devices = await all('device')
  assert.equal(new Set(devices).size, size)
  const signalling = events ? await desk.signalling(devices) : await localNodeRelay(node, devices, split?.signal)
  children.push(signalling.close)
  roomTraffic = signalling.roomTraffic
  const joined = await Promise.all(pages.map(async (page, i) => {
    const access = desk ? await desk.admit(i, devices[i]) : { token: randomBytes(32).toString('base64url'),
      grant: buildGrant({ authoritySk, roomId: node.room, device: devices[i], server: new URL(node.origin).host,
      scopes: ['turn', 'relay-read', 'relay-write'], grantId: hex(16), createdAt: issued, expiration: issued + 7200 }) }
    return call(page, 'identity', { url: signalling.url, invitation, call: callId, pairedTone, node, operatorKey, galleryLimit,
      clockAudio: !!audioWindowMs, traceAudio: !!tracePath, ...access, ...(localTiming
        ? { heartbeatWindowMs: spread }
        : { heartbeatAdvanceMs: spread ? Math.round(spread * i / (size - 1)) : 0 }) })
  }))
  assert.equal(signalling.count(), size)
  const { room, epoch } = joined[0]
  async function connect(joined, serial, since) {
    const count = joined.length
    const clients = pages.slice(0, count)
    const all = onPages(clients)
    const wait = (method, ok, label) => until(method, ok, label, all)
    const elapsed = () => Math.round(performance.now() - since)
    const phaseMs = { setup: elapsed() }
    const issued = Math.floor(Date.now() / 1000)
    let roster = []
    try {
      await wait('present', counts => { roster = counts; return counts.every(n => n === count) }, 'current room roster')
    } catch (error) {
      console.error('Room join', JSON.stringify({ serial, roster, logins: signalling.logins() }))
      throw error
    }
    const recovery = forced && serial === 2
    let audience, permit, decisions, projected, releaseDecision
    if (recovery) {
      // No private roster, applications or signed decision returned to the
      // harness. The in-room keeper issues and delivers the replacement.
      projected = await call(clients[0], 'recover', Array.from(authoritySk))
      assert.deepEqual(Object.keys(projected).sort(), ['digest', 'lease', 'sources'])
      for (const row of joined) for (const value of [row.device, row.participant, row.join])
        assert(!JSON.stringify(projected).includes(value))
      desk.proof.keeperRecovery = true
    } else if (roomKeeper) {
      assert.equal(serial, 1)
      await call(clients[0], 'inviteMeeting', { key: Array.from(authoritySk), devices })
      await wait('status', rows => rows.every(v => v.invited === serial), 'signed room invitations')
      await Promise.all(clients.map((page, i) => call(page, 'request', { presenter: i < 2 })))
      releaseDecision = signalling.holdNextWrap(count - 1)
      projected = await call(clients[0], 'approveMeeting', Array.from(authoritySk))
      assert.deepEqual(Object.keys(projected).sort(), ['digest', 'lease', 'sources'])
      const projection = JSON.stringify(projected)
      for (const row of joined) for (const value of [row.device, row.participant, row.join])
        assert(!projection.includes(value))
      desk.proof.keeperApproval = true
    } else {
      const round = { room, call: callId, epoch: joined[0].epoch, serial, nonce: hex(16), operator: operatorKey }
      const keeper = trialAudience(node, round, joined.map(m => m.device), await call(clients[0], 'roster'),
        joined, authoritySk)
      await call(clients[0], 'distribute', keeper.challenges)
      await wait('status', rows => rows.every(v => v.invited === serial), 'signed invitations')
      await Promise.all(clients.map((page, i) => call(page, 'request', { presenter: i < 2 })))
      audience = keeper.collect(await call(clients[0], 'declarations'))
      permit = signRtpPlan(node, audience, authoritySk, issued, issued + 210)
      decisions = sealRtpDecisions(node, audience, permit, authoritySk)
      projected = projectRtpRoutes(node, audience, permit, issued)
    }
    const { digest, lease, sources: routes } = projected
    const { slots } = rtpReceiverLayout(routes)
    context.slots ??= slots
    phaseMs.approved = elapsed()
    // With a paired node the browser itself requests a signed device
    // login. The operator receives only its separate TURN login.
    const logins = clients.map((_, i) => retain && serial > 1 && i < 2 ? [null, null] : desk ? desk.logins(i) : Promise.all([
      login(hex(12), i >= localCount, rotate && serial === 1 ? initialTtl(i) : after && serial === 1 && i < 2 ? 105 : 300,
        i >= localCount ? split.turnPorts?.[i - localCount] : undefined),
      login(hex(12), false, operatorRotation && serial === 1 ? initialTtl(i) : soak && !operatorRotation ? 1200 : 300),
    ]))
    // Only after keeper approval. The operator has its own TURN-only
    // reservation. Its logins can progress while participants exchange
    // grants. No offer may leave a browser before both checks complete.
    const concurrent = recovery && concurrentLogins
    const issuedLogins = Promise.all(logins).then(result => {
      if (recovery) phaseMs.operatorLogins = elapsed()
      return result
    })
    if (recovery) {
      if (!concurrent) await issuedLogins
    } else if (delayed) {
      // Send every other grant to the final listener while its private
      // decision is still withheld. It must have installed none of them.
      if (roomKeeper) await issuedLogins
      else await Promise.all([issuedLogins, call(clients[0], 'distribute', decisions.slice(0, -1))])
      await wait('status', rows => rows.slice(0, -1).every(v => v.serial === serial), 'first approvals')
      await onPages(clients.slice(0, -1))('publish')
      await wait('status', rows => {
        const last = rows.at(-1)
        return last.serial < serial && !last.accepted && !last.rejected && last.buffered === count - 1
      }, 'early sealed grants')
      if (roomKeeper) releaseDecision()
      else await call(clients[0], 'distribute', decisions.slice(-1))
    } else await Promise.all([issuedLogins, call(clients[0], 'distribute', decisions)])
    let stopped = false
    const current = () => assert(!stopped, 'Relay setup cancelled')
    async function deliver() {
      await wait('status', values => values.every(v => v.serial === serial), 'private keeper decisions')
      current()
      if (recovery) phaseMs.decisions = elapsed()
      assert((await all('layout')).every(n => n === slots.length))
      current()
      phaseMs.delivered = elapsed()
      if (prepareRelay && recovery) {
        const members = concurrent ? clients.map((_, i) => desk.memberRoute(i)) : (await issuedLogins).map(pair => pair[0])
        const armed = await Promise.all(clients.map((page, i) => call(page, 'prepareRelay', members[i])))
        assert(armed.every(v => v === true))
        phaseMs.preparingRelay = elapsed()
      }
      current()
      if (delayed && !recovery) await call(clients.at(-1), 'publish')
      else await all('publish')
      if (recovery) phaseMs.published = elapsed()
      await wait('status', values => values.every(v => v.automatic === (recovery && publishOnApproval) &&
        v.accepted === count - 1 && !v.rejected), 'addressed grants')
      phaseMs.grants = elapsed()
    }
    try {
      await Promise.all([issuedLogins, deliver()])
    } finally {
      stopped = true
    }
    // Only the keeper adds one writer for each generation. A returning
    // guest whose node access was revoked must authenticate afresh.
    const expectedLogins = size + serial
    assert.equal(signalling.logins(), expectedLogins + Number(events && serial === 3),
      'Expected one room login per device and one keeper writer per generation')
    if (events) for (const [index, device] of devices.entries()) {
      const total = index === 0 ? serial + 1 : 1 + Number(serial === 3 && index === size - 1)
      assert.equal(signalling.logins(device), total, 'Expected each participant to authenticate independently')
    }
    const credentials = await issuedLogins
    const staged = retain && serial === 3
    const preparing = clients.map(async (page, i) => ({
      digest, offer: await call(page, 'offer', prepareRelay && recovery ? null : credentials[i][0]), ice: credentials[i][1],
    }))
    // Observe an early failure on the parallel newcomer while we wait for
    // the first two. Its rejection is propagated at the awaited extension.
    if (staged) preparing[2].catch(() => {})
    const first = staged ? clients.slice(0, 2) : clients
    const offers = await Promise.all(preparing.slice(0, first.length))
    phaseMs.offers = elapsed()
    const command = { lease, offers, sources: routes }
    function exchange(method, data) {
      const wire = JSON.stringify(data)
      for (const { device, participant, join } of joined)
        assert(![device, participant, join].some(v => wire.includes(v)), 'Private identity sent to operator')
      return operator(method, data)
    }
    // Keep the original approval on asynchronous viewer callbacks, even
    // when a new call has already reused this viewer position.
    const select = (viewer, seq, ids) => operator('select',
      { viewer, digest, label: routes[viewer][0].sender, seq, ids })
    function playbackMarkers(values) {
      const tones = slots.map((slot, i) => slot.video ? null :
        values.filter((v, client) => slot.owner !== client && v.media[i].audible).length)
      const pictures = values.flatMap((v, client) => v.media.filter((m, i) =>
        slots[i].video && slots[i].owner !== client && m.visible > 0).map(m => m.visible))
      const listeners = values.filter((v, client) => v.media.every((m, i) =>
        slots[i].video || slots[i].owner === client || m.audible)).length
      return { listeners, pictures: pictures.length, tones: tones.filter(t => t !== null) }
    }
    async function startViewers(current, offset = 0) {
      const startTime = performance.now()
      let started = 0
      // Once every replacement route is confirmed, start speech together.
      // Keep the full ramp for camera and presentation publishers. Observe
      // every microphone before permitting the first replacement picture.
      const speechFirst = micFirst && recovery
      let initialChoices
      if (speechFirst) {
        assert.equal(current.length, continuingCount)
        initialChoices = await all('start', true)
        phaseMs.micStarted = elapsed()
        await wait('playback', rows => {
          for (const row of rows) for (const [index, item] of row.media.entries()) {
            const slot = slots[index]
            if (slot.screen || slot.video) assert(!item.frames && !item.visible, 'Unexpected media before speech')
          }
          observeMics(rows)
          return continuingMicsMs !== undefined
        }, 'every replacement microphone before pictures')
        phaseMs.micProved = continuingMicsMs
        console.error('Recovery microphones ' + JSON.stringify({ count, connectedMs, ...phaseMs }))
      }
      const choices = await Promise.all(current.map(async (client, i) => {
        if (publishSpacingMs && i) await delay(publishSpacingMs * i)
        try {
          if (speechFirst) await call(client, 'startPictures', digest)
          const selection = speechFirst ? initialChoices[i] : await call(client, 'start')
          started++
          return selection
        } catch (error) {
          console.error('Publisher start ' + JSON.stringify({ serial, index: i, started,
            elapsedMs: Math.round(performance.now() - startTime) }))
          throw error
        }
      }))
      if (serial === 1 && initialHold) {
        const holdAt = performance.now()
        const playback = []
        if (workers) {
          // Sample during the existing hold. Only audio and presentation
          // video can arrive. A transport copy is not proof of playout.
          for (const due of [initialHold / 2, initialHold]) {
            await delay(Math.max(0, holdAt + due - performance.now()))
            const values = await all('playback')
            const sample = { ms: Math.round(performance.now() - holdAt), ...playbackMarkers(values) }
            playback.push(sample)
            console.error('Before gallery ' + JSON.stringify(sample))
          }
        } else await delay(initialHold)
        const snapshot = await operator('snapshot')
        const totals = snapshot.map(row => row.copies.reduce((n, v) => n + v, 0))
        const paths = snapshot.map(row => row.copies.filter(n => n > 0).length)
        const sound = paths.filter((_, i) => !slots[i].video).reduce((a, b) => a + b, 0)
        const shares = paths.filter((_, i) => slots[i].video && slots[i].screen).reduce((a, b) => a + b, 0)
        const cameras = totals.filter((_, i) => slots[i].video && !slots[i].screen).reduce((a, b) => a + b, 0)
        beforeFirstPage = { holdMs: initialHold, sound, shares, cameraPackets: cameras, ...(workers && { playback }) }
        assert.equal(cameras, 0)
        assert.equal(sound, (count + 2) * (count - 1))
        assert.equal(shares, 2 * (count - 1))
        if (audioWindowMs) {
          await all('continuity', 'reset')
          const first = (await sampleRelay('sound-start')).at(-1)
          await all('beginSoundWindow')
          await operator('reset', 'steady')
          await delay(audioWindowMs)
          const [measure, observations, reports] = await Promise.all([
            operator('measure'), all('endSoundWindow'), all('continuity', 'report'),
          ])
          for (const [client, rows] of reports.entries()) {
            for (const { index, samples, quiet, longestMs } of rows) {
              const track = observations[client].tracks[index]
              assert(track && !track.local && track.rendered === undefined)
              Object.assign(track, { rendered: samples, quiet, longestMs })
            }
          }
          const last = (await sampleRelay('sound-end')).at(-1)
          const result = audioWindow(slots, observations, measure)
          result.wire = audioTransport(measure, first, last, count)
          beforeFirstPage.audioWindow = result
          console.error('Audio window ' + JSON.stringify(result))
          assert(!result.wire.skipped && !result.wire.relayStreamBytes && result.wire.writes &&
            result.wire.relayPackets && result.wire.relayUdpBytes, 'Unexpected transport during UDP sound check')
          assert(!result.missing && !result.output.noPlayout && !result.output.rejected &&
            !result.output.noFrames && !result.output.noPackets && !result.output.noForward && !result.output.over150,
            'Audio incomplete before gallery')
        }
      }
      await Promise.all(choices.map(async ({ sequence: seq, ids }, i) => {
        const viewer = i + offset
        assert.equal(seq, 1)
        assert.deepEqual(ids, initialPage(slots, viewer).map(j => slots[j].id))
        assert(await select(viewer, seq, ids))
      }))
    }
    const answers = await exchange('open', command)
    phaseMs.answers = elapsed()
    const routeResamples = await Promise.all(first.map((page, i) => call(page, 'answer', answers[i])))
    if (recovery) phaseMs.applied = elapsed()
    const connected = values => values.every(v => v.relay && v.state === 'connected')
    if (staged) {
      const continuing = onPages(first)
      await until('sample', connected, 'retained relay pairs', continuing)
      assert.equal(await operator('activate', {
        digest, labels: routes.slice(0, first.length).map(s => s[0].sender),
      }), first.length)
      await startViewers(first)
      phaseMs.continuingStart = elapsed()
      const extra = await exchange('extend', await preparing[2])
      routeResamples.push(await call(clients[2], 'answer', extra))
      answers.push(extra)
    }
    // Observe the continuing microphones even while the returning relay
    // is connecting. The muted render observer spans the whole change.
    let continuingMicsMs
    function observeMics(values) {
      if (continuingMicsMs === undefined && values.slice(0, continuingCount).every((row, client) =>
        row.media.every((m, i) => slots[i].video || slots[i].screen || slots[i].owner >= continuingCount ||
          slots[i].owner === client || m.audible))) continuingMicsMs = elapsed()
    }
    await wait('sample', rows => {
      if (staged) observeMics(rows)
      return connected(rows)
    }, 'browser relay pairs')
    if (recovery) phaseMs.pairs = elapsed()
    const relayPairs = await operator('activate', { digest, labels: routes.map(s => s[0].sender) })
    assert.equal(relayPairs, count)
    const connectedMs = elapsed()
    await sampleRelay?.('connected-' + serial)
    if (staged) {
      // The two continuing senders may already have emitted the only
      // keyframe before the late listener was able to receive packets.
      const running = slots.flatMap((slot, i) => slot.video && slot.owner < 2 ? [i] : [])
      await Promise.all([operator('keyframes', running), startViewers(clients.slice(2), 2)])
    } else await startViewers(clients)
    const initial = clients.map((_, client) => initialPage(slots, client))
    const hidden = (i, client) => slots[i].video && !slots[i].screen && slots[i].owner !== client && !initial[client].includes(i)
    const ready = (state, client) => state.media.every((m, i) => hidden(i, client)
      ? !m.frames && !m.visible && !m.attached
      : m.frames && (slots[i].owner === client || (slots[i].video ? m.visible > 0 : m.audible)))
    // During initial playback, requesting every transceiver's WebRTC
    // report from every client on each poll competes with the media.
    // Still require simultaneous full observations for the baseline.
    let start
    const readyAt = elapsed()
    let lastProgress = -Infinity
    await wait(workers ? 'playback' : 'sample', async values => {
      observeMics(values)
      if (workers && elapsed() - lastProgress >= 1000) {
        lastProgress = elapsed()
        console.error('Playback markers ' + JSON.stringify({ serial, ms: lastProgress - readyAt,
          ready: values.filter(ready).length, ...playbackMarkers(values) }))
      }
      const missing = new Set()
      for (const [client, row] of values.entries()) for (const [i, value] of row.media.entries()) {
        if (slots[i].video && slots[i].owner !== client && value.frames > 3 && !value.visible) missing.add(i)
      }
      if (missing.size) await operator('keyframes', [...missing])
      if (!values.every(ready)) return false
      start = workers ? await all('sample') : values
      return start.every(ready)
    }, 'signed audio and pictures')
    const mediaMs = Math.round(performance.now() - since)
    assert.equal(routeResamples.length, count)
    assert(routeResamples.every(n => Number.isSafeInteger(n) && n >= 0 && n <= 4))
    return { slots, start, relayPairs, routeResamples, permit, audience, lease, signedAnswers: answers.length,
      connectedMs, continuingMicsMs, mediaMs, digest, phaseMs, select }
  }
  const { start, slots, relayPairs, routeResamples, signedAnswers, permit, audience, lease, digest, select } = await connect(joined, 1, performance.now())
  const checkAdverts = (withdrawn = []) => until('adverts', rows => rows.every(row =>
    row.length === slots.length && row.every((value, i) => value === (!withdrawn.includes(i) ? 'live'
      : !slots[i].video && !slots[i].screen ? 'muted' : 'absent'))), 'capture reflected in room presence')
  await checkAdverts()
  const initial = pages.map((_, client) => initialPage(slots, client))
  const expected = slots.map(({ owner, video, screen }, i) => initial.map((page, client) =>
    client !== owner && (!video || screen || page.includes(i))))
  const cameras = slots.flatMap((slot, i) => slot.video && !slot.screen ? [i] : [])
  const latest = new Map()
  const controlStart = performance.now()
  if (automatic) {
    await Promise.all(pages.map((page, viewer) => page.exposeFunction('trialSelection', async update => {
      assert.deepEqual(Object.keys(update).sort(), ['ids', 'sequence'])
      const { sequence: seq, ids } = update
      const result = await select(viewer, seq, ids)
      assert(result)
      latest.set(viewer, { seq, ids, result })
      selections.push({ viewer, seq, count: ids.length, ms: Math.round(performance.now() - controlStart) })
    })))
    await all('follow')
  }
  async function choose(viewer, seq, ids, update, navigation) {
    const requested = update ?? await call(pages[viewer], 'cameraPage', navigation ?? ids)
    if (!automatic) {
      assert.deepEqual(requested, { sequence: seq, ids })
      return select(viewer, seq, ids)
    }
    const start = performance.now()
    while ((latest.get(viewer)?.seq ?? 0) < seq && performance.now() - start < 2000) await delay(10)
    const change = latest.get(viewer)
    assert(change && change.seq === seq && JSON.stringify(change.ids) === JSON.stringify(ids),
      'Full page unavailable during local adaptation')
    return change.result
  }
  await all('continuity', 'reset')
  await sampleRelay?.('steady-start')
  await operator('reset', 'steady')
  const loop = monitorEventLoopDelay({ resolution: 10 })
  loop.enable()
  const steadyAt = performance.now()
  context.steadyAt = performance.timeOrigin + steadyAt
  if (audioWindowMs) presenceTrace = signalling.observePresence(steadyAt)
  const endPauses = loopPauses(steadyAt)
  const renewals = soak ? Math.floor(seconds / 120) : 1
  let previous = roomKeeper ? lease : permit
  const waitUntil = ms => delay(Math.max(0, steadyAt + ms - performance.now()))
  for (let n = 1; n <= renewals; n++) {
    // Keep the keeper renewal between client restarts. The prior permit
    // must still be within its lifetime for the stale decision check.
    await waitUntil(soak ? (n - .5) * 120_000 : seconds * 500)
    const later = Math.floor(Date.now() / 1000)
    const renewal = roomKeeper ? await call(pages[0], 'renewMeeting', Array.from(authoritySk))
      : signRtpPlan(node, audience, authoritySk, later, later + 270)
    if (roomKeeper) {
      assert.deepEqual(Object.keys(renewal).sort(), ['digest', 'expires', 'operator'])
      assert(renewal.digest === digest && renewal.operator === operatorKey && renewal.expires > lease.expires)
    }
    const nextLease = roomKeeper ? renewal : projectRtpRoutes(node, audience, renewal, later).lease
    assert.equal(await operator('permit', nextLease), true)
    assert.equal(await operator('permit', { ...nextLease, expires: previous.expires }), false)
    if (!roomKeeper) await call(pages[0], 'distribute', sealRtpDecisions(node, audience, renewal, authoritySk))
    await until('status', rows => rows.every(row => row.renewals === n), 'signed renewal')
    if (roomKeeper) {
      const age = await call(pages[0], 'staleMeeting', Array.from(authoritySk))
      assert(Number.isSafeInteger(age) && age >= 0 && age < 210)
      desk.proof.olderPermitAgeSeconds = age
    } else await call(pages[0], 'distribute', sealRtpDecisions(node, audience, previous, authoritySk))
    await until('status', rows => rows.every(row => row.stale === n && row.renewals === n), 'stale permit refusal')
    previous = renewal
    if (roomKeeper) desk.proof.keeperRenewal = true
    if (soak) {
      const audio = (await all('continuity', 'report')).flat()
      const pictures = await all('sample')
      const charts = (await all('charts', Object.assign({}, ...await all('references')))).flat()
      const elapsedMs = Math.round(performance.now() - steadyAt)
      const operatorRenewals = await operator('renewed').catch(error => {
        console.error('Interrupted checkpoint ' + JSON.stringify({
          elapsedMs, approvals: n, restarts, clientConsent: pictures.map(row => row.consent),
          quietMs: Math.max(...audio.map(r => r.longestMs)),
          pictureMs: Math.max(...pictures.flatMap(row => row.media.map(m => m.pictureGapMs ?? 0))),
          selected: pictures.map(row => row.relay), states: pictures.map(row => row.state),
        }))
        throw error
      })
      if (operatorRotation) assert.deepEqual(operatorRenewals, restarts)
      const sample = {
        elapsedMs, approvals: n, restarts: [...restarts], operatorRenewals, clientConsent: pictures.map(row => row.consent),
        renderMs: Math.round(Math.min(...audio.map(r => r.samples)) / 48),
        quietMs: Math.max(...audio.map(r => r.longestMs)),
        pictureMs: Math.max(...pictures.flatMap(row => row.media.map(m => m.pictureGapMs ?? 0))),
        minChartScore: Math.floor(Math.min(...charts) * 1000) / 1000,
      }
      checkpoints.push(sample)
      assert(pictures.every(row => row.relay && row.state === 'connected' && row.media.every(m => m.frames && !m.rejected)),
        'Client media checkpoint ' + JSON.stringify(pictures.map(row => ({
          relay: row.relay, state: row.state, media: row.media.map(m => [m.frames, m.rejected]),
        }))))
      assert(audio.length === 10 && charts.length === 4 && sample.minChartScore >= .9 && sample.renderMs >= elapsedMs * .95,
        'Incomplete sustained media ' + JSON.stringify(checkpoints))
      // Keep full timing evidence through an interruption. Still apply
      // the same strict thresholds to the complete steady interval below.
    }
  }
  // The private desk must sign the departing device's revocation too.
  if (!rejoin && !desk) authoritySk.fill(0)
  if (soak) await waitUntil(seconds * 1000)
  else await delay(seconds * 500)
  loop.disable()
  const controllerPauses = endPauses()
  await sampleRelay?.('steady-end')
  const timeline = await all('timeline')
  const { states, transmit, ...operatorStats } = await operator('measure')
  if (workers) {
    assert.equal(operatorStats.workers.length, workers)
    assert(operatorStats.workers.every(w => w.writes > 0 && w.skipped === 0))
    assert.equal(operatorStats.workers.reduce((n, w) => n + w.writes, 0),
      states.flatMap(s => s.copies).reduce((a, b) => a + b, 0), 'Inconsistent worker delivery counts')
  }
  const micPacketRates = states.flatMap((s, i) => slots[i].video || slots[i].screen ? [] :
    [Math.round(s.input * 10000 / operatorStats.elapsedMs) / 10])
  if (micPacketMs !== 20) {
    console.error('Microphone packets per second ' + JSON.stringify(micPacketRates))
    const expectedRate = 1000 / micPacketMs
    assert(micPacketRates.length === size && micPacketRates.every(rate => rate >= .95 * expectedRate && rate <= 1.05 * expectedRate),
      'Requested microphone packet interval was not observed')
  }
  const audioClockSkewMs = states.flatMap((s, i) => slots[i].video ? [] : [s.clockSkewMs])
  assert(audioClockSkewMs.every(Number.isFinite))
  const payload = { ...operatorStats, audioClockSkewMs, controllerPauses, bytesIn: states.reduce((n, s) => n + s.bytesIn, 0),
    bytesOut: states.reduce((n, s) => n + s.bytesOut, 0), uploads: pages.map((_, i) =>
      states.reduce((n, s, j) => n + (slots[j].owner === i ? s.bytesIn : 0), 0)) }
  // Keep the same source, operator, receiver and playout measurements
  // when a listener has already reacted to pressure. A smaller page
  // cannot qualify the requested full gallery.
  const checks = (await all('continuity', 'report')).flatMap((rows, client) => rows.map(r => ({ ...r, client })))
  const end = await all('confirmedSample')
  const timings = checks.map(({ index, client, longestMs, endMs }) => {
    const m = end[client].media[index], previous = start[client].media[index]
    return { index, client, sourceGapMs: end[slots[index].owner].media[index].gapMs,
      operatorGapMs: Math.round(states[index].gap), operatorEndMs: states[index].gapEndMs, listenerGapMs: m.gapMs, listenerEndMs: m.atMs, longestMs, endMs,
      lost: m.lost - previous.lost, concealed: m.concealed - previous.concealed }
  })
  const peak = key => Math.max(...timings.map(t => t[key]))
  const gaps = { source: peak('sourceGapMs'), operator: peak('operatorGapMs'), listener: peak('listenerGapMs'),
    operatorLoop: operatorStats.operatorLoopMs, controllerLoop: Math.round(loop.max / 1e6) }

  assert.equal(checks.length, slots.length / 2 * (size - 1))
  const longestQuietMs = Math.max(...checks.map(c => c.longestMs))
  const minRenderMs = Math.round(Math.min(...checks.map(c => c.samples)) / 48)
  const reduced = automatic && selections.length > 0
  assert(!reduced && minRenderMs >= seconds * 950 && longestQuietMs <= 150,
    (reduced ? 'Full page reduced in steady interval ' : 'Audio discontinuity ') +
    JSON.stringify({ galleryLimit, minRenderMs, longestQuietMs, gaps, ...(reduced && { selections }),
      operator: { elapsedMs: payload.elapsedMs, cpuMs: payload.cpuMs, rssMiB: payload.rssMiB,
        bytesIn: payload.bytesIn, bytesOut: payload.bytesOut },
      timings, timeline, transmit, consent: operatorStats.consent, controllerPauses, operatorPauses: operatorStats.operatorPauses }))
  assert.equal(payload.bytesOut, states.reduce((sum, row, i) =>
    sum + row.bytesIn * expected[i].filter(Boolean).length, 0), 'Incorrect fan-out on first page')
  const rotation = rotate ? await all('rotation') : undefined
  if (rotate) {
    assert.deepEqual(restarts, pages.map(() => rotate))
    assert.deepEqual(await operator('renewed'), pages.map(() => operatorRotation ? rotate : 0))
    assert.deepEqual(rotation, pages.map(() => ({ rotations: rotate, refreshed: rotate, failure: false })))
    assert.equal(await operator('connected'), size)
  }
  const relayProtocols = end.map(row => row.relayProtocol)
  assert.deepEqual(relayProtocols, pages.map((_, i) => i >= localCount ? 'tcp' : 'udp'))
  let maxPictureGapMs = 0
  for (const [client, row] of end.entries()) {
    assert(row.relay && row.state === 'connected')
    for (const [i, m] of row.media.entries()) {
      assert.equal(m.rejected, 0)
      if (slots[i].owner !== client && !expected[i][client]) {
        assert(!m.frames && !m.attached && !m.visible, 'Hidden video received on first page')
        continue
      }
      assert(m.frames > start[client].media[i].frames, 'No signed frame progress')
      if (client === slots[i].owner) continue
      if (slots[i].video) {
        maxPictureGapMs = Math.max(maxPictureGapMs, m.pictureGapMs)
        assert(m.visible > start[client].media[i].visible, 'Picture stalled')
        if (slots[i].screen) assert.equal(m.width, 1280, 'Presentation resolution dropped')
      }
      else assert(m.audible, 'Missing audio marker')
    }
  }
  // Per-layer maxima can come from different times. Include the end of
  // each gap and the actual renewal timeline, without addresses or SDP.
  const pictures = end.flatMap((row, client) => row.media.flatMap((m, i) => {
    const { owner, video, screen } = slots[i]
    if (!video || !expected[i][client]) return []
    const source = end[owner].media[i]
    return [{ i, client, owner, screen, gap: m.pictureGapMs, displayEndMs: m.pictureEndMs,
      received: m.gapMs, receiverEndMs: m.atMs, sent: source.gapMs, senderEndMs: source.atMs,
      operator: Math.round(states[i].gap), operatorEndMs: states[i].gapEndMs,
      lost: m.lost - start[client].media[i].lost, visible: m.visible - start[client].media[i].visible,
      keys: m.keys, decoded: m.decoded }]
  }))
  const traffic = states.map((state, i) => {
    assert(state.input > 0 && state.copies.every((n, j) => n === (expected[i][j] ? state.input : 0)))
    return state.input
  })
  if (remoteEndpoints.length) {
    const model = siteTraffic(localCount, expected, states.map(s => s.bytesIn))
    assert.equal(model.primary, payload.bytesOut)
    payload.sitePayloadBytes = model
    console.error('Site payload ' + JSON.stringify({ elapsedMs: payload.elapsedMs, ...model }))
  }
  if (maxPictureGapMs > 500) console.error(JSON.stringify({ pictures, timeline, transmit, longestQuietMs,
    rotation, stagger, consent: operatorStats.consent, controllerPauses, operatorPauses: operatorStats.operatorPauses }))
  assert(maxPictureGapMs <= 500, 'Picture stalled for ' + maxPictureGapMs + ' ms')
  const references = Object.assign({}, ...await all('references'))
  assert.equal(Object.keys(references).length, 2)
  const scores = (await all('charts', references)).flat()
  assert.equal(scores.length, 2 * (size - 1))
  const minChartScore = Math.floor(Math.min(...scores) * 1000) / 1000
  assert(minChartScore >= .9, 'Text chart overlap below 90%: ' + minChartScore)
  // First visit every remote camera, including publishers that had no
  // subscribers initially. Then leave the other viewers on their first
  // page during the impairment and manual selection checks.
  if (size - 1 > galleryLimit) checkpoints.push({ stage: 'first page', active: expected.flat().filter(Boolean).length,
    audioPaths: checks.length, pictures: pictures.length, minRenderMs, longestQuietMs, maxPictureGapMs, minChartScore })
  const observed = initial.map(page => new Set(page))
  const groupPageMs = []
  const allCameras = pages.map((_, client) => cameras.filter(i => slots[i].owner !== client))
  const groupSequences = pages.map(() => 1)
  function missedSound(i, client, before, after, forwarded, previousCopies) {
    const owner = slots[i].owner
    const prior = before[client].media[i], m = after[client].media[i]
    return { i, owner, client, quiet: m.quiet, offsetHz: m.offsetHz,
      packetsForwarded: forwarded[i].copies[client] - previousCopies,
      frames: m.frames - prior.frames, rejected: m.rejected - prior.rejected,
      samples: m.total - prior.total, lost: m.lost - prior.lost, concealed: m.concealed - prior.concealed,
      sourceGapMs: after[owner].media[i].gapMs, operatorGapMs: Math.round(forwarded[i].gap), listenerGapMs: m.gapMs,
      sourceEndMs: after[owner].media[i].atMs, operatorEndMs: forwarded[i].gapEndMs, listenerEndMs: m.atMs,
      ...(tracePath && { sourceOpenMs: after[owner].media[i].openMs, operatorOpenMs: forwarded[i].openMs, listenerOpenMs: m.openMs }) }
  }
  // Every intended sound path, including those that passed the marker.
  // A tone can survive while its receiver conceals part of the speech.
  const concealment = []
  function observeSound(before, after, label) {
    if (tracePath) context.samples = { before: before.map(r => r.at), after: after.map(r => r.at) }
    const paths = after.flatMap((row, client) => row.media.flatMap((m, i) => {
      const { owner, video } = slots[i], prior = before[client].media[i]
      if (video || owner === client || !(m.total > prior.total)) return []
      return [{ i, client, percent: 100 * (m.concealed - prior.concealed) / (m.total - prior.total), audible: m.audible }]
    }))
    const sorted = paths.map(p => p.percent).sort((a, b) => a - b)
    const pick = p => Math.round(10 * (sorted[Math.ceil(p * sorted.length) - 1] ?? 0)) / 10
    const over = paths.filter(p => p.percent > 5)
    concealment.push({ label, ms: Math.round(performance.now() - pagingAt), paths: paths.length, median: pick(.5), p95: pick(.95),
      max: pick(1), over5: over.length, sources: [...new Set(over.map(p => p.i))], missed: paths.filter(p => !p.audible).length })
    context.concealment = concealment
  }
  async function failSound(missing, selection, at) {
    context.missing = missing
    await saveTrace('missing sound')
    const reports = await all('continuity', 'report')
    const failures = missing.map(row => {
      const audio = reports[row.client].find(m => m.index === row.i)
      return { ...row, longestMs: audio?.longestMs, endMs: audio?.endMs }
    })
    assert.fail('Audio missing during page change ' + JSON.stringify({
      ...selection, steps, pageMs: Math.round(performance.now() - at), failures,
      worstQuietMs: Math.max(...reports.flat().map(m => m.longestMs)),
    }))
  }
  // During page changes, poll only the affected viewers' displayed
  // frames. Suppress additional keyframe requests for ready cameras.
  // The subsequent full samples and continuity checks still cover everyone.
  async function waitForPictures(clients, selections, label, previous) {
    await until('galleryFrames', async rows => {
      const pending = new Set()
      for (const [viewer, ids] of selections.entries()) for (const i of ids) {
        const count = rows[viewer][i]
        assert(Number.isSafeInteger(count) && count >= 0)
        const baseline = previous ? previous.media[i].visible : 0
        if (count < baseline + 3) pending.add(i)
      }
      if (pending.size) await operator('keyframes', [...pending])
      return pending.size === 0
    }, label, onPages(clients))
  }
  async function everyone(page) {
    const selection = allCameras.map(row => row.slice(page * galleryLimit, (page + 1) * galleryLimit))
    mark('all-page-' + page)
    const before = await all('sample')
    const at = performance.now()
    const changed = await Promise.all(pages.map(async (client, viewer) => {
      const ids = selection[viewer].map(i => slots[i].id)
      const change = await choose(viewer, ++groupSequences[viewer], ids, undefined, { index: page, size: galleryLimit })
      assert.deepEqual(change.fresh, selection[viewer])
      return change
    }))
    await waitForPictures(pages, selection, 'fresh pictures on every page')
    const elapsed = Math.round(performance.now() - at)
    assert(elapsed <= 2000, 'Group page recovery took ' + elapsed + ' ms')
    await delay(350)
    const after = await all('sample')
    const routes = await operator('snapshot')
    observeSound(before, after, 'all-page-' + page)
    const missing = []
    for (const [viewer, row] of after.entries()) {
      for (const i of allCameras[viewer]) {
        const m = row.media[i], prior = changed[viewer].copies[i][viewer]
        if (selection[viewer].includes(i)) {
          assert(m.attached && m.visible >= 3 && !m.rejected && routes[i].copies[viewer] > prior)
          observed[viewer].add(i)
        } else assert(!m.visible && !m.attached && routes[i].copies[viewer] === prior, 'Hidden camera during group page')
      }
      for (const [i, m] of row.media.entries()) {
        const { owner, video, screen } = slots[i]
        if (owner === viewer) continue
        const prior = before[viewer].media[i]
        if (m.rejected || (video && screen && !(m.visible > prior.visible))) {
          assert.fail('Group page rejected frames or stalled a presentation ' + JSON.stringify({
            page, viewer, i, owner, video, screen, rejected: m.rejected, visible: [prior.visible, m.visible],
            decoded: m.decoded - prior.decoded, frames: m.frames - prior.frames, lost: m.lost - prior.lost,
            sent: routes[i].copies[viewer] - changed[viewer].copies[i][viewer],
          }))
        }
        if (!video && !m.audible) missing.push(missedSound(i, viewer, before, after, routes, changed[viewer].copies[i][viewer]))
      }
    }
    if (missing.length) await failSound(missing, { page }, at)
    groupPageMs.push(elapsed)
    checkpoints.push({ stage: 'gallery', page, elapsed, cameras: selection.flat().length })
  }
  // Change only one viewer's page. Verify suppression at the forwarder,
  // recovery on decoded pictures, and continuous sound across changes.
  const pageStart = await all('sample')
  const steps = []
  const mark = step => steps.push({ step, ms: Math.round(performance.now() - pagingAt) })
  const pagingAt = performance.now()
  context.pagingAt = performance.timeOrigin + pagingAt
  await all('continuity', 'reset')
  loop.reset()
  loop.enable()
  await operator('reset')
  if (size - 1 > galleryLimit) {
    for (let page = 1; page * galleryLimit < size - 1; page++) await everyone(page)
    await everyone(0)
  }
  const visitedCameras = observed.reduce((n, row) => n + row.size, 0)
  assert.equal(visitedCameras, size * (size - 1))
  const viewer = size - 1
  const remote = cameras.filter(i => slots[i].owner !== viewer)
  const pageSize = Math.min(4, remote.length - 1)
  const pagesSeen = [], recoveryMs = []
  let seq = groupSequences[viewer]
  async function show(selected, update, navigation) {
    mark('cameras-' + selected.length)
    const ids = selected.map(i => slots[i].id)
    const before = await all('sample')
    const at = performance.now()
    const { fresh, copies } = await choose(viewer, ++seq, ids, update, navigation)
    if (fresh.length) {
      await waitForPictures([pages[viewer]], [fresh], 'page recovery', before[viewer])
      const elapsed = Math.round(performance.now() - at)
      assert(elapsed <= 2000, 'Page recovery took ' + elapsed + ' ms')
      recoveryMs.push(elapsed)
    }
    await delay(650)
    const after = await all('sample')
    const forwarded = await operator('snapshot')
    observeSound(before, after, 'cameras-' + selected.length)
    const missing = []
    for (const [i, { owner, video }] of slots.entries()) {
      for (const [client, row] of after.entries()) {
        if (owner === client) continue
        const hidden = client === viewer ? remote.includes(i) && !selected.includes(i) : !expected[i][client]
        if (hidden) {
          assert.equal(row.media[i].attached, false, 'Hidden camera still attached')
          assert.equal(row.media[i].visible, 0, 'Hidden camera still visible')
          assert.equal(forwarded[i].copies[client], copies[i][client])
          continue
        }
        assert(forwarded[i].copies[client] > copies[i][client])
        const m = row.media[i]
        if (video) {
          const prior = before[client].media[i]
          if (m.visible <= prior.visible) assert.fail('Visible video stalled during page change ' + JSON.stringify({
            i, client, viewer, seq, owner, screen: slots[i].screen, selected, visible: [prior.visible, m.visible],
            decoded: m.decoded - prior.decoded, frames: m.frames - prior.frames, rejected: m.rejected - prior.rejected,
            lost: m.lost - prior.lost, sent: forwarded[i].copies[client] - copies[i][client],
          }))
        }
        else if (!m.audible) {
          missing.push(missedSound(i, client, before, after, forwarded, copies[i][client]))
        }
      }
    }
    if (missing.length) await failSound(missing, { viewer, seq }, at)
    pagesSeen.push(selected.length)
  }
  // Independently check the viewer-local page calculation. The operator
  // only receives the resulting ordered publication ids.
  const fixed = pinPage ? [remote.at(-1)] : []
  const rest = pinPage ? remote.slice(0, -1) : remote
  const width = pageSize - fixed.length
  const first = [...fixed, ...rest.slice(0, width)]
  const visit = index => show([...fixed, ...rest.slice(index * width, (index + 1) * width)], undefined,
    { index, size: pageSize, ...(pinPage && { pin: slots[fixed[0]].id }) })
  for (let index = 0; index * width < rest.length; index++) await visit(index)
  await visit(0)

  let impairment
  if (automatic) {
    const base = selections.length
    const initial = (await call(pages[viewer], 'sample')).media[0]
    const ids = first.map(i => slots[i].id)
    async function expectCameraCount(count, timeout) {
      const since = performance.now()
      while (latest.get(viewer)?.seq === seq && performance.now() - since < timeout) await delay(40)
      const next = latest.get(viewer)
      assert(next?.seq === ++seq && JSON.stringify(next.ids) === JSON.stringify(ids.slice(0, count)),
        'Unexpected automatic page ' + JSON.stringify(selections.slice(base)))
      mark('automatic-' + count)
      const { fresh, copies } = next.result
      if (fresh.length) {
        await waitForPictures([pages[viewer]], [fresh], 'automatic page recovery')
        const elapsed = Math.round(performance.now() - controlStart) - selections.at(-1).ms
        assert(elapsed <= 2000, 'Slow automatic gallery recovery')
        recoveryMs.push(elapsed)
      }
      await delay(480)
      const [after, forwarded] = await Promise.all([all('sample'), operator('snapshot')])
      for (const [i, slot] of slots.entries()) for (const [client, row] of after.entries()) {
        if (slot.owner === client) continue
        const active = client !== viewer ? expected[i][client] :
          !slot.video || slot.screen || first.slice(0, count).includes(i)
        const m = row.media[i]
        assert.equal(forwarded[i].copies[client] > copies[i][client], active)
        if (slot.video) assert(active ? m.attached && m.visible > 0 : !m.attached && !m.visible)
        else assert(m.audible, 'Missing tone during automatic adaptation')
      }
      pagesSeen.push(count)
    }
    mark('loss-start')
    let packetsOmitted
    await operator('fault', viewer)
    try {
      if (pageSize > 1) await expectCameraCount(1, 8000)
      await expectCameraCount(0, 8000)
    } finally { packetsOmitted = await operator('fault', -1); mark('loss-end') }
    const cut = (await call(pages[viewer], 'sample')).media[0]
    assert(packetsOmitted > 0 && cut.concealed > initial.concealed, 'Missing audio concealment')
    for (let n = 1; n <= pageSize; n++) await expectCameraCount(n, 12000)
    const observations = await all('finishFeedback')
    assert(observations.every(n => n >= seconds - 1))
    const changes = selections.slice(base)
    assert(changes.every(r => r.viewer === viewer) && changes.length === pageSize + (pageSize === 1 ? 1 : 2),
      'Additional gallery pressure detected')
    impairment = { packetsOmitted, reportedLost: cut.lost - initial.lost, concealedSamples: cut.concealed - initial.concealed,
      updates: changes.map(r => r.count), automatic: true, observations, changes }
  } else if (impair) {
    let packetsOmitted
    const start = (await call(pages[viewer], 'sample')).media[0]
    const updates = [], feedbackSamples = []
    const ids = first.map(i => slots[i].id)
    async function feedback() {
      const { update, totals } = await call(pages[viewer], 'audioFeedback')
      feedbackSamples.push({ ms: Math.round(performance.now() - pagingAt), totals })
      if (!update) return
      const next = update.ids
      assert.deepEqual(next, ids.slice(0, next.length))
      await show(first.slice(0, next.length), update)
      updates.push(next.length)
    }
    await feedback()
    mark('loss-start')
    await operator('fault', viewer)
    try {
      for (let i = 0; i < 8 && updates.at(-1) !== 0; i++) {
        await delay(1000)
        await feedback()
      }
    } finally { packetsOmitted = await operator('fault', -1); mark('loss-end') }
    const cut = (await call(pages[viewer], 'sample')).media[0]
    assert(packetsOmitted > 0 && cut.concealed > start.concealed, 'Missing audio concealment')
    assert.deepEqual(updates, pageSize === 1 ? [0] : [1, 0], 'Missing audio-first camera reductions')
    for (let i = 0; i < pageSize * 5 + 6 && updates.at(-1) !== pageSize; i++) {
      await delay(1000)
      await feedback()
    }
    assert.equal(updates.at(-1), pageSize, 'Camera page did not recover ' + JSON.stringify({ updates, feedbackSamples }))
    impairment = { packetsOmitted, reportedLost: cut.lost - start.lost,
      concealedSamples: cut.concealed - start.concealed, updates, feedbackSamples }
  } else {
    // Feed a synthetic concealment trace to one viewer. The subscription
    // changes, media and playout observations use the real WebRTC path.
    const budget = new RtpCameraBudget(pageSize)
    let totalSamplesReceived = 0, concealedSamples = 0
    async function report(missed) {
      totalSamplesReceived += 48000
      concealedSamples += missed * 960
      if (budget.sample(new Map([['mic', { totalSamplesReceived, concealedSamples }]]))) {
        const visible = budget.visible(first.map(i => slots[i].id))
        await show(first.filter(i => visible.includes(slots[i].id)))
      }
    }
    await report(0)
    for (let i = 0; i < (pageSize > 1 ? 4 : 2); i++) await report(6)
    assert.equal(pagesSeen.at(-1), 0)
    for (let i = 0; i < pageSize * 5; i++) await report(0)
    assert.equal(pagesSeen.at(-1), pageSize)
  }
  await saveTrace('paging complete')
  const pageAudio = (await all('continuity', 'report')).flatMap((rows, client) => rows.map(r => ({ ...r, client })))
  loop.disable()
  const pageControllerLoopMs = Math.round(loop.max / 1e6)
  const { operatorLoopMs: pageOperatorLoopMs, states: pageStates } = await operator('measure')
  assert.equal(pageAudio.length, checks.length)
  const pageQuietMs = Math.max(...pageAudio.map(a => a.longestMs))
  const pageRenderMs = Math.round(Math.min(...pageAudio.map(a => a.samples)) / 48)
  const pageWallMs = Math.round(performance.now() - pagingAt)
  if (pageQuietMs > 150 || pageRenderMs < pageWallMs * .95) {
    const after = await all('sample')
    const failed = pageAudio.filter(a => a.longestMs > 150 || a.samples / 48 < pageWallMs * .95)
      .map(({ index, client, longestMs, endMs }) => {
        const m = after[client].media[index], prev = pageStart[client].media[index]
        return { index, client, longestMs, endMs, sourceGapMs: after[slots[index].owner].media[index].gapMs,
          operatorGapMs: Math.round(pageStates[index].gap), listenerGapMs: m.gapMs,
          lost: m.lost - prev.lost, concealed: m.concealed - prev.concealed }
      })
    assert.fail('Speech interruption while paging: ' + JSON.stringify({ pageQuietMs, pageRenderMs,
      pageWallMs, pageControllerLoopMs, pageOperatorLoopMs, impairment, steps, failed }))
  }
  let upload
  if (impairUpload) {
    // The listener impairment and page measurements are over. Test the
    // first publisher separately, including the camera of each bystander.
    const start = performance.now()
    const stages = []
    const elapsed = () => Math.round(performance.now() - start)
    async function waitForUpload(active, ceiling, timeout) {
      const end = performance.now() + timeout
      for (;;) {
        const [first, ...others] = await all('upload')
        const { mic, camera, screen } = first
        assert(mic.active && first['screen-audio'].active && screen.active && screen.scaleResolutionDownBy === 1)
        assert(others.every(row => row.camera.active && row.camera.maxBitrate === 200_000))
        const bitrate = camera.active ? camera.maxBitrate : 0
        if (stages.at(-1)?.bitrate !== bitrate || stages.at(-1)?.fps !== screen.maxFramerate)
          stages.push({ ms: elapsed(), bitrate, fps: screen.maxFramerate, lost: mic.lost })
        if (camera.active === active && bitrate === ceiling && screen.maxFramerate === (active ? 12 : 2)) return
        assert(performance.now() < end, 'Missing publisher response ' + JSON.stringify(stages))
        await delay(200)
      }
    }
    await waitForUpload(true, 200_000, 3000)
    await all('continuity', 'reset')
    await operator('uploadFault', true)
    let loss, paused
    try {
      await waitForUpload(false, 0, 30_000)
      assert(stages.some(r => r.bitrate === 120_000 && r.fps === 4))
      await checkAdverts([1])
      await delay(600)
      const before = await operator('snapshot')
      const pictures = await all('sample')
      await delay(1800)
      const after = await operator('snapshot')
      const current = await all('sample')
      assert.equal(after[1].input, before[1].input, 'Camera still uploading')
      for (const i of [0, 2, 3]) assert(after[i].input > before[i].input, 'Publisher stopped sound or presentation')
      let soundPaths = 0, screens = 0
      for (const [i, row] of current.entries()) {
        assert(row.relay)
        for (const [j, slot] of slots.entries()) {
          if (slot.owner === i || slot.video && !slot.screen) continue
          const now = row.media[j], prev = pictures[i].media[j]
          assert(now.frames > prev.frames && !now.rejected, 'Missing signed frame progress during camera pause')
          if (slot.video) {
            assert(now.width === 1280 && now.visible > prev.visible)
            screens++
          } else soundPaths++
        }
      }
      const scores = (await all('charts', Object.assign({}, ...await all('references')))).flat()
      assert(screens === 2 * (size - 1) && scores.length === screens && Math.min(...scores) >= .9)
      const audio = (await all('continuity', 'report')).flat()
      assert(soundPaths === (size + 2) * (size - 1) && audio.length === soundPaths)
      paused = { soundPaths, screens, input: after.slice(0, 4).map((r, i) => r.input - before[i].input),
        quietMs: Math.max(...audio.map(a => a.longestMs)), minChartScore: Math.floor(Math.min(...scores) * 1000) / 1000 }
    } finally { loss = await operator('uploadFault', false) }
    const clearedMs = elapsed()
    assert(loss.omitted > 0 && loss.omitted === Math.floor(loss.seen / 5))
    await waitForUpload(true, 200_000, 100_000)
    const back = stages.slice(stages.findIndex(r => r.bitrate === 0) + 1)
    assert(back.some(r => r.bitrate === 120_000 && r.fps === 4) && back.some(r => r.bitrate === 160_000 && r.fps === 8))
    await checkAdverts()
    const initial = await all('sample')
    await until('sample', rows => rows.slice(1).every((r, i) =>
      r.media[1].visible > initial[i + 1].media[1].visible && r.media[0].audible && r.media[2].audible), 'publisher recovery')
    const recovered = elapsed()
    upload = { loss, stages, paused, clearedMs, recovered }
    console.error('Publisher feedback ' + JSON.stringify(upload))
  }
  // Split an unavailable route from rejected signed frames. Keep
  // this failure report to fixture positions and aggregate counts.
  function assertReceivers(stage, rows) {
    const missingRelay = rows.flatMap((r, client) => r.relay ? [] :
      [{ client, state: r.state, ...r.unconfirmed, consent: r.consent }])
    const rejected = rows.flatMap((r, client) => r.media.flatMap((m, slot) =>
      m.rejected === 0 ? [] : [{ client, slot, count: m.rejected }]))
    assert(!missingRelay.length && !rejected.length,
      stage + ' ' + JSON.stringify({ missingRelay, rejected: rejected.slice(0, 16), tracks: rejected.length }))
  }
  // Check stop/restart of share sound and voice independently on the
  // original transceivers. In-flight media may drain before silence.
  const recoveries = [], restartDetails = []
  for (const index of [2, 0]) {
    const other = index === 2 ? 0 : 2
    await all('change', { index, active: false })
    await until('sample', rows => rows.slice(1).every(r => r.media[index].quiet && r.media[other].audible), 'independent audio stop')
    await checkAdverts([index])
    const stopped = (await operator('snapshot'))[index]
    await delay(250)
    const muted = (await operator('snapshot'))[index]
    assert(stopped.input > 0 && stopped.input === muted.input, 'Audio kept uploading during mute')
    assert((await all('sample')).slice(1).every(r => r.media[index].quiet && r.media[other].audible))
    if (soundProbe) await onPages(pages.slice(1))('armArrival', index)
    loop.reset()
    loop.enable()
    await operator('reset')
    const { controlMs, markersMs, audioMs } = await restartSound(index, other, 0)
    await checkAdverts()
    recoveries.push(audioMs)
    loop.disable()
    const measured = await operator('measure')
    const { restartGap, clockSkewMs, firstMs } = measured.states[index]
    if (soundProbe) await Promise.all(markersMs.map(async row => {
      Object.assign(row, await call(pages[row.client], 'arrival', index))
    }))
    restartDetails.push({ controlMs, firstOperatorMs: firstMs, markersMs, restartGap, clockSkewMs, mutedPackets: muted.input - stopped.input,
      operatorLoopMs: measured.operatorLoopMs,
      controllerLoopMs: Math.round(loop.max / 1e6) })
  }
  assert(recoveries.every(ms => ms <= 500), 'Audio restart above 500 ms: ' + JSON.stringify({ recoveries, restartDetails }))
  assertReceivers('Audio restart', await all('confirmedSample'))
  // Stop each presentation, including its own sound, independently. The
  // controller supplies the stop command and a test-only glyph reference.
  // No content matching is required in the actual signalling protocol.
  const replacements = []
  for (const [index, slot] of slots.entries()) {
    if (!slot.screen || !slot.video) continue
    const other = slots.findIndex((s, i) => i !== index && s.screen && s.video)
    const audio = index - 1
    const listeners = pages.filter((_, i) => i !== slot.owner)
    await all('continuity', 'reset')
    let beforeStop
    if (soundProbe) {
      await onPages(listeners)('startSoundSample', audio)
      await call(pages[slot.owner], 'probeStart', audio)
      await delay(200)
      beforeStop = await onPages(listeners)('endSoundSample', audio)
    }
    // Only the sender gets a command. Every receiver must detach the
    // stopped tile and silence its audio using signed room presence.
    const withdrawAt = performance.now()
    assert(await call(pages[slot.owner], 'slide', { index, active: false }))
    await until('sample', rows => rows.every((r, i) => i === slot.owner ||
      (!r.media[index].attached && !r.media[index].visible && r.media[audio].quiet)), 'receiver share withdrawal')
    const detachMs = Math.round(performance.now() - withdrawAt)
    await delay(250)
    const before = await all('sample')
    await checkAdverts([index, audio])
    const paused = await operator('snapshot')
    await delay(550)
    const after = await all('confirmedSample')
    const resumed = await operator('snapshot')
    assertReceivers('Share withdrawn ' + index, after)
    for (const i of [index, audio]) {
      assert(paused[i].input > 0, 'No presentation traffic before stop')
      assert.equal(resumed[i].input, paused[i].input, 'Stopped presentation still uploading')
    }
    for (const [i, row] of after.entries()) {
      if (i !== slot.owner) assert(row.media[audio].quiet && !row.media[index].attached && !row.media[index].visible)
      if (i !== slots[other].owner) {
        assert(row.media[other].visible > before[i].media[other].visible && row.media[other - 1].audible)
      }
    }
    const at = performance.now()
    await call(pages[slot.owner], 'slide', { index, active: true })
    const reference = (await call(pages[slot.owner], 'references'))[index]
    assert(reference && reference !== references[index])
    let refreshFailure
    const refresh = setInterval(() => operator('keyframes', [index]).catch(e => { refreshFailure = e }), 220)
    let minScore
    try {
      await operator('keyframes', [index])
      minScore = Math.min(...await Promise.all(listeners.map(page => call(page, 'freshSlide', { index, reference }))))
    } finally { clearInterval(refresh) }
    if (refreshFailure) throw refreshFailure
    const pictureMs = Math.round(performance.now() - at)
    assert(pictureMs <= 2000 && minScore >= .9, 'Presentation replacement missed target: ' + pictureMs)
    await Promise.all(listeners.map(page => call(page, 'armArrival', audio)))
    loop.reset()
    loop.enable()
    await operator('reset')
    const mic = slots.findIndex(s => s.owner === slot.owner && !s.video && !s.screen)
    const { controlMs, markersMs, audioMs } = await restartSound(audio, mic, slot.owner)
    loop.disable()
    const measured = await operator('measure')
    const restartLoopMs = measured.operatorLoopMs
    const firstOperatorMs = measured.states[audio].firstMs
    assert(Number.isFinite(firstOperatorMs))
    await Promise.all(markersMs.map(async row => {
      Object.assign(row, await call(pages[row.client], 'arrival', audio))
    }))
    const controllerLoopMs = Math.round(loop.max / 1e6)
    const uninterrupted = (await all('continuity', 'report')).flat().filter(r => r.index !== audio)
    const quietMs = Math.max(...uninterrupted.map(r => r.longestMs))
    const encoded = soundProbe ? await call(pages[slot.owner], 'probeStop', audio) : undefined
    if (soundProbe && (encoded?.incomplete || !encoded?.toneFrames))
      assert.fail('Incomplete audio observation ' + JSON.stringify(encoded))
    const restartGap = measured.states[audio].restartGap
    const clockSkewMs = [resumed[audio].clockSkewMs, measured.states[audio].clockSkewMs]
    const result = { encoded, index, detachMs, audioClockSkewMs, beforeStop, clockSkewMs, firstOperatorMs, restartGap, stoppedVideoPackets: resumed[index].input - paused[index].input, stoppedAudioPackets: resumed[audio].input - paused[audio].input, pictureMs, minScore, audioMs, quietMs, controlMs, markersMs, restartLoopMs, controllerLoopMs }
    await checkAdverts()
    assert(audioMs <= 500 && quietMs <= 150, 'Presentation change affected sound: ' + JSON.stringify(result))
    replacements.push(result)
  }
  assert.equal(replacements.length, 2)
  // Withdraw one device's monitor while every other source stays live.
  // Its own microphone must remain audible to every other listener.
  const played = slots.flatMap((s, i) => !s.video && s.owner !== viewer ? [i] : [])
  const voice = slots.findIndex(s => s.owner === viewer && !s.video && !s.screen)
  const changed = performance.now()
  assert(await call(pages[viewer], 'monitorOwner', false))
  const silent = rows => played.every(i => rows[viewer].media[i].quiet)
  const speaking = rows => rows.every((r, i) => i === viewer || r.media[voice].audible)
  const withdrawn = await until('confirmedSample', silent, 'monitor withdrawal')
  assertReceivers('Monitor withdrawn', withdrawn)
  const disableMs = Math.round(performance.now() - changed)
  await delay(250)
  const held = await all('sample')
  assert(silent(held) && speaking(held) && played.every(i =>
    held[viewer].media[i].frames > withdrawn[viewer].media[i].frames), 'Monitor isolation failed')
  const enabling = performance.now()
  assert(await call(pages[viewer], 'monitorOwner', true))
  // Use the same tone test without polling full WebRTC stats on every
  // transceiver while timing speech. Repeat the tone check with all
  // route and frame proofs immediately afterwards, and report both times.
  const resumed = rows => rows.length === size && speaking(rows) && played.every(i => rows[viewer].media[i].audible)
  await until(workers ? 'playback' : 'sample', resumed, 'monitor resumption')
  const enableMs = Math.round(performance.now() - enabling)
  const confirmation = await all('confirmedSample')
  const confirmedMs = Math.round(performance.now() - enabling)
  assertReceivers('Monitor resumed', confirmation)
  const monitorChange = { sounds: played.length, disableMs, enableMs, confirmedMs }
  assert(resumed(confirmation), 'Monitor did not stay audible: ' + JSON.stringify(monitorChange))
  assert(enableMs <= 500, 'Monitor resumption over 500 ms: ' + JSON.stringify(monitorChange))
  // The last guest leaves. Monitor one continuing speaker per listener
  // in a ring, and check every remaining microphone after the change.
  const arm = () => Promise.all(pages.slice(0, continuingCount).map((page, listener) => {
    const source = (listener + 1) % continuingCount
    const index = slots.findIndex(s => s.owner === source && !s.screen && !s.video)
    return call(page, 'arm', index)
  }))
  if (rejoin || forced) await arm()
  if (retain) await onPages(pages.slice(0, 2))('prepare')
  const guestPage = pages.at(-1)
  const guest = () => call(guestPage, 'incoming')
  const guestTracks = slots.filter(s => s.owner !== size - 1).length
  const prior = forced ? await guest() : undefined
  if (forced) {
    assert(await call(guestPage, 'queueLogin'))
    assert(!prior.closed && prior.state === 'connected' && prior.transports === 1)
    assert(prior.received.length === guestTracks && prior.received.every(([, n]) => n > 0), 'Missing guest baseline')
  }
  let retirement
  const atDeparture = performance.now()
  const survivors = onPages(pages.slice(0, continuingCount))
  if (forced) {
    // The guest neither agrees to leave nor sends a final roster update.
    // Revoke its node grant first, as in the room keeper's remove action.
    await desk.withdraw(size - 1)
    const participant = joined.at(-1).participant
    if (earlyWithdrawal) desk.proof.nodeWithdrawalMs = Math.round(performance.now() - atDeparture)
    const [next, denied, stopped] = await Promise.all([
      // Stop forwarding without waiting for a reply from the guest
      // or any survivor. Keep the old clients on the signed room path.
      call(pages[0], 'remove', { key: Array.from(authoritySk), participant }),
      call(guestPage, 'checkLogin'),
      earlyWithdrawal ? operator('withdraw', digest).then(proof => {
        assert(proof && proof.cleared === size * slots.length && proof.requests.length === slots.length)
        desk.proof.operatorClearedMs = Math.round(performance.now() - atDeparture)
        return proof
      }) : undefined,
    ])
    retirement = stopped
    assert(denied && desk.proof.lateLoginStatus === 403, 'Expected node to deny queued guest renewal')
    assert.equal(next, epoch + 1)
    await until('removed', rows => rows.every(Boolean), 'signed room removal', method => survivors(method, participant))
    desk.proof.removedDuringCall = true
  } else {
    await call(pages.at(-1), 'depart')
    if (desk) {
      await desk.withdraw(size - 1)
      if (!rejoin) authoritySk.fill(0)
    }
  }
  await until('retired', rows => rows.every(Boolean), 'revocation and playout teardown', forced ? survivors : all)
  const retirementMs = Math.round(performance.now() - atDeparture)
  const keyframeRequests = retirement?.requests ?? (await operator('snapshot')).map(r => r.requests)
  let afterRenewal
  const transitions = []
  let beforeDeparture
  if (rejoin || forced) {
    const ongoing = survivors
    const digests = new Set([digest])
    const ids = new Set(slots.map(s => s.id))
    for (const serial of forced ? [2] : [2, 3]) {
      const count = serial === 2 ? continuingCount : size
      if (serial === 3) {
        if (desk) await desk.admit(2, devices[2])
        await arm()
        if (retain) await ongoing('prepare')
      }
      const since = serial === 2 ? atDeparture : performance.now()
      const options = { call: callId, serial, removed: forced, publishOnApproval, readmitted: events && serial === 3 }
      const returning = serial === 3 ? await call(pages[2], 'next', options) : undefined
      if (returning) {
        assert.equal(returning.device, joined[2].device)
        assert.notEqual(returning.join, joined[2].join)
        await until('retired', rows => rows.every(Boolean), 'previous audience to stop', ongoing)
      }
      const stoppedMs = serial === 2 ? retirementMs : Math.round(performance.now() - since)
      const [continuing, cleared] = await Promise.all([
        ongoing('next', options), retirement?.cleared ?? operator('clear', retain ? 2 : 0),
      ])
      assert.equal(cleared, serial === 2 ? size * slots.length : retain ? 36 : 16)
      assert.deepEqual(continuing, joined.slice(0, continuingCount).map(m => forced ? { ...m, epoch: epoch + 1 } : m))
      const group = await connect(returning ? [...continuing, returning] : continuing, serial, since)
      assert(!digests.has(group.digest))
      if (earlyWithdrawal) assert.equal(await operator('withdraw', digest), false, 'Old withdrawal accepted')
      digests.add(group.digest)
      assert.equal(await select(0, 1, []), false, 'Old initial selection accepted')
      assert.equal(await select(0, 10000, []), false, 'Old gallery suspension accepted')
      if (serial === 2) assert.equal(await select(count, 1, []), false, 'Removed viewer still bound')
      for (const slot of group.slots) {
        assert(!ids.has(slot.id))
        ids.add(slot.id)
      }
      const each = onPages(pages.slice(0, count))
      const excluded = forced ? await guest() : undefined
      await each('continuity', 'reset')
      if (forced) {
        await verifyExclusion(guest, prior, excluded, continuing[0].epoch, desk.proof)
      } else await delay(1100)
      const audio = (await each('continuity', 'report')).flat()
      assert.equal(audio.length, group.slots.length / 2 * (count - 1))
      const quietMs = Math.max(...audio.map(r => r.longestMs))
      const renderMs = Math.round(Math.min(...audio.map(r => r.samples)) / 48)
      const sample = await each('confirmedSample')
      const sent = await operator('snapshot')
      const replacementProtocols = sample.map(r => r.relayProtocol)
      if (paired && split) assert.deepEqual(replacementProtocols, relayProtocols.slice(0, count))
      const coverage = { sounds: 0, screens: 0, cameras: 0, hiddenCameras: 0 }
      for (const [client, row] of sample.entries()) {
        assert(row.relay && row.state === 'connected')
        const page = initialPage(group.slots, client)
        for (const [i, m] of row.media.entries()) {
          assert.equal(m.rejected, 0)
          const before = group.start[client].media[i], slot = group.slots[i]
          if (client !== slot.owner && slot.video && !slot.screen && !page.includes(i)) {
            // A new epoch must start from an empty subscription, including
            // cameras which the old audience pinned or visited.
            assert(!m.frames && !m.attached && !m.visible && sent[i].copies[client] === 0,
              'Hidden camera leaked across audience change')
            coverage.hiddenCameras++
            continue
          }
          assert(m.frames > before.frames)
          if (client === slot.owner) continue
          assert(sent[i].copies[client] > 0)
          if (!slot.video) {
            assert(m.audible)
            coverage.sounds++
          } else {
            assert(m.visible > before.visible)
            if (slot.screen) {
              assert.equal(m.width, 1280)
              coverage.screens++
            } else coverage.cameras++
          }
        }
      }
      assert.deepEqual(coverage, { sounds: (count + 2) * (count - 1), screens: 2 * (count - 1),
        cameras: count * Math.min(count - 1, galleryLimit), hiddenCameras: count * Math.max(0, count - 1 - galleryLimit) })
      const scores = (await each('charts', Object.assign({}, ...await each('references')))).flat()
      assert.equal(scores.length, 2 * (count - 1))
      const minChartScore = Math.floor(Math.min(...scores) * 1000) / 1000
      if (!forced && !returning) assert(await call(pages[2], 'retired'))
      const { signedAnswers, relayPairs, connectedMs, continuingMicsMs, mediaMs } = group
      assert(Number.isFinite(continuingMicsMs))
      const listeners = await ongoing('outage')
      assert(listeners.every(r => r.signalMs > 500 && Math.abs(r.wallMs - r.renderMs) < r.wallMs * .05),
        'Incomplete transition observation ' + JSON.stringify(listeners))
      const transports = await each('transports')
      assert.deepEqual(transports, serial === 2 ? Array(continuingCount).fill(retain ? 1 : 2) :
        [retain ? 1 : 3, retain ? 1 : 3, 2])
      const observed = { count, cleared, coverage, transports, replacementProtocols, routeResamples: group.routeResamples, phaseMs: group.phaseMs, listeners, stoppedMs, signedAnswers, relayPairs, connectedMs, continuingMicsMs,
        mediaMs, renderMs, quietMs, minChartScore }
      assert(quietMs <= 150 && renderMs >= 1045 && minChartScore >= .9, JSON.stringify(observed))
      transitions.push(observed)
    }
    if (after) {
      // Force scheduled login changes on both retained connections after
      // the second audience change. Include the later selection recheck.
      assert.deepEqual(restarts, [0, 0, 0])
      await all('continuity', 'reset')
      const began = performance.now()
      await delay(24_000)
      const progress = await all('rotation')
      assert(!progress.some(r => r.failure), 'Post-handoff renewal ' + JSON.stringify(progress))
      await delay(41_000)
      const elapsedMs = Math.round(performance.now() - began)
      const changes = await all('rotation')
      const reports = (await all('continuity', 'report')).flat()
      const renderMs = Math.round(Math.min(...reports.map(r => r.samples)) / 48)
      const quietMs = Math.max(...reports.map(r => r.longestMs))
      const current = await all('sample')
      const scores = (await all('charts', Object.assign({}, ...await all('references')))).flat()
      const minChartScore = Math.floor(Math.min(...scores) * 1000) / 1000
      afterRenewal = { elapsedMs, changes, restarts, renderMs, quietMs, minChartScore, timeline: await all('timeline') }
      assert.deepEqual(restarts, [1, 1, 0])
      assert.deepEqual(changes, restarts.map(n => ({ rotations: n, refreshed: n, failure: false })))
      assert.equal(await operator('connected'), 3)
      assert(current.every((row, client) => row.state === 'connected' && row.relay &&
        row.media.every((m, i) => !m.rejected && m.frames && (slots[i].owner === client ||
          (slots[i].video ? m.visible : m.audible)))))
      assert(reports.length === 10 && renderMs >= elapsedMs * .95 && quietMs <= 150 &&
        scores.length === 4 && minChartScore >= .9, JSON.stringify(afterRenewal))
    }
    if (forced && roomTraffic) {
      beforeDeparture = roomTraffic()
      assert.equal(beforeDeparture.keeper.closed, false)
      assert.equal(signalling.logins(), size + 2, 'Unexpected signalling login before departure')
    }
    await call(pages[forced ? 0 : 2], 'depart')
    await until('retired', rows => rows.every(Boolean), 'retirement after recovery', forced ? survivors : all)
  }
  await operator('close')
  assert((await (forced ? survivors : all)('close')).every(Boolean))
  if (forced) await guestPage.close()
  if (desk) {
    const expectedLogins = size + (forced ? continuingCount : rejoin ? retain ? 1 : 5 : 0)
    assert.equal(desk.proof.memberLogins, expectedLogins)
    assert.equal(desk.proof.operatorLogins, expectedLogins)
    if (operatorRoom || forwarderGrant) {
      assert(desk.proof.operatorExcluded)
      await desk.retireOperator()
    }
  }
  const finalTraffic = roomTraffic?.()
  if (forced && finalTraffic) {
    assert.equal(signalling.logins(), size + 2, 'Unexpected signalling login during teardown')
    // These counters are an estimate on the authenticated loopback
    // adapter. Include the farewell and subscription close messages.
    assert.equal(finalTraffic.interrupted + finalTraffic.refused, 0, 'Interrupted or refused room signalling')
    assert.equal(finalTraffic.removedRejoinsDenied, finalTraffic.refusals['removed / login / access removed'] ?? 0)
    assert.equal(desk.proof.removals, 1)
    assert.equal(desk.proof.lateLoginStatus, 403)
    assertExclusion(desk.proof)
    assert.equal(finalTraffic.writers.length, 2)
    assert.deepEqual(finalTraffic.writers.map(row => row.wraps), [3 * (size - 1), 3 * (size - 2)])
    assert(Math.max(finalTraffic.keeper.peak, finalTraffic.otherMax, ...finalTraffic.writers.map(w => w.peak)) <= 120,
      'Exceeded the room signalling budget')
  }
  receipt = { pairedNode: desk ? desk.proof : undefined, roomTraffic: finalTraffic, beforeDeparture, routeResamples, chromium: browser.version(), electron: electronVersion, sprySha256: createHash('sha256').update(await readFile(binary)).digest('hex'),
    separate, micPacketMs, micPacketRates, publishSpacingMs, micFirst, concurrentLogins, prepareRelay, earlyWithdrawal, publishOnApproval, presenceSpreadMs: spread, localTiming, remoteClients: remoteEndpoints.length, separateTurnPorts: !!split?.turnPorts, privateRequests: true, delayed, pressure, rapid, stagger, pictures, retain, operatorRotation, afterRenewal, rotation, checkpoints, timeline, transmit, timings, privateDecisions: true, authenticatedDevices: signalling.count(), roomLogins: signalling.logins(), signedAnswers, transitions, renewed: size, clients: size, publications: slots.length, remoteDirections: slots.length * (size - 1), relayPairs, relayProtocols, payload, pageControllerLoopMs,
    galleryLimit, visitedCameras, groupPageMs, concealment, beforeFirstPage, pinPage, selectedDirections: expected.flat().filter(Boolean).length,
    roomCaptureConfirmed: true, upload, seconds, minRenderMs, longestQuietMs, gaps, maxPictureGapMs, minChartScore, pagesSeen, pageQuietMs, pageOperatorLoopMs, pageRenderMs, pageWallMs, impairment,
    incomingRtp: traffic, monitorChange, recoveryMs, audioRestartObservedMs: recoveries, restartDetails, keyframeRequests, withdrawn: size, retirementMs, replacements, pairedTone }
} catch (error) {
  try { await saveTrace(error.message.slice(0, 200)) } catch { /* Retain the trial error. */ }
  if (automatic) console.error('Viewer selections ' + JSON.stringify(selections))
  if (sampleRelay) {
    try { console.error('Relay counters ' + JSON.stringify(await sampleRelay('stopped'))) } catch { /* Retain the trial error. */ }
  }
  if (roomTraffic) console.error('Room traffic ' + JSON.stringify(roomTraffic()))
  if (context.concealment) console.error('Paging concealment ' + JSON.stringify(context.concealment))
  console.error('Host timing ' + JSON.stringify(pressure))
  if (heartbeat) {
    try { console.error('Operator timing ' + JSON.stringify(await heartbeat())) } catch { /* Operator already gone. */ }
  }
  // Preserve the original diagnosis even if teardown also fails.
  if (checkpoints.length) console.error('Steady checkpoints ' + JSON.stringify(checkpoints))
  console.error('Trial stopped:', error.message)
  throw error
} finally {
  if (presenceTrace) console.error('Presence trace ' + JSON.stringify(presenceTrace()))
  authoritySk.fill(0)
  clearInterval(sampler)
  http.close()
  const closed = await Promise.allSettled([browser?.close(), electron?.close(), ...children.map(stop => stop())])
  if (profile) await rm(profile, { recursive: true, force: true })
  if (closed.some(r => r.status === 'rejected')) {
    if (receipt) assert.fail('Fixture cleanup failed')
    console.error('Fixture cleanup also reported a failure')
  }
}

await delay(150)
assert(!process.getActiveResourcesInfo().some(r => r === 'UDPWrap' || r === 'TCPServerWrap'), 'Open fixture socket')
console.log(JSON.stringify(receipt))
