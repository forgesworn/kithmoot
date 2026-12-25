/** Loaded into a disposable forwarder process before anything else. Each
 * second it writes how late packets are when the forwarder first sees them,
 * how long its event loop was held up, and what still waits to be sent. The
 * file is named in this module's address, since that process has no
 * environment. Lateness is measured against the promptest packet so far of
 * the same sender and track, so it needs no common clock. */
import { appendFile } from 'node:fs/promises'
import dgram from 'node:dgram'
import { syncBuiltinESMExports } from 'node:module'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { RtpForwarder } from '../dist/src/node/rtp-forwarder/forwarder.js'

/** Chromium's number for it, and every device here is one. */
const OPUS = 111
const file = new URL(import.meta.url).searchParams.get('file')
/** Never on the forwarder's own time: a slow disk must not hold its packets up. */
let written = Promise.resolve()
const append = line => { written = written.then(() => appendFile(file, line)).catch(() => {}) }
const sockets = new Set(), { createSocket } = dgram
dgram.createSocket = (...options) => {
  const socket = createSocket(...options)
  sockets.add(socket)
  socket.once('close', () => sockets.delete(socket))
  return socket
}
syncBuiltinESMExports()

const sources = new Map(), late = { sound: 0, picture: 0, soundSent: 0, pictureSent: 0 }
let received = 0, sent = 0, current = { kind: 'sound', ms: 0 }
RtpForwarder.prototype.relayed = function (slot, packet, viewer) {
  // Copies are sent in the same turn as their packet is received.
  if (viewer !== undefined) { sent++; late[current.kind + 'Sent'] = Math.max(late[current.kind + 'Sent'], current.ms); return }
  received++
  const { ssrc, timestamp, payloadType } = packet.header, now = performance.now(), key = `${slot}:${ssrc}`
  const video = payloadType !== OPUS, rate = video ? 90 : 48, old = sources.get(key)
  if (!old) { sources.set(key, { timestamp, media: 0, least: now }); current = { kind: video ? 'picture' : 'sound', ms: 0 }; return }
  old.media += ((timestamp - old.timestamp) | 0) / rate
  old.timestamp = timestamp
  const offset = now - old.media
  old.least = Math.min(old.least, offset)
  current = { kind: video ? 'picture' : 'sound', ms: offset - old.least }
  late[current.kind] = Math.max(late[current.kind], current.ms)
}

/** `3<1`: viewer 1 asked for camera 3 to begin again. `3>`: its sender was asked. */
let asks = []
RtpForwarder.prototype.pictureAsked = (slot, viewer) => { asks.push(viewer === undefined ? `${slot}>` : `${slot}<${viewer}`) }

const loop = monitorEventLoopDelay({ resolution: 10 })
loop.enable()
let cpu = process.cpuUsage(), at = performance.now()
setInterval(() => {
  const used = process.cpuUsage(cpu), now = performance.now(), ms = Math.round
  let queued = 0
  for (const socket of sockets) { try { queued += socket.getSendQueueSize() } catch { /* Not bound yet. */ } }
  append(JSON.stringify({ ...(asks.length && { asks: asks.join(' ') }), soundLateMs: ms(late.sound), pictureLateMs: ms(late.picture), soundSentLateMs: ms(late.soundSent), pictureSentLateMs: ms(late.pictureSent), heldUpMs: ms(loop.max / 1e6), cpu: ms(100 * (used.user + used.system) / 1000 / (now - at)), received, sent, unsentBytes: queued }) + '\n')
  cpu = process.cpuUsage(); at = now; late.sound = late.picture = late.soundSent = late.pictureSent = received = sent = 0; asks = []
  loop.reset()
}, 1000).unref()
