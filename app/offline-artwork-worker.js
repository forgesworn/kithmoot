// The build prefixes this worker with the reviewed path and SHA-256 of each file.
;(() => {
  const files = self.kithmootArtwork
  const scope = self.registration.scope
  const cacheName = 'kithmoot-display-artwork-v1'
  const paths = new Map(Object.keys(files).map(path => [new URL(path, scope).href, path]))
  const key = path => {
    const url = new URL(path, scope)
    url.searchParams.set('sha256', files[path])
    return url.href
  }
  const pending = new Map()
  async function download(path) {
    const cache = await caches.open(cacheName).catch(() => undefined)
    const saved = await cache?.match(key(path)).catch(() => undefined)
    if (saved) return { response: saved, stored: true }
    const response = await fetch(new Request(new URL(path, scope), { integrity: 'sha256-' + files[path], cache: 'reload' }))
    if (!response.ok) throw new Error('Artwork is unavailable.')
    if (cache) {
      try {
        await cache.put(key(path), response.clone())
        return { response, stored: true }
      } catch { /* Full or unavailable storage still permits online display. */ }
    }
    return { response, stored: false }
  }
  function fetchArtwork(path, requireStorage = false) {
    let work = pending.get(path)
    if (!work) {
      work = download(path).finally(() => pending.delete(path))
      pending.set(path, work)
    }
    return work.then(({ response, stored }) => {
      if (requireStorage && !stored) throw new Error('This device could not save the artwork.')
      return response.clone()
    })
  }
  self.addEventListener('fetch', event => {
    const path = paths.get(event.request.url)
    if (path && event.request.method === 'GET') event.respondWith(fetchArtwork(path))
  })
  self.addEventListener('message', event => {
    if (event.data !== 'save-offline-artwork' || !event.ports[0]) return
    const port = event.ports[0]
    event.waitUntil((async () => {
      const list = Object.keys(files)
      try {
        for (let i = 0; i < list.length; i += 4) {
          await Promise.all(list.slice(i, i + 4).map(path => fetchArtwork(path, true)))
          port.postMessage({ saved: Math.min(i + 4, list.length), total: list.length })
        }
      } catch { port.postMessage({ failed: true }) }
      finally { port.close() }
    })())
  })
  self.addEventListener('install', event => {
    // The previous worker precached every derivative under a Workbox revision.
    // Carry over only matching local bytes before Workbox retires its old keys.
    event.waitUntil((async () => {
      let cache
      for (const name of await caches.keys()) {
        if (name !== 'workbox-precache-v2-' + scope) continue
        const previous = await caches.open(name)
        for (const request of await previous.keys()) {
          const url = new URL(request.url)
          url.searchParams.delete('__WB_REVISION__')
          const path = paths.get(url.href)
          if (!path) continue
          cache ??= await caches.open(cacheName)
          if (await cache.match(key(path))) continue
          const response = await previous.match(request)
          if (!response?.ok) continue
          const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', await response.clone().arrayBuffer()))
          if (btoa(String.fromCharCode(...hash)) === files[path]) await cache.put(key(path), response)
        }
      }
    })().catch(() => { /* The chat shell can still install if old artwork cannot be copied. */ }))
  })
  self.addEventListener('activate', event => {
    event.waitUntil((async () => {
      if (!await caches.has(cacheName)) return
      const cache = await caches.open(cacheName)
      const keep = new Set(Object.keys(files).map(key))
      for (const request of await cache.keys()) if (!keep.has(request.url)) await cache.delete(request)
    })())
  })
})()
