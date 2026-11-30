// Keep an installed PWA's offline camera through the move to content-addressed files.
// Workbox removes obsolete precache entries on activation, so copy them during install.
self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const scope = self.registration.scope
    const legacyCache = `workbox-precache-v2-${scope}`
    if (!(await caches.has(legacyCache))) return
    const previous = await caches.open(legacyCache)
    for (const key of await previous.keys()) {
      const url = new URL(key.url)
      const filename = url.pathname.split('/').pop()
      if (!/^vision_wasm_(?:nosimd_)?internal\.(?:js|wasm)$/.test(filename) ||
          url.origin + url.pathname !== new URL(`camera-vision/${filename}`, scope).href) continue
      const response = await previous.match(key)
      if (!response?.ok) continue
      const digest = await crypto.subtle.digest('SHA-256', await response.clone().arrayBuffer())
      const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
      const cache = await caches.open('kithmoot-camera-runtime-v1')
      await cache.put(new URL(`camera-vision/runtime/${hash}/${filename}`, scope), response)
    }
  })())
})
