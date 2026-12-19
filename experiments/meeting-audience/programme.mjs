import { get } from 'node:http'
import { gzipSync } from 'node:zlib'
import { setTimeout as yieldToIO } from 'node:timers/promises'

// Finite playlists and CMAF objects only. Readers share the bytes while the
// request is outstanding. Never replay a completed object, even for the same ID.
// Allow the receiver, withdrawal and draining sockets to run between
// batches. A single large segment shared by thousands can queue GiB.
const batchBytes = 4 * 1024 * 1024
const maxReads = 96
const maxResponses = 8192
const maxHeldBytes = 64 * 1024 * 1024
const maxPlaylist = 512 * 1024
const maxFragment = 8 * 1024 * 1024

export function acceptsGzip(request) {
  const encodings = request.headers['accept-encoding'] ?? ''
  return encodings.split(',').some(value => /^\s*gzip\s*(?:;\s*q=1(?:\.0{0,3})?\s*)?$/i.test(value))
}

function isPlaylist(file) {
  const [name, query, extra] = file.split('?')
  if (extra !== undefined || !['index.m3u8', 'stream.m3u8'].includes(name)) return false
  if (query === undefined) return true
  const params = query.split('&')
  return params.length <= 3 && params.every(param => /^_HLS_(?:(?:msn|part)=\d{1,20}|skip=(?:YES|v2))$/.test(param))
}

// Extra feeds use Sapflow's single local variant. The advertised rates
// describe recent segments, not a hard limit on future transfer.
function matchesMaster(body, audio, whipIngest) {
  const lines = body.toString('utf8').trim().split(/\r?\n/).filter(Boolean)
  if (lines.length !== 5 || lines[0] !== '#EXTM3U' || lines[1] !== '#EXT-X-VERSION:9'
    || lines[2] !== '#EXT-X-INDEPENDENT-SEGMENTS' || lines[4] !== 'stream.m3u8') return false
  if (audio) return /^#EXT-X-STREAM-INF:BANDWIDTH=\d+,AVERAGE-BANDWIDTH=\d+,CODECS="mp4a\.40\.2"$/.test(lines[3])
  const rates = /^#EXT-X-STREAM-INF:BANDWIDTH=(\d+),AVERAGE-BANDWIDTH=(\d+),CODECS="avc1\.[0-9a-f]{6},(mp4a\.40\.2|Opus)"(?:,FRAME-RATE=\d+\.\d{3})?$/.exec(lines[3])
  if (!rates || rates[3] !== (whipIngest ? 'Opus' : 'mp4a.40.2')) return false
  const peak = Number(rates[1]), average = Number(rates[2])
  return average > 0 && average <= peak && average <= 1_000_000 && peak <= 1_500_000
}

// All renditions share the response, memory and origin budgets and one withdrawal signal.
export function programmeRoute({ port, event, audioEvent, lowEvent, lowLatency = false, whipIngest = false }, lifetime) {
  const valid = id => typeof id === 'string' && /^event-[a-z0-9-]{1,122}$/.test(id)
  if (audioEvent !== undefined && (!valid(audioEvent) || audioEvent === event)) {
    throw new Error('Choose a distinct Sapflow audio event ID')
  }
  if (lowEvent !== undefined && (!valid(lowEvent) || lowEvent === event || lowEvent === audioEvent)) {
    throw new Error('Choose a distinct Sapflow lower-data video event ID')
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !valid(event)) {
    throw new Error('Choose a local Sapflow HTTP port and event ID')
  }
  // A fixed set of totals for the rehearsal report. No viewer IDs,
  // paths, cursors or event names. Retries are separate origin reads.
  const counts = () => ({ requests: 0, shared: 0, originReads: 0, originBytes: 0, queuedBytes: 0 })
  const traffic = { playlists: counts(), segments: counts(), parts: counts(), init: counts(), refused: 0, playlistBytesSaved: 0 }
  // Count compressed playlist bodies and media as queued for each
  // rendition. Total bytes include repeated deliveries of shared reads.
  traffic.queuedByRendition = { full: 0, low: 0, audio: 0 }
  const pending = new Map()
  // Responses still draining to slow readers outlive the pending read.
  // End both on withdrawal, even if Sapflow can still serve old segments.
  const open = new Set()
  lifetime?.addEventListener('abort', () => {
    for (const group of open) {
      group.stop.abort()
      for (const viewer of group.viewers) {
        if (viewer.headersSent) viewer.destroy()
        else gone(viewer)
      }
    }
  }, { once: true })

  function gone(response) {
    response.writeHead(410, { 'cache-control': 'no-store' }).end()
  }

  let heldBytes = 0
  let responses = 0
  // A staggered wave can finish multiple origin reads at once. Share one
  // write budget across those groups and give withdrawal a turn between
  // batches. Count bytes queued, even if the peer is still draining.
  let sent = 0, drain
  function nextBatch() {
    return drain ??= yieldToIO(2).then(() => { sent = 0; drain = undefined })
  }

  function forget(group) {
    if (pending.get(group.path) === group) pending.delete(group.path)
  }

  async function read(group, playlist) {
    group.counts.originReads++
    const limit = playlist ? maxPlaylist : maxFragment
    const upstream = await new Promise((resolve, reject) => {
      get({ hostname: '127.0.0.1', port, path: '/live/' + group.event + '/' + group.file,
        signal: group.stop.signal }, resolve).once('error', reject)
    })
    if (upstream.statusCode !== 200 || Number(upstream.headers['content-length']) > limit) {
      upstream.destroy()
      return { status: upstream.statusCode === 404 ? 404 : 503 }
    }
    const chunks = []
    for await (const chunk of upstream) {
      if (group.stop.signal.aborted || group.bytes + chunk.length > limit || heldBytes + chunk.length > maxHeldBytes) {
        throw new Error('Programme read stopped')
      }
      group.counts.originBytes += chunk.length
      group.bytes += chunk.length
      heldBytes += chunk.length
      chunks.push(chunk)
    }
    const body = Buffer.concat(chunks, group.bytes)
    if (group.event !== event && group.file.split('?')[0] === 'index.m3u8'
      && !matchesMaster(body, group.event === audioEvent, whipIngest)) {
      return { status: 503 }
    }
    return { status: 200, body }
  }

  // Whole segments need their initial retry to build a playback reserve.
  // After a miss, keep each wave together while the publisher starts.
  // The browser still owns the retry limit. Never wait for a missing
  // manifest after a successful read or share state across renditions.
  const feeds = new Map([['/programme/', event], ['/programme/audio/', audioEvent], ['/programme/low/', lowEvent]])
  const starting = new Map([...feeds.values()].filter(Boolean).map(id => [id, 'first']))
  async function readProgramme(group, playlist) {
    const phase = starting.get(group.event)
    if (!phase || group.file !== 'index.m3u8') return read(group, playlist)
    const first = phase === 'first'
    const waitMs = first ? (lowLatency ? 3000 : 0) : 4000
    const deadline = performance.now() + waitMs
    let result = await read(group, playlist)
    while (result.status === 404 && performance.now() < deadline) {
      await yieldToIO(first ? 100 : 250, undefined, { signal: group.stop.signal })
      result = await read(group, playlist)
    }
    if (!group.stop.signal.aborted) {
      if (result.status === 200) starting.delete(group.event)
      else if (result.status === 404) starting.set(group.event, 'waiting')
    }
    return result
  }

  // Spend at most one fast gzip pass on a bounded playlist per read.
  // Both representations count towards the same held-byte limit.
  function compressedPlaylist(group, original) {
    const encoded = gzipSync(original, { level: 1 })
    if (encoded.length >= original.length || heldBytes + encoded.length > maxHeldBytes) return null
    heldBytes += encoded.length
    group.bytes += encoded.length
    return encoded
  }

  async function deliver(group, playlist) {
    const { status, body: original } = await readProgramme(group, playlist).catch(() => ({ status: 503 }))
    forget(group)
    clearTimeout(group.timer)
    // Only compress bounded, shared HLS text. Prepare one copy for
    // this wave and discard it with the original on the last close.
    let compressed
    const compressible = playlist && original?.length >= 1024 && original.length <= 32 * 1024
    for (const response of group.viewers) {
      while (sent >= batchBytes && !lifetime?.aborted) await nextBatch()
      if (response.destroyed || response.writableEnded || lifetime?.aborted) continue
      response.setHeader('cache-control', 'no-store')
      let body = original
      if (compressible) {
        response.setHeader('vary', 'Accept-Encoding')
        if (acceptsGzip(response.req)) {
          if (compressed === undefined) compressed = compressedPlaylist(group, original)
          if (compressed) {
            response.setHeader('content-encoding', 'gzip')
            body = compressed
            traffic.playlistBytesSaved += original.length - body.length
          }
        }
      }
      if (body) {
        const type = group.event === audioEvent ? 'audio/mp4' : 'video/mp4'
        response.setHeader('content-type', playlist ? 'application/vnd.apple.mpegurl' : type)
        response.setHeader('content-length', body.length)
      }
      response.writeHead(status).end(body)
      group.counts.queuedBytes += body?.length ?? 0
      const rendition = group.event === event ? 'full' : group.event === lowEvent ? 'low' : 'audio'
      traffic.queuedByRendition[rendition] += body?.length ?? 0
      sent += body?.length ?? 0
      if (sent >= batchBytes) nextBatch()
    }
  }

  function route(path, response) {
    if (lifetime?.aborted) return gone(response)
    const start = path.lastIndexOf('/') + 1
    const selected = feeds.get(path.slice(0, start))
    if (!selected) return response.writeHead(404).end()
    const file = path.slice(start)
    const playlist = isPlaylist(file)
    const fragment = /^[a-zA-Z0-9_-]{1,96}_(?:init\d{0,20}|(seg|part)\d{1,20})\.mp4$/.exec(file)
    if (!playlist && !fragment) return response.writeHead(404).end()
    // Include the rendition as well as the blocking reload cursor.
    let group = pending.get(path)
    if (responses >= maxResponses || (!group && pending.size >= maxReads)) {
      traffic.refused++
      return response.writeHead(503).end()
    }
    const bucket = playlist ? traffic.playlists : fragment[1] === 'seg' ? traffic.segments
      : fragment[1] === 'part' ? traffic.parts : traffic.init
    bucket.requests++
    if (group) bucket.shared++
    if (!group) {
      const stop = new AbortController()
      group = { path, file, counts: bucket, event: selected, stop, viewers: new Set(), bytes: 0, timer: setTimeout(() => stop.abort(), 20_000) }
      pending.set(path, group)
      open.add(group)
    }
    responses++
    group.viewers.add(response)
    // A slow connection gets its own deadline and cannot stall the others.
    response.setTimeout(25_000, () => response.destroy())
    response.once('close', () => {
      responses--
      group.viewers.delete(response)
      if (group.viewers.size) return
      forget(group)
      open.delete(group)
      clearTimeout(group.timer)
      group.stop.abort()
      heldBytes -= group.bytes
    })
    if (group.viewers.size === 1) return deliver(group, playlist)
  }
  route.traffic = () => structuredClone(traffic)
  return route
}
