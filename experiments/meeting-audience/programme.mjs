import { get } from 'node:http'
import { pipeline } from 'node:stream/promises'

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
  let active = 0
  return async (path, response) => {
    const file = path.slice('/programme/'.length)
    const playlist = isPlaylist(file)
    const fragment = /^[a-zA-Z0-9_-]{1,96}_(?:init\d{0,20}|(?:seg|part)\d{1,20})\.mp4$/.test(file)
    if (!playlist && !fragment) return response.writeHead(404).end()
    if (active >= 96) return response.writeHead(503).end()
    active++
    const stop = new AbortController()
    const abort = () => stop.abort()
    response.once('close', abort)
    try {
      const upstream = await new Promise((resolve, reject) => {
        get({ hostname: '127.0.0.1', port, path: '/live/' + event + '/' + file,
          signal: AbortSignal.any([stop.signal, AbortSignal.timeout(20_000)]) }, resolve).once('error', reject)
      })
      if (upstream.statusCode !== 200) {
        upstream.destroy()
        return response.writeHead(upstream.statusCode === 404 ? 404 : 503).end()
      }
      response.writeHead(200, { 'content-type': playlist ? 'application/vnd.apple.mpegurl' : 'video/mp4',
        'cache-control': 'no-store' })
      await pipeline(upstream, response)
    } catch {
      if (response.headersSent || response.destroyed) response.destroy()
      else response.writeHead(503).end()
    } finally {
      response.off('close', abort)
      active--
    }
  }
}
