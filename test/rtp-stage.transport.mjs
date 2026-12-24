// Private transport workers for the generated load trial. Each worker owns
// its peer connections. The operator keeps the signing key and subscriptions.
// No invitation, identity, frame key or application environment enters here.
import { strict as assert } from 'node:assert'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { monitorEventLoopDelay, PerformanceObserver } from 'node:perf_hooks'
import { MediaStreamTrack, RTCPeerConnection, RtpPacket, RtpHeader } from 'werift'
import { PacketRing } from './rtp-stage.trace.mjs'

// Werift serialises every inactive section with port zero. Rejecting
// the live BUNDLE tag also rejects the added slots in Chromium. Keep
// offered inactive slots in the bundle with no send or receive rights.
// Never reopen a rejected section or alter a candidate or DTLS identity.
export function bundledAnswer(pc, offer) {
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

export async function negotiate(peers, media, offer, ice, index, slots) {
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
  return bundledAnswer(pc, offer)
}

// Local Werift 0.24.4 trial only. restart() discards the selected pair at
// once, so the forwarder cannot send until the member has applied its
// answer and new checks finish. RFC 8445 lets data continue on the pair
// already in use. Hold that one verified pair, for at most five seconds,
// and only until the new pair has consent. Never choose another route.
export function carryDuringRestart(connection) {
  const { restart, resetNominatedPair, send, checkIncoming } = connection
  let held, packets = 0, stale = 0
  function release() {
    if (!held) return
    clearTimeout(held.timer)
    const { close } = held
    held = undefined
    void close?.()
  }
  function hold() {
    if (!connection.canSendApplicationData()) return
    release()
    held = { pair: connection.nominated, timer: setTimeout(release, 5000) }
  }
  connection.restart = function () { hold(); return restart.call(this) }
  connection.resetNominatedPair = function () { hold(); return resetNominatedPair.call(this) }
  // Werift answers a check that still uses the earlier credentials and then
  // lets it nominate a pair in the new generation. That pair loses consent
  // 30 seconds later. Answer it, but never select a route from it.
  connection.checkIncoming = function (message, addr, protocol) {
    const [name] = String(message.getAttributeValue('USERNAME')).split(':')
    if (name !== this.localUsername) { stale++; return }
    return checkIncoming.call(this, message, addr, protocol)
  }
  connection.send = async data => {
    if (connection.canSendApplicationData()) {
      release()
      return send(data)
    }
    if (!held) return
    if (['closed', 'failed'].includes(connection.state)) return release()
    packets++
    await held.pair.protocol.sendData(data, held.pair.remoteAddr)
  }
  return {
    release, get active() { return !!held }, get packets() { return packets }, get stale() { return stale },
    // The forwarder's old allocation must outlive the change of login.
    closeAfter(protocol) {
      if (!held || held.pair.protocol !== protocol) return false
      held.close = () => protocol.close()
      return true
    },
  }
}

export function clearDirections(peers) {
  let cleared = 0
  for (const pc of peers) for (const t of pc.getTransceivers()) {
    t.receiver.stop()
    t.sender.track?.stop()
    t.sender.stop()
    t.sender.replaceRTP({ sequenceNumber: 0, timestamp: 0 })
    assert(!t.sender.track && t.sender.stopped && t.receiver.stopped && t.sender.rtpCache.length === 0)
    cleared++
  }
  return cleared
}

export function checkTransport(pc, index, renewed) {
  const pair = pc.iceTransports[0].getSelectedCandidatePair()
  assert(pair, 'Missing selected operator pair at ' + index)
  for (const side of ['local', 'remote']) {
    const candidate = pair[side].candidate.trim().split(/\s+/)
    const kind = candidate[6] === 'typ' && ['host', 'relay', 'srflx', 'prflx'].includes(candidate[7])
      ? candidate[7] : 'unknown'
    assert(kind === 'relay', 'Unexpected ' + side + ' candidate at ' + index + ' (' + kind + ')')
  }
  if (renewed) assert(pc.iceTransports[0].connection.nominated?.localCandidate === renewed,
    'Operator has not moved to the new allocation')
  assert.equal(pc.connectionState, 'connected')
  assert(pc.iceTransports[0].connection.canSendApplicationData(), 'Waiting for operator consent')
}

// One generation per pool. Set the stop bit synchronously before awaiting
// any close. The two deadlines match the lease's wall and monotonic limits.
export function relayPool(count, slots, lease, concurrency, input, request, trace) {
  const depth = 3 + count * slots.length
  const shared = new Int32Array(new SharedArrayBuffer(4 * (depth + concurrency * 2)))
  function renew({ expires }) {
    const remaining = expires * 1000 - Date.now()
    assert(remaining > 0 && remaining <= 300000)
    Atomics.store(shared, 1, expires)
    Atomics.store(shared, 2, Math.floor(performance.now() + remaining))
  }
  renew(lease)
  const workers = Array.from({ length: concurrency }, (_, group) => {
    const worker = new Worker(new URL(import.meta.url), { env: {}, execArgv: [],
      workerData: { slots, group, count, depth, concurrency, shared, trace: !!trace } })
    let serial = 0, ending = false
    const pending = new Map()
    worker.on('message', msg => {
      if (msg.backlog) return trace(msg.backlog)
      if (msg.packet) Atomics.sub(shared, depth + group, 1)
      if (msg.id) {
        const finish = pending.get(msg.id)
        assert(finish)
        pending.delete(msg.id)
        finish(msg.result)
      } else if (!Atomics.load(shared, 0)) {
        if (msg.packet) {
          assert.equal(slots[msg.slot].owner % concurrency, group)
          input(msg.slot, msg.packet)
        } else request(msg.slot)
      }
    })
    // Fail the isolated trial on a worker error. Never reroute guests.
    worker.on('exit', () => assert(ending, 'A transport worker exited early'))
    // Amortise postMessage overhead across packets already present in
    // this turn. Flush before control requests so a sample cannot overtake
    // any earlier packet. Never wait for another packet or a timer.
    const out = packetBatches(batch => worker.postMessage({ batch }))
    function call(method, args) {
      out.flush()
      return new Promise(resolve => {
        const id = ++serial
        pending.set(id, resolve)
        worker.postMessage({ id, method, args })
      })
    }
    return { worker, call, out, async stop() {
      out.cancel()
      const n = await call('close')
      ending = true
      await worker.terminate()
      return n
    } }
  })
  const group = index => workers[index % concurrency]
  return {
    renew,
    answer: (index, offer, ice) => group(index).call('answer', { index, offer, ice }),
    check: () => Promise.all(workers.map(w => w.call('check'))),
    samples: () => Promise.all(workers.map(w => w.call('sample'))),
    trace: () => Promise.all(workers.map(w => w.call('trace'))),
    // Reject old camera selections at dequeue even while the next page
    // is being negotiated. A speaker and the slides do not change page.
    select(viewer, ids) {
      for (const [i, slot] of slots.entries()) if (slot.video && !slot.screen && !ids.includes(slot.id))
        Atomics.add(shared, 3 + i * count + viewer, 1)
    },
    keyframe: slot => group(slots[slot].owner).worker.postMessage({ request: slot }),
    send(slot, packet, viewers) {
      const camera = slots[slot].video && !slots[slot].screen
      const batches = []
      for (const viewer of viewers) {
        const targets = batches[viewer % concurrency] ??= []
        targets.push(viewer, camera ? Atomics.load(shared, 3 + slot * count + viewer) : -1)
      }
      const routedAt = performance.now()
      for (const [i, targets] of batches.entries()) if (targets) {
        assert(Atomics.add(shared, depth + concurrency + i, 1) < 512, 'Worker output queue full')
        workers[i].out.push({ slot, packet, targets, routedAt })
      }
    },
    async stop() {
      Atomics.store(shared, 0, 1)
      return (await Promise.all(workers.map(w => w.stop()))).reduce((a, b) => a + b, 0)
    },
  }
}

export function packetBatches(post) {
  let queued = [], wake
  function cancel() {
    if (wake) clearImmediate(wake)
    wake = undefined
    queued = []
  }
  function flush() {
    const batch = queued
    cancel()
    if (batch.length) post(batch)
  }
  return { flush, cancel, push(entry) {
    queued.push(entry)
    if (queued.length >= 16) flush()
    else wake ??= setImmediate(flush)
  } }
}

if (!isMainThread && workerData?.shared && parentPort) {
  const { group, count, depth, concurrency, shared, slots, trace } = workerData
  const sent = slots.map(s => trace && !s.video ? new PacketRing() : undefined)
  const peers = [], media = [], inputs = [], stops = []
  const loop = monitorEventLoopDelay({ resolution: 10 })
  loop.enable()
  let maxAgeMs = 0, writes = 0, skipped = 0, batches = 0, packets = 0
  let toRouter = 0, toWorker = 0, longestGC = 0, totalGC = 0
  const gc = new PerformanceObserver(list => {
    for (const entry of list.getEntries()) {
      longestGC = Math.max(longestGC, entry.duration)
      totalGC += entry.duration
    }
  })
  gc.observe({ entryTypes: ['gc'] })
  let cpu = process.threadCpuUsage?.()
  function usage() {
    const delta = cpu && process.threadCpuUsage(cpu)
    return { batches, packets, maxToRouterMs: Math.ceil(toRouter), maxToWorkerMs: Math.ceil(toWorker),
      gcMaxMs: Math.ceil(longestGC), gcTotalMs: Math.ceil(totalGC), cpuMs: delta && Math.round((delta.user + delta.system) / 1000),
      heapMiB: Math.round(process.memoryUsage().heapUsed / 1048576) }
  }
  const live = () => !Atomics.load(shared, 0) && Date.now() < Atomics.load(shared, 1) * 1000 &&
    performance.now() < Atomics.load(shared, 2)
  async function method(name, args) {
    if (name === 'answer') {
      const { index, offer, ice } = args
      assert(index % concurrency === group && !peers[index] && ice)
      const answer = await negotiate(peers, media, offer, ice, index, slots)
      for (const [slot, t] of media[index].entries()) {
        if (slots[slot].owner === index) {
          const source = inputs[slot] = { receiver: t.receiver }
          stops.push(t.receiver.track.onReceiveRtp.subscribe(packet => {
            if (!live()) return
            const { sequenceNumber, timestamp, ssrc, marker, payloadType } = packet.header
            source.ssrc = ssrc
            // Never copy the backing store of a pooled Node Buffer, the
            // sender's extensions, padding or contributing sources.
            assert(Atomics.add(shared, depth + group, 1) < 512, 'Worker input queue full')
            parentPort.postMessage({ slot, packet: { at: performance.now(),
              header: { sequenceNumber, timestamp, ssrc, marker, payloadType },
              payload: Uint8Array.from(packet.payload) } })
          }))
        } else if (slots[slot].video) stops.push(t.sender.onPictureLossIndication.subscribe(() => {
          if (live()) parentPort.postMessage({ slot })
        }))
      }
      return answer
    }
    if (name === 'check') {
      for (const [i, pc] of peers.entries()) if (pc) checkTransport(pc, i)
      return true
    }
    if (name === 'trace') return sent.flatMap((ring, slot) => ring ? [[slot, ring.rows()]] : [])
    if (name === 'sample') {
      const sample = { loopMs: Math.round(loop.max / 1e6), maxAgeMs: Math.ceil(maxAgeMs), writes, skipped, ...usage() }
      cpu = process.threadCpuUsage?.()
      loop.reset()
      maxAgeMs = writes = skipped = batches = packets = 0
      toRouter = toWorker = longestGC = totalGC = 0
      return sample
    }
    assert.equal(name, 'close')
    loop.disable()
    gc.disconnect()
    for (const stop of stops) stop.unSubscribe()
    const active = peers.filter(Boolean)
    const count = clearDirections(active)
    await Promise.all(active.map(p => p.close()))
    return count
  }
  parentPort.on('message', async ({ id, method: name, args, batch, request }) => {
    if (id) {
      parentPort.postMessage({ id, result: await method(name, args) })
      return
    }

    if (!live()) return
    if (request !== undefined) {
      const { receiver, ssrc } = inputs[request]
      if (ssrc !== undefined) void receiver.sendRtcpPLI(ssrc).catch(() => {})
      return
    }
    batches++
    for (const entry of batch) write(entry)
  })
  // Fail the trial at the same deadline. With tracing on, let the parent
  // collect every worker's packet times before it reports the failure.
  let stopped = false
  function stop(message) {
    if (!trace) assert.fail(message)
    if (!stopped) parentPort.postMessage({ backlog: message })
    stopped = true
  }
  function write({ slot, packet, targets, routedAt }) {
    Atomics.sub(shared, depth + concurrency + group, 1)
    const now = performance.now()
    const age = now - packet.at
    packets++
    toRouter = Math.max(toRouter, routedAt - packet.at)
    toWorker = Math.max(toWorker, now - routedAt)
    maxAgeMs = Math.max(maxAgeMs, age)
    if (age > 150) stop('Transport worker backlog exceeded 150 ms ' +
      JSON.stringify({ group, ageMs: Math.round(age), inputMs: Math.round(routedAt - packet.at),
        outputMs: Math.round(now - routedAt), writes, ...usage(), loopMs: Math.round(loop.max / 1e6),
        incoming: Atomics.load(shared, depth + group), outgoing: Atomics.load(shared, depth + concurrency + group) }))
    const payload = Buffer.from(packet.payload.buffer, packet.payload.byteOffset, packet.payload.length)
    for (let i = 0; i < targets.length; i += 2) {
      const viewer = targets[i], version = targets[i + 1]
      assert(slots[slot].owner !== viewer)
      if (version >= 0 && version !== Atomics.load(shared, 3 + slot * count + viewer)) { skipped++; continue }
      const track = media[viewer][slot].sender.track
      const copy = new RtpPacket(new RtpHeader(packet.header), payload)
      if (!live()) return
      track.writeRtp(copy)
      writes++
    }
    sent[slot]?.add(packet.header.timestamp, performance.timeOrigin + now, performance.timeOrigin + performance.now())
  }
}
