// Keep bulk download and hash work off the event loop serving the players.
import assert from 'node:assert/strict'
import { Agent } from 'node:http'
import { read } from './programme-load.mjs'

const [, , origin, viewers] = process.argv
process.on('disconnect', () => process.exit())
const clients = Array.from({ length: viewers }, () => new Agent({ keepAlive: true, maxSockets: 1 }))
// Avoid overflowing the local listen queue before the first wave.
try {
  for (let i = 0; i < clients.length; i += 32) {
    await Promise.all(clients.slice(i, i + 32).map(agent => read(origin + '/poll', agent)))
  }
  process.send({ ready: true })
} catch (error) {
  process.send({ error })
}

process.on('message', async ({ file, reference, segment }) => {
  const start = performance.now()
  const results = await Promise.allSettled(clients.map(async agent => {
    const value = await read(origin + '/programme/' + file, agent, !!reference)
    if (reference) assert.deepEqual(value, reference)
    else assert(value.body.startsWith('#EXTM3U') && value.body.split('\n').includes(segment))
    return performance.now() - start
  }))
  const times = results.filter(r => r.status === 'fulfilled').map(r => r.value).sort((a, b) => a - b)
  const failure = results.find(r => r.status === 'rejected')
  process.send({ times, error: failure?.reason })
})
