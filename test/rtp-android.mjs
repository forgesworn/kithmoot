// ADB carries synthetic signalling only. Native WebRTC carries all media
// through the same local Spry and isolated operator as the browser fixture.
import { loadavg } from 'node:os'
import { isAbsolute } from 'node:path'
import { loopPauses } from './rtp-loop-pauses.mjs'
import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { readNodeRoom, signNodeRoom } from '@forgesworn/fold-kit/node-room'
import { projectRtpRoutes } from '../dist/src/realtime/rtp-routing.js'
import { signRtpPlan } from '../dist/src/realtime/rtp-admission.js'
import { sealRtpDecisions } from '../dist/src/realtime/rtp-decision.js'
import { deriveRoom } from '../dist/src/room.js'
import { localNodeRelay } from './rtp-stage.relay.mjs'
import { rtpLab } from './rtp-stage.lab.mjs'

const serial = process.env.ANDROID_SERIAL ?? ''
assert(/^emulator-[0-9]+$/.test(serial), 'Select the dedicated disposable emulator')
const pkg = 'dev.forgesworn.kithmoot.callprobe'
const adb = async (...args) => {
  try {
    return (await promisify(execFile)('adb', ['-s', serial, ...args], { timeout: 155000, encoding: 'utf8' })).stdout.trim()
  } catch { throw Error('Emulator command failed: ' + args[0]) }
}
assert.equal(await adb('shell', 'getprop', 'ro.kernel.qemu'), '1')
assert((await adb('shell', 'pm', 'path', pkg + '.test')).startsWith('package:'))
const children = []
const { spry, startOperator } = rtpLab({ binary: process.env.E2E_SPRY_RELAY_BINARY ?? '', children, maxWait: 18000 })
const hex = n => randomBytes(n).toString('hex')
const token = hex(24)
const authoritySk = generateSecretKey()
const server = createServer()
const samples = []
let socket, reverse, receipt, progress = 'start'
const started = performance.now()
const stopPauses = loopPauses(started)
const phases = []
function mark(stage) {
  progress = stage
  phases.push({ stage, atMs: Math.round(performance.now() - started), load: Math.round(loadavg()[0] * 10) / 10 })
}
function timing() {
  return { phases, elapsedMs: Math.round(performance.now() - started), pauses: stopPauses() }
}

try {
  const paired = process.env.RTP_PAIRED_NODE === '1'
  const nativeTcp = process.env.RTP_NATIVE_TCP === '1'
  const forwarderGrant = process.env.RTP_FORWARDER_GRANT === '1'
  if (nativeTcp || forwarderGrant) assert(paired, 'Private route trials require the paired node')
  if (paired) {
    assert(process.env.RTP_ANDROID_MIXED === '1', 'The paired node needs the mixed trial')
    assert(isAbsolute(process.env.E2E_NODE_SPRY_BINARY ?? '') && isAbsolute(process.env.E2E_NODE_SHELTER_BINARY ?? ''))
  }
  const login = paired ? undefined : await spry()
  const issue = () => login(randomBytes(12).toString('hex'), false, 270)
  const operator = startOperator()
  const operatorKey = await operator('identity')
  const logins = paired ? [] : await Promise.all([issue(), issue(), issue()])
  const port = paired ? undefined : Number(/^turn:127\.0\.0\.1:([0-9]+)\?transport=udp$/.exec(logins[0].urls)?.[1])
  if (!paired) assert(port > 1023 && port <= 65535)
  const mixedPair = process.env.RTP_ANDROID_MIXED === '1'
    ? await (await import('./rtp-mixed.mjs')).mixedPresenterPair(children) : undefined
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const endpoint = 'tcp:' + server.address().port
  await adb('reverse', '--no-rebind', endpoint, endpoint)
  reverse = endpoint

  async function control() {
    mark('start probe')
    const [connection] = await once(server, 'connection', { signal: AbortSignal.timeout(45000) })
    mark('native socket')
    socket = connection
    server.close()
    socket.setTimeout(45000, () => socket.destroy())
    const reader = createInterface({ input: socket })[Symbol.asyncIterator]()
    async function read() {
      const { done, value } = await reader.next()
      assert(!done && value.length <= 2 ** 20, 'Closed emulator control channel')
      return value
    }
    const send = data => socket.write(JSON.stringify(data) + '\n')
    assert(await read() === token, 'Unexpected control connection')
    const issued = Math.floor(Date.now() / 1000)
    const invitation = hex(32)
    const room = deriveRoom(Buffer.from(invitation, 'hex')).roomId
    const desk = paired && await (await import('./rtp-stage.paired.mjs')).pairedRoom({
      room, authoritySk, children, pages: [], events: true, forwarderGrant,
    })
    const event = desk ? desk.node.event : signNodeRoom({ authoritySk, room, serviceKey: getPublicKey(generateSecretKey()),
      turnPorts: { udpTcp: port, tls: port === 5349 ? 5350 : 5349 }, origin: 'https://forwarded.example', now: issued })
    const node = readNodeRoom(event, issued)
    assert(node)
    const call = hex(16)
    mark('private approval')
    const remain = process.env.RTP_NATIVE_REMAIN === '1'
    if (remain) assert(paired && mixedPair && process.env.RTP_LIVE_WITHDRAWAL !== '1')
    const prepareRelay = process.env.RTP_PREPARE_RELAY === '1'
    if (prepareRelay) assert(remain && paired && mixedPair)
    const presenterUpload = process.env.RTP_ANDROID_PRESENTER_UPLOAD === '1'
    if (presenterUpload) assert(!mixedPair, 'Presenter trial needs three native sessions')
    const localPresenceTiming = process.env.RTP_LOCAL_PRESENCE === '1'
    if (localPresenceTiming) assert(paired && mixedPair)
    send({ mixed: !!mixedPair, paired, remain, prepareRelay, presenterUpload, nativeTcp, localPresenceTiming, operator: operatorKey, event, call, invitation, authority: node.authority,
      logins: paired ? undefined : logins.map(({ username, credential }) => ({ username, credential })) })
    const { devices } = JSON.parse(await read())
    if (mixedPair) return mixedPair({ desk, devices, node, invitation, call, operator, operatorKey, issue, authoritySk,
      read, send, progress: mark, samples })
    assert(devices.length === 3 && new Set(devices).size === 3)
    const signalling = await localNodeRelay(node, devices)
    children.push(signalling.close)
    mark('authenticated Android roster')
    send({ signalPort: Number(new URL(signalling.url).port) })
    const { members } = JSON.parse(await read())
    assert.equal(signalling.count(), 3)
    assert(members.every((m, i) => m.device === devices[i]))
    assert.equal(members.length, 3)
    const plan = { room: node.room, call, epoch: 0, operator: operatorKey, members, serial: 1, nonce: hex(16) }
    const permit = signRtpPlan(node, plan, authoritySk, issued, issued + 180)
    const { digest, lease, sources: routes } = projectRtpRoutes(node, plan, permit, issued)
    send({ wraps: sealRtpDecisions(node, plan, permit, authoritySk) })
    mark('native offers')
    const { gathered, network } = JSON.parse(await read())
    assert.equal(gathered.length, 3)
    console.error(JSON.stringify({ gathered, network }))
    send({ recorded: true })
    const { offers, sources } = JSON.parse(await read())
    assert(offers.length === 3 && sources.length === 3)
    assert(gathered.every(row => row.relays > 0 && row.other === 0))
    assert.deepEqual(sources, routes)
    assert(offers.every(o => o.digest === digest))
    const publications = sources.flatMap(list => list.flatMap(s => [s.audio.id, s.video.id]))
    assert(publications.length === 10 && new Set(publications).size === 10)
    const camera = sources[0][0].video.id
    const hidden = publications.indexOf(camera)
    mark('signed answers')
    const outgoing = await Promise.all(offers.map(async ({ digest, sdp }) => ({
      digest, offer: { type: 'offer', sdp }, ice: await issue(),
    })))
    const command = { lease, offers: outgoing, sources: routes }
    const wire = JSON.stringify(command)
    for (const { device, participant, join } of members)
      assert(![device, participant, join].some(id => wire.includes(id)), 'Stable identity sent to operator')
    send({ answers: await operator('open', command) })
    assert.equal(JSON.parse(await read()).verified, true)
    mark('operator route confirmation')
    assert.equal(await operator('activate', { digest, labels: routes.map(s => s[0].sender) }), 3)
    send({ confirmed: true })
    for (let phase = 0; phase < 5; phase++) {
      mark('verify route and page ' + phase)
      const page = JSON.parse(await read())
      assert.equal(page.phase, phase)
      assert.equal(await operator('connected'), 3)
      if (phase === 0) {
        assert.equal(page.initial.length, 3)
        for (const [viewer, { ids, seq }] of page.initial.entries()) {
          assert.equal(seq, 1)
          assert.deepEqual(ids, routes.flatMap((s, i) => i === viewer ? [] : [s[0].video.id]))
          assert(await operator('select', { viewer, digest, label: routes[viewer][0].sender, seq, ids }))
        }
      }
      if (phase === 1 || phase === 2) {
        assert.equal(page.seq, phase + 1)
        assert.equal(page.ids.includes(camera), phase === 2)
        assert(await operator('select', { viewer: 2, digest, label: routes[2][0].sender, seq: page.seq, ids: page.ids }))
      }
      let start = await operator('snapshot')
      const started = performance.now()
      send({ ready: true })
      mark('measure page ' + phase)
      if (phase === 3) {
        assert.equal(JSON.parse(await read()).drained, phase)
        start = await operator('snapshot')
        send({ ready: true })
      }
      const { sample } = JSON.parse(await read())
      const end = await operator('snapshot')
      const copies = end.map((r, i) => r.copies.map((n, j) => n - start[i].copies[j]))
      const observed = { ...sample, elapsedMs: Math.round(performance.now() - started),
        copies, input: end.map((r, i) => r.input - start[i].input),
        reservedPacketsSinceOpen: end[2].input + end[6].input }
      samples.push(observed)
      assert.equal(sample.phase, phase)
      assert.equal(observed.reservedPacketsSinceOpen, 0, 'Unbound share audio transmitted')
      assert.equal(sample.unusedFrames, 0, 'Unbound share audio signed')
      assert.equal(sample.micPaths, phase === 3 ? 4 : 6)
      assert.equal(sample.mutedFrames, 0)
      if (phase === 3) assert.equal(observed.input[0], 0, 'Muted microphone transmitted')
      assert.equal(sample.videoPaths, phase === 1 ? 9 : 10)
      assert(sample.minMicFrames >= 10 && sample.minVideoFrames >= 5 && sample.minDecoded >= 5)
      assert(sample.wrongPicture === 0 && sample.hiddenDecoded === 0 && sample.hiddenSigned === 0)
      let directions = 0
      for (let i = 0; i < copies.length; i++) {
        const own = i < 4 ? 0 : i < 8 ? 1 : 2
        const silent = i === 2 || i === 6 || (phase === 3 && i === 0)
        for (let j = 0; j < 3; j++) {
          const wanted = !silent && own !== j && !(phase === 1 && i === hidden && j === 2)
          if (wanted) directions++
          assert(wanted ? copies[i][j] > 0 : copies[i][j] === 0, 'Unexpected forwarding direction ' + i + ' to ' + j)
        }
      }
      assert.equal(directions, sample.micPaths + sample.videoPaths)
      send({ recorded: true })
    }
    let upload
    if (presenterUpload) {
      mark('native presenter feedback')
      assert.equal(JSON.parse(await read()).presenterReady, true)
      upload = { stages: [], reports: [] }
      const stages = ['LOW', 'PAUSED', 'LOW', 'MEDIUM', 'NORMAL']
      let previous = await operator('snapshot'), mode = 'NORMAL', paused = 0
      const began = performance.now()
      const elapsed = () => Math.round(performance.now() - began)
      await operator('uploadFault', true)
      send({ ready: true })
      try {
        for (let second = 1; second <= 62; second++) {
          const { presenter: row } = JSON.parse(await read())
          const next = await operator('snapshot')
          const input = next.map((r, i) => r.input - previous[i].input)
          const cameraCopies = next[1].copies.map((n, j) => n - previous[1].copies[j])
          const report = { ...row, ms: elapsed(), input, cameraCopies }
          upload.reports.push(report)
          previous = next
          assert(row.second === second && row.relay && row.voice >= 10 && input[0] >= 10)
          assert.equal(next[2].input + next[6].input, 0, 'Unbound presentation sound sent')
          assert.equal(row.cameraSigned.length, 2)
          assert.equal(row.cameraDecoded.length, 2)
          assert(row.otherDecoded > 0 && row.otherSigned > 0 && input[3] > 0 && input[7] > 0,
            'Other camera or presentation stopped')
          assert(row.charts.length === 4 && row.charts.every(c => c.hdFrames > 0 && c.overlapPermille >= 900),
            'Native presentation lost detail')
          let measurePointer = false
          if (row.mode !== mode) {
            assert.equal(row.mode, stages[upload.stages.length], 'Unexpected native presenter feedback')
            mode = row.mode
            upload.stages.push({ mode, ms: report.ms, second, loss: row.loss })
            measurePointer = mode === 'PAUSED'
            mark('native presenter ' + mode)
          } else if (mode === 'PAUSED' && second - upload.stages.at(-1).second >= 2) {
            // Allow the final in-flight packet and decoder queue to drain first.
            assert([input[1], ...cameraCopies, ...row.cameraDecoded, ...row.cameraSigned].every(n => n === 0),
              'Paused presenter camera still active')
            if (++paused === 2) {
              assert(row.charts.every(c => c.pointerPositions >= 3), 'Native presentation pointer stalled')
              upload.loss = await operator('uploadFault', false)
              upload.clearedMs = elapsed()
              assert(upload.loss.omitted > 0 && upload.loss.omitted === Math.floor(upload.loss.seen / 5))
            }
          } else if (upload.stages.length === stages.length && input[1] > 0 &&
              [...row.cameraDecoded, ...row.cameraSigned, ...cameraCopies.slice(1)].every(n => n > 0)) {
            assert(paused >= 2 && row.loss >= upload.loss.omitted)
            upload.recoveredMs = elapsed()
            send({ recorded: true, complete: true })
            break
          }
          if (second === 20) assert(upload.stages.length >= 2, 'No response to native microphone loss')
          send({ recorded: true, complete: false, measurePointer })
        }
      } finally {
        if (!upload.loss) await operator('uploadFault', false)
        if (!upload.recoveredMs) console.error(JSON.stringify({ stages: upload.stages, last: upload.reports.at(-1) }))
      }
      assert(upload.recoveredMs && upload.stages.length === stages.length)
    }
    mark('retirement')
    const { retired, phases, retiredMs } = JSON.parse(await read())
    assert(retired === 3 && phases === 5 && Number.isSafeInteger(retiredMs) && retiredMs >= 0)
    const cleared = await operator('clear', 0)
    assert.equal(cleared, 30)
    send({ complete: true })
    return { fixture: 'Android emulator', peers: 3, relayPairs: 3, authenticatedDevices: signalling.count(), roomLogins: signalling.logins(), gathered, publications: 8, samples, upload, retired, retiredMs, cleared }
  }

  const experiment = control()
  const instrumentation = adb('shell', 'am', 'instrument', '-w', '-e', 'class',
    'dev.forgesworn.kithmoot.media.ForwardedRtpEmulatorTest', '-e', 'rtpPort', endpoint.slice(4), '-e', 'rtpToken', token,
    pkg + '.test/androidx.test.runner.AndroidJUnitRunner').then(output => {
    if (!output.includes('OK (1 test)')) {
      // Keep locations only. Never echo arbitrary runner output or signalling.
      const stack = output.split('\n').flatMap(line =>
        line.match(/(?:[a-zA-Z.]+(?:Exception|Error):|\([A-Za-z0-9]+\.kt:[0-9]+\)|Process crashed)/g) ?? [])
      throw Error('Native probe failed ' + stack.slice(0, 15).join(' '))
    }
  })
  try {
    const [result] = await Promise.all([experiment, instrumentation])
    receipt = { ...result, timing: timing() }
  } catch (error) {
    socket?.destroy()
    if (server.listening) server.close()
    const [result] = await Promise.allSettled([instrumentation])
    if (result.status === 'rejected') console.error(result.reason.message)
    console.error(JSON.stringify({ progress, samples, timing: timing() }))
    throw error
  }
} finally {
  stopPauses()
  authoritySk.fill(0)
  socket?.destroy()
  if (server.listening) server.close()
  const tasks = children.map(stop => stop())
  if (reverse) tasks.push(adb('reverse', '--remove', reverse))
  const cleanup = await Promise.allSettled(tasks)
  assert(cleanup.every(r => r.status === 'fulfilled'), 'Fixture cleanup failed')
}
console.log(JSON.stringify(receipt))
