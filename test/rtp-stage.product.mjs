// The node's own call forwarder under the trial's commands and measurements.
// Everything that touches a connection is the product's code. This file only
// signs as the node would, checks who is asking as the node would, and counts.
import { strict as assert } from 'node:assert'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { rtpReceiverLayout } from '../dist/src/realtime/rtp-routing.js'
import { signRtpAnswer } from '../dist/src/realtime/rtp-admission.js'
import { RtpForwarder } from '../dist/src/node/rtp-forwarder/forwarder.js'
import { loopPauses } from './rtp-loop-pauses.mjs'

assert(process.send, 'Start via rtp-stage.mjs')
const [workers = '0', micPacketMs = '20', trace = ''] = process.argv.slice(2)
assert(workers === '0' && micPacketMs === '20' && !trace, 'The node forwarder has no trial variants')
const secret = generateSecretKey(), operatorKey = getPublicKey(secret)
const loop = monitorEventLoopDelay({ resolution: 10 })
let states = [], started, cpu, stopPauses
class Measured extends RtpForwarder {
  relayed(slot, packet, viewer) {
    const state = states[slot], bytes = packet.payload.length
    if (viewer !== undefined) { state.copies[viewer]++; state.bytesOut += bytes; return }
    const now = performance.now()
    if (state.last && now - state.last > state.gap) {
      state.gap = now - state.last
      state.gapEndMs = started ? Math.round(now - started) : 0
    }
    if (!state.last && started) state.firstMs = Math.round(now - started)
    state.last = now
    state.input++
    state.bytesIn += bytes
    state.first ??= { at: now, stamp: packet.header.timestamp }
    if (!slots[slot].video) state.clockSkewMs = Math.round(((packet.header.timestamp - state.first.stamp) | 0) / 48 - (now - state.first.at))
  }
}
const forwarder = new Measured()
// Picture requests by slot, with the time from the start of this audience.
let pictures = [], audienceAt = 0
Measured.prototype.pictureAsked = (slot, viewer) => {
  if (pictures.length < 400) pictures.push([Math.round(performance.now() - audienceAt), slot, viewer ?? 'sender'])
  if (viewer === undefined) states[slot].requests++
}
let call, slots = [], kept = 0
// Media sections on each connection, including those of earlier audiences.
let sections = []

// A kept connection needs no login. Refuse to use one that was not issued.
const login = ice => ice ? { url: ice.urls, username: ice.username, credential: ice.credential } : { url: '', username: '', credential: '' }
async function answer(position, offer, ice) {
  const current = call, { digest, labels } = current
  const sdp = await forwarder.answer(digest, position, offer, login(ice))
  assert(current === call)
  return { sdp, proof: signRtpAnswer(secret, digest, labels[position], offer, sdp) }
}
async function open({ offers, sources, lease }) {
  assert(offers.every(o => o.digest === lease.digest) && lease.operator === operatorKey)
  const size = sources.length
  slots = rtpReceiverLayout(sources).slots
  states = slots.map(() => ({ last: 0, gap: 0, gapEndMs: 0, bytesIn: 0, bytesOut: 0, input: 0, requests: 0, copies: Array(size).fill(0) }))
  call = { digest: lease.digest, labels: sources.map(s => s[0].sender), size, restarts: Array(size).fill(0) }
  sections = sources.map((_, i) => (i < kept ? sections[i] : 0) + slots.length)
  pictures = []
  audienceAt = performance.now()
  forwarder.start({ ...lease, sources }, sources.map((_, i) => i < kept ? i : -1))
  const answers = await Promise.all(offers.map(({ offer, ice }, i) => answer(i, offer.sdp, ice)))
  call.joined = offers.length
  return answers.map(({ sdp, proof }) => ({ answer: { type: 'answer', sdp }, proof }))
}
async function extend({ offer, ice, digest }) {
  assert(digest === call.digest && call.joined === 2 && ice)
  const { sdp, proof } = await answer(2, offer.sdp, ice)
  call.joined = 3
  return { answer: { type: 'answer', sdp }, proof }
}
async function rotate({ index, offer, ice }) {
  assert(ice, 'The node forwarder renews with every member')
  const { sdp, proof } = await answer(index, offer, ice)
  call.restarts[index]++
  return { answer: sdp, proof }
}
function connected() {
  for (let i = 0; i < call.joined; i++) assert(forwarder.ready(i), 'Missing selected relay pair at ' + i)
  return call.joined
}
function reset(steady) {
  loop.reset()
  loop.enable()
  cpu = process.cpuUsage()
  started = performance.now()
  stopPauses?.()
  stopPauses = loopPauses(started)
  for (const state of states) {
    if (steady) { state.input = 0; state.copies.fill(0) }
    delete state.firstMs
    state.gap = state.gapEndMs = state.last = state.bytesIn = state.bytesOut = 0
  }
}
function measure() {
  loop.disable()
  const { user, system } = process.cpuUsage(cpu)
  const counts = call.labels.map((_, i) => forwarder.counts(i))
  return { transmit: call.labels.map(() => []), consent: call.labels.map(() => []), operatorPauses: stopPauses(),
    carriedPackets: counts.map(c => c?.held ?? 0), staleChecks: counts.map(c => c?.stale ?? 0),
    elapsedMs: Math.round(performance.now() - started), cpuMs: Math.round((user + system) / 1000), rssMiB: Math.round(process.memoryUsage.rss() / 1048576),
    operatorLoopMs: Math.round(loop.max / 1e6), states }
}
function clear(keep = 0) {
  if (call) console.error('Picture requests ' + JSON.stringify({ size: call.size, kept, pictures }))
  stopPauses?.()
  stopPauses = undefined
  loop.disable()
  const directions = call ? sections.slice(0, call.joined).reduce((a, b) => a + b, 0) : 0
  forwarder.stop(call ? call.labels.flatMap((_, i) => i >= keep ? [i] : []) : [])
  kept = keep
  call = undefined
  return directions
}
async function run(method, arg) {
  switch (method) {
    case 'identity': return operatorKey
    case 'open': return open(arg)
    case 'extend': return extend(arg)
    case 'rotate': return rotate(arg)
    case 'permit': return arg.digest === call.digest && arg.operator === operatorKey && forwarder.renew(arg.digest, arg.expires)
    case 'activate':
      assert(arg.digest === call.digest && arg.labels.slice(0, call.joined).every((label, i) => label === call.labels[i]))
      return connected()
    case 'connected': return connected()
    case 'renewed': connected(); return [...call.restarts]
    case 'select': {
      const { viewer, digest, label, seq, ids } = arg
      if (!Number.isSafeInteger(viewer) || !call || digest !== call.digest || label !== call.labels[viewer] || !Array.isArray(ids)) return false
      if (seq === 1) for (const [i, state] of states.entries()) if (slots[i].video && !slots[i].screen) assert.equal(state.copies[viewer], 0)
      if (forwarder.select(digest, viewer, seq, ids) !== 'selected') return false
      assert.equal(forwarder.select(digest, viewer, seq, ids), 'selected')
      assert.equal(forwarder.select(digest, viewer, seq - 1, []), 'refused')
      assert.equal(forwarder.select('0'.repeat(64), viewer, seq + 1, []), 'refused')
      return { fresh: slots.flatMap(({ id }, i) => ids.includes(id) ? [i] : []), copies: states.map(s => s.copies) }
    }
    // The forwarder asks for its own key frames. The trial may not.
    case 'keyframes': return
    case 'heartbeat': return { loopMs: Math.round(loop.max / 1e6), pictures, counts: call?.labels.map((_, i) => forwarder.counts(i)) }
    case 'snapshot': return states
    case 'reset': return reset(arg === 'steady')
    case 'measure': return measure()
    case 'withdraw': {
      if (arg !== call?.digest) return false
      return { requests: states.map(s => s.requests), cleared: clear() }
    }
    case 'clear': return clear(arg)
    case 'close': {
      secret.fill(0)
      forwarder.close()
      await delay(400)
      assert(!process.getActiveResourcesInfo().some(r => r === 'UDPWrap' || r === 'TCPServerWrap'), 'Open forwarder socket')
      return
    }
    default: throw Error('Not part of the node forwarder: ' + method)
  }
}
process.on('message', async ({ id, method, arg }) => {
  try {
    const result = await run(method, arg)
    if (process.connected) process.send({ id, result })
  } catch (error) { if (process.connected) process.send({ id, error: error.message }) }
})
process.on('disconnect', () => { forwarder.close(); setTimeout(() => process.exit(0), 250) })
