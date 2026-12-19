import { admin2ProductCandidate } from './admin2-product-candidate.js'
import { accountNetworkDefault } from './src/account-network.js'
import { desktopNotesFor, webNotesFor } from './src/release-notes-data.js'
import { releaseWorkerSource } from './src/update-worker-source.js'
import { createHash } from 'node:crypto'
import { createReadStream, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bundleVoiceWorklet, voiceWorkletEntry } from '../scripts/build-voice-worklet.mjs'
import { defineConfig, type Plugin } from 'vite'
import basicSsl from '@vitejs/plugin-basic-ssl'
import { offlineArtwork } from './offline-artwork.js'
import { girnelAssets } from './girnel-assets.js'
import { shortLinkPage } from './short-link-page.js'
import { VitePWA } from 'vite-plugin-pwa'

const here = dirname(fileURLToPath(import.meta.url))
const BASE = '/j/'
const desktop = process.env.VITE_DESKTOP === 'true'
const collectiveRequests = !desktop && process.env.VITE_COLLECTIVE_REQUESTS === 'true'
const recapPilot = collectiveRequests || !desktop && process.env.VITE_RECAP_PILOT === 'true'
const standardNotes = webNotesFor(JSON.parse(readFileSync(join(here, 'src/release-notes.json'), 'utf8')))
if (!standardNotes) throw new Error('Check the web summary in app/src/release-notes.json')
// Keep the tester instructions out of ordinary app updates.
const mlsTester = process.env.VITE_MLS_INVITATION_PROFILE === 'admin2'
const releaseNotes = mlsTester
  ? webNotesFor(JSON.parse(readFileSync(join(here, 'src/mls-release-notes.json'), 'utf8')))
  : recapPilot ? pilotNotes(standardNotes) : standardNotes
if (!releaseNotes) throw new Error('Check the MLS tester summary')
function pilotNotes(standard: NonNullable<typeof standardNotes>) {
  const file = collectiveRequests ? 'src/collective-release-notes.json' : 'src/recap-release-notes.json'
  const pilot = webNotesFor(JSON.parse(readFileSync(join(here, file), 'utf8')))
  if (!pilot) throw new Error('Check the pilot summary in app/' + file)
  const notes = webNotesFor({ ...pilot, id: pilot.id + '-' + standard.id, changes: [...pilot.changes, ...standard.changes] })
  if (!notes) throw new Error('Check the combined recap and web notes')
  return notes
}
const recapMarkup: Plugin = {
  name: 'recap-pilot',
  transformIndexHtml(html) {
    return html.replace(/<!-- recap-pilot -->([\s\S]*?)<!-- end-recap-pilot -->/g, recapPilot ? '$1' : '')
      .replace('<!-- request-title -->', collectiveRequests ? 'Collective requests' : 'Request a written recap')
  },
}
const desktopNotes = JSON.parse(readFileSync(join(here, 'src/desktop-release-notes.json'), 'utf8'))
const desktopVersion = JSON.parse(readFileSync(join(here, '../desktop/package.json'), 'utf8')).version
const bundledNotes = !desktop ? releaseNotes : mlsTester
  ? { ...releaseNotes, desktopVersion, id: releaseNotes.id + '-desktop-' + desktopVersion }
  : desktopNotesFor(desktopNotes, desktopVersion)
if (!bundledNotes) throw new Error(`Add one summary for Desktop ${desktopVersion} to app/src/desktop-release-notes.json`)
// Older web clients read the top-level fields. Never label those as a desktop release.
const notesSource = JSON.stringify(desktop ? bundledNotes : { ...releaseNotes, desktop: desktopNotes })
// On unless the build says KITHMOOT_APPLY_WHEN_IDLE=false: that is the web's
// kill switch, and this release's worker then only ever shows the notice. The
// desktop build takes its answer from the signed manifest instead. See
// docs/updates.md.
const applyWhenIdle = !desktop && process.env.KITHMOOT_APPLY_WHEN_IDLE !== 'false'
const notesWorker = releaseWorkerSource(releaseNotes, { applyWhenIdle })
const notesScript = `release-notes-${createHash('sha256').update(notesWorker).digest('hex').slice(0, 16)}.js`
const whatsNew = (): Plugin => ({
  name: 'kithmoot-release-notes',
  generateBundle() {
    this.emitFile({ type: 'asset', fileName: 'whats-new.json', source: notesSource })
    if (!desktop) this.emitFile({ type: 'asset', fileName: notesScript, source: notesWorker })
  },
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      const path = req.url?.split('?')[0]
      const worker = !desktop && path === BASE + notesScript
      if (!worker && path !== BASE + 'whats-new.json') return next()
      res.setHeader('content-type', worker ? 'text/javascript' : 'application/json')
      res.setHeader('cache-control', 'no-store')
      res.end(worker ? notesWorker : notesSource)
    })
  },
})
// The acceptance companion's port (test/ws-relay.mjs). playwright.config.ts
// passes E2E_RELAY_PORT to the `vite preview` command it spawns so this
// proxy always targets the same relay the specs were told to use; unset
// (a plain `npm run dev` / `npm run demo`), and this is 7777, the value the
// companion itself defaults to.
const relayPort = Number(process.env.E2E_RELAY_PORT ?? 7777)

/** wasm-bindgen modules are pinned public files, not Vite source modules.
 * Dynamic imports in development receive Vite's import query; serve only the
 * exact checked-in runtime filenames before its source transform middleware. */
function pinnedWasmPreview(): Plugin {
  const files = new Set(['link-web/link_web.js', 'link-web/link_web_bg.wasm', 'vmls-wasm/vmls_wasm.js', 'vmls-wasm/vmls_wasm_bg.wasm', 'vmls-wasm-invitation/vmls_wasm.js', 'vmls-wasm-invitation/vmls_wasm_bg.wasm', 'vmls-wasm-admin-invitation/vmls_wasm.js', 'vmls-wasm-admin-invitation/vmls_wasm_bg.wasm'])
  const linkManifest = JSON.parse(readFileSync(join(here, 'public/link-web/manifest.json'), 'utf8'))
  for (const file of Object.keys(linkManifest.files)) if (file.endsWith('.js')) files.add(`link-web/${file}`)
  return { name: 'kithmoot-pinned-wasm-preview', configureServer(server) {
    server.middlewares.use((req, res, next) => {
      const path = req.url?.split('?')[0]
      if (!path?.startsWith(BASE) || !files.has(path.slice(BASE.length))) return next()
      res.setHeader('content-type', path.endsWith('.wasm') ? 'application/wasm' : 'text/javascript')
      createReadStream(join(here, 'public', path.slice(BASE.length))).pipe(res)
    })
  } }
}

/**
 * The voice-masking `AudioWorklet`, bundled on its own.
 *
 * An `AudioWorkletGlobalScope` has no module loader, so the script handed to
 * `addModule` has to be one file with no imports in it. Vite's own worker
 * handling produces an ES module with imports in dev, which does not load
 * there. Thirty lines of esbuild produce the same self-contained IIFE in dev
 * and in a production build, which is worth more than the thirty lines.
 */
function audioWorklet(): Plugin {
  return {
    name: 'kithmoot-audio-worklet',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url?.split('?')[0] !== `${BASE}voice-worklet.js`) return next()
        bundleVoiceWorklet().then(
          (code) => {
            res.setHeader('content-type', 'text/javascript')
            res.end(code)
          },
          (err: Error) => {
            res.statusCode = 500
            res.end(`/* ${err.message} */`)
          },
        )
      })
      // A change to the DSP has to invalidate the worklet, which the module
      // graph knows nothing about because nothing imports it.
      server.watcher.add([voiceWorkletEntry, resolve(here, '../src/voice-effects.ts'), resolve(here, '../src/noise-gate.ts')])
    },
    async generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'voice-worklet.js', source: await bundleVoiceWorklet() })
    },
  }
}

export default defineConfig({
  // Resolved to an absolute path rather than the string 'app', so the
  // config behaves the same whether Vite is invoked from the repo root
  // (`npm run dev`) or from inside app/ directly.
  root: here,
  // The app is published under https://kithmoot.forgesworn.dev/j/, not at the
  // root - the root is the marketing page. A join link carries a 32-byte
  // secret plus relay hints in its fragment, so every character in the path
  // costs QR density; `/j` is the shortest path that still leaves room at the
  // root for something else. Setting this rewrites the asset URLs, the
  // manifest and the service worker's scope together - and the scope matters
  // as much as the assets, because a service worker registered at `/` would
  // otherwise answer navigations to the marketing page out of its own cache.
  base: BASE,
  define: {
    __RECAP_PILOT__: JSON.stringify(recapPilot),
    __COLLECTIVE_REQUESTS__: JSON.stringify(collectiveRequests),
    __DIAGNOSTICS_VERSION__: JSON.stringify(desktop ? desktopVersion : releaseNotes.id),
    __BUNDLED_RELEASE_NOTES__: JSON.stringify(bundledNotes),
  },
  // Browser acceptance runs on HTTPS. WebKit correctly refuses an insecure
  // ws:// relay from that page, even on loopback. Terminate test TLS at the
  // preview server and proxy to the same local relay used by the other tests.
  // Preview configuration is not included in the deployed static app.
  preview: {
    proxy: {
      '/__test-relay': { target: `ws://127.0.0.1:${relayPort}`, ws: true },
      // The acceptance companion also acts as a test-only Blossom server.
      // A real HTTP request matters here: WebKit streams Blob uploads but
      // does not expose their body to Playwright route inspection.
      '/upload': { target: `http://127.0.0.1:${relayPort}` },
      '/blossom': { target: `http://127.0.0.1:${relayPort}` },
    },
  },
  build: {
    // Written outside app/ so `dist/` at the repo root is unambiguous
    // between the library build (tsc, ./dist) and this one - callers
    // deploying the app want app/dist, not the library's.
    outDir: resolve(here, desktop ? '../desktop/web' : 'dist'),
    emptyOutDir: true,
    rollupOptions: {
      input: {
        index: resolve(here, 'index.html'),
        'attachment-frame': resolve(here, 'attachment-frame.html'),
        poll: resolve(here, 'poll.html'),
        'poll-result': resolve(here, 'poll-result.html'),
      },
    },
  },
  plugins: [{ name: 'validate-account-network-default', configResolved(config) { accountNetworkDefault(config.env.VITE_ACCOUNT_NETWORK_DEFAULT) } }, admin2ProductCandidate(), girnelAssets(), pinnedWasmPreview(), ...(desktop ? [] : [offlineArtwork()]),
    audioWorklet(), whatsNew(), recapMarkup,
    shortLinkPage(desktop),
    // getUserMedia and getDisplayMedia both require a secure context. A
    // phone reaching the laptop over its LAN IP is not one without this -
    // and the phone is the device the whole app exists to prove works.
    basicSsl(),
    VitePWA({
      disable: desktop,
      registerType: 'prompt',
      workbox: {
        navigateFallbackDenylist: [/\/poll(?:-result)?\.html$/],
        maximumFileSizeToCacheInBytes: 12 * 1024 * 1024,
        globPatterns: ['**/*.{js,wasm,css,html}', 'camera-vision/*.{tflite,md}', 'camera-vision/LICENSE', 'girnel/assets/*.svg', 'emoji/**/*.svg', 'assets/600-*.webp'],
        globIgnores: ['camera-vision/runtime/**', 'camera-vision/vision_wasm_*', 'camera-runtime-sw.js', 'artwork-pack-sw.js', '**/link-web/**', '**/vmls-wasm/**', '**/vmls-wasm-admin2-candidate/**', 'notify-sw.js', 'ordinary-state-sw.js', 'original-artwork-sw.js'],
        // Plain public scripts arrive with the worker rather than entering
        // the precache. Original-artwork migration runs before activation.
        importScripts: [notesScript, 'notify-sw.js', 'ordinary-state-sw.js', 'original-artwork-sw.js', 'camera-runtime-sw.js', 'artwork-pack-sw.js'],
        runtimeCaching: [{
          urlPattern: ({ url, sameOrigin }) => sameOrigin && /^\/j\/camera-vision\/runtime\/[0-9a-f]{64}\/vision_wasm_(?:nosimd_)?internal\.(?:wasm|js)$/.test(url.pathname) && !url.search,
          handler: 'CacheFirst',
          options: { cacheName: 'kithmoot-camera-runtime-v1', cacheableResponse: { statuses: [200] }, expiration: { maxEntries: 8 } },
        }, {
          urlPattern: ({ url, sameOrigin }) => sameOrigin && /^\/j\/(?:chat-art|emoji)\/[^/]+\.(?:png|gif)$/.test(url.pathname),
          handler: 'StaleWhileRevalidate',
          options: { cacheName: 'kithmoot-original-artwork-v1' },
        }],
      },
      // Serves a real manifest and service worker under `npm run demo` too,
      // not only after a production build - otherwise the manifest link in
      // index.html 404s in dev and the browser logs a spurious parse error.
      devOptions: { enabled: true, type: 'module' },
      includeAssets: ['favicon.svg', 'apple-touch-icon.png'],
      manifest: {
        name: 'KithMoot',
        short_name: 'KithMoot',
        description: 'A workspace nobody owns.',
        start_url: '.',
        display: 'standalone',
        background_color: '#0f1215',
        theme_color: '#0f1215',
        icons: [
          { src: 'pwa-192x192.png', sizes: '192x192', type: 'image/png' },
          { src: 'pwa-512x512.png', sizes: '512x512', type: 'image/png' },
          {
            src: 'maskable-icon-512x512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
      },
    }),
  ],
  server: {
    host: true,
    fs: {
      // The app imports the library straight from source (../src/index.ts)
      // rather than a built package, which sits outside app/ - Vite's
      // default file-serving guard only allows the project root and below.
      allow: [resolve(here, '..')],
    },
  },
})
