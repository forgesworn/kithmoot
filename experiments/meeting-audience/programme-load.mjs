// Optional loopback HTTP load. This checks delivery, not decoding or playout.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { Agent, get } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'

function read(url, agent, digest = false) {
  return new Promise((resolve, reject) => {
    get(url, { agent, signal: AbortSignal.timeout(10_000) }, response => {
      const hash = digest && createHash('sha256')
      let body = ''
      let bytes = 0
      response.on('error', reject)
      response.on('data', chunk => {
        bytes += chunk.length
        if (bytes > 8 * 1024 * 1024) return response.destroy(new Error('Oversize rehearsal response'))
        if (hash) hash.update(chunk)
        else body += chunk.toString()
      })
      response.on('end', () => {
        if (response.statusCode !== 200) return reject(new Error('HTTP ' + response.statusCode))
        resolve({ bytes, body: hash ? hash.digest('hex') : body })
      })
    }).once('error', reject)
  })
}

export async function prepareProgrammeLoad(origin, { port, event }, viewers, segments = Number(process.env.KITHMOOT_AUDIENCE_SEGMENTS ?? 2)) {
  assert(Number.isInteger(viewers) && viewers >= 20 && viewers <= 2000, 'Choose 20 to 2,000 readers')
  assert(Number.isInteger(segments) && segments >= 2 && segments <= 30, 'Choose 2 to 30 segments')
  const clients = Array.from({ length: viewers }, () => new Agent({ keepAlive: true, maxSockets: 1 }))
  const root = 'http://127.0.0.1:' + port + '/live/' + event + '/'
  const requests = channel('http.client.request.start')
  let reads = 0, measuredPath
  let closed = false
  function meter({ request }) {
    if (request.path === measuredPath) reads++
  }
  async function wave(file, reference, segment) {
    assert(!closed)
    measuredPath = '/live/' + event + '/' + file
    reads = 0
    const start = performance.now()
    const results = await Promise.allSettled(clients.map(async agent => {
      const value = await read(origin + '/programme/' + file, agent, !!reference)
      if (reference) assert.deepEqual(value, reference)
      else assert(value.body.startsWith('#EXTM3U') && value.body.split('\n').includes(segment))
      return performance.now() - start
    }))
    const times = results.filter(r => r.status === 'fulfilled').map(r => r.value).sort((a, b) => a - b)
    console.log(JSON.stringify({ phase: 'programme', file, bytes: reference?.bytes, readers: viewers,
      verified: times.length, upstreamReads: reads, p95Ms: Math.ceil(times[Math.ceil(times.length * 0.95) - 1]), maxMs: Math.ceil(times.at(-1)) }))
    const failure = results.find(r => r.status === 'rejected')
    if (failure) throw failure.reason
    assert(reads > 0 && reads < viewers, 'Expected overlapping requests to share an origin read')
    if (reference) assert(reference.bytes > 0, 'Expected a non-empty media object')
  }
  async function run() {
    // A control reader selects each complete object in order. Its requests
    // finish before each measured wave starts, so they are excluded from reads.
    const started = performance.now()
    let previous, init
    for (let round = 0; round < segments; round++) {
      const deadline = performance.now() + 8000
      let segment, body
      do {
        if (previous !== undefined) await delay(100)
        assert(!closed && performance.now() < deadline, 'Next complete Sapflow segment did not arrive')
        body = (await read(root + 'stream.m3u8', false)).body
        const files = body.match(/^[A-Za-z0-9_-]+_seg\d+\.mp4$/gm) ?? []
        segment = previous === undefined ? files.at(-1) : files.find(name => name.endsWith('_seg' + (previous + 1) + '.mp4'))
      } while (!segment)
      previous = Number(segment.match(/_seg(\d+)\.mp4$/)[1])
      const current = body.match(/#EXT-X-MAP:URI="([A-Za-z0-9_-]+_init\d*\.mp4)"/)?.[1]
      assert(current && (!init || current === init), 'Expected a continuous Sapflow programme')
      await wave('stream.m3u8', undefined, segment)
      if (!init) {
        init = current
        await wave(init, await read(root + init, false, true))
      }
      await wave(segment, await read(root + segment, false, true))
    }
    console.log(JSON.stringify({ phase: 'media complete', segments, elapsedMs: Math.ceil(performance.now() - started) }))
  }
  function close() {
    closed = true
    requests.unsubscribe(meter)
    for (const agent of clients) agent.destroy()
  }
  try {
    // Establish the viewer connections before the vote starts. The media
    // and chat streams use separate sockets as in the browser.
    // Wait for each batch before connecting more. Delayed timers can
    // otherwise all wake together and overflow the local listen queue.
    for (let i = 0; i < clients.length; i += 32) {
      await Promise.all(clients.slice(i, i + 32).map(agent => read(origin + '/poll', agent)))
    }
    requests.subscribe(meter)
    return { close, run }
  } catch (error) {
    close()
    throw error
  }
}
