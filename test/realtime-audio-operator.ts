// This entry point is compiled by the audio fixture only. Its private parent
// pipe also supports an opt-in trace for selected synthetic audio paths.
import { AudioFlight } from './realtime-flight.js'
import { RealtimeForwarder } from '../src/realtime/forwarder.js'
import { isAudioBatch, unpackAudioBatch } from '../src/realtime/audio-batch.js'
import { performance } from 'node:perf_hooks'
import { startRealtimeOperator } from '../server/realtime-operator.js'

if (!process.send || !process.argv[3]) throw new Error('Audio fixture must provide a private IPC channel and prepared runtime')
const snapshot = await startRealtimeOperator(process.argv[2], process.argv[3])
// Average utilisation can hide one pause long enough to expire a queue.
// Keep just the longest timer slip and counts since the previous snapshot.
// Use the operator's own monotonic clock, including for the snapshot bounds.
const tickMs = 10
// A five-second average cannot distinguish a busy thread from a long
// wait. Take differences on timer ticks, never a CPU sample per packet.
// Older versions of Node only provide CPU time for the entire process.
function threadMs() {
  const cpu = process.threadCpuUsage?.()
  return cpu && (cpu.user + cpu.system) / 1000
}
let lastCpu = threadMs(), lastTick = performance.now()
let tickCalls = 0, tickSendMs = 0
let peakTick: { wallMs: number; threadMs?: number; calls: number; sendMs: number } | undefined
let since = lastTick, ticks = 0, over20ms = 0, over80ms = 0, over150ms = 0
let maxSlipMs = 0, peakAtMs = 0
setInterval(() => {
  const now = performance.now()
  const wallMs = now - lastTick
  const slip = wallMs - tickMs
  const cpu = threadMs()
  ticks++
  if (slip > 20) over20ms++
  if (slip > 80) over80ms++
  if (slip > 150) over150ms++
  if (slip > maxSlipMs) {
    maxSlipMs = slip
    peakAtMs = now
    peakTick = { wallMs, calls: tickCalls, sendMs: tickSendMs,
      threadMs: cpu !== undefined && lastCpu !== undefined && cpu >= lastCpu ? cpu - lastCpu : undefined }
  }
  lastTick = now
  lastCpu = cpu
  tickCalls = tickSendMs = 0
}, tickMs).unref()

const newInterval = () => ({ calls: 0, totalMs: 0, maxMs: 0, over1ms: 0, over20ms: 0 })
let sends = newInterval()
function sendSnapshot(id?: number) {
  const until = performance.now()
  const timer = { since, until, ticks, over20ms, over80ms, over150ms, maxSlipMs, peakAtMs, peakTick, sends }
  peakTick = undefined
  sends = newInterval()
  since = until
  ticks = over20ms = over80ms = over150ms = maxSlipMs = peakAtMs = 0
  process.send?.({ id, timer, forwarding: snapshot(), loop: performance.eventLoopUtilization(), cpu: process.cpuUsage(),
    uptimeSeconds: process.uptime() }, () => {})
}
// This isolated fixture process hosts exactly one operator. Observe the
// native link boundary without changing the shipped forwarding path.
type Route = { publication: string; publisher: string; producer: string }
let flights: (Route & { probe: AudioFlight })[] | undefined
const { receive, attach } = RealtimeForwarder.prototype
RealtimeForwarder.prototype.receive = function (id, bytes) {
  if (flights) for (const path of flights) if (path.publisher === id) path.probe.packet(bytes, 'entered')
  return receive.call(this, id, bytes)
}
RealtimeForwarder.prototype.attach = function (id, link, ...args) {
  const send = link.send.bind(link)
  link.send = (bytes, options) => {
    const at = performance.now()
    let accepted: boolean
    try { accepted = send(bytes, options) }
    finally {
      // Time spent inside the synchronous transport call includes any
      // descheduling. It is neither CPU time nor delivery confirmation.
      const cost = performance.now() - at
      tickCalls++
      tickSendMs += cost
      sends.calls++
      sends.totalMs += cost
      sends.maxMs = Math.max(sends.maxMs, cost)
      if (cost > 1) sends.over1ms++
      if (cost > 20) sends.over20ms++
    }
    if (accepted && flights) for (const { producer, probe } of flights) {
      if (producer !== id) continue
      if (isAudioBatch(bytes)) {
        for (const packet of unpackAudioBatch(bytes) ?? []) probe.packet(packet, 'left', at)
      } else probe.packet(bytes, 'left', at)
    }
    return accepted
  }
  return attach.call(this, id, link, ...args)
}
type Request = { id: number; trace: 'read' | Route[] }
process.on('message', raw => {
  if (typeof raw === 'number' && Number.isSafeInteger(raw)) { sendSnapshot(raw); return }
  const message = raw as Request
  if (Number.isSafeInteger(message?.id) && message.trace) {
    if (message.trace === 'read') process.send?.({ id: message.id, flight: flights?.map(({ probe }) => probe.read()) })
    else if (!flights && Array.isArray(message.trace) && message.trace.length <= 4) {
      flights = message.trace.map(route => ({ ...route, probe: new AudioFlight(route.publication) }))
      process.send?.({ id: message.id, flight: true })
    }
  }
})
setInterval(sendSnapshot, 5000).unref()
process.channel?.unref()
