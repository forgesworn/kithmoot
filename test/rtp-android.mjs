// ADB carries synthetic signalling only. Native WebRTC carries all media
// through the same local Spry and isolated operator as the browser fixture.
import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { readNodeRoom, signNodeRoom } from '@forgesworn/fold-kit/node-room'
import { signRtpPlan, readRtpPlan, rtpRoutingLabel } from '../dist/src/realtime/rtp-admission.js'
import { sealRtpDecisions } from '../dist/src/realtime/rtp-decision.js'
import { deriveRoom } from '../dist/src/room.js'
import { localNodeRelay } from './rtp-stage.relay.mjs'
import { rtpLab } from './rtp-stage.lab.mjs'

const serial = process.env.ANDROID_SERIAL ?? ''
assert(/^emulator-[0-9]+$/.test(serial), 'Select the dedicated disposable emulator')
const pkg = 'dev.forgesworn.kithmoot.callprobe'
const adb = async (...args) => {
  try {
    return (await promisify(execFile)('adb', ['-s', serial, ...args], { timeout: 125000, encoding: 'utf8' })).stdout.trim()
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

try {
  const login = await spry()
  const issue = () => login(randomBytes(12).toString('hex'), false, 270)
  const operator = startOperator()
  const operatorKey = await operator('identity')
  const logins = await Promise.all([issue(), issue(), issue()])
  const port = Number(/^turn:127\.0\.0\.1:([0-9]+)\?transport=udp$/.exec(logins[0].urls)?.[1])
  assert(port > 1023 && port <= 65535)
  const mixedPair = process.env.RTP_ANDROID_MIXED === '1'
    ? await (await import('./rtp-mixed.mjs')).mixedPresenterPair(children) : undefined
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const endpoint = 'tcp:' + server.address().port
  await adb('reverse', '--no-rebind', endpoint, endpoint)
  reverse = endpoint

  async function control() {
    progress = 'start probe'
    const [connection] = await once(server, 'connection', { signal: AbortSignal.timeout(25000) })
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
    const event = signNodeRoom({ authoritySk, room, serviceKey: getPublicKey(generateSecretKey()),
      turnPorts: { udpTcp: port, tls: port === 5349 ? 5350 : 5349 }, origin: 'https://forwarded.example', now: issued })
    const node = readNodeRoom(event, issued)
    assert(node)
    const call = hex(16)
    progress = 'private approval'
    send({ mixed: !!mixedPair, operator: operatorKey, event, call, invitation, authority: node.authority,
      logins: logins.map(({ username, credential }) => ({ username, credential })) })
    const { devices } = JSON.parse(await read())
    if (mixedPair) return mixedPair({ devices, node, invitation, call, operator, operatorKey, issue, authoritySk,
      read, send, progress: stage => { progress = stage }, samples })
    assert(devices.length === 3 && new Set(devices).size === 3)
    const signalling = await localNodeRelay(node, devices)
    children.push(signalling.close)
    progress = 'authenticated Android roster'
    send({ signalPort: Number(new URL(signalling.url).port) })
    const { members } = JSON.parse(await read())
    assert.equal(signalling.count(), 3)
    assert(members.every((m, i) => m.device === devices[i]))
    assert.equal(members.length, 3)
    const plan = { room: node.room, call, epoch: 0, operator: operatorKey, members, serial: 1, nonce: hex(16) }
    const permit = signRtpPlan(node, plan, authoritySk, issued, issued + 180)
    const { digest } = readRtpPlan(node, plan, permit, issued)
    send({ wraps: sealRtpDecisions(node, plan, permit, authoritySk) })
    progress = 'native offers'
    const { gathered, network } = JSON.parse(await read())
    assert.equal(gathered.length, 3)
    console.error(JSON.stringify({ gathered, network }))
    send({ recorded: true })
    const { offers, sources } = JSON.parse(await read())
    assert(offers.length === 3 && sources.length === 3)
    assert(gathered.every(row => row.relays > 0 && row.other === 0))
    const routes = members.map(({ device, join, tracks }, i) => {
      const sender = rtpRoutingLabel(digest, device, join)
      const binding = role => ({ sender, id: tracks[role] })
      const list = [{ sender, role: 'camera', audio: binding('mic'), video: binding('camera') }]
      if (i < 2) list.push({ sender, role: 'screen', audio: binding('screen-audio'), video: binding('screen') })
      return list
    })
    assert.deepEqual(sources, routes)
    assert(offers.every(o => o.digest === digest))
    const publications = sources.flatMap(list => list.flatMap(s => [s.audio.id, s.video.id]))
    assert(publications.length === 10 && new Set(publications).size === 10)
    const camera = sources[0][0].video.id
    const hidden = publications.indexOf(camera)
    progress = 'signed answers'
    const outgoing = await Promise.all(offers.map(async ({ digest, sdp }) => ({
      digest, offer: { type: 'offer', sdp }, ice: await issue(),
    })))
    const command = { offers: outgoing, sources: routes }
    const wire = JSON.stringify(command)
    for (const { device, participant, join } of members)
      assert(![device, participant, join].some(id => wire.includes(id)), 'Stable identity sent to operator')
    send({ answers: await operator('open', command) })
    for (let phase = 0; phase < 5; phase++) {
      progress = 'verify route and page ' + phase
      const page = JSON.parse(await read())
      assert.equal(page.phase, phase)
      assert.equal(await operator('connected'), 3)
      if (phase === 1 || phase === 2) {
        assert.equal(page.seq, phase + 1)
        assert.equal(page.ids.includes(camera), phase === 2)
        await operator('select', { viewer: 2, seq: page.seq, ids: page.ids })
      }
      let start = await operator('snapshot')
      const started = performance.now()
      send({ ready: true })
      progress = 'measure page ' + phase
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
    progress = 'retirement'
    const { retired, phases, retiredMs } = JSON.parse(await read())
    assert(retired === 3 && phases === 5 && Number.isSafeInteger(retiredMs) && retiredMs >= 0)
    const cleared = await operator('clear', 0)
    assert.equal(cleared, 30)
    send({ complete: true })
    return { fixture: 'Android emulator', peers: 3, relayPairs: 3, authenticatedDevices: signalling.count(), roomLogins: signalling.logins(), gathered, publications: 8, samples, retired, retiredMs, cleared }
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
    receipt = result
  } catch (error) {
    socket?.destroy()
    if (server.listening) server.close()
    const [result] = await Promise.allSettled([instrumentation])
    if (result.status === 'rejected') console.error(result.reason.message)
    console.error(JSON.stringify({ progress, samples }))
    throw error
  }
} finally {
  authoritySk.fill(0)
  socket?.destroy()
  if (server.listening) server.close()
  const tasks = children.map(stop => stop())
  if (reverse) tasks.push(adb('reverse', '--remove', reverse))
  const cleanup = await Promise.allSettled(tasks)
  assert(cleanup.every(r => r.status === 'fulfilled'), 'Fixture cleanup failed')
}
console.log(JSON.stringify(receipt))
