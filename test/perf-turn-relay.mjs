// Loopback TURN-over-UDP relay with a per-user uplink shaper, for call-load measurements only.
//
// It is the smallest server that lets Chromium allocate a relay candidate on
// 127.0.0.1: Binding, Allocate, Refresh, CreatePermission, ChannelBind, Send and
// Data indications and ChannelData, over UDP, with the long-term credential
// mechanism. It checks no passwords and is never exposed beyond loopback.
//
// Traffic a client sends to its peers can be shaped (rate, queue and loss) per
// username, which stands in for a constrained mobile uplink because Chromium's
// WebRTC-FakeNetworkSendConfig trial has no effect in current builds.
//
//   node test/perf-turn-relay.mjs --port 34781 --stats /tmp/turn-stats.json \
//     --shape d2=1000:50:1,d3=1000:50:1 [--delay 0] [--down d2=2000:50:0]
//
// --shape user=kbps:queueMs:lossPercent  limits what that user's client sends.
// --down  user=kbps:queueMs:lossPercent  limits what arrives at that client.
// --delay milliseconds added to every relayed packet in both directions.
//
// Every relayed call in a run shares this one process, so while it is held up they all
// go quiet together, and a shaped uplink then drops the burst that follows. It therefore
// touches no file on the thread that forwards packets, and its stats list each time that
// thread ran late (`pauses`), so a sound lost here is not taken for one the call lost.
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { createSocket } from 'node:dgram'
import { writeFileSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'

const args = process.argv.slice(2)
const option = name => { const at = args.indexOf(`--${name}`); return at >= 0 ? args[at + 1] : undefined }
const port = Number(option('port') ?? 34781), statsFile = option('stats'), delayMs = Number(option('delay') ?? 0)
const maxAlloc = Number(option('max-alloc') ?? Infinity), perUser = Number(option('per-user') ?? Infinity)
const gateFile = option('gate')
/** Run `task` every `ms`, never two at once: a slow disk delays the next turn, not the packets. */
function repeat(ms, task) {
  let busy = false
  setInterval(() => { if (!busy) { busy = true; task().catch(() => {}).finally(() => { busy = false }) } }, ms).unref()
}
let gateOn = !gateFile
if (gateFile) repeat(100, async () => { gateOn = (await readFile(gateFile, 'utf8').catch(() => '')).trim() === '1' })

const TICK_MS = 10, PAUSE_MS = 50, MAX_PAUSES = 500
const pauses = [] // when the packet thread ran late: wall clock at the start, and how long
let ticked = performance.now()
setInterval(() => {
  const now = performance.now(), late = now - ticked - TICK_MS
  ticked = now
  if (late >= PAUSE_MS && pauses.length < MAX_PAUSES) pauses.push({ at: Math.round(Date.now() - late), ms: Math.round(late) })
}, TICK_MS).unref()

const credential = option('credential') ?? 'perf', realm = 'perf.relay'
const rules = text => new Map((text ?? '').split(',').filter(Boolean).map(item => {
  const [user, spec] = item.split('='), [kbps, queueMs, loss] = spec.split(':').map(Number)
  return [user, { kbps, queueMs, loss: loss ?? 0, busyUntil: 0, packets: 0, bytes: 0, dropped: 0, lost: 0, maxWaitMs: 0 }]
}))
const up = rules(option('shape')), down = rules(option('down'))
const COOKIE = 0x2112a442
const ATTR = { USERNAME: 6, INTEGRITY: 8, ERROR: 9, CHANNEL: 0x0c, LIFETIME: 0x0d, PEER: 0x12, DATA: 0x13, REALM: 0x14, NONCE: 0x15, RELAYED: 0x16, MAPPED: 0x20 }
const nonce = randomBytes(8).toString('hex')

const pad = n => (4 - n % 4) % 4
const attr = (type, value) => { const out = Buffer.alloc(4 + value.length + pad(value.length)); out.writeUInt16BE(type); out.writeUInt16BE(value.length, 2); value.copy(out, 4); return out }
function xorAddress(address, portNumber) {
  const out = Buffer.alloc(8); out.writeUInt8(1, 1); out.writeUInt16BE(portNumber ^ (COOKIE >>> 16), 2)
  const parts = address.split('.').map(Number); const cookie = Buffer.alloc(4); cookie.writeUInt32BE(COOKIE)
  parts.forEach((part, i) => out.writeUInt8(part ^ cookie[i], 4 + i)); return out
}
function readXorAddress(value) {
  const cookie = Buffer.alloc(4); cookie.writeUInt32BE(COOKIE)
  return { port: value.readUInt16BE(2) ^ (COOKIE >>> 16), address: [0, 1, 2, 3].map(i => value[4 + i] ^ cookie[i]).join('.') }
}
function message(type, id, attributes, key) {
  let body = Buffer.concat(attributes)
  const header = Buffer.alloc(20); header.writeUInt16BE(type); header.writeUInt32BE(COOKIE, 4); id.copy(header, 8)
  header.writeUInt16BE(body.length + (key ? 24 : 0), 2)
  if (key) body = Buffer.concat([body, attr(ATTR.INTEGRITY, createHmac('sha1', key).update(Buffer.concat([header, body])).digest())])
  return Buffer.concat([header, body])
}
function parse(raw) {
  if (raw.length < 20 || raw.readUInt32BE(4) !== COOKIE || raw.readUInt16BE(2) + 20 > raw.length) return undefined
  const attributes = new Map()
  for (let at = 20; at + 4 <= 20 + raw.readUInt16BE(2);) {
    const size = raw.readUInt16BE(at + 2); attributes.set(raw.readUInt16BE(at), raw.subarray(at + 4, at + 4 + size)); at += 4 + size + pad(size)
  }
  return { type: raw.readUInt16BE(), id: raw.subarray(8, 20), attributes }
}

const socket = createSocket('udp4')
const clients = new Map() // "ip:port" -> allocation
const totals = { quotaRefused: 0, allocations: 0, refreshes: 0, sendIndications: 0, channelData: 0, fromPeers: 0, refusedPeers: 0 }

function shaped(rule, bytes, send) {
  if (!rule || !gateOn) { if (delayMs) setTimeout(send, delayMs); else send(); return }
  rule.packets++
  if (rule.loss && Math.random() * 100 < rule.loss) { rule.lost++; return }
  const now = performance.now(), start = Math.max(now, rule.busyUntil), wait = start - now
  if (wait > rule.queueMs) { rule.dropped++; return }
  rule.maxWaitMs = Math.max(rule.maxWaitMs, wait)
  rule.bytes += bytes
  rule.busyUntil = start + (bytes + 28) * 8 / rule.kbps
  setTimeout(send, Math.max(0, rule.busyUntil - now) + delayMs)
}

function reply(rinfo, type, request, attributes, key) { socket.send(message(type, request.id, attributes, key), rinfo.port, rinfo.address) }
function lifetime(seconds) { const v = Buffer.alloc(4); v.writeUInt32BE(seconds); return attr(ATTR.LIFETIME, v) }
function errorAttr(code, text) { const v = Buffer.alloc(4 + text.length); v.writeUInt8(Math.floor(code / 100), 2); v.writeUInt8(code % 100, 3); v.write(text, 4); return attr(ATTR.ERROR, v) }

function allocate(rinfo, request, user) {
  const relay = createSocket('udp4')
  const entry = { user, key: createHash('md5').update(`${user}:${realm}:${credential}`).digest(), relay, rinfo, permissions: new Set(), channels: new Map(), peers: new Map(),
    up: { rule: up.get(user) }, down: { rule: down.get(user) }, upBytes: 0, downBytes: 0, upPackets: 0, downPackets: 0 }
  relay.on('message', (data, from) => {
    totals.fromPeers++
    if (!entry.permissions.has(from.address)) { totals.refusedPeers++; return }
    const channel = entry.peers.get(`${from.address}:${from.port}`)
    const frame = channel === undefined
      ? message(0x0017, randomBytes(12), [attr(ATTR.PEER, xorAddress(from.address, from.port)), attr(ATTR.DATA, data)])
      : Buffer.concat([Buffer.from([channel >> 8, channel & 255, data.length >> 8, data.length & 255]), data])
    shaped(entry.down.rule, frame.length, () => { entry.downBytes += data.length; entry.downPackets++; socket.send(frame, entry.rinfo.port, entry.rinfo.address) })
  })
  relay.on('error', () => {})
  relay.bind(0, '127.0.0.1', () => {
    clients.set(`${rinfo.address}:${rinfo.port}`, entry)
    totals.allocations++
    const bound = relay.address()
    reply(rinfo, 0x0103, request, [attr(ATTR.RELAYED, xorAddress('127.0.0.1', bound.port)), attr(ATTR.MAPPED, xorAddress(rinfo.address, rinfo.port)), lifetime(600)], entry.key)
  })
}

function forward(entry, peer, data) {
  shaped(entry.up.rule, data.length, () => { entry.upBytes += data.length; entry.upPackets++; entry.relay.send(data, peer.port, peer.address) })
}

socket.on('message', (raw, rinfo) => {
  const from = `${rinfo.address}:${rinfo.port}`, entry = clients.get(from)
  if (raw.length >= 4 && raw[0] >= 0x40 && raw[0] <= 0x7f) {
    const channel = raw.readUInt16BE(), size = raw.readUInt16BE(2), peer = entry?.channels.get(channel)
    if (entry && peer) { totals.channelData++; forward(entry, peer, raw.subarray(4, 4 + size)) }
    return
  }
  const request = parse(raw)
  if (!request) return
  if (request.type === 0x0016) { // Send indication
    const peer = request.attributes.get(ATTR.PEER), data = request.attributes.get(ATTR.DATA)
    if (entry && peer && data) { totals.sendIndications++; forward(entry, readXorAddress(peer), data) }
    return
  }
  if (request.type === 0x0001) { reply(rinfo, 0x0101, request, [attr(ATTR.MAPPED, xorAddress(rinfo.address, rinfo.port))]); return }
  const user = request.attributes.get(ATTR.USERNAME)?.toString()
  if (!request.attributes.has(ATTR.INTEGRITY) || !user) {
    reply(rinfo, request.type | 0x0110, request, [errorAttr(401, 'Unauthorized'), attr(ATTR.REALM, Buffer.from(realm)), attr(ATTR.NONCE, Buffer.from(nonce))]); return
  }
  if (request.type === 0x0003 && !entry) {
    const live = [...clients.values()]
    if (live.length >= maxAlloc || live.filter(other => other.user === user).length >= perUser) {
      totals.quotaRefused++
      reply(rinfo, 0x0113, request, [errorAttr(486, 'Allocation Quota Reached')]); return
    }
  }
  if (request.type === 0x0003) { if (entry) reply(rinfo, 0x0103, request, [errorAttr(437, 'Allocation Mismatch')]); else allocate(rinfo, request, user); return }
  if (!entry) { reply(rinfo, request.type | 0x0110, request, [errorAttr(437, 'Allocation Mismatch')]); return }
  if (request.type === 0x0004) { // Refresh
    totals.refreshes++
    const wanted = request.attributes.get(ATTR.LIFETIME)?.readUInt32BE() ?? 600
    if (wanted === 0) { entry.relay.close(); clients.delete(from) }
    reply(rinfo, 0x0104, request, [lifetime(wanted === 0 ? 0 : 600)], entry.key); return
  }
  if (request.type === 0x0008) { // CreatePermission
    for (const [type, value] of request.attributes) if (type === ATTR.PEER) entry.permissions.add(readXorAddress(value).address)
    reply(rinfo, 0x0108, request, [], entry.key); return
  }
  if (request.type === 0x0009) { // ChannelBind
    const channel = request.attributes.get(ATTR.CHANNEL)?.readUInt16BE(), peer = request.attributes.get(ATTR.PEER)
    if (channel === undefined || !peer) { reply(rinfo, 0x0119, request, [errorAttr(400, 'Bad Request')], entry.key); return }
    const address = readXorAddress(peer)
    entry.channels.set(channel, address); entry.peers.set(`${address.address}:${address.port}`, channel); entry.permissions.add(address.address)
    reply(rinfo, 0x0109, request, [], entry.key); return
  }
  reply(rinfo, request.type | 0x0110, request, [errorAttr(400, 'Unsupported')], entry.key)
})

function snapshot() {
  const users = {}
  for (const entry of clients.values()) {
    const row = users[entry.user] ??= { allocations: 0, upBytes: 0, upPackets: 0, downBytes: 0, downPackets: 0 }
    row.allocations++; row.upBytes += entry.upBytes; row.upPackets += entry.upPackets; row.downBytes += entry.downBytes; row.downPackets += entry.downPackets
  }
  const shape = rule => rule && { kbps: rule.kbps, queueMs: rule.queueMs, lossPercent: rule.loss, offeredPackets: rule.packets, sentBytes: rule.bytes, tailDropped: rule.dropped, randomLost: rule.lost, maxQueueWaitMs: Math.round(rule.maxWaitMs * 10) / 10 }
  for (const [user, rule] of up) (users[user] ??= {}).uplinkShaper = shape(rule)
  for (const [user, rule] of down) (users[user] ??= {}).downlinkShaper = shape(rule)
  return { delayMs, totals, users, pauses }
}
const stats = () => JSON.stringify(snapshot(), null, 2)
if (statsFile) repeat(2000, () => writeFile(statsFile, stats()))
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { if (statsFile) writeFileSync(statsFile, stats()); process.exit(0) })
socket.bind(port, '127.0.0.1', () => console.log(`perf turn relay on 127.0.0.1:${port}`))
