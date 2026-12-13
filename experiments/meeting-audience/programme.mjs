import { get } from 'node:http'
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

function isPlaylist(file) {
  const [name, query, extra] = file.split('?')
  if (extra !== undefined || !['index.m3u8', 'stream.m3u8'].includes(name)) return false
  if (query === undefined) return true
  const params = query.split('&')
  return params.length <= 3 && params.every(param => /^_HLS_(?:(?:msn|part)=\d{1,20}|skip=(?:YES|v2))$/.test(param))
}

// The operator selects one local Sapflow event. Viewers can request only
// its playlists and fragments, never a different path or upstream host.
export function programmeRoute({ port, event, lowLatency = false }, lifetime) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof event !== 'string' || !/^event-[a-z0-9-]{1,122}$/.test(event)) {
    throw new Error('Choose a local Sapflow HTTP port and event ID')
  }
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
    if (pending.get(group.file) === group) pending.delete(group.file)
  }

  async function read(group, playlist) {
    const limit = playlist ? maxPlaylist : maxFragment
    const upstream = await new Promise((resolve, reject) => {
      get({ hostname: '127.0.0.1', port, path: '/live/' + event + '/' + group.file,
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
      group.bytes += chunk.length
      heldBytes += chunk.length
      chunks.push(chunk)
    }
    return { status: 200, body: Buffer.concat(chunks, group.bytes) }
  }

  // Share one short startup wait across the event. Sapflow returns 404
  // while it gathers the first keyframe and sound. With parts, players
  // can continue immediately. Whole segments need their usual reserve.
  let starting = lowLatency
  async function readProgramme(group, playlist) {
    if (!starting || group.file !== 'index.m3u8') return read(group, playlist)
    starting = false
    const deadline = performance.now() + 3000
    let result = await read(group, playlist)
    while (result.status === 404 && performance.now() < deadline) {
      await yieldToIO(100, undefined, { signal: group.stop.signal })
      result = await read(group, playlist)
    }
    return result
  }

  async function deliver(group, playlist) {
    const { status, body } = await readProgramme(group, playlist).catch(() => ({ status: 503 }))
    forget(group)
    clearTimeout(group.timer)
    for (const response of group.viewers) {
      while (sent >= batchBytes && !lifetime?.aborted) await nextBatch()
      if (response.destroyed || response.writableEnded || lifetime?.aborted) continue
      response.setHeader('cache-control', 'no-store')
      if (body) {
        response.setHeader('content-type', playlist ? 'application/vnd.apple.mpegurl' : 'video/mp4')
        response.setHeader('content-length', body.length)
      }
      response.writeHead(status).end(body)
      sent += body?.length ?? 0
      if (sent >= batchBytes) nextBatch()
    }
  }

  return (path, response) => {
    if (lifetime?.aborted) return gone(response)
    const file = path.slice('/programme/'.length)
    const playlist = isPlaylist(file)
    const fragment = /^[a-zA-Z0-9_-]{1,96}_(?:init\d{0,20}|(?:seg|part)\d{1,20})\.mp4$/.test(file)
    if (!playlist && !fragment) return response.writeHead(404).end()
    // Keep blocking reload cursors distinct. One audience route belongs to
    // one event, so this key never crosses a meeting or a viewer policy.
    let group = pending.get(file)
    if (responses >= maxResponses || (!group && pending.size >= maxReads)) return response.writeHead(503).end()
    if (!group) {
      const stop = new AbortController()
      group = { file, stop, viewers: new Set(), bytes: 0, timer: setTimeout(() => stop.abort(), 20_000) }
      pending.set(file, group)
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
}
