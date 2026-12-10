// This entry point is compiled by the audio fixture only. Its private parent
// pipe carries cumulative counts, no participant data or media.
import { performance } from 'node:perf_hooks'
import { startRealtimeOperator } from '../server/realtime-operator.js'

if (!process.send || !process.argv[3]) throw new Error('Audio fixture must provide a private IPC channel and prepared runtime')
const snapshot = await startRealtimeOperator(process.argv[2], process.argv[3])
function sendSnapshot(id?: number) {
  process.send?.({ id, forwarding: snapshot(), loop: performance.eventLoopUtilization(), cpu: process.cpuUsage(),
    uptimeSeconds: process.uptime() }, () => {})
}
process.on('message', message => {
  if (typeof message === 'number' && Number.isSafeInteger(message)) sendSnapshot(message)
})
setInterval(sendSnapshot, 5000).unref()
process.channel?.unref()
