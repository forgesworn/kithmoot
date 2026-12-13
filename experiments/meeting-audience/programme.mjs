import { get } from 'node:http'

// Finite playlists and CMAF objects only. Readers share the bytes while the
// request is outstanding. Never replay a completed object, even for the same ID.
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
export function programmeRoute({ port, event }) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof event !== 'string' || !/^event-[a-z0-9-]{1,122}$/.test(event)) {
    throw new Error('Choose a local Sapflow HTTP port and event ID')
  }
  const pending = new Map()
  let heldBytes = 0
  let responses = 0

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

  async function deliver(group, playlist) {
    const { status, body } = await read(group, playlist).catch(() => ({ status: 503 }))
    forget(group)
    clearTimeout(group.timer)
    for (const response of group.viewers) {
      if (response.destroyed) continue
      response.setHeader('cache-control', 'no-store')
      if (body) {
        response.setHeader('content-type', playlist ? 'application/vnd.apple.mpegurl' : 'video/mp4')
        response.setHeader('content-length', body.length)
      }
      response.writeHead(status).end(body)
    }
  }

  return (path, response) => {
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
      clearTimeout(group.timer)
      group.stop.abort()
      heldBytes -= group.bytes
    })
    if (group.viewers.size === 1) return deliver(group, playlist)
  }
}
