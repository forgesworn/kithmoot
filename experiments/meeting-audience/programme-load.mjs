// Optional loopback HTTP load. This checks delivery, not decoding or playout.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { fork } from 'node:child_process'
import { get } from 'node:http'
import { gunzipSync } from 'node:zlib'
import { setTimeout as delay } from 'node:timers/promises'

export function read(url, agent, { digest = false, gzip = false } = {}) {
  return new Promise((resolve, reject) => {
    const headers = gzip ? { 'accept-encoding': 'gzip' } : {}
    get(url, { agent, headers, signal: AbortSignal.timeout(10_000) }, response => {
      const hash = digest && createHash('sha256')
      const chunks = []
      let bytes = 0
      response.on('error', reject)
      response.on('data', chunk => {
        bytes += chunk.length
        if (bytes > 8 * 1024 * 1024) return response.destroy(new Error('Oversize rehearsal response'))
        if (hash) hash.update(chunk)
        else chunks.push(chunk)
      })
      response.on('end', () => {
        if (response.statusCode !== 200) return reject(new Error('HTTP ' + response.statusCode))
        if (hash) return resolve({ bytes, body: hash.digest('hex') })
        const body = Buffer.concat(chunks, bytes)
        if (!response.headers['content-encoding']) return resolve({ bytes, body: body.toString() })
        if (!gzip || response.headers['content-encoding'] !== 'gzip') return reject(new Error('Unexpected rehearsal encoding'))
        try {
          resolve({ bytes, body: gunzipSync(body, { maxOutputLength: 512 * 1024 }).toString() })
        } catch (error) { reject(error) }
      })
    }).once('error', reject)
  })
}

export async function prepareProgrammeLoad(origin, { port, event, startsPerSecond }, viewers, segments = Number(process.env.KITHMOOT_AUDIENCE_SEGMENTS ?? 2)) {
  assert(Number.isInteger(viewers) && viewers >= 20 && viewers <= 2000, 'Choose 20 to 2,000 readers')
  assert(Number.isInteger(segments) && segments >= 2 && segments <= 30, 'Choose 2 to 30 segments')
  const worker = fork(new URL('./programme-readers.mjs', import.meta.url), [origin, String(viewers)], {
    execArgv: [], serialization: 'advanced',
  })
  const stopped = new Promise(resolve => worker.once('close', resolve))
  // One outstanding batch at a time, including initial connection setup.
  let pending = Promise.withResolvers(), failure
  function failed(error) {
    failure = error
    pending.reject(error)
  }
  worker.on('error', failed)
  worker.on('exit', () => failed(new Error('Programme readers stopped')))
  worker.on('message', result => result.error && !result.times ? failed(result.error) : pending.resolve(result))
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
    if (failure) throw failure
    pending = Promise.withResolvers()
    worker.send({ file, reference, segment })
    const { times, error } = await pending.promise
    console.log(JSON.stringify({ phase: 'programme', file, bytes: reference?.bytes, readers: viewers,
      verified: times.length, upstreamReads: reads, p95Ms: Math.ceil(times[Math.ceil(times.length * 0.95) - 1]), maxMs: Math.ceil(times.at(-1)) }))
    if (error) throw error
    assert.equal(times.length, viewers)
    assert(reads > 0 && reads < viewers, 'Expected overlapping requests to share an origin read')
    if (reference) assert(reference.bytes > 0, 'Expected a non-empty media object')
  }
  async function run() {
    // A control reader selects each complete object in order. Its requests
    // finish before each measured wave starts, so they are excluded from reads.
    const started = performance.now()
    if (startsPerSecond !== undefined) {
      if (failure) throw failure
      pending = Promise.withResolvers()
      worker.send({ joining: true })
      const { times, error } = await pending.promise
      if (error) throw error
      assert.equal(times.length, viewers)
      console.log(JSON.stringify({ phase: 'initial playlists', readers: times.length,
        p95Ms: Math.ceil(times[Math.ceil(times.length * 0.95) - 1]), maxMs: Math.ceil(times.at(-1)) }))
    }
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
        await wave(init, await read(root + init, false, { digest: true }))
      }
      await wave(segment, await read(root + segment, false, { digest: true }))
    }
    console.log(JSON.stringify({ phase: 'media complete', segments, elapsedMs: Math.ceil(performance.now() - started) }))
  }
  function close() {
    if (closed) return
    closed = true
    requests.unsubscribe(meter)
    worker.kill()
    return stopped
  }
  try {
    assert((await pending.promise).ready)
    requests.subscribe(meter)
    return { close, run }
  } catch (error) {
    await close()
    throw error
  }
}
