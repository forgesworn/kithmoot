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
import { localNodeRelay } from './rtp-stage.relay.mjs'
import { trialServer } from './rtp-stage.server.mjs'
import { buildGrant } from '../dist/src/group-grants.js'
import { projectRtpRoutes } from '../dist/src/realtime/rtp-routing.js'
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
  async function wait(method, ok) {
    const start = performance.now()
    while (performance.now() - start < 12000) {
      const rows = await all(method)
      if (rows.every(ok)) return rows
      await delay(50)
    }
    throw Error('Mixed client timeout ' + method)
  }

  return async function run({ desk, devices, node, invitation, call, operator, operatorKey, issue, authoritySk,
    read, send, progress, samples }) {
    assert.equal(devices.length, 1)
    progress('mixed roster')
    const ids = [...await all('device'), devices[0]]
    assert.equal(new Set(ids).size, 3)
    const signalling = desk ? await desk.signalling(ids) : await localNodeRelay(node, ids)
    children.push(signalling.close)
    send({ signalPort: Number(new URL(signalling.url).port), ...desk && await desk.native(2, devices[0]) })
    const issued = Math.floor(Date.now() / 1000)
    const joined = await Promise.all(pages.map(async (page, i) => {
      const access = desk ? await desk.admit(i, ids[i], page) : {
        grant: buildGrant({ authoritySk, roomId: node.room, device: ids[i], server: new URL(node.origin).host,
          scopes: ['turn', 'relay-read', 'relay-write'], grantId: hex(16), createdAt: issued, expiration: issued + 7200 }),
        token: randomBytes(32).toString('base64url'),
      }
      return execute(page, 'identity', { node, ...access, call, operatorKey, url: signalling.url,
        invitation, pairedTone: false })
    }))
    assert.equal(JSON.parse(await read()).listening, true)
    await wait('present', n => n === 3)
    assert.equal(signalling.count(), 3)
    const round = { room: node.room, call, epoch: 0, serial: 1, nonce: hex(16), operator: operatorKey }
    const keeper = trialAudience(node, round, ids, await execute(pages[0], 'roster'), joined, authoritySk)
    await execute(pages[0], 'distribute', keeper.challenges)
    send({ challenged: true })
    await wait('status', row => row.invited === 1)
    await all('request', { presenter: true })
    assert.equal(JSON.parse(await read()).requested, true)
    const plan = keeper.collect(await execute(pages[0], 'declarations'))
    const { members } = plan
    const now = Math.floor(Date.now() / 1000)
    const permit = signRtpPlan(node, plan, authoritySk, now, now + 180)
    const { digest, lease, sources } = projectRtpRoutes(node, plan, permit, now)
    progress('mixed approval')
    const decisions = sealRtpDecisions(node, plan, permit, authoritySk)
    const delayed = process.env.RTP_DELAY_APPROVAL === '1'
    await execute(pages[0], 'distribute', delayed ? decisions.slice(0, 2) : decisions)
    await wait('status', row => row.serial === 1)
    assert.deepEqual(await all('layout'), [10, 10])
    if (delayed) {
      // The two other endpoints publish before Android sees its own
      // approval. Android must authenticate again when installing.
      await all('publish')
      await execute(pages[0], 'distribute', decisions.slice(2))
    }
    send({ approved: true })
    const publication = JSON.parse(await read())
    assert.equal(publication.published, true)
    const buffered = publication.buffered ?? 0
    assert.equal(buffered, delayed ? 2 : 0)
    progress('encrypted grants')
    if (!delayed) await all('publish')
    await wait('status', row => row.accepted === 2 && row.rejected === 0)
    assert.equal(signalling.logins(), 5)
    send({ published: true })
    progress('mixed offers')
    const offers = await Promise.all(pages.map(async (page, i) => {
      const [member, ice] = desk ? await desk.logins(i) : await Promise.all([issue(), issue()])
      return { digest, offer: await execute(page, 'offer', member), ice }
    }))
    const { gathered, network } = JSON.parse(await read())
    console.error(JSON.stringify({ gathered, network }))
    send({ recorded: true })
    const native = JSON.parse(await read())
    assert(native.digest === digest && native.label === sources[2][0].sender)
    assert(gathered.relays > 0 && gathered.other === 0)
    offers.push({ digest, offer: { type: 'offer', sdp: native.sdp }, ice: desk ? await desk.operatorLogin() : await issue() })
    const command = { lease, offers, sources }
    const wire = JSON.stringify(command)
    for (const { device, participant, join } of members)
      assert(![device, participant, join].some(id => wire.includes(id)))
    progress('mixed relay pairs')
    const answers = await operator('open', command)
    send(answers[2])
    await Promise.all(pages.map((page, i) => execute(page, 'answer', answers[i])))
    await wait('sample', row => row.relay && row.state === 'connected')
    assert.equal(JSON.parse(await read()).verified, true)
    progress('operator route confirmation')
    assert.equal(await operator('connected'), 3)
    if (desk) desk.proof.nativeVerified = 1
    await all('start')
    const confirmAdverts = mic => wait('adverts', row => row.length === 10 &&
      row.every((value, i) => value === (i === 8 ? mic : 'live')))
    send({ confirmed: true })
    const cameras = sources.slice(0, 2).map(rows => rows[0].video.id)
    let references
    for (let phase = 0; phase < 3; phase++) {
      const page = JSON.parse(await read())
      assert.equal(page.phase, phase)
      assert.equal(page.seq, phase + 1)
      assert(JSON.stringify(page.ids) === JSON.stringify(phase === 1 ? cameras.slice(1) : cameras), 'Unexpected page')
      assert.equal(await operator('connected'), 3)
      if (phase) await operator('select', { viewer: 2, seq: page.seq, ids: page.ids })
      else {
        await confirmAdverts('live')
        references = Object.assign({}, ...await all('references'))
        assert.deepEqual(Object.keys(references), ['3', '7'])
      }
      progress('mixed page ' + phase)
      const start = await operator('snapshot')
      const before = await all('sample')
      const measuring = performance.now()
      send({ ready: true, charts: [references[3], references[7]] })
      const { sample } = JSON.parse(await read())
      const phaseMs = Math.round(performance.now() - measuring)
      const routesConfirmed = await operator('connected').then(n => n === 3, () => false)
      const states = await all('sample')
      const end = await operator('snapshot')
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
      samples.push({ sample, copies, browsers, overlap, phaseMs, routesConfirmed })
      assert(routesConfirmed, 'Operator routes unconfirmed at end of page')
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
    progress('Android audio feedback')
    assert.equal(JSON.parse(await read()).impaired, true)
    const pressure = { updates: [], reports: [], omitted: 0 }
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
          assert(index < page ? packets > 0 : packets === 0, 'Android camera packets did not follow the page')
          for (const i of [0, 2, 3]) {
            const delivered = copies[index * 4 + i]
            assert(delivered[2] > 0 && delivered[1 - index] > 0)
          }
        }
        if (report.seq !== undefined) {
          assert.equal(report.seq, 4 + pressure.updates.length)
          page = report.ids.length
          assert(JSON.stringify(report.ids) === JSON.stringify(cameras.slice(0, page)), 'Invalid automatic page')
          assert.equal(page, [1, 0, 1, 2][pressure.updates.length], 'Unexpected feedback sequence')
          await operator('select', { viewer: 2, seq: report.seq, ids: report.ids })
          pressure.updates.push(page)
          if (page === 0) {
            pressure.omitted = await operator('fault', -1)
            impaired = false
          }
        }
        send({ recorded: true })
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
      assert.equal(desk.proof.memberLogins, 2)
      assert.equal(desk.proof.operatorLogins, 3)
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
    return { pairedNode: desk ? desk.proof : undefined, fixture: 'Android, packaged Electron and Chromium', chromium: browser.version(), electron: version,
      privateRequests: true, delayed, buffered, authenticatedDevices: signalling.count(), roomLogins: signalling.logins(), gathered,
      publications: 10, relayPairs: 3, recoveryAndRetirementMs, cleared, pressure, roles, presentation, samples: samples.slice(0, 3) }
  }
}
