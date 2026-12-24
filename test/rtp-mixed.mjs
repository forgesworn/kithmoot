// Local cross-platform exercise. One Android participant and two independent
// web sessions. Both browser clients present a screen and a camera.
import { strict as assert } from 'node:assert'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, isAbsolute } from 'node:path'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, _electron } from '@playwright/test'
import { trialAudience } from './rtp-stage.keeper.mjs'
import { verifyExclusion } from './rtp-stage.exclusion.mjs'
import { localNodeRelay } from './rtp-stage.relay.mjs'
import { trialServer } from './rtp-stage.server.mjs'
import { buildGrant } from '../dist/src/group-grants.js'
import { projectRtpRoutes, rtpReceiverLayout } from '../dist/src/realtime/rtp-routing.js'
import { signRtpPlan } from '../dist/src/realtime/rtp-admission.js'
import { sealRtpDecisions } from '../dist/src/realtime/rtp-decision.js'

const hex = n => randomBytes(n).toString('hex')
const execute = (page, method, arg) => page.evaluate(({ method, arg }) => window.trial[method](arg), { method, arg })
export async function mixedPresenterPair(children) {
  const executablePath = process.env.RTP_ELECTRON_BINARY
  assert(executablePath && isAbsolute(executablePath), 'Supply an isolated packaged RTP test presenter')
  const http = await trialServer()
  const profile = await mkdtemp(join(tmpdir(), 'kithmoot-rtp-mixed-'))
  let browser, electron
  children.push(async () => {
    const child = electron?.process()
    const force = setTimeout(() => {
      if (child && child.exitCode === null && !child.signalCode) child.kill('SIGKILL')
    }, 5000)
    try {
      const closed = await Promise.allSettled([electron?.close(), browser?.close()])
      assert(closed.every(c => c.status === 'fulfilled'))
    } finally {
      clearTimeout(force)
      http.close()
      await rm(profile, { force: true, recursive: true })
    }
  })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  const origin = 'http://127.0.0.1:' + http.address().port
  browser = await chromium.launch({ args: ['--disable-audio-output', '--autoplay-policy=no-user-gesture-required'] })
  electron = await _electron.launch({ executablePath, args: ['--user-data-dir=' + profile],
    env: { HOME: profile, TMPDIR: profile, KITHMOOT_RTP_FIXTURE_ORIGIN: origin }, timeout: 18000 })
  const version = await electron.evaluate(({ app }) => app.isPackaged && process.versions.electron)
  assert(version)
  const pages = [await electron.firstWindow(), await browser.newPage()]
  await pages[0].waitForURL(origin + '/')
  await pages[1].goto(origin)
  for (const page of pages) await page.waitForFunction(() => !!window.trial, undefined, { timeout: 10000 })
  const all = (method, arg) => Promise.all(pages.map(page => execute(page, method, arg)))
  async function wait(method, ok, clients = pages, arg) {
    const start = performance.now()
    while (performance.now() - start < 12000) {
      const rows = await Promise.all(clients.map(page => execute(page, method, arg)))
      if (rows.every(ok)) return rows
      await delay(50)
    }
    throw Error('Mixed client timeout ' + method)
  }

  return async function run({ desk, devices, node, invitation, call, operator, operatorKey, issue, authoritySk,
    read, send, progress, samples }) {
    assert.equal(devices.length, 1)
    progress('mixed roster')
    // Preserve Android's position across both approvals. The fourth
    // guest never agrees to leave or sends a departure to the others.
    const guest = process.env.RTP_NATIVE_REMAIN === '1' ? await browser.newPage() : undefined
    if (guest) {
      await guest.goto(origin)
      await guest.waitForFunction(() => !!window.trial, undefined, { timeout: 10000 })
    }
    const publishOnApproval = process.env.RTP_PUBLISH_ON_APPROVAL === '1'
    const earlyWithdrawal = process.env.RTP_EARLY_WITHDRAWAL === '1'
    if (publishOnApproval) assert(earlyWithdrawal && process.env.RTP_PREPARE_RELAY === '1')
    if (earlyWithdrawal) assert(guest && desk && process.env.RTP_FORWARDER_GRANT === '1')
    const localPresenceTiming = process.env.RTP_LOCAL_PRESENCE === '1'
    const nativeTcp = process.env.RTP_NATIVE_TCP === '1'
    if (nativeTcp) assert(desk)
    const dropPicture = process.env.RTP_DROP_INITIAL_PICTURE === '1'
    const dropCamera = process.env.RTP_DROP_INITIAL_CAMERA === '1'
    assert(!(dropPicture || dropCamera) || guest)
    const initial = [...pages, null, ...guest ? [guest] : []]
    const web = initial.filter(Boolean)
    const ids = await Promise.all(initial.map(page => page ? execute(page, 'device') : devices[0]))
    assert.equal(new Set(ids).size, initial.length)
    const signalling = desk ? await desk.signalling(ids) : await localNodeRelay(node, ids)
    children.push(signalling.close)
    // Only the paired relay observes accepted proofs per device.
    // Record positions and counts, never their room-scoped keys.
    const admissions = []
    function checkAdmissions(serial, phase) {
      if (!desk) return
      const counts = ids.map(id => signalling.logins(id))
      admissions.push({ phase, counts })
      const expected = ids.map((_, i) => i === 0 ? serial + 1 : 1)
      assert.deepEqual(counts, expected, 'Unexpected room authentications ' + JSON.stringify(admissions))
    }
    send({ signalPort: Number(new URL(signalling.url).port), ...desk && await desk.native(2, devices[0]) })
    const issued = Math.floor(Date.now() / 1000)
    const joined = await Promise.all(initial.map(async (page, i) => {
      if (!page) return undefined
      const access = desk ? await desk.admit(i, ids[i], page) : {
        grant: buildGrant({ authoritySk, roomId: node.room, device: ids[i], server: new URL(node.origin).host,
          scopes: ['turn', 'relay-read', 'relay-write'], grantId: hex(16), createdAt: issued, expiration: issued + 7200 }),
        token: randomBytes(32).toString('base64url'),
      }
      return execute(page, 'identity', { node, ...access, call, operatorKey, url: signalling.url,
        invitation, pairedTone: false, heartbeatWindowMs: localPresenceTiming ? 8000 : 0 })
    }))
    const ready = JSON.parse(await read())
    assert(ready.listening && !ready.continuing)
    if (localPresenceTiming) assert.equal(ready.presenceWindowMs, 8000)
    await wait('present', n => n === ids.length, web)
    assert.equal(signalling.count(), ids.length)
    const roomKeeper = process.env.RTP_ROOM_KEEPER === '1'
    const delayed = process.env.RTP_DELAY_APPROVAL === '1'
    let keeper, first, members, decisions, releaseDecision
    if (roomKeeper) {
      assert(guest && desk && delayed)
      await execute(pages[0], 'inviteMeeting', { key: Array.from(authoritySk), devices: ids })
    } else {
      const round = { room: node.room, call, epoch: 0, serial: 1, nonce: hex(16), operator: operatorKey }
      keeper = trialAudience(node, round, ids, await execute(pages[0], 'roster'), joined, authoritySk)
      await execute(pages[0], 'distribute', keeper.challenges)
    }
    send({ challenged: true })
    await wait('status', row => row.invited === 1, web)
    await Promise.all(web.map((page, i) => execute(page, 'request', { presenter: i < 2 })))
    assert.equal(JSON.parse(await read()).requested, true)
    if (roomKeeper) {
      releaseDecision = signalling.holdNextWrap(2)
      first = await execute(pages[0], 'approveMeeting', Array.from(authoritySk))
      assert.deepEqual(Object.keys(first).sort(), ['digest', 'lease', 'sources'])
      // The keeper checks every join in its projection. The fixture
      // knows only the native device key and the browser identities.
      members = ids.map((device, i) => joined[i] ?? { device })
      desk.proof.keeperApproval = true
    } else {
      const plan = keeper.collect(await execute(pages[0], 'declarations'))
      members = plan.members
      const now = Math.floor(Date.now() / 1000)
      const permit = signRtpPlan(node, plan, authoritySk, now, now + 180)
      first = projectRtpRoutes(node, plan, permit, now)
      decisions = sealRtpDecisions(node, plan, permit, authoritySk)
      await execute(pages[0], 'distribute', delayed ? decisions.filter((_, i) => i !== 2) : decisions)
    }
    progress('mixed approval')
    async function connect({ digest, lease, sources }, group, serial, delayNative, removedAt) {
      const clients = group.filter(Boolean)
      const each = method => Promise.all(clients.map(page => execute(page, method)))
      assert.equal(sources.length, group.length)
      await wait('status', row => row.serial === serial, clients)
      assert.deepEqual(await each('layout'), clients.map(() => group.length * 2 + 4))
      if (delayNative) {
        // Android must authenticate early grants again on installation.
        await each('publish')
        if (roomKeeper) releaseDecision()
        else await execute(pages[0], 'distribute', decisions.slice(2, 3))
      }
      const staged = serial === 2
      const recovery = {}
      const elapsed = () => Math.round(performance.now() - removedAt)
      const preparing = staged && process.env.RTP_PREPARE_RELAY === '1'
      send({ approved: true })
      // Only prepare replacement peers after the signed decision and retirement.
      const prepared = preparing && await Promise.all(group.map(async (page, i) => {
        if (!page) return null
        const [member, ice] = await desk.logins(i)
        assert.equal(await execute(page, 'prepareRelay', member), true)
        return ice
      }))
      if (preparing) recovery.preparingRelayMs = elapsed()
      const publication = JSON.parse(await read())
      assert.equal(publication.published, true)
      const buffered = publication.buffered ?? 0
      if (staged && publishOnApproval) {
        // With per-device publication the Android decision can race the
        // grants. Its native inbox authenticates each sender on installation.
        assert(Number.isSafeInteger(buffered) && buffered >= 0 && buffered <= clients.length)
        recovery.earlyGrants = buffered
      } else assert.equal(buffered, delayNative ? clients.length : 0)
      progress('encrypted grants')
      if (!delayNative) await each('publish')
      await wait('status', row => row.automatic === (staged && publishOnApproval) &&
        row.accepted === group.length - 1 && row.rejected === 0, clients)
      checkAdmissions(serial, 'grants-' + serial)
      assert.equal(signalling.logins(), ids.length + serial)
      send({ published: true })
      progress('mixed offers')
      const offers = await Promise.all(group.map(async (page, i) => {
        if (!page) return null
        if (prepared) return { digest, offer: await execute(page, 'offer', null), ice: prepared[i] }
        const [member, ice] = desk ? await desk.logins(i) : await Promise.all([issue(), issue()])
        return { digest, offer: await execute(page, 'offer', member), ice }
      }))
      function exchange(method, data) {
        const wire = JSON.stringify(data)
        for (const { device, participant, join } of members)
          assert(![device, participant, join].some(id => id && wire.includes(id)))
        return operator(method, data)
      }
      async function activate(count) {
        const labels = sources.slice(0, count).map(s => s[0].sender)
        assert.equal(await operator('activate', { digest, labels }), count)
      }
      const select = (viewer, seq, ids) => operator('select',
        { viewer, digest, label: sources[viewer][0].sender, seq, ids })
      async function startBrowsers() {
        await Promise.all(group.map(async (page, viewer) => {
          if (!page) return
          const { sequence: seq, ids } = await execute(page, 'start')
          assert.equal(seq, 1)
          assert.deepEqual(ids, sources.flatMap((s, i) => viewer === i ? [] : [s[0].video.id]))
          assert(await select(viewer, seq, ids))
        }))
      }
      async function connectBrowsers(batch) {
        if (staged) recovery.offersReadyMs = elapsed()
        const answers = await exchange('open', { lease, offers: batch, sources })
        if (staged) recovery.answersReadyMs = elapsed()
        else send(answers[2])
        await Promise.all(group.map((page, i) => page && execute(page, 'answer', answers[i])))
        if (staged) recovery.presentersVerifiedMs = elapsed()
        // The browser now requires a selected relay pair before completing
        // its answer. Independently sample once before opening the ports.
        const reports = await each('sample')
        assert(reports.every(row => row.relay && row.state === 'connected'))
        if (staged) recovery.pairsCheckedMs = elapsed()
      }
      if (staged) {
        // Full replacement audience and fresh grants are mandatory. Only
        // the third transport can lag behind these two confirmed pairs.
        assert(guest && group.length === 3 && clients.length === 2)
        await connectBrowsers(offers.slice(0, 2))
        await activate(2)
        recovery.activatedMs = elapsed()
        await startBrowsers()
        recovery.presentersStartedMs = elapsed()
        progress('replacement presenters started')
      }
      const { gathered, network } = JSON.parse(await read())
      console.error(JSON.stringify({ gathered, network }))
      send({ recorded: true })
      const native = JSON.parse(await read())
      assert(native.digest === digest && native.label === sources[2][0].sender)
      assert(gathered.relays > 0 && gathered.other === 0)
      if (preparing) assert(Number.isSafeInteger(gathered.grantOverlapMs) && gathered.grantOverlapMs > 0)
      else assert.equal(gathered.grantOverlapMs, undefined)
      offers[2] = { digest, offer: { type: 'offer', sdp: native.sdp }, ice: desk ? await desk.operatorLogin() : await issue() }
      progress('mixed relay pairs')
      if (staged) send(await exchange('extend', offers[2]))
      else await connectBrowsers(offers)
      const verification = JSON.parse(await read())
      assert.equal(verification.verified, true)
      if (nativeTcp) {
        assert.equal(verification.relayProtocol, 'tcp')
        ;(desk.proof.nativeProtocols ??= []).push(verification.relayProtocol)
      }
      if (staged) {
        recovery.nativeVerifiedMs = elapsed()
        recovery.answerMs = verification.answerMs
        recovery.verifyMs = verification.verifyMs
        const hold = Number(process.env.RTP_NATIVE_HOLD_MS ?? 0)
        assert(Number.isSafeInteger(hold) && hold >= 0 && hold <= 2000)
        if (hold) await delay(hold)
        const rows = await operator('snapshot')
        assert.equal(rows.length, 10)
        const toNative = rows.slice(0, 8).reduce((n, row) => n + row.copies[2], 0)
        const fromNative = rows.slice(8).flatMap(row => row.copies).reduce((n, count) => n + count, 0)
        assert.equal(toNative, 0)
        assert.equal(fromNative, 0)
        const microphones = [rows[0].copies[1], rows[4].copies[0]]
        if (hold >= 1000) assert(microphones.every(n => n > 0))
        recovery.pending = { holdMs: hold, microphones, toNative, fromNative }
      }
      progress('operator route confirmation')
      if (staged && dropPicture) assert.equal(await operator('dropInitialPicture', { slot: 7, drop: true }), 0)
      if (staged && dropCamera) assert.equal(await operator('dropInitialPicture', { slot: 5, drop: true }), 0)
      await activate(group.length)
      if (desk) desk.proof.nativeVerified = serial
      if (staged) await operator('keyframes', [1, 3, 5, 7])
      else await startBrowsers()
      send({ confirmed: true })
      return { gathered, buffered, sources, recovery, select }
    }
    const { gathered, buffered, select: firstSelection } = await connect(first, initial, 1, delayed)
    let sources = first.sources, select = firstSelection, exclusion
    if (guest) {
      const firstPage = JSON.parse(await read())
      assert.equal(firstPage.seq, 1)
      assert.deepEqual(firstPage.ids, sources.flatMap((s, i) => i === 2 ? [] : [s[0].video.id]))
      assert(await select(2, firstPage.seq, firstPage.ids))
      send({ selected: true })
      let baseline = JSON.parse(await read())
      const initialFeedback = []
      // Three approved cameras followed by both approved presentations.
      // Never use an endpoint-supplied slot number directly.
      const pictures = [1, 5, 11, 3, 7]
      while (baseline.missingInitial !== undefined) {
        const wanted = baseline.missingInitial
        assert(initialFeedback.length < 3 && Array.isArray(wanted) &&
          wanted.length > 0 && wanted.length <= pictures.length && new Set(wanted).size === wanted.length &&
          wanted.every(i => Number.isSafeInteger(i) && i >= 0 && i < pictures.length))
        assert.equal(await operator('connected'), 4)
        const current = await operator('snapshot')
        initialFeedback.push({ wanted, copies: pictures.map(i => current[i].copies[2]) })
        await operator('keyframes', wanted.map(i => pictures[i]))
        send({ requested: true })
        baseline = JSON.parse(await read())
      }
      const { signed, decoded, sounds, pairStatus, counterCount, audioComplete } = baseline
      assert(['CONFIRMED', 'STATS_TIMEOUT', 'EMPTY_REPORT', 'NO_SELECTION', 'CONFLICT', 'NO_PAIR', 'UNSETTLED', 'MISSING_LOCAL', 'MISSING_REMOTE',
        'UNVERIFIED_LOCAL', 'UNVERIFIED_REMOTE'].includes(pairStatus))
      assert(Number.isSafeInteger(counterCount) && counterCount >= 0 && typeof audioComplete === 'boolean')
      if (pairStatus !== 'CONFIRMED' || !audioComplete || counterCount !== 5) {
        send({ removing: false })
        throw Error('Incomplete initial transport or sound evidence ' + JSON.stringify({ pairStatus, counterCount, audioComplete }))
      }
      assert(signed.length === 12 && signed.every(n => n > 0) &&
        decoded.length === 5 && decoded.every(n => n > 0) && sounds === 5,
        'Missing initial media ' + JSON.stringify({ signed, decoded, sounds, initialFeedback }))
      baseline.initialFeedback = initialFeedback
      const incoming = () => execute(guest, 'incoming')
      const prior = await incoming()
      assert(!prior.closed && prior.state === 'connected' && prior.transports === 1)
      assert(prior.received.length === 10 && prior.received.every(([, n]) => n > 0))
      assert(await execute(guest, 'queueLogin'))
      await Promise.all([execute(pages[0], 'arm', 4), execute(pages[1], 'arm', 0)])
      checkAdmissions(1, 'before-removal')
      progress('withdraw fourth guest')
      const start = performance.now()
      const controllerMs = {}
      async function mark(name, operation) {
        const result = await operation
        controllerMs[name] = Math.round(performance.now() - start)
        return result
      }
      async function presenters() {
        await mark('withdrawn', desk.withdraw(3))
        const participant = joined[3].participant
        const [epoch, denied, stopped] = await Promise.all([
          mark('epoch', execute(pages[0], 'remove', { key: Array.from(authoritySk), participant })),
          mark('refused', execute(guest, 'checkLogin')),
          earlyWithdrawal ? mark('cleared', operator('withdraw', first.digest)) : undefined,
        ])
        if (earlyWithdrawal) assert(stopped && stopped.cleared === 48 && stopped.requests.length === 12)
        assert(denied && desk.proof.lateLoginStatus === 403 && epoch === 1)
        await mark('removed', wait('removed', Boolean, pages, participant))
        await mark('retired', wait('retired', Boolean))
        const [continuing, cleared] = await Promise.all([
          mark('continuing', all('next', { call, serial: 2, removed: true, publishOnApproval })),
          stopped?.cleared ?? mark('cleared', operator('clear', 0)),
        ])
        assert.equal(cleared, 48)
        assert.deepEqual(continuing, joined.slice(0, 2).map(m => ({ ...m, epoch })))
        await mark('present', wait('present', n => n === 3))
        // Native has an existing addressed inbox. The fresh challenge can
        // wait there while the phone closes the old peer and renews access.
        // No replacement decision is possible without its signed response.
        checkAdmissions(1, 'after-removal')
        const projection = mark('decision', execute(pages[0], 'recover', Array.from(authoritySk)))
        projection.catch(() => {}) // Awaited below after the native request.
        return { epoch, cleared, projection }
      }
      send({ removing: true })
      const [message, { epoch, cleared, projection }] = await Promise.all([
        mark('nativeReady', read()), presenters(),
      ])
      const next = JSON.parse(message)
      assert(next.listening && next.continuing)
      const nativeMs = next.nativeMs
      const { request, ...milestones } = nativeMs
      assert.deepEqual(Object.keys(milestones).sort(), ['access', 'ack', 'committed', 'login', 'release', 'retired', 'roster'])
      assert.deepEqual(Object.keys(request).sort(), 'tls' in request ? ['headers', 'response', 'start', 'tls'] :
        ['headers', 'response', 'start'])
      assert([...Object.values(request), ...Object.values(milestones)].every(n => Number.isSafeInteger(n) && n >= 0))
      assert(nativeMs.roster <= request.start && request.start <= (request.tls ?? request.headers) &&
        (request.tls ?? request.start) <= request.headers && request.headers <= request.response &&
        request.response <= nativeMs.access)
      assert(nativeMs.retired <= nativeMs.release && nativeMs.release <= nativeMs.roster &&
        nativeMs.roster <= nativeMs.access && nativeMs.access <= nativeMs.login)
      progress('Android survivor approval')
      send({ challenged: true })
      assert.equal(JSON.parse(await read()).requested, true)
      // The keeper authenticates its writer for the new challenge.
      // Android confirming its request proves delivery of that challenge.
      checkAdmissions(2, 'replacement-challenge')
      const replacement = await projection
      assert.deepEqual(Object.keys(replacement).sort(), ['digest', 'lease', 'sources'])
      assert(replacement.digest !== first.digest && replacement.lease.expires <= first.lease.expires)
      const old = new Set(rtpReceiverLayout(sources).slots.map(slot => slot.id))
      assert(rtpReceiverLayout(replacement.sources).slots.every(slot => !old.has(slot.id)))
      const refreshed = await connect(replacement, initial.slice(0, 3), 2, false, start)
      if (earlyWithdrawal) assert.equal(await operator('withdraw', first.digest), false, 'Old withdrawal accepted')
      sources = refreshed.sources
      select = refreshed.select
      assert.equal(await firstSelection(2, 10000, []), false, 'Old gallery suspension accepted')
      const confirmedMs = Math.round(performance.now() - start)
      // Measure while Android starts producing its replacement camera.
      // Holding its first page reply would introduce an artificial stall.
      exclusion = verifyExclusion(incoming, prior, await incoming(), epoch, desk.proof)
      exclusion.catch(() => {}) // Awaited with the first replacement sample.
      desk.proof.survivors = { baseline, earlyWithdrawal, publishOnApproval, controllerMs, nativeMs, cleared, confirmedMs, gathered: refreshed.gathered, ...refreshed.recovery }
    }
    const confirmAdverts = (mic, camera = 'live') => wait('adverts', row => row.length === 10 &&
      row.every((value, i) => value === (i === 8 ? mic : i === 9 ? camera : 'live')))
    const cameras = sources.slice(0, 2).map(rows => rows[0].video.id)
    const pinned = cameras.slice().reverse()
    let references
    if (nativeTcp) {
      assert.deepEqual(desk.proof.nativeProtocols, guest ? ['tcp', 'tcp'] : ['tcp'])
      await desk.sampleRelay('before-pages')
    }
    for (let phase = 0; phase < 3; phase++) {
      const page = JSON.parse(await read())
      assert.equal(page.phase, phase)
      assert.equal(page.seq, phase + 1)
      assert.deepEqual(page.ids, [cameras, cameras.slice(1), pinned][phase], 'Unexpected page')
      assert.equal(await operator('connected'), 3)
      assert(await select(2, page.seq, page.ids))
      if (!phase) {
        await confirmAdverts('live')
        references = Object.assign({}, ...await all('references'))
        assert.deepEqual(Object.keys(references), ['3', '7'])
      }
      progress('mixed page ' + phase)
      const start = await operator('snapshot')
      const before = await all('sample')
      const measuring = performance.now()
      const pictureFeedback = !!guest && phase === 0
      let omittedPicturePackets = 0, omittedCameraPackets = 0
      // Screen positions remain 0 and 1. Admit requests only for the
      // two shares and cameras the listener has actually selected.
      const visible = [3, 7, ...[1, 5].filter((_, i) => page.ids.includes(cameras[i]))]
      const feedback = []
      send({ ready: true, charts: [references[3], references[7]], pictureFeedback })
      let response = JSON.parse(await read())
      while (response.missingPictures !== undefined) {
        const wanted = response.missingPictures
        assert(pictureFeedback && feedback.length < 3 && Array.isArray(wanted) &&
          wanted.length > 0 && wanted.length <= visible.length && new Set(wanted).size === wanted.length &&
          wanted.every(i => Number.isSafeInteger(i) && i >= 0 && i < visible.length))
        assert.equal(await operator('connected'), 3)
        const current = await operator('snapshot')
        const sent = i => current[i].copies[2] - start[i].copies[2]
        feedback.push({ wanted, afterMs: Math.round(performance.now() - measuring),
          sounds: [0, 2, 4, 6].map(sent), pictures: [3, 7].map(sent), cameras: [1, 5].map(sent) })
        if (dropPicture && wanted.includes(1) && !omittedPicturePackets) {
          assert(sent(7) === 0 && sent(3) > 0 && [0, 2, 4, 6].every(i => sent(i) > 0))
          omittedPicturePackets = await operator('dropInitialPicture', { slot: 7, drop: false })
          assert(omittedPicturePackets > 0)
        }
        if (dropCamera && wanted.includes(3) && !omittedCameraPackets) {
          assert(sent(5) === 0 && sent(1) > 0 && [0, 2, 4, 6].every(i => sent(i) > 0))
          omittedCameraPackets = await operator('dropInitialPicture', { slot: 5, drop: false })
          assert(omittedCameraPackets > 0)
        }
        await operator('keyframes', wanted.map(i => visible[i]))
        send({ requested: true })
        response = JSON.parse(await read())
      }
      const { sample } = response
      const phaseMs = Math.round(performance.now() - measuring)
      const routesConfirmed = await operator('connected').then(n => n === 3, () => false)
      const states = await all('sample')
      const end = await operator('snapshot')
      if (nativeTcp) {
        const counters = await desk.sampleRelay('page-' + phase)
        const before = counters.at(-2), after = counters.at(-1)
        assert(after.streamForwardedBytes > before.streamForwardedBytes &&
          after.udpForwardedBytes > before.udpForwardedBytes, 'No mixed TURN/TCP and UDP traffic during page')
      }
      if (!phase && guest) {
        await exclusion
        const listeners = await all('outage')
        assert(listeners.every(r => r.signalMs > 500 && Math.abs(r.wallMs - r.renderMs) < r.wallMs * .05),
          'Incomplete transition observation ' + JSON.stringify(listeners))
        desk.proof.survivors.listeners = listeners
        // Preserve the admission and withdrawal observations even if a
        // later presentation or quality check fails.
        console.error(JSON.stringify({ replacement: desk.proof.survivors,
          closedOrFlatMs: desk.proof.exclusionMs, guestTransport: desk.proof.guestTransportAfter,
          refused: desk.proof.lateLoginStatus }))
        await guest.close()
      }
      const copies = end.map((r, i) => r.copies.map((v, j) => v - start[i].copies[j]))
      const browsers = states.map((row, i) => {
        const remote = row.media.flatMap((m, j) => {
          const owner = j < 4 ? 0 : j < 8 ? 1 : 2
          if (owner === i) return []
          const prior = before[i].media[j]
          return [{ j, signed: m.frames - prior.frames, rejected: m.rejected,
            ...(j % 2 ? { pictures: m.visible - prior.visible, width: m.width } :
              { audible: m.audible, generatedTone: j !== 8 }) }]
        })
        return { relay: row.relay, remote }
      })
      const overlap = (await all('charts', references)).flat().map(n => Math.floor(n * 1000))
      const pictureRequests = [3, 7].map(i => end[i].requests - start[i].requests)
      samples.push({ sample, copies, browsers, overlap, phaseMs, routesConfirmed, pictureRequests,
        feedback, omittedPicturePackets, omittedCameraPackets })
      if (dropCamera && !phase) assert(omittedCameraPackets > 0)
      if (dropPicture && !phase) assert(omittedPicturePackets > 0)
      assert.deepEqual(sample.pairStatus, ['CONFIRMED', 'CONFIRMED'])
      assert(routesConfirmed, 'Operator routes unconfirmed at end of page')
      assert.deepEqual(sample.relayConfirmed, [true, true], 'Android relay pair unconfirmed during page')
      assert(overlap.length === 2 && overlap.every(n => n >= 900), 'Browser chart overlap below 90 percent')
      assert(sample.charts.length === 2 && sample.charts.every(c =>
        c.hdFrames >= 3 && c.overlapPermille >= 900 && c.pointerPositions >= 3), 'Android chart or pointer stopped')
      assert.equal(sample.phase, phase)
      assert(sample.outAudio > 10 && sample.outVideo >= 5 && sample.audioFrames.length === 4 &&
        sample.audioFrames.every(n => n > 10))
      assert.deepEqual(sample.screenWidths, [1280, 1280])
      for (const list of [sample.signedVideo, sample.decodedVideo]) {
        assert.equal(list.length, 4)
        assert(list.every((n, i) => phase === 1 && i === 0 ? n === 0 : n >= 3))
      }
      for (const { relay, remote } of browsers) {
        assert(relay && remote.length === 6)
        for (const m of remote) {
          assert(m.signed > 0 && m.rejected === 0)
          if (m.j % 2) assert(m.pictures > 0)
          else if (m.generatedTone) assert(m.audible)
        }
      }
      for (const [i, row] of copies.entries()) {
        const owner = i < 4 ? 0 : i < 8 ? 1 : 2
        for (const [j, n] of row.entries()) assert(owner === j || (phase === 1 && i === 1 && j === 2) ? n === 0 : n > 0)
      }
      send({ recorded: true })
    }
    const uploadTrial = process.env.RTP_NATIVE_UPLOAD === '1'
    if (uploadTrial) assert(desk, 'Native publisher feedback needs the private room fixture')
    progress('Android audio feedback')
    assert.equal(JSON.parse(await read()).impaired, true)
    const pressure = { updates: [], reports: [], omitted: 0, pinnedSecond: true }
    samples.push({ pressure })
    let state = await operator('snapshot')
    let page = 2, impaired = true
    const started = performance.now()
    await operator('fault', 2)
    send({ ready: true })
    try {
      for (let second = 1; second <= 26; second++) {
        const { feedback: report } = JSON.parse(await read())
        const end = await operator('snapshot')
        const copies = end.map((s, i) => s.copies.map((n, j) => n - state[i].copies[j]))
        state = end
        pressure.reports.push({ second, atMs: Math.round(performance.now() - started),
          page, signed: report.sound, progress: report.progress, slides: report.slides,
          androidCameraPackets: [copies[1][2], copies[5][2]],
          otherCameraPackets: [copies[1][1], copies[5][0]] })
        assert.equal(report.second, second)
        assert(report.sound.length === 4 && report.sound.every(n => n >= 10))
        assert(report.slides.length === 2 && report.slides.every(n => n >= 3))
        assert(copies[1][1] > 0 && copies[5][0] > 0, 'Unimpaired viewer lost a camera')
        for (const index of [0, 1]) {
          const packets = copies[index * 4 + 1][2]
          assert(1 - index < page ? packets > 0 : packets === 0, 'Android camera packets did not follow the pin')
          for (const i of [0, 2, 3]) {
            const delivered = copies[index * 4 + i]
            assert(delivered[2] > 0 && delivered[1 - index] > 0)
          }
        }
        if (report.seq !== undefined) {
          assert.equal(report.seq, 4 + pressure.updates.length)
          page = report.ids.length
          assert(JSON.stringify(report.ids) === JSON.stringify(pinned.slice(0, page)), 'Invalid automatic page')
          assert.equal(page, [1, 0, 1, 2][pressure.updates.length], 'Unexpected feedback sequence')
          assert(await select(2, report.seq, report.ids))
          pressure.updates.push(page)
          if (page === 0) {
            pressure.omitted = await operator('fault', -1)
            impaired = false
          }
        }
        send({ recorded: true, uploadTrial })
        if (page === 2 && !impaired) break
      }
    } finally {
      if (impaired) pressure.omitted = await operator('fault', -1)
    }
    assert.deepEqual(pressure.updates, [1, 0, 1, 2])
    assert(pressure.omitted > 0 && pressure.reports.some(r => r.progress[0].concealed > 0))
    assert(pressure.reports.every(r => r.progress.length === 4 &&
      r.progress.every(p => p.samples > p.concealed && p.concealed >= 0 && p.signal === true)),
      'Expected four active Android audio decoders')
    // Native checks both cameras again for 30 ticks after recovery.
    let upload
    if (uploadTrial) {
      progress('Android publisher feedback')
      assert.equal(JSON.parse(await read()).uploadReady, true)
      upload = { stages: [], reports: [] }
      const stages = ['LOW', 'PAUSED', 'LOW', 'MEDIUM', 'NORMAL']
      const started = performance.now()
      const elapsed = () => Math.round(performance.now() - started)
      let previous = await operator('snapshot'), mode = 'NORMAL', quiet = 0, resumedViews
      await operator('nativeUploadFault', true)
      send({ ready: true })
      try {
        for (let second = 1; second <= 62; second++) {
          const { upload: row } = JSON.parse(await read())
          const next = await operator('snapshot')
          const delta = i => next[i].input - previous[i].input
          const report = { ...row, ms: elapsed(), voicePackets: delta(8), cameraPackets: delta(9) }
          upload.reports.push(report)
          previous = next
          assert(row.second === second && row.relay && row.voice >= 10 && report.voicePackets >= 10)
          assert(row.sounds.length === 4 && row.sounds.every(n => n >= 10))
          assert(row.slides.length === 2 && row.slides.every(n => n >= 3))
          if (row.mode !== mode) {
            assert.equal(row.mode, stages[upload.stages.length], 'Unexpected Android publisher feedback')
            mode = row.mode
            upload.stages.push({ mode, ms: report.ms, second, loss: row.loss })
            await confirmAdverts('live', mode === 'PAUSED' ? 'absent' : 'live')
            if (mode === 'NORMAL') resumedViews = (await all('sample')).map(r => r.media[9].visible)
            progress('Android camera ' + mode)
          } else if (mode === 'PAUSED') {
            // A response interval may still include the last in-flight packets.
            if (second - upload.stages.at(-1).second >= 2) {
              assert(row.camera === 0 && report.cameraPackets === 0, 'Paused camera still publishing')
              if (++quiet === 2) {
                upload.loss = await operator('nativeUploadFault', false)
                upload.clearedMs = elapsed()
                assert(upload.loss.omitted > 0 && upload.loss.omitted === Math.floor(upload.loss.seen / 5))
              }
            }
          } else if (row.camera > 0 && report.cameraPackets > 0 && upload.stages.length === stages.length) {
            assert(quiet >= 2 && row.loss >= upload.loss.omitted)
            // A blocked control socket cannot generate the next test image.
            // Compare successive native intervals before declaring recovery.
            const images = await all('sample')
            if (images.every((r, i) => r.relay && r.media[9].visible > resumedViews[i])) {
              upload.recoveredMs = elapsed()
              send({ recorded: true, complete: true })
              break
            }
          }
          if (second === 20 && upload.stages.length < 2)
            assert.fail('Android microphone loss not observed ' + JSON.stringify({ mode, loss: row.loss, voice: row.voice }))
          send({ recorded: true, complete: false })
        }
      } finally {
        if (!upload.loss) await operator('nativeUploadFault', false)
      }
      assert(upload.recoveredMs && upload.stages.length === stages.length)
    }
    const recovered = performance.now()
    progress('presentation withdrawal')
    assert.equal(JSON.parse(await read()).observing, true)
    const presentation = {}
    samples.push({ presentation })
    send({ observe: true })
    const stopping = performance.now()
    assert(await execute(pages[0], 'slide', { index: 3, active: false }))
    await wait('sample', (row, i) => !i || (!row.media[3].attached && !row.media[3].visible && row.media[2].quiet))
    presentation.browserDetachMs = Math.round(performance.now() - stopping)
    await wait('adverts', row => row.length === 10 && row.every((v, i) =>
      v === (i === 2 || i === 3 ? 'absent' : 'live')))
    const { observed } = JSON.parse(await read())
    presentation.observed = observed
    assert(observed.detachMs >= 0 && observed.pictures[0] === 0 && observed.pictures[1] > 0 &&
      observed.sound.length === 3 && observed.sound.every(n => n > 0), 'Native withdrawal and continuing media')
    const stopped = await operator('snapshot')
    const visible = (await execute(pages[0], 'sample')).media[7].visible
    await delay(480)
    const still = await operator('snapshot')
    presentation.stoppedPackets = [2, 3].map(i => still[i].input - stopped[i].input)
    assert.deepEqual(presentation.stoppedPackets, [0, 0])
    const other = await execute(pages[0], 'sample')
    assert(other.media[7].visible > visible && other.media[6].audible, 'Second presentation stopped')
    progress('presentation replacement')
    await execute(pages[0], 'slide', { index: 3, active: true })
    const reference = (await execute(pages[0], 'references'))[3]
    assert(reference && reference !== references[3])
    await operator('keyframes', [3])
    presentation.browserScore = await execute(pages[1], 'freshSlide', { index: 3, reference })
    assert(presentation.browserScore >= .9)
    const changes = await all('change', { index: 2, active: true, other: 0 })
    presentation.markerMs = changes[1].bothMs
    await confirmAdverts('live')
    send({ chart: reference })
    // Android requires a fresh choice after withdrawal. Request keyframes
    // again during the explicit reattachment window.
    for (let i = 0; i < 3; i++) {
      await delay(200)
      await operator('keyframes', [3])
    }
    const { replacement } = JSON.parse(await read())
    presentation.replacement = replacement
    assert.deepEqual(replacement.cleared, [1, 0])
    assert.deepEqual(replacement.signals, [true, true, true, true])
    assert(replacement.pictures.length === 2 && replacement.pictures.every(n => n >= 3))
    assert(replacement.charts.length === 2 && replacement.charts.every(c =>
      c.hdFrames >= 3 && c.overlapPermille >= 900 && c.pointerPositions >= 3), 'Replacement picture incomplete')
    send({ recorded: true })
    progress('independent Android role release')
    assert.equal(JSON.parse(await read()).released, true)
    await confirmAdverts('muted')
    const beforeMute = await operator('snapshot')
    send({ ready: true })
    const { mutedFrames } = JSON.parse(await read())
    const afterMute = await operator('snapshot')
    const packets = (i, j) => afterMute[i].copies[j] - beforeMute[i].copies[j]
    const roles = { mutedFrames, microphonePackets: [packets(8, 0), packets(8, 1)],
      cameraPackets: [packets(9, 0), packets(9, 1)], incomingSound: [0, 2, 4, 6].map(i => packets(i, 2)) }
    assert(roles.mutedFrames === 0 && roles.microphonePackets.every(n => n === 0) &&
      roles.cameraPackets.every(n => n > 0) && roles.incomingSound.every(n => n > 0), 'Audio role withdrawal')
    send({ recorded: true })
    const { resumedFrames } = JSON.parse(await read())
    await confirmAdverts('live')
    const resumed = await operator('snapshot')
    roles.adverts = ['live', 'muted', 'live']
    roles.resumedFrames = resumedFrames
    roles.resumedPackets = [0, 1].map(i => resumed[8].copies[i] - afterMute[8].copies[i])
    assert(resumedFrames > 0 && roles.resumedPackets.every(n => n > 0), 'Audio role recovery')
    const liveWithdrawal = process.env.RTP_LIVE_WITHDRAWAL === '1'
    if (liveWithdrawal) {
      assert(desk, 'Live guest removal requires a paired node')
      progress('withdraw Android while streaming')
      await desk.withdraw(2)
      send({ recorded: true, liveWithdrawal })
      // Let in-flight packets drain before comparing both directions. The
      // Android test keeps its lease locally valid and the operator keeps
      // sending. The private relay must enforce the signed withdrawal.
      assert.equal(JSON.parse(await read()).watching, true)
      const before = await operator('snapshot')
      const start = performance.now()
      send({ ready: true })
      const { incomingAdvanced, incomingTracks } = JSON.parse(await read())
      const after = await operator('snapshot')
      const elapsedMs = Math.round(performance.now() - start)
      const input = after.map((row, i) => row.input - before[i].input)
      const attempted = after.slice(0, 8).map((row, i) => row.copies[2] - before[i].copies[2])
      assert(elapsedMs >= 1100 && incomingTracks === 8 && incomingAdvanced === 0)
      assert(input.slice(0, 8).every(n => n > 0) && attempted.every(n => n > 0), 'Missing continuing source')
      assert.deepEqual(input.slice(8), [0, 0])
      desk.proof.liveWithdrawal = { elapsedMs, incomingTracks, incomingAdvanced, input, attempted }
    }
    send({ recorded: true })
    progress('mixed withdrawal')
    assert.equal(JSON.parse(await read()).retired, true)
    // A withdrawn device cannot be relied on to signal its departure.
    // Explicitly end the remaining test call after the transport check.
    if (liveWithdrawal) await execute(pages[0], 'depart')
    await wait('retired', Boolean)
    if (desk) {
      if (!liveWithdrawal) await desk.withdraw(2)
      assert.equal(desk.proof.memberLogins, guest ? 5 : 2)
      assert.equal(desk.proof.operatorLogins, guest ? 7 : 3)
      send({ withdrawn: true })
      const { refused } = JSON.parse(await read())
      assert(refused === 401 || refused === 403)
      desk.proof.nativeRenewalRefused = refused
    }
    const recoveryAndRetirementMs = Math.round(performance.now() - recovered)
    const cleared = await operator('clear', 0)
    assert.equal(cleared, 30)
    assert((await all('close')).every(Boolean))
    send({ complete: true })
    checkAdmissions(guest ? 2 : 1, 'end')
    return { pairedNode: desk ? desk.proof : undefined, localPresenceTiming, admissions, fixture: 'Android, packaged Electron and Chromium', chromium: browser.version(), electron: version,
      privateRequests: true, delayed, buffered, authenticatedDevices: signalling.count(), roomLogins: signalling.logins(), gathered,
      publications: 10, relayPairs: 3, recoveryAndRetirementMs, cleared, pressure, upload, roles, presentation, samples: samples.slice(0, 3) }
  }
}
