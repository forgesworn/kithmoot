// Disposable lab operator. Receive only routing labels, WebRTC offers,
// operator TURN logins and test commands over a private IPC pipe. No
// invitation, member signalling, Fleetwing grants or browser control.
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { signRtpAnswer } from '../dist/src/realtime/rtp-admission.js'
import { strict as assert } from 'node:assert'
import { loopPauses } from './rtp-loop-pauses.mjs'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { MediaStreamTrack, RTCPeerConnection } from 'werift'
import { RtpOperatorCall } from '../dist/src/realtime/rtp-operator.js'

assert(process.send, 'Start via rtp-stage.mjs')
const secret = generateSecretKey()
const peers = [], stops = []
const negotiated = new WeakMap()
const control = new AbortController()
let audience
const loop = monitorEventLoopDelay({ resolution: 10 })
let media = [], bindings = [], subscriptions = [], slots = [], routes = [], started, cpu
// Werift serialises every inactive section with port zero. Rejecting
// the live BUNDLE tag also rejects the added slots in Chromium. Keep
// offered inactive slots in the bundle with no send or receive rights.
// Never reopen a rejected section or alter a candidate or DTLS identity.
function bundledAnswer(pc, offer) {
  const description = pc.localDescription
  const original = offer.sdp.split(/(?=^m=)/m)
  const parts = description.sdp.split(/(?=^m=)/m)
  assert.equal(parts.length, original.length)
  return { type: 'answer', sdp: parts.map((part, i) => {
    if (!i || !/^a=inactive\s*$/m.test(part) || !/^a=inactive\s*$/m.test(original[i]) ||
        /^m=\S+ 0 /.test(original[i])) return part
    return part.replace(/^(m=\S+) 0 /, '$1 9 ')
  }).join('') }
}

async function answer(offer, ice, index, slots) {
  assert.equal(!!ice, !peers[index])
  assert.equal(offer.type, 'offer')
  const { digest, label } = bindings[index]
  const finish = audience.prepare(index, digest, label, offer.sdp, negotiated.get(peers[index]))
  const pc = peers[index] ?? new RTCPeerConnection({ iceTransportPolicy: 'relay', bundlePolicy: 'max-bundle', iceUseIpv6: false,
    iceServers: [{ urls: 'stun:127.0.0.1:9' }, ice] })
  peers[index] = pc
  await pc.setRemoteDescription({ type: 'offer', sdp: offer.sdp })
  const all = pc.getTransceivers()
  const transceivers = media[index] = all.filter(t => t.offerDirection !== 'inactive')
  for (const t of all) if (t.offerDirection === 'inactive') {
    // Werift otherwise recycles former recvonly slots on the next offer.
    // Reserve every retired MID. None may carry the new audience.
    t.usedForSender = true
    t.setDirection('inactive')
  }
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
  const result = bundledAnswer(pc, offer)
  const port = finish(result.sdp)
  negotiated.set(pc, port.layout)
  return { result, port }
}

function route(slots, subscriptions) {
  return slots.map(({ owner, video }, i) => {
    const inbound = media[owner][i].receiver
    const state = { last: 0, gap: 0, gapEndMs: 0, bytesIn: 0, bytesOut: 0, input: 0, omitFor: -1, omitted: 0, requests: 0, copies: peers.map(() => 0) }
    let ssrc, requested = -Infinity
    function keyframe() {
      if (!video || ssrc === undefined || performance.now() - requested < 200) return
      state.requests++
      requested = performance.now()
      void inbound.sendRtcpPLI(ssrc).catch(() => {})
    }
    const outputs = peers.map((pc, index) => {
      if (index === owner) return
      const out = media[index][i].sender
      if (video) stops.push(out.onPictureLossIndication.subscribe(keyframe))
      return out.track
    })
    let firstPacket, lastPacket
    stops.push(inbound.track.onReceiveRtp.subscribe(packet => {
      const now = performance.now()
      if (!state.last && started) {
        state.firstMs = Math.round(now - started)
        if (lastPacket) state.restartGap = {
          wallMs: Math.round(now - lastPacket.at),
          audioClockMs: Math.round(((packet.header.timestamp - lastPacket.stamp) >>> 0) / 48),
          packetStep: (packet.header.sequenceNumber - lastPacket.seq) & 0xffff,
        }
      }
      if (!video) {
        const prior = lastPacket
        lastPacket = { at: now, stamp: packet.header.timestamp, seq: packet.header.sequenceNumber }
        firstPacket ??= lastPacket
        // Compare the Opus clock to monotonic arrival time without
        // persisting timestamps or sequence numbers from either device.
        state.clockSkewMs = Math.round(((lastPacket.stamp - firstPacket.stamp) | 0) / 48 - (now - firstPacket.at))
        if (prior && state.restartGap) {
          const steps = state.restartGap.steps ??= []
          if (steps.length < 8) steps.push([Math.round(now - prior.at), ((lastPacket.stamp - prior.stamp) | 0) / 48])
        }
      }
      if (state.last && now - state.last > state.gap) {
        state.gap = now - state.last
        state.gapEndMs = started ? Math.round(now - started) : 0
      }
      state.last = now
      state.input++
      state.bytesIn += packet.payload.length
      ssrc = packet.header.ssrc
      subscriptions[owner].forward(i, index => {
        const output = outputs[index]
        if (state.dropInitialPicture && index === 2) { state.droppedPicturePackets++; return }
        // Controlled fault only on the generated first microphone and
        // only for the chosen viewer during the impairment phase.
        if (index === state.omitFor && state.input % 10 < 2) { state.omitted++; return }
        // Werift rewrites the header in place for each receiver. Never reuse
        // a sibling's header or pass the publisher's extension metadata on.
        const copy = packet.clone()
        copy.header.extensions = []
        copy.header.extension = false
        output.writeRtp(copy)
        state.copies[index]++
        state.bytesOut += packet.payload.length
      })
    }))
    return { state, keyframe }
  })
}

// There is no default camera subscription. Even the first page must
// come from a confirmed listener in this generation.
async function open({ offers, sources, lease }) {
  const size = sources.length
  assert([2, 3, 4, 5, 6, 7, 8, 11, 12, 15, 16, 23, 24].includes(size) && !routes.length && peers.length <= size && !audience)
  assert(offers.length === size || (size === 3 && (peers.length === 0 || peers.length === 2) && offers.length === 2))
  assert(offers.every(o => o.digest === lease.digest))
  const generation = audience = new RtpOperatorCall(getPublicKey(secret), lease, sources, control.signal,
    () => { void close() })
  slots = generation.slots
  bindings = sources.map(list => ({ digest: lease.digest, label: list[0].sender }))
  const answers = await Promise.all(offers.map(({ offer, ice }, i) => answer(offer, ice, i, slots)))
  assert(generation === audience && generation.live)
  for (let i = 0; i < answers.length; i++) subscriptions[i] = answers[i].port
  routes = route(slots.filter(s => s.owner < peers.length), subscriptions)
  return answers.map(({ result: answer }, i) => ({
    answer,
    proof: signRtpAnswer(secret, offers[i].digest, sources[i][0].sender, offers[i].offer.sdp, answer.sdp),
  }))
}

// The first two have already received fresh grants for the full roster.
// No old route survives. Connect the returning listener to the new set
// only after negotiating its own transport with the same approval.
async function extend({ offer, ice, digest }) {
  const i = peers.length
  assert(i === 2 && bindings.length === 3 && digest === bindings[i].digest && ice)
  const generation = audience
  const { result: response, port } = await answer(offer, ice, i, slots)
  assert(generation === audience && generation.live)
  subscriptions[i] = port
  const proof = signRtpAnswer(secret, digest, bindings[i].label, offer.sdp, response.sdp)
  assert.equal(subscriptions.length, peers.length)
  for (const stop of stops.splice(0)) stop.unSubscribe()
  routes = route(slots, subscriptions)
  return { answer: response, proof }
}

// Local Werift 0.24.4 trial only. restart() normally retains and offers
// the previous TURN protocols. To measure a real allocation change we
// need to close those clients, then require a different local candidate.
// This uses library internals and only supports the loopback UDP fixture.
// Leave all ICE checks, nomination and consent to the ICE agent.
async function replaceOperatorLogin(transport, ice) {
  const connection = transport.connection
  const { options, turnServer, protocols } = connection
  assert(options.forceTurn && turnServer?.[0] === '127.0.0.1' && options.turnTransport === 'udp')
  assert(ice.urls === 'turn:127.0.0.1:' + turnServer[1] + '?transport=udp')
  assert(ice.username && ice.username !== options.turnUsername && ice.credential && ice.credential !== options.turnPassword)
  const expires = user => Number(user.split(':')[0])
  assert(expires(options.turnUsername) > Date.now() / 1000 && expires(ice.username) > expires(options.turnUsername))
  assert(protocols.length === 1 && protocols[0].turn && protocols[0].localCandidate?.type === 'relay')
  const old = protocols[0].localCandidate.port
  assert(Number.isInteger(old))
  transport.restart()
  assert(!connection.canSendApplicationData() && !connection.nominated)
  await protocols[0].close()
  protocols.shift()
  options.turnUsername = ice.username
  options.turnPassword = ice.credential
  return () => {
    const current = connection.localCandidates
    assert(current.length === 1 && protocols.length === 1 && current[0] === protocols[0].localCandidate)
    assert(current[0].type === 'relay' && current[0].port !== old && current[0].ufrag === connection.localUsername)
    return current[0]
  }
}

async function rotate({ index, offer, ice }) {
  const pc = peers[index]
  assert(pc && pc.signalingState === 'stable')
  const { digest, label } = bindings[index]
  const finish = subscriptions[index].restart(offer)
  const remote = { type: 'offer', sdp: offer }
  // With any inactive section Werift treats a new username as ICE
  // renomination. The signed restart requires new credentials on both
  // sides of the one bundle, including after an audience change.
  const usernames = new Set([...offer.matchAll(/^a=ice-ufrag:(\S+)/gm)].map(m => m[1]))
  assert.equal(pc.iceTransports.length, 1)
  const [transport] = pc.iceTransports
  assert(usernames.size === 1 && !usernames.has(transport.connection.remoteUsername))
  const bound = bindings[index]
  if (bound.renewed) assert(transport.connection.nominated?.localCandidate === bound.renewed,
    'Prior operator allocation was not selected')
  const fresh = ice && await replaceOperatorLogin(transport, ice)
  if (!fresh && pc.getTransceivers().some(t => t.direction === 'inactive')) transport.restart()
  await pc.setRemoteDescription(remote)
  await pc.setLocalDescription(await pc.createAnswer())
  if (fresh) {
    bound.renewed = fresh()
    bound.replacements = (bound.replacements ?? 0) + 1
  }
  const answer = bundledAnswer(pc, { sdp: offer }).sdp
  finish(answer)
  const proof = signRtpAnswer(secret, digest, label, offer, answer)
  // Werift skips connect() for a live DTLS session. A new ICE
  // generation still needs its own checks. Start them independently
  // of the response so the client can apply the answer and nominate.
  // Only the ICE implementation may establish consent.
  assert(pc.iceTransports[0] === transport && transport.state === 'completed')
  void transport.start().catch(() => pc.close())
  return { answer, proof }
}

// Record only timing and booleans. A relay may receive media while its
// outbound path is waiting for an ICE pair or consent.
let watch, stopPauses
let transmit = [], consent = []
// The same pair can remain nominated after its outbound consent expires.
// Observe the ICE implementation's own counters without issuing checks,
// changing deadlines or keeping candidate ids or transport addresses.
function observeConsent(index, connection, row) {
  const pair = connection.nominated
  if (!pair) return
  const changes = consent[index]
  const next = {
    replacements: row.replacements, state: row.state, ready: row.ready,
    consentRequests: pair.consentRequestsSent, requests: pair.requestsSent,
    responses: pair.responsesReceived, received: pair.requestsReceived, replied: pair.responsesSent,
  }
  const last = changes.at(-1)
  if (Object.keys(next).some(k => last?.[k] !== next[k])) {
    changes.push({ ms: Math.round(performance.now() - started), ...next })
    if (changes.length > 32) changes.shift()
  }
}
function connectionStatus(ice, binding) {
  const pair = ice.connection.nominated
  return {
    state: ice.state, selected: !!ice.getSelectedCandidatePair(),
    ready: ice.connection.canSendApplicationData(), current: !!pair && pair.localCandidate === binding.renewed,
    replacements: binding.replacements ?? 0,
  }
}
function sampleOutput() {
  for (const [i, peer] of peers.entries()) {
    const row = connectionStatus(peer.iceTransports[0], bindings[i])
    observeConsent(i, peer.iceTransports[0].connection, row)
    const prev = transmit[i].at(-1)
    if (transmit[i].length < 160 && Object.keys(row).some(k => prev?.[k] !== row[k]))
      transmit[i].push({ ms: Math.round(performance.now() - started), ...row })
  }
}
const snapshot = () => routes.map(r => r.state)
function reset(steady = false) {
  loop.reset()
  loop.enable()
  cpu = process.cpuUsage()
  started = performance.now()
  stopPauses?.()
  stopPauses = loopPauses(started)
  clearInterval(watch)
  transmit = peers.map(() => [])
  consent = peers.map(() => [])
  sampleOutput()
  watch = setInterval(sampleOutput, 25)
  for (const { state } of routes) {
    // Packet counts and byte counts must cover the same steady interval.
    // Later pause/resume checks still rely on cumulative packet counts.
    if (steady) {
      state.input = 0
      state.copies.fill(0)
    }
    delete state.firstMs
    delete state.restartGap
    state.gap = state.gapEndMs = state.last = state.bytesIn = state.bytesOut = 0
  }
}
function measure() {
  clearInterval(watch)
  loop.disable()
  const elapsedMs = Math.round(performance.now() - started)
  const { user, system } = process.cpuUsage(cpu)
  return {
    transmit, consent, operatorPauses: stopPauses(), elapsedMs, cpuMs: Math.round((user + system) / 1000), rssMiB: Math.round(process.memoryUsage.rss() / 1048576),
    operatorLoopMs: Math.round(loop.max / 1e6), states: snapshot(),
  }
}

async function clear(keep = 0) {
  stopPauses?.()
  stopPauses = undefined
  assert(keep === 0 || (keep === 2 && peers.length >= keep))
  clearInterval(watch)
  loop.disable()
  audience?.close()
  audience = undefined
  assert(subscriptions.every(s => slots.every(slot => !s.allows(slot.id))))
  for (const stop of stops.splice(0)) stop.unSubscribe()
  // Stopping a Werift sender alone leaves its retransmission history.
  // End every retired direction and flush that history before keeping
  // an empty transport. No future group may replay a cached packet.
  let cleared = 0
  for (const pc of peers) for (const t of pc.getTransceivers()) {
    t.receiver.stop()
    t.sender.track?.stop()
    t.sender.stop()
    t.sender.replaceRTP({ sequenceNumber: 0, timestamp: 0 })
    assert(!t.sender.track && t.sender.stopped && t.receiver.stopped && t.sender.rtpCache.length === 0)
    cleared++
  }
  await Promise.all(peers.splice(keep).map(p => p.close()))
  media = []
  bindings = []
  subscriptions = []
  slots = []
  routes = []
  return cleared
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
    case 'permit': return audience.renew(arg)
    case 'extend': return extend(arg)
    case 'rotate': return rotate(arg)
    case 'activate':
    case 'connected':
      for (const [index, pc] of peers.entries()) {
        const pair = pc.iceTransports[0].getSelectedCandidatePair()
        assert(pair, 'Missing selected operator pair at ' + index)
        for (const side of ['local', 'remote']) {
          const candidate = pair[side].candidate.trim().split(/\s+/)
          const kind = candidate[6] === 'typ' && ['host', 'relay', 'srflx', 'prflx'].includes(candidate[7])
            ? candidate[7] : 'unknown'
          assert(kind === 'relay', 'Unexpected ' + side + ' candidate at ' + index + ' (' + kind + ')')
        }
        const renewed = bindings[index].renewed
        if (renewed) assert(pc.iceTransports[0].connection.nominated?.localCandidate === renewed,
          'Operator has not moved to the new allocation')
        assert.equal(pc.connectionState, 'connected')
        assert(pc.iceTransports[0].connection.canSendApplicationData(), 'Waiting for operator consent')
      }
      // Only the private controller can grant routing after the clients
      // verify the answers. Observing connected pairs never grants it.
      if (method === 'activate') {
        assert(audience?.live && peers.length && subscriptions.length === peers.length)
        assert(Array.isArray(arg.labels) && arg.labels.length === peers.length)
        for (let i = 0; i < peers.length; i++) {
          assert(arg.digest === bindings[i].digest && arg.labels[i] === bindings[i].label)
        }
        for (let i = 0; i < peers.length; i++) {
          if (bindings[i].active) continue
          assert(subscriptions[i].activate(arg.digest, arg.labels[i]))
          bindings[i].active = true
        }
      }
      return peers.length
    case 'renewed':
      return bindings.map((b, i) => {
        if (b.renewed) {
          const ice = peers[i].iceTransports[0].connection
          assert(ice.nominated?.localCandidate === b.renewed && ice.canSendApplicationData(),
            'Operator replacement not ready ' + JSON.stringify({
              index: i, ms: Math.round(performance.now() - started),
              status: connectionStatus(peers[i].iceTransports[0], b),
              changes: transmit[i]?.slice(-12), consent: consent[i],
            }))
        }
        return b.replacements ?? 0
      })
    case 'select': {
      const { viewer, digest, label, seq, ids } = arg
      if (!Number.isSafeInteger(viewer) || viewer < 0 || !Array.isArray(ids)) return false
      const binding = bindings[viewer], gate = subscriptions[viewer]
      // A delayed first request can arrive after a different viewer
      // already received cameras at this index, or after the port closed.
      if (!binding?.active || binding.digest !== digest || binding.label !== label || !gate) return false
      if (seq === 1) {
        for (const [i, route] of routes.entries()) {
          if (slots[i].video && !slots[i].screen) assert.equal(route.state.copies[viewer], 0)
        }
      }
      const fresh = slots.flatMap(({ id }, i) => ids.includes(id) && !gate.allows(id) ? [i] : [])
      if (!gate.select(digest, label, seq, ids)) return false
      assert(!gate.select(digest, label, seq - 1, []))
      // A signed member may still be connecting its transport.
      for (const i of fresh) routes[i]?.keyframe()
      return { fresh, copies: routes.map(r => r.state.copies) }
    }
    case 'nativeUploadFault':
    case 'uploadFault': {
      // Local lab only. Drop generated microphone packets before Werift
      // counts them, so its normal receiver reports reach the publisher.
      const native = method === 'nativeUploadFault'
      const index = native ? 8 : 0, owner = native ? 2 : 0
      assert(native ? peers.length === 3 && slots.length === 10 : [3, 6, 8, 12, 16, 24].includes(peers.length))
      assert(slots[index].owner === owner && !slots[index].video && !slots[index].screen)
      const receiver = media[owner][index].receiver
      if (arg === true) {
        assert(!routes[index].restore)
        const handle = receiver.handleRTP
        assert.equal(typeof handle, 'function')
        let seen = 0, omitted = 0
        receiver.handleRTP = function (...args) {
          if (++seen % 5 === 0) { omitted++; return }
          return handle.apply(this, args)
        }
        routes[index].restore = () => {
          receiver.handleRTP = handle
          return { seen, omitted }
        }
        return true
      }
      assert(arg === false && routes[index].restore)
      const result = routes[index].restore()
      delete routes[index].restore
      return result
    }
    case 'fault':
      assert(arg === -1 || arg === peers.length - 1)
      routes[0].state.omitFor = arg
      return routes[0].state.omitted
    case 'dropInitialPicture': {
      // Mixed three-client fixture only. Nothing is buffered or replayed.
      const { slot, drop } = arg
      assert(peers.length === 3 && (slot === 5 || slot === 7))
      assert(slots[slot].owner === 1 && slots[slot].video && slots[slot].screen === (slot === 7))
      const state = routes[slot].state
      if (drop === true) {
        assert(!bindings[2].active && !state.copies[2] && state.dropInitialPicture === undefined)
        state.droppedPicturePackets = 0
      } else assert(drop === false && state.dropInitialPicture === true)
      state.dropInitialPicture = drop
      return state.droppedPicturePackets
    }
    case 'keyframes':
      for (const i of arg) routes[i].keyframe()
      return
    case 'heartbeat':
      return { loopMs: Math.round(loop.max / 1e6), consent, recent: transmit.map(rows => rows.slice(-6)) }
    case 'snapshot': return snapshot()
    case 'reset': return reset(arg === 'steady')
    case 'measure': return measure()
    case 'clear': return clear(arg)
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
  control.abort()
  await close()
  process.exit(0)
})
