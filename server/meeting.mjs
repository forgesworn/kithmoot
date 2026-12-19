// Dedicated, opt-in meeting origin. No persistence, upstream calls or ICE.
// Run behind an HTTPS reverse proxy that forwards /call upgrades unchanged.
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { WebSocketServer } from 'ws'
import { bytesToHex, key, lease, now, publication, random, read, sources, validRoster } from '../app/meeting/protocol.mjs'

const maxPacket = 525000
const assets = new Map([['/', ['index.html', 'text/html']], ['/meeting.js', ['meeting.js', 'text/javascript']],
  ['/meeting.css', ['meeting.css', 'text/css']], ['/fleetwing.wasm', ['fleetwing.wasm', 'application/wasm']],
  ['/notices.txt', ['notices.txt', 'text/plain']]])

export function meetingServer({ origin, owner, paired, directory = new URL('../app/meeting/dist/', import.meta.url) }) {
  const url = new URL(origin)
  if (url.origin !== origin || (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1')) ||
    !key(owner) || (paired !== undefined && (!key(paired) || owner === paired))) throw Error('Invalid meeting settings')
  const socketOrigin = origin.replace(/^http/, 'ws')
  const files = new Map([...assets].map(([path, [file, type]]) => [path, [readFileSync(new URL(file, directory)), type]]))
  const server = createServer((req, res) => {
    const asset = files.get(req.url)
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader('Permissions-Policy', 'microphone=(self), camera=(self), display-capture=(self), geolocation=()')
    res.setHeader('Content-Security-Policy', "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; object-src 'none'; script-src 'self' 'wasm-unsafe-eval' blob:; style-src 'self'; worker-src 'self' blob:; media-src 'self' blob:; connect-src 'self' " + socketOrigin)
    if (!asset || req.method !== 'GET' || req.headers.host !== url.host) return res.writeHead(404).end()
    res.writeHead(200, { 'Content-Type': asset[1] }).end(asset[0])
  })
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: maxPacket })
  server.on('upgrade', (req, socket, head) => {
    if (req.url !== '/call' || req.headers.origin !== origin || req.headers.host !== url.host || wss.clients.size >= 32) {
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws))
  })
  let roster, host, lastBeat, freezeUntil
  const peers = new Map(), tracks = new Map()
  const send = (ws, message) => {
    if (ws?.readyState !== 1) return
    if (ws.bufferedAmount > 1024 * 1024) return ws.terminate()
    ws.send(JSON.stringify(message))
  }
  function finish() {
    roster = host = freezeUntil = lastBeat = undefined
    peers.clear()
    tracks.clear()
    for (const ws of wss.clients) {
      send(ws, { ended: true })
      ws.close(1000)
      const timeout = setTimeout(() => ws.terminate(), 1000)
      timeout.unref()
      ws.once('close', () => clearTimeout(timeout))
    }
  }
  function check() {
    if (roster && (now() >= roster.end || now() >= lastBeat + lease || now() >= (freezeUntil ?? Infinity))) finish()
  }
  function announce(event) {
    for (const seat of roster.seats) send(peers.get(seat.id), event)
  }
  function remove(ws) {
    if (!ws.device || peers.get(ws.device) !== ws) return
    peers.delete(ws.device)
    if (host === ws) {
      host = undefined
      freezeUntil = now() + 20
      tracks.clear()
      for (const peer of peers.values()) send(peer, { frozen: true })
    } else if (roster?.seats.some(s => s.id === ws.device)) {
      // Freeze all forwarding until the host has rekeyed the remaining set.
      freezeUntil ??= now() + 20
      send(host, { departed: ws.device })
    } else send(host, { cancelled: ws.device })
  }
  function register(ws, id) {
    if (peers.has(id) || ws.device || !key(id)) throw Error()
    ws.device = id
    peers.set(id, ws)
  }
  function update(ws, msg, event) {
    if (msg.op === 'open') {
      if (roster || msg.challenge !== ws.challenge || msg.revision !== 1 || msg.seats.length !== 1 ||
          !validRoster(msg, undefined, paired)) throw Error()
      register(ws, msg.seats[0].id)
      host = ws
    } else {
      if (!roster || !validRoster(msg, roster, paired)) throw Error()
      if (msg.op === 'resume') {
        if (host || msg.challenge !== ws.challenge || !freezeUntil) throw Error()
        register(ws, roster.seats[0].id)
        host = ws
      }
      if (ws !== host || msg.seats.some(s => !peers.has(s.id))) {
        if (ws !== host) throw Error()
        send(ws, { present: [...peers.keys()] })
        return
      }
      for (const seat of roster.seats) {
        if (msg.seats.some(s => s.id === seat.id)) continue
        const peer = peers.get(seat.id)
        peers.delete(seat.id)
        peer?.terminate()
      }
    }
    roster = msg
    tracks.clear()
    lastBeat = now()
    freezeUntil = undefined
    announce(event)
  }
  function control(ws, text) {
    if (text.length > 65536 || ++ws.controls > 40) throw Error()
    const event = JSON.parse(text), msg = read(event)
    if (event.pubkey === owner) {
      if (['open', 'roster', 'resume'].includes(msg.op)) return update(ws, msg, event)
      if (ws !== host || msg.room !== roster.room) throw Error()
      if (msg.op === 'end') return finish()
      if (msg.op === 'decline' && !roster.seats.some(s => s.id === msg.id)) return peers.get(msg.id)?.terminate()
      if (msg.op === 'beat' && msg.revision === roster.revision && event.created_at > lastBeat) {
        lastBeat = event.created_at
        announce(event)
      }
      return
    }
    if (!roster || msg.room !== roster.room) throw Error()
    if (msg.op === 'knock') {
      if (freezeUntil || !host || msg.challenge !== ws.challenge || msg.challenge.length !== 64 ||
          typeof msg.box !== 'string' || msg.box.length > 1024) throw Error()
      if (paired) {
        const proof = read(msg.proof)
        if (msg.proof.pubkey !== paired || proof.op !== 'pair' || proof.device !== event.pubkey ||
            proof.room !== roster.room || proof.challenge !== ws.challenge) throw Error()
      }
      register(ws, event.pubkey)
      send(host, event)
      return
    }
    if (event.pubkey !== ws.device || peers.get(ws.device) !== ws) throw Error()
    const seat = roster.seats.find(s => s.id === ws.device)
    if (!seat) throw Error()
    if (freezeUntil || msg.revision !== roster.revision) return
    if (!Number.isSafeInteger(msg.seq) || msg.seq <= ws.seq) throw Error()
    ws.seq = msg.seq
    if (msg.op === 'start' || msg.op === 'stop') {
      if (!seat.speaker || !publication(msg.id) || !sources.includes(msg.source)) throw Error()
      for (const [id, track] of tracks) {
        if (track.owner === ws && track.source === msg.source) tracks.delete(id)
      }
      if (msg.op === 'start') {
        if (tracks.has(msg.id)) throw Error()
        tracks.set(msg.id, { owner: ws, source: msg.source })
      }
    } else if (!['chat', 'name', 'hand'].includes(msg.op)) throw Error()
    for (const peer of roster.seats) if (peer.id !== ws.device) send(peers.get(peer.id), event)
  }
  function media(ws, data) {
    if (!roster || !host || freezeUntil || data.length < 32) return
    const track = tracks.get(data.subarray(0, 16).toString('hex'))
    if (++ws.frames > 180 || (ws.bytes += data.length) > 2_000_000) throw Error()
    // Frames from a retired generation can still be in flight during rekey.
    if (track?.owner !== ws) return
    const limit = track.source === 'mic' ? 256000 : 96000
    for (const seat of roster.seats) {
      const peer = peers.get(seat.id)
      if (peer !== ws && peer?.readyState === 1 && peer.bufferedAmount < limit) peer.send(data)
    }
  }
  wss.on('connection', ws => {
    check()
    ws.challenge = bytesToHex(random(32))
    ws.started = now()
    ws.controls = ws.frames = ws.bytes = ws.seq = 0
    ws.alive = true
    ws.on('pong', () => { ws.alive = true })
    ws.on('error', () => ws.terminate())
    ws.on('close', () => remove(ws))
    ws.on('message', (data, binary) => {
      check()
      if (ws.readyState !== 1) return
      try { if (binary) media(ws, data); else control(ws, data.toString()) }
      catch { ws.terminate() }
    })
    send(ws, { challenge: ws.challenge, room: roster?.room, paired, owner })
  })
  let ticks = 0
  const timer = setInterval(() => {
    check()
    ticks++
    for (const ws of wss.clients) {
      ws.controls = ws.frames = ws.bytes = 0
      const waiting = !roster?.seats.some(s => s.id === ws.device)
      if (waiting && now() - ws.started > (ws.device ? 120 : 15)) ws.terminate()
      else if (ticks % 10 === 0) {
        if (!ws.alive) ws.terminate()
        else { ws.alive = false; ws.ping() }
      }
    }
  }, 1000)
  return { server, close() { clearInterval(timer); finish(); wss.close(); server.close() } }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { ORIGIN: origin, OWNER: owner, PAIRED: paired, PORT = '8080' } = process.env
  const app = meetingServer({ origin, owner, paired })
  app.server.listen(Number(PORT), '127.0.0.1')
  process.once('SIGTERM', () => app.close())
  process.once('SIGINT', () => app.close())
}
