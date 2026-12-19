import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { createServer, get } from 'node:http'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { gunzipSync } from 'node:zlib'
import { observeDecoder } from './stage-rehearsal.mjs'
import { sceneFailure } from './scene-failure.mjs'
import { prepareProgrammeLoad } from './programme-load.mjs'
import { whipPublisher } from './whip.mjs'
import { programmeRoute } from './programme.mjs'

// Hold origin replies until the HTTP requests have actually reached the
// route. No scheduling sleeps, external services or private media.
async function fixture(t, signal, onFirstResponse, lowLatency = false, audioEvent, lowEvent, whipIngest = false) {
  const reads = []
  const source = createServer((request, response) => reads.push({ path: request.url, response }))
  await once(source.listen(0, '127.0.0.1'), 'listening')
  const route = programmeRoute({ port: source.address().port, event: 'event-test', lowLatency, audioEvent, lowEvent, whipIngest }, signal)
  let received = 0
  const audience = createServer((req, res) => {
    received++
    if (received === 1 && onFirstResponse) {
      // A socket's finish can come after every batch has been queued.
      // Schedule withdrawal on the first write so it runs at the next yield.
      const end = res.end.bind(res)
      res.end = (...args) => {
        queueMicrotask(onFirstResponse)
        return end(...args)
      }
    }
    route(req.url, res)
  })
  await once(audience.listen(0, '127.0.0.1'), 'listening')
  t.after(() => {
    for (const server of [audience, source]) {
      server.close()
      server.closeAllConnections()
    }
  })
  return {
    reads, traffic: route.traffic,
    async ready(clients, sources) {
      while (received < clients) await once(audience, 'request')
      while (reads.length < sources) await once(source, 'request')
    },
    viewer(file, encoding) {
      let request, headers
      const accept = encoding ? { 'accept-encoding': encoding } : {}
      const done = new Promise((resolve, reject) => {
        request = get({ host: '127.0.0.1', port: audience.address().port, path: '/programme/' + file, agent: false, headers: accept }, response => {
          headers = response.headers
          const chunks = []
          response.on('data', chunk => chunks.push(chunk))
          response.once('error', reject)
          response.once('end', () => {
            const body = Buffer.concat(chunks)
            resolve([response.statusCode, encoding ? body : body.toString()])
          })
        }).once('error', reject)
      })
      return { done, headers: () => headers, cancel: () => request.destroy() }
    },
  }
}

test('low-latency viewers share the first manifest wait and never replay it', { timeout: 5000 }, async t => {
  const { reads, viewer, ready, traffic } = await fixture(t, undefined, undefined, true)
  const first = viewer('index.m3u8')
  await ready(1, 1)
  reads[0].response.writeHead(404).end('private origin details')
  await ready(1, 2)
  const late = viewer('index.m3u8')
  await ready(2, 2)
  reads[1].response.end('ready')
  for (const client of [first, late]) assert.deepEqual(await client.done, [200, 'ready'])
  assert.deepEqual(traffic().playlists, { requests: 2, shared: 1, originReads: 2, originBytes: 5, queuedBytes: 10 })
  const again = viewer('index.m3u8')
  await ready(3, 3)
  reads[2].response.writeHead(404).end('private origin details')
  assert.deepEqual(await again.done, [404, ''])
  assert.equal(reads.length, 3)
})

test('early viewers share retries until the first usable playlist, even after a whole-segment miss', { timeout: 5000 }, async t => {
  const { reads, viewer, ready } = await fixture(t)
  const initial = viewer('index.m3u8')
  await ready(1, 1)
  reads[0].response.writeHead(404).end()
  assert.deepEqual(await initial.done, [404, ''])

  const wave = Array.from({ length: 10 }, () => viewer('index.m3u8').done)
  const replies = Promise.all(wave)
  await ready(11, 2)
  reads[1].response.writeHead(404).end()
  // Either the group retries once at the origin or the clients get
  // another miss. An immediate response must fail the check.
  await Promise.race([ready(11, 3), replies])
  assert.equal(reads.length, 3)
  reads[2].response.end('live')
  for (const reply of await replies) assert.deepEqual(reply, [200, 'live'])

  const later = viewer('index.m3u8')
  await ready(12, 4)
  reads[3].response.writeHead(404).end()
  assert.deepEqual(await later.done, [404, ''])
  assert.equal(reads.length, 4)
})

test('a shared retry stops when the last viewer leaves and can restart for a new viewer', { timeout: 5000 }, async t => {
  const { reads, viewer, ready } = await fixture(t)
  const first = viewer('index.m3u8')
  await ready(1, 1)
  reads[0].response.writeHead(404).end()
  assert.deepEqual(await first.done, [404, ''])

  const leaving = viewer('index.m3u8')
  await ready(2, 2)
  reads[1].response.writeHead(404).end()
  await ready(2, 3)
  const closed = once(reads[2].response, 'close')
  leaving.cancel()
  await assert.rejects(leaving.done)
  await closed
  const next = viewer('index.m3u8')
  await ready(3, 4)
  reads[3].response.end('ready')
  assert.deepEqual(await next.done, [200, 'ready'])
})

test('audio readiness is independent of picture startup and withdrawal interrupts a later wave', { timeout: 5000 }, async t => {
  const control = new AbortController()
  const { reads, viewer, ready } = await fixture(t, control.signal, undefined, false, 'event-radio')
  const picture = viewer('index.m3u8')
  await ready(1, 1)
  reads[0].response.writeHead(404).end()
  assert.deepEqual(await picture.done, [404, ''])

  const audio = viewer('audio/index.m3u8')
  await ready(2, 2)
  reads[1].response.end('#EXTM3U\n#EXT-X-VERSION:9\n#EXT-X-INDEPENDENT-SEGMENTS\n'
    + '#EXT-X-STREAM-INF:BANDWIDTH=160000,AVERAGE-BANDWIDTH=128000,CODECS="mp4a.40.2"\nstream.m3u8\n')
  assert.equal((await audio.done)[0], 200)
  const wave = [viewer('index.m3u8'), viewer('index.m3u8')]
  await ready(4, 3)
  reads[2].response.writeHead(404).end()
  await ready(4, 4)
  const closed = once(reads[3].response, 'close')
  control.abort()
  await closed
  for (const client of wave) assert.deepEqual(await client.done, [410, ''])
  assert.deepEqual(await viewer('index.m3u8').done, [410, ''])
  assert.equal(reads.length, 4)
})

test('withdrawing during startup closes the shared origin read and every viewer', { timeout: 5000 }, async t => {
  const control = new AbortController()
  const { reads, viewer, ready } = await fixture(t, control.signal, undefined, true)
  const clients = [viewer('index.m3u8'), viewer('index.m3u8')]
  await ready(2, 1)
  reads[0].response.writeHead(404).end()
  await ready(2, 2)
  const closed = once(reads[1].response, 'close')
  control.abort()
  await closed
  for (const client of clients) assert.deepEqual(await client.done, [410, ''])
  assert.equal(reads.length, 2)
})

test('whole segments, part cursors and upstream errors keep their first response', { timeout: 5000 }, async t => {
  for (const [lowLatency, file, code] of [
    [false, 'index.m3u8', 404], [true, 'stream.m3u8?_HLS_msn=12', 404], [true, 'index.m3u8', 503],
  ]) {
    const { reads, viewer, ready } = await fixture(t, undefined, undefined, lowLatency)
    const client = viewer(file)
    await ready(1, 1)
    reads[0].response.writeHead(code).end('private origin details')
    assert.deepEqual(await client.done, [code, ''])
    assert.equal(reads.length, 1)
  }
})

test('one overlapping request per exact live cursor, with no cache after completion', { timeout: 10000 }, async t => {
  const { reads, viewer, ready } = await fixture(t)
  const first = 'stream.m3u8?_HLS_msn=12&_HLS_part=1'
  const second = 'stream.m3u8?_HLS_msn=12&_HLS_part=2'
  const clients = Array.from({ length: 100 }, () => viewer(first))
  const next = viewer(second)
  await ready(101, 2)
  assert.equal(reads.length, 2)
  for (const { path, response } of reads) response.end(path)
  for (const client of clients) assert.deepEqual(await client.done, [200, '/live/event-test/' + first])
  assert.deepEqual(await next.done, [200, '/live/event-test/' + second])
  const again = viewer(first)
  await ready(102, 3)
  reads[2].response.writeHead(404).end('private origin details')
  assert.deepEqual(await again.done, [404, ''])
})

test('traffic snapshots separate media kinds and count each overlapping read once', async t => {
  const { reads, viewer, ready, traffic } = await fixture(t, undefined, undefined, true, undefined, 'event-small', true)
  const before = traffic()
  const files = ['camera_init.mp4', 'camera_seg9.mp4', 'camera_part9.mp4', 'camera_part9.mp4', 'low/camera_part9.mp4']
  const clients = files.map(file => viewer(file))
  await ready(5, 4)
  for (const { response } of reads) response.end('abc')
  for (const client of clients) assert.deepEqual(await client.done, [200, 'abc'])
  const single = { requests: 1, shared: 0, originReads: 1, originBytes: 3, queuedBytes: 3 }
  assert.deepEqual(traffic(), {
    playlists: { requests: 0, shared: 0, originReads: 0, originBytes: 0, queuedBytes: 0 },
    queuedByRendition: { full: 12, low: 3, audio: 0 },
    segments: single, init: single, refused: 0, playlistBytesSaved: 0,
    parts: { requests: 3, shared: 1, originReads: 2, originBytes: 6, queuedBytes: 9 },
  })
  assert.equal(before.parts.requests, 0)
  assert.equal(before.segments.originBytes, 0)
})

test('one live playlist read serves gzip and identity viewers without retaining the response', async t => {
  const { reads, viewer, ready, traffic } = await fixture(t)
  const file = 'stream.m3u8?_HLS_msn=4&_HLS_part=0'
  const playlist = Buffer.from('#EXTM3U\n' + '#EXTINF:1.0,\nlive_seg3.mp4\n'.repeat(80))
  const clients = ['gzip;q=0', 'br, GZip', 'identity', 'gzip;q=1.0'].map(value => viewer(file, value))
  await ready(4, 1)
  reads[0].response.end(playlist)
  let bytes = 0
  for (const [i, client] of clients.entries()) {
    const [status, body] = await client.done
    const headers = client.headers()
    assert.equal(status, 200)
    assert.equal(headers.vary, 'Accept-Encoding')
    assert.equal(headers['cache-control'], 'no-store')
    assert.equal(headers['content-encoding'], i % 2 ? 'gzip' : undefined)
    assert.equal(Number(headers['content-length']), body.length)
    assert.deepEqual(i % 2 ? gunzipSync(body) : body, playlist)
    bytes += body.length
  }
  assert(bytes < 3 * playlist.length)
  assert.deepEqual(traffic().playlists, { requests: 4, shared: 3, originReads: 1,
    originBytes: playlist.length, queuedBytes: bytes })
  assert.equal(traffic().playlistBytesSaved, 4 * playlist.length - bytes)
  assert.deepEqual(traffic().queuedByRendition, { full: bytes, low: 0, audio: 0 })
  const again = viewer(file, 'gzip')
  await ready(5, 2)
  reads[1].response.end('fresh')
  assert.deepEqual(await again.done, [200, Buffer.from('fresh')])
  assert.equal(again.headers()['content-encoding'], undefined)
})

test('never recompresses media or large playlists', async t => {
  const { reads, viewer, ready, traffic } = await fixture(t)
  const files = ['live_part1.mp4', 'live_seg1.mp4', 'live_init.mp4', 'stream.m3u8']
  const clients = files.map(file => viewer(file, 'gzip'))
  await ready(4, 4)
  for (const { path, response } of reads) response.end(Buffer.alloc(path.endsWith('m3u8') ? 32769 : 4096))
  for (const [i, client] of clients.entries()) {
    assert.deepEqual(await client.done, [200, Buffer.alloc(i === 3 ? 32769 : 4096)])
    assert.equal(client.headers()['content-encoding'], undefined)
  }
  assert.equal(traffic().playlistBytesSaved, 0)
})

test('a leaving viewer cannot interrupt a shared part, and the last departure cancels the origin', { timeout: 5000 }, async t => {
  const { reads, viewer, ready } = await fixture(t)
  const file = 'live_part4.mp4'
  const a = viewer(file), b = viewer(file)
  await ready(2, 1)
  reads[0].response.write('first')
  a.cancel()
  await assert.rejects(a.done)
  reads[0].response.end('last')
  assert.deepEqual(await b.done, [200, 'firstlast'])
  assert.equal(reads.length, 1)
  const last = viewer(file)
  await ready(3, 2)
  const closed = once(reads[1].response, 'close')
  last.cancel()
  await assert.rejects(last.done)
  await closed
  const fresh = viewer(file)
  await ready(4, 3)
  reads[2].response.end('new')
  assert.deepEqual(await fresh.done, [200, 'new'])
})

test('rejects oversize and incomplete replies for all waiters without serving partial media', { timeout: 5000 }, async t => {
  const { reads, viewer, ready } = await fixture(t)
  for (const [i, fail] of [
    response => response.writeHead(200, { 'content-length': 9 * 1024 * 1024 }).end(),
    response => { response.write('prefix'); response.end(Buffer.alloc(512 * 1024)) },
    response => { response.writeHead(200, { 'content-length': 99, connection: 'close' }).end('partial') },
  ].entries()) {
    const file = i === 1 ? 'stream.m3u8' : 'live_seg1.mp4'
    const a = viewer(file), b = viewer(file)
    await ready(2 * (i + 1), i + 1)
    fail(reads[i].response)
    assert.deepEqual(await a.done, [503, ''])
    assert.deepEqual(await b.done, [503, ''])
  }
})

test('two meetings using the same filenames never share a live read', { timeout: 5000 }, async t => {
  const a = await fixture(t), b = await fixture(t)
  const first = a.viewer('stream.m3u8'), second = b.viewer('stream.m3u8')
  await Promise.all([a.ready(1, 1), b.ready(1, 1)])
  a.reads[0].response.end('first programme')
  b.reads[0].response.end('second programme')
  assert.deepEqual(await first.done, [200, 'first programme'])
  assert.deepEqual(await second.done, [200, 'second programme'])
})

test('ending a programme cuts off a shared in-flight read and denies old segments', { timeout: 5000 }, async t => {
  const control = new AbortController()
  const { reads, viewer, ready } = await fixture(t, control.signal)
  const a = viewer('live_seg1.mp4'), b = viewer('live_seg1.mp4')
  await ready(2, 1)
  const closed = once(reads[0].response, 'close')
  reads[0].response.write('old media')
  control.abort()
  await closed
  for (const client of [a, b, viewer('live_seg1.mp4'), viewer('index.m3u8')]) {
    assert.deepEqual(await client.done, [410, ''])
  }
  assert.equal(reads.length, 1)
})

test('withdrawal can interrupt delivery between batches of the same fragment', { timeout: 5000 }, async t => {
  const control = new AbortController()
  const { viewer, reads, ready } = await fixture(t, control.signal, () => control.abort())
  const clients = Array.from({ length: 40 }, () => viewer('live_seg2.mp4'))
  const results = Promise.allSettled(clients.map(client => client.done))
  await ready(clients.length, 1)
  reads[0].response.end(Buffer.alloc(1024 * 1024))
  const responses = await results
  assert(control.signal.aborted)
  // Some first-batch connections may close mid-write. Later batches must
  // get a refusal, even though the origin already returned the whole file.
  assert(responses.some(r => r.status === 'fulfilled' && r.value[0] === 410))
  for (const r of responses) {
    if (r.status === 'rejected') assert.equal(r.reason.code, 'ECONNRESET')
    else if (r.value[0] === 410) assert.equal(r.value[1], '')
    else assert.equal(r.value[0], 200)
  }
  assert.equal(reads.length, 1)
})

test('isolated readers report failed connections and reject one wrong media digest', { timeout: 10000 }, async t => {
  let ready = false, media = 0
  const playlist = '#EXTM3U\n' + '# Comment\n'.repeat(140) + '#EXT-X-MAP:URI="live_init.mp4"\nlive_seg1.mp4\n'
  const source = createServer((request, response) => {
    response.end(request.url.endsWith('.m3u8') ? playlist : 'good')
  })
  await once(source.listen(0, '127.0.0.1'), 'listening')
  const programme = { port: source.address().port, event: 'event-test' }
  const route = programmeRoute(programme)
  const proxy = createServer((req, res) => {
    if (req.url === '/poll') return res.writeHead(ready ? 200 : 503).end()
    if (req.url.endsWith('live_init.mp4') && ++media === 1) return res.end('oops')
    route(req.url, res)
  })
  await once(proxy.listen(0, '127.0.0.1'), 'listening')
  t.after(() => {
    for (const server of [proxy, source]) {
      server.close()
      server.closeAllConnections()
    }
  })
  const connect = () => prepareProgrammeLoad('http://127.0.0.1:' + proxy.address().port, programme, 20, 2)
  await assert.rejects(connect(), /HTTP 503/)
  ready = true
  const readers = await connect()
  try {
    await assert.rejects(readers.run(), /deep-equal/)
    assert.equal(media, 20)
    assert(route.traffic().playlistBytesSaved > 0)
  } finally {
    await readers.close()
  }
})

test('a failed scene retains each available meter in order and bounds disconnected players', async () => {
  const video = { currentTime: 1.251, paused: false, readyState: 3, src: 'private' }
  const page = window => ({ evaluate: read => runInNewContext('(' + read + ')()', {
    document: { querySelector: () => video }, window,
  }) })
  const started = page({
    joinStats: () => ({ firstGalleryMs: 2100, ticks: 9, missingTones: 4, missesByMic: [1, 3], stalls: 0, waits: 1 }),
    progress: () => ({ frames: 12 }),
    lastSample: { tones: [-41], time: 1.1 },
  })
  const closed = { evaluate: async () => { throw new Error('private endpoint') } }
  const late = Promise.withResolvers()
  const result = await sceneFailure([closed, started, { evaluate: () => late.promise }, page({})], 0, 10)
  late.resolve({ stale: true })
  await Promise.resolve()
  assert.equal(result.screen, 0)
  assert.deepEqual(JSON.parse(JSON.stringify(result.players)), [
    null,
    { mediaMs: 1251, paused: false, readyState: 3, firstGalleryMs: 2100, frames: 12, ticks: 9,
      missingTones: 4, missesByMic: [1, 3], waits: 1, stalls: 0, observation: { tones: [-41], time: 1.1 } },
    null,
    { mediaMs: 1251, paused: false, readyState: 3, firstGalleryMs: null, frames: null, ticks: null,
      missingTones: null, missesByMic: null, waits: null, stalls: null, observation: null },
  ])
})

test('only programme downloads on the current origin use the limited link', async () => {
  const calls = []
  const session = new EventEmitter()
  session.send = async (name, params) => {
    if (name === 'Media.enable') return
    calls.push({ name, params })
    return { ruleIds: ['opaque'] }
  }
  const page = {
    url: () => 'http://127.0.0.1:11223/watch?chat=private',
    context: () => ({ newCDPSession: async () => session }),
  }
  await observeDecoder(page, { name: 'control' })
  assert.deepEqual(calls, [])
  await observeDecoder(page, { name: 'limited', latencyMs: 80, downloadKbps: 2000 })
  assert.deepEqual(calls, [{
    name: 'Network.emulateNetworkConditionsByRule',
    params: { offline: false, matchedNetworkConditions: [{
      urlPattern: 'http://127.0.0.1:11223/programme/*',
      latency: 80, downloadThroughput: 250000, uploadThroughput: -1,
    }] },
  }])
})

test('each viewer reports only the observed decoder class, including changes', async () => {
  const open = async () => {
    const session = new EventEmitter()
    session.send = async name => assert.equal(name, 'Media.enable')
    const read = await observeDecoder({ context: () => ({ newCDPSession: async () => session }) })
    const update = value => session.emit('Media.playerPropertiesChanged', {
      playerId: 'private', properties: [
        { name: 'kFrameUrl', value: 'private' }, { name: 'kIsPlatformVideoDecoder', value },
      ],
    })
    return { read, update }
  }
  const a = await open(), b = await open()
  assert.equal(a.read(), 'unknown')
  a.update('unexpected')
  assert.equal(a.read(), 'unknown')
  a.update('true')
  a.update('true')
  b.update('false')
  assert.equal(a.read(), 'platform')
  assert.equal(b.read(), 'software')
  a.update('false')
  assert.equal(a.read(), 'mixed')
  assert.equal(b.read(), 'software')
})

test('a refused start fails the reader wave before any segment checks', async t => {
  let posts = 0, initial = 0, other = 0
  const server = createServer((req, res) => {
    if (req.url === '/poll') return res.end()
    if (req.url === '/watch-start' && req.method === 'POST' && req.headers.origin === origin) {
      if (++posts === 1) return res.writeHead(429).end()
      return res.end(JSON.stringify({ waitMs: 1 }))
    }
    if (req.url === '/programme/index.m3u8') {
      initial++
      return res.end('#EXTM3U\nstream.m3u8\n')
    }
    other++
    res.writeHead(404).end()
  })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  const port = server.address().port
  const origin = 'http://127.0.0.1:' + port
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const readers = await prepareProgrammeLoad(origin, { port, event: 'event-wave', startsPerSecond: 40 }, 20, 2)
  try {
    await assert.rejects(readers.run(), /Start HTTP 429/)
    assert.deepEqual({ posts, initial, other }, { posts: 20, initial: 19, other: 0 })
  } finally { await readers.close() }
})

test('audio selection is opt-in and confined to a second distinct Sapflow event', async t => {
  const { viewer } = await fixture(t)
  assert.deepEqual(await viewer('audio/index.m3u8').done, [404, ''])
  for (const audioEvent of ['event-test', '', 'event-x/other', 'event-x?name=y', 'http://example.org', null]) {
    assert.throws(() => programmeRoute({ port: 9000, event: 'event-test', audioEvent }))
  }
})

test('audio and video never share bytes, but share withdrawal and the same meeting limits', { timeout: 5000 }, async t => {
  const lifetime = new AbortController()
  const { reads, viewer, ready } = await fixture(t, lifetime.signal, undefined, false, 'event-audio')
  const paths = ['clip_seg5.mp4', 'audio/clip_seg5.mp4', 'audio/clip_seg5.mp4']
  const wave = paths.map(path => viewer(path).done)
  await ready(3, 2)
  assert.deepEqual(reads.map(r => r.path).sort(), ['/live/event-audio/clip_seg5.mp4', '/live/event-test/clip_seg5.mp4'])
  for (const { path, response } of reads) response.end(path.includes('event-audio') ? 'sound' : 'picture')
  assert.deepEqual(await Promise.all(wave), [[200, 'picture'], [200, 'sound'], [200, 'sound']])
  for (const path of ['audio/../clip_seg5.mp4', 'audio/audio/index.m3u8', 'audio/stream.m3u8?event=x']) {
    assert.deepEqual(await viewer(path).done, [404, ''])
  }
  const waiting = [viewer('stream.m3u8').done, viewer('audio/stream.m3u8?_HLS_msn=10').done]
  await ready(8, 4)
  lifetime.abort()
  assert.deepEqual(await Promise.all(waiting), [[410, ''], [410, '']])
  assert.deepEqual(await viewer('audio/index.m3u8').done, [410, ''])
})

test('refuse a misconfigured picture feed before a listener downloads any video', { timeout: 5000 }, async t => {
  const { reads, viewer, ready } = await fixture(t, undefined, undefined, false, 'event-radio')
  const master = '#EXTM3U\n#EXT-X-VERSION:9\n#EXT-X-INDEPENDENT-SEGMENTS\n\n'
    + '#EXT-X-STREAM-INF:BANDWIDTH=160000,AVERAGE-BANDWIDTH=128000,CODECS="mp4a.40.2"\nstream.m3u8\n'
  for (const [i, body] of [master, master.replace('mp4a', 'avc1.4d400d,mp4a'),
    master.replace('stream.m3u8', '../stream.m3u8'), master + master].entries()) {
    const pending = viewer('audio/index.m3u8').done
    await ready(i + 1, i + 1)
    assert.equal(reads[i].path, '/live/event-radio/index.m3u8')
    reads[i].response.end(body)
    assert.deepEqual(await pending, i ? [503, ''] : [200, master])
  }
})

test('lower-data video must have its own operator-selected event', async t => {
  const { viewer } = await fixture(t)
  assert.deepEqual(await viewer('low/index.m3u8').done, [404, ''])
  for (const lowEvent of ['event-test', 'event-radio', '', 'event-x/other', 'event-x?name=y', null]) {
    assert.throws(() => programmeRoute({ port: 9000, event: 'event-test', audioEvent: 'event-radio', lowEvent }))
  }
})

test('the lower-data route accepts a single local H.264 and AAC feed within its advertised budget', { timeout: 5000 }, async t => {
  const { reads, viewer, ready } = await fixture(t, undefined, undefined, false, undefined, 'event-small')
  const master = '#EXTM3U\n#EXT-X-VERSION:9\n#EXT-X-INDEPENDENT-SEGMENTS\n\n'
    + '#EXT-X-STREAM-INF:BANDWIDTH=920000,AVERAGE-BANDWIDTH=750000,CODECS="avc1.4d400d,mp4a.40.2"\nstream.m3u8\n'
  for (const [i, body] of [master, master.replace('"\nstream', '",FRAME-RATE=30.000\nstream'),
    master.replace('avc1.4d400d,', ''), master.replace(',mp4a.40.2', ''), master.replace('mp4a.40.2', 'Opus'), master + master,
    master.replace('stream.m3u8', '../stream.m3u8'), master.replace('920000', '3000000'),
    master.replace('920000', '1300000').replace('750000', '1200000'), master.replace('750000', '930000')].entries()) {
    const pending = viewer('low/index.m3u8').done
    await ready(i + 1, i + 1)
    assert.equal(reads[i].path, '/live/event-small/index.m3u8')
    reads[i].response.end(body)
    assert.deepEqual(await pending, i < 2 ? [200, body] : [503, ''])
  }
})

test('low and full video share withdrawal but never a fragment or playlist', { timeout: 5000 }, async t => {
  const lifetime = new AbortController()
  const { reads, viewer, ready } = await fixture(t, lifetime.signal, undefined, false, 'event-radio', 'event-small')
  const wave = ['clip_seg3.mp4', 'low/clip_seg3.mp4', 'low/clip_seg3.mp4', 'audio/clip_seg3.mp4'].map(path => viewer(path).done)
  await ready(4, 3)
  for (const { path, response } of reads) response.end(path)
  const values = await Promise.all(wave)
  assert.deepEqual(values, ['test', 'small', 'small', 'radio'].map(name => [200, '/live/event-' + name + '/clip_seg3.mp4']))
  const waiting = ['stream.m3u8', 'low/stream.m3u8?_HLS_msn=10', 'audio/stream.m3u8'].map(path => viewer(path).done)
  await ready(7, 6)
  lifetime.abort()
  assert.deepEqual(await Promise.all(waiting), [[410, ''], [410, ''], [410, '']])
  assert.deepEqual(await viewer('low/index.m3u8').done, [410, ''])
})

test('only the WHIP lower-data feed expects Opus and keeps the same bitrate limits', { timeout: 5000 }, async t => {
  const { reads, viewer, ready } = await fixture(t, undefined, undefined, true, undefined, 'event-small', true)
  const master = '#EXTM3U\n#EXT-X-VERSION:9\n#EXT-X-INDEPENDENT-SEGMENTS\n\n'
    + '#EXT-X-STREAM-INF:BANDWIDTH=920000,AVERAGE-BANDWIDTH=750000,CODECS="avc1.4d400d,Opus"\nstream.m3u8\n'
  for (const [i, body] of [master, master.replace('Opus', 'mp4a.40.2'), master.replace('920000', '1600000'),
    master.replace('stream.m3u8', '../stream.m3u8')].entries()) {
    const pending = viewer('low/index.m3u8').done
    await ready(i + 1, i + 1)
    reads[i].response.end(body)
    assert.deepEqual(await pending, i === 0 ? [200, body] : [503, ''])
  }
})

async function whipOrigin(t, respond) {
  const calls = []
  const server = createServer((req, res) => {
    calls.push([req.method, req.url, req.headers.authorization])
    respond(req, res, 'http://127.0.0.1:' + server.address().port)
  })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  return { calls, publisher: whipPublisher(server.address().port, 'fixture', 'event-full', 'event-small') }
}

test('withdrawal waits for an outstanding WHIP answer and removes each session once', async t => {
  const { promise, resolve } = Promise.withResolvers()
  const { calls, publisher } = await whipOrigin(t, (req, res, base) => {
    if (req.method === 'DELETE') return res.end()
    const low = req.url.endsWith('small')
    const reply = () => res.writeHead(201, { Location: base + '/whip/session/' + (low ? 'b' : 'a').repeat(32) }).end('answer')
    if (low) resolve(reply)
    else reply()
  })
  assert.equal(await publisher.offer('full', 'offer'), 'answer')
  await assert.rejects(publisher.offer('full', 'repeat'), /repeated/)
  const low = publisher.offer('low', 'offer')
  const reply = await promise
  const closing = publisher.close()
  reply()
  assert.equal(await low, 'answer')
  assert.equal(await closing, 2)
  assert.equal(await publisher.close(), 2)
  assert.equal(calls.length, 4)
  assert(calls.every(([, , auth]) => auth === 'Bearer producer:fixture'))
  assert.deepEqual(calls.slice(2).map(([method, path]) => method + ' ' + path).sort(),
    ['a', 'b'].map(id => 'DELETE /whip/session/' + id.repeat(32)))
})

test('a WHIP session must stay at the local controller origin', async t => {
  const { calls, publisher } = await whipOrigin(t, (_req, res, base) => {
    res.writeHead(201, { Location: base + '/whip/session/' + 'a'.repeat(32) + '?unexpected' }).end()
  })
  await assert.rejects(publisher.offer('full', 'offer'), /Unexpected/)
  assert.equal(await publisher.close(), 0)
  await assert.rejects(publisher.offer('low', 'offer'), /Invalid/)
  assert.equal(calls.length, 1)
})
