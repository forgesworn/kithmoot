// Local node partition for the RTP trial. Challenge the fixture devices and
// deliver live events only. No public sockets, stored messages or media.
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { WebSocketServer } from 'ws'
import { verifyEvent } from 'nostr-tools/pure'
import { KINDS } from '../dist/src/kinds.js'
import { matchFilters } from 'nostr-tools/filter'

export async function localNodeRelay(node, devices, port = 0) {
  const server = new WebSocketServer({ host: '127.0.0.1', port, maxPayload: 256 * 1024 })
  const subscriptions = new Map(), admitted = new Set()
  const requests = []
  let logins = 0
  server.on('connection', socket => {
    const challenge = randomBytes(24).toString('hex')
    const send = value => socket.send(JSON.stringify(value))
    socket.on('close', () => subscriptions.delete(socket))
    send(['AUTH', challenge])
    socket.on('message', bytes => {
      try {
        const [method, arg, ...filters] = JSON.parse(bytes.toString())
        if (method === 'AUTH') {
          const ok = !subscriptions.has(socket) && devices.includes(arg.pubkey) && arg.kind === 22242 &&
            Math.abs(arg.created_at - Math.floor(Date.now() / 1000)) <= 60 && verifyEvent(arg) &&
            JSON.stringify(arg.tags) === JSON.stringify([
              ['relay', node.relay], ['challenge', challenge], ['room', node.room], ['mode', 'room'],
            ])
          send(['OK', arg.id, ok, ''])
          if (!ok) return socket.close()
          subscriptions.set(socket, new Map())
          admitted.add(arg.pubkey)
          logins++
          return
        }
        const active = subscriptions.get(socket)
        if (!active) return socket.close()
        if (method === 'REQ') {
          active.set(arg, filters)
          send(['EOSE', arg])
        } else if (method === 'CLOSE') active.delete(arg)
        else if (method === 'EVENT') {
          if (!verifyEvent(arg)) return socket.close()
          // The fixture keeper receives only its addressed encrypted events.
          if (arg.kind === KINDS.SIGNAL_WRAP && arg.tags.some(t => t[0] === 'p' && t[1] === node.authority)) {
            if (requests.length >= 32) return socket.close()
            requests.push(arg)
          }
          for (const [recipient, subs] of subscriptions) for (const [id, rules] of subs)
            if (matchFilters(rules, arg)) recipient.send(JSON.stringify(['EVENT', id, arg]))
          send(['OK', arg.id, true, ''])
        }
      } catch { socket.close() }
    })
  })
  await once(server, 'listening')
  return { requests: () => requests.splice(0), url: 'ws://127.0.0.1:' + server.address().port, count: () => admitted.size, logins: () => logins, async close() {
    for (const socket of server.clients) socket.terminate()
    await new Promise(resolve => server.close(resolve))
  } }
}
