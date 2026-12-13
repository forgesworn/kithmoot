// This entry point is compiled by the audio fixture only. Its private parent
// pipe carries aggregate counters and timing, no participant data or media.
import { performance } from 'node:perf_hooks'
import { startRealtimeOperator } from '../server/realtime-operator.js'

if (!process.send || !process.argv[3]) throw new Error('Audio fixture must provide a private IPC channel and prepared runtime')
const snapshot = await startRealtimeOperator(process.argv[2], process.argv[3])
// Average utilisation can hide one pause long enough to expire a queue.
// Keep just the longest timer slip and counts since the previous snapshot.
// Use the operator's own monotonic clock, including for the snapshot bounds.
const tickMs = 10
let lastTick = performance.now()
let since = lastTick, ticks = 0, over20ms = 0, over80ms = 0, over150ms = 0
let maxSlipMs = 0, peakAtMs = 0
setInterval(() => {
  const now = performance.now()
  const slip = now - lastTick - tickMs
  lastTick = now
  ticks++
  if (slip > 20) over20ms++
  if (slip > 80) over80ms++
  if (slip > 150) over150ms++
  if (slip > maxSlipMs) { maxSlipMs = slip; peakAtMs = now }
}, tickMs).unref()

function sendSnapshot(id?: number) {
  const until = performance.now()
  const timer = { since, until, ticks, over20ms, over80ms, over150ms, maxSlipMs, peakAtMs }
  since = until
  ticks = over20ms = over80ms = over150ms = maxSlipMs = peakAtMs = 0
  process.send?.({ id, timer, forwarding: snapshot(), loop: performance.eventLoopUtilization(), cpu: process.cpuUsage(),
    uptimeSeconds: process.uptime() }, () => {})
}
process.on('message', message => {
  if (typeof message === 'number' && Number.isSafeInteger(message)) sendSnapshot(message)
})
setInterval(sendSnapshot, 5000).unref()
process.channel?.unref()
