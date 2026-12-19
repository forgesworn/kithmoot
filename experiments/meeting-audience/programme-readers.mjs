// Keep bulk download and hash work off the event loop serving the players.
import assert from 'node:assert/strict'
import { Agent, request } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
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

// Use each reader's own warmed connection. Include the wait and first
// playlist in startup time before the synchronised media checks.
async function join(agent) {
  const body = await new Promise((resolve, reject) => {
    const req = request(origin + '/watch-start', {
      agent, method: 'POST', headers: { origin }, signal: AbortSignal.timeout(5000),
    }, response => {
      response.setEncoding('utf8')
      let text = ''
      response.on('error', reject)
      response.on('data', chunk => { text += chunk })
      response.on('end', () => response.statusCode === 200
        ? resolve(text) : reject(new Error('Start HTTP ' + response.statusCode)))
    })
    req.on('error', reject)
    req.end()
  })
  const { waitMs } = JSON.parse(body)
  assert(Number.isInteger(waitMs) && waitMs >= 0 && waitMs <= 1250)
  if (waitMs) await delay(waitMs)
  const result = await read(origin + '/programme/index.m3u8', agent, { gzip: true })
  assert(result.body.startsWith('#EXTM3U') && result.body.split('\n').includes('stream.m3u8'))
}

process.on('message', async ({ joining, file, reference, segment }) => {
  const start = performance.now()
  const results = await Promise.allSettled(clients.map(async agent => {
    if (joining) {
      await join(agent)
      return performance.now() - start
    }
    const value = await read(origin + '/programme/' + file, agent, reference ? { digest: true } : { gzip: true })
    if (reference) assert.deepEqual(value, reference)
    else assert(value.body.startsWith('#EXTM3U') && value.body.split('\n').includes(segment))
    return performance.now() - start
  }))
  const times = results.filter(r => r.status === 'fulfilled').map(r => r.value).sort((a, b) => a - b)
  const failure = results.find(r => r.status === 'rejected')
  process.send({ times, error: failure?.reason })
})
