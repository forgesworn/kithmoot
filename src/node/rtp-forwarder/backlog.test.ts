import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import { expect, it } from 'vitest'
import { Backlog, FULL_READ, watchTurns } from './backlog.js'

it('counts from the last time the socket was emptied, and not from the last packet', () => {
  let now = 0
  const backlog = new Backlog(() => now)
  now = 500; backlog.turned()
  now = 900; expect(backlog.waitedMs).toBe(400)
  for (let i = 0; i < FULL_READ; i++) backlog.read()
  backlog.turned()
  now = 1000; expect(backlog.waitedMs).toBe(500)
  for (let i = 0; i < FULL_READ - 1; i++) backlog.read()
  backlog.turned()
  expect(backlog.waitedMs).toBe(0)
})

it('sees a real socket fall behind and catch up, and takes silence for neither', async () => {
  const socket = createSocket('udp4'), sender = createSocket('udp4'), backlog = new Backlog()
  const turns = watchTurns(() => backlog.turned()), waited: number[] = []
  let read = 0
  socket.on('message', () => { waited.push(backlog.waitedMs); backlog.read(); turns.read(); read++ })
  socket.bind(0, '127.0.0.1')
  await once(socket, 'listening')
  try {
    const send = () => new Promise<void>((done, fail) => sender.send(Buffer.alloc(100), socket.address().port, '127.0.0.1', error => error ? fail(error) : done()))
    await new Promise(r => setTimeout(r, 300))
    await send()
    await expect.poll(() => read).toBe(1)
    expect(waited[0]).toBeLessThan(200)
    // Held up with far more waiting than one turn can take.
    for (let i = 0; i < 200; i++) sender.send(Buffer.alloc(100), socket.address().port, '127.0.0.1')
    const until = performance.now() + 400
    while (performance.now() < until) { /* The process may not run anything else. */ }
    await expect.poll(() => read).toBeGreaterThan(150)
    expect(Math.max(...waited)).toBeGreaterThan(300)
    await new Promise(r => setTimeout(r, 100))
    expect(backlog.waitedMs).toBeLessThan(100)
  } finally { turns.close(); socket.close(); sender.close() }
})
