// Disposable lab operator. Receive only routing labels, WebRTC offers,
// operator TURN logins and test commands over a private IPC pipe. No
// invitation, member signalling, Fleetwing grants or browser control.
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { signRtpAnswer } from '../dist/src/realtime/rtp-admission.js'
import { strict as assert } from 'node:assert'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { MediaStreamTrack, RTCPeerConnection } from 'werift'
import { RtpSubscriptions } from '../dist/src/realtime/rtp-gallery.js'

assert(process.send, 'Start via rtp-stage.mjs')
const secret = generateSecretKey()
const peers = [], stops = []
const loop = monitorEventLoopDelay({ resolution: 10 })
let bindings = [], subscriptions = [], slots = [], routes = [], started, cpu
function relayOnly(description) {
  const candidates = description.sdp.split(/\r?\n/).filter(l => l.startsWith('a=candidate:'))
  assert(candidates.length && candidates.every(c => c.includes(' typ relay')), 'Expected exclusively relay candidates')
  return { type: description.type, sdp: description.sdp }
}

async function answer(offer, ice, index, slots) {
  const pc = new RTCPeerConnection({ iceTransportPolicy: 'relay', bundlePolicy: 'max-bundle', iceUseIpv6: false,
    iceServers: [{ urls: 'stun:127.0.0.1:9' }, ice] })
  peers[index] = pc
  await pc.setRemoteDescription(relayOnly(offer))
  const transceivers = pc.getTransceivers()
  assert.equal(transceivers.length, slots.length)
  for (const [i, t] of transceivers.entries()) {
    const { owner, video } = slots[i]
    const direction = owner === index ? 'recvonly' : 'sendonly'
    assert.equal(t.kind, video ? 'video' : 'audio')
    assert.equal(t.offerDirection, direction)
    t.setDirection(direction)
    if (direction === 'sendonly') await t.sender.replaceTrack(new MediaStreamTrack({ kind: t.kind }))
  }
  await pc.setLocalDescription(await pc.createAnswer())
  return relayOnly(pc.localDescription)
}

function route(slots, subscriptions) {
  return slots.map(({ owner, video }, i) => {
    const inbound = peers[owner].getTransceivers()[i].receiver
    const state = { last: 0, gap: 0, bytesIn: 0, bytesOut: 0, input: 0, omitFor: -1, omitted: 0, requests: 0, copies: peers.map(() => 0) }
    let ssrc, requested = -Infinity
    function keyframe() {
      if (!video || ssrc === undefined || performance.now() - requested < 200) return
      state.requests++
      requested = performance.now()
      void inbound.sendRtcpPLI(ssrc).catch(() => {})
    }
    const outputs = peers.map((pc, index) => {
      if (index === owner) return
      const out = pc.getTransceivers()[i].sender
      if (video) stops.push(out.onPictureLossIndication.subscribe(keyframe))
      return out.track
    })
    stops.push(inbound.track.onReceiveRtp.subscribe(packet => {
      const now = performance.now()
      if (state.last) state.gap = Math.max(state.gap, now - state.last)
      state.last = now
      state.input++
      state.bytesIn += packet.payload.length
      ssrc = packet.header.ssrc
      for (const [index, output] of outputs.entries()) {
        if (!output || !subscriptions[index].allows(slots[i].id)) continue
        // Controlled fault only on the generated first microphone and
        // only for the chosen viewer during the impairment phase.
        if (index === state.omitFor && state.input % 10 < 2) { state.omitted++; continue }
        // Werift rewrites the header in place for each receiver. Never reuse
        // a sibling's header or pass the publisher's extension metadata on.
        const copy = packet.clone()
        copy.header.extensions = []
        copy.header.extension = false
        output.writeRtp(copy)
        state.copies[index]++
        state.bytesOut += packet.payload.length
      }
    }))
    return { state, keyframe }
  })
}

async function open({ offers, sources }) {
  const size = sources.length
  assert([2, 3, 4, 6].includes(size) && !peers.length && offers.length === size)
  slots = sources.flatMap((list, owner) => list.flatMap(s => [false, true].map(video =>
    ({ owner, video, screen: s.role === 'screen', id: (video ? s.video : s.audio).id }))))
  subscriptions = sources.map((_, index) => {
    const gate = new RtpSubscriptions(sources.filter((_, i) => i !== index).flat(), size - 1)
    assert(gate.select(1, slots.filter(s => s.video && !s.screen && s.owner !== index).map(s => s.id)))
    return gate
  })
  const answers = await Promise.all(offers.map(({ offer, ice }, i) => answer(offer, ice, i, slots)))
  bindings = offers.map(({ digest }, i) => ({ digest, label: sources[i][0].sender }))
  routes = route(slots, subscriptions)
  return answers.map((answer, i) => ({
    answer,
    proof: signRtpAnswer(secret, offers[i].digest, sources[i][0].sender, offers[i].offer.sdp, answer.sdp),
  }))
}

async function rotate({ index, offer }) {
  const pc = peers[index]
  assert(pc && pc.signalingState === 'stable')
  const { digest, label } = bindings[index]
  await pc.setRemoteDescription(relayOnly({ type: 'offer', sdp: offer }))
  await pc.setLocalDescription(await pc.createAnswer())
  const answer = relayOnly(pc.localDescription).sdp
  return { answer, proof: signRtpAnswer(secret, digest, label, offer, answer) }
}

// Record only timing and booleans. A relay may receive media while its
// outbound path is waiting for an ICE pair or consent.
let watch
let transmit = []
function sampleOutput() {
  for (const [i, peer] of peers.entries()) {
    const ice = peer.iceTransports[0], state = ice.state, ready = ice.connection.canSendApplicationData()
    const prev = transmit[i].at(-1)
    if (transmit[i].length < 32 && (prev?.state !== state || prev.ready !== ready))
      transmit[i].push({ ms: Math.round(performance.now() - started), state, ready })
  }
}
const snapshot = () => routes.map(r => r.state)
function reset() {
  loop.reset()
  loop.enable()
  cpu = process.cpuUsage()
  started = performance.now()
  clearInterval(watch)
  transmit = peers.map(() => [])
  sampleOutput()
  watch = setInterval(sampleOutput, 25)
  for (const { state } of routes) {
    state.gap = state.last = state.bytesIn = state.bytesOut = 0
  }
}
function measure() {
  clearInterval(watch)
  loop.disable()
  const elapsedMs = Math.round(performance.now() - started)
  const { user, system } = process.cpuUsage(cpu)
  return {
    transmit, elapsedMs, cpuMs: Math.round((user + system) / 1000), rssMiB: Math.round(process.memoryUsage.rss() / 1048576),
    operatorLoopMs: Math.round(loop.max / 1e6), states: snapshot(),
  }
}

async function clear() {
  clearInterval(watch)
  loop.disable()
  for (const subscription of subscriptions) subscription.close()
  assert(subscriptions.every(s => slots.every(slot => !s.allows(slot.id))))
  for (const stop of stops.splice(0)) stop.unSubscribe()
  await Promise.all(peers.splice(0).map(p => p.close()))
  bindings = []
  subscriptions = []
  slots = []
  routes = []
}

let closing
function close() {
  return closing ??= (async () => {
    secret.fill(0)
    await clear()
    // Werift may keep a refresh timer after the transports are closed.
    await delay(150)
    assert(!process.getActiveResourcesInfo().some(r => r === 'UDPWrap' || r === 'TCPServerWrap'), 'Open operator socket')
  })()
}

function run(method, arg) {
  if (closing && method !== 'close') throw Error('Operator closed')
  switch (method) {
    case 'identity': return getPublicKey(secret)
    case 'open': return open(arg)
    case 'rotate': return rotate(arg)
    case 'connected':
      for (const pc of peers) {
        const pair = pc.iceTransports[0].getSelectedCandidatePair()
        assert(pair && [pair.local, pair.remote].every(c => c.candidate.includes(' typ relay')), 'Missing operator relay pair')
        assert.equal(pc.connectionState, 'connected')
      }
      return peers.length
    case 'select': {
      const { viewer, seq, ids } = arg
      const gate = subscriptions[viewer]
      const fresh = slots.flatMap(({ id }, i) => ids.includes(id) && !gate.allows(id) ? [i] : [])
      assert(gate.select(seq, ids))
      assert(!gate.select(seq - 1, []))
      for (const i of fresh) routes[i].keyframe()
      return { fresh, copies: routes.map(r => r.state.copies) }
    }
    case 'fault':
      assert(arg === -1 || arg === peers.length - 1)
      routes[0].state.omitFor = arg
      return routes[0].state.omitted
    case 'keyframes':
      for (const i of arg) routes[i].keyframe()
      return
    case 'snapshot': return snapshot()
    case 'reset': return reset()
    case 'measure': return measure()
    case 'clear': return clear()
    case 'close': return close()
    default: throw Error('Unknown operator command')
  }
}

process.on('message', async ({ id, method, arg }) => {
  try {
    const result = await run(method, arg)
    if (process.connected) process.send({ id, result })
  } catch (e) {
    if (process.connected) process.send({ id, error: e.message })
  }
})
process.on('disconnect', async () => {
  await close()
  process.exit(0)
})
