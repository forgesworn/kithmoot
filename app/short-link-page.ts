import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Connect, Plugin } from 'vite'
import { build as esbuild } from 'esbuild'

const entries = { 'open.js': 'src/short-link-open.ts', 'weekly.js': 'src/weekly-meeting-page.ts' } as const
type Script = keyof typeof entries
// The calendar address stays with the browser on Android, where weekly.html opens the app.
const staticFiles = new Map([
  ['index.html', 'index.html'],
  ['weekly.html', 'weekly.html'],
  ['weekly-calendar.html', 'weekly.html'],
  ['weekly.css', 'weekly.css'],
])
const root = resolve(import.meta.dirname, 'short-link')
/** Built beside the page rather than in app/dist, which is served at /j/:
 * this page lives at /n/. deploy/deploy.sh copies it into the release. */
export const shortLinkOut = resolve(root, 'dist')

async function bundle(file: Script): Promise<string> {
  const result = await esbuild({
    entryPoints: [resolve(import.meta.dirname, entries[file])],
    bundle: true,
    format: 'iife',
    target: 'es2020',
    write: false,
    minify: true,
    legalComments: file === 'weekly.js' ? 'eof' : 'none',
  })
  return result.outputFiles?.[0]?.text ?? ''
}

function serve(script: (file: Script) => Promise<string>, directory: string): Connect.NextHandleFunction {
  return (req, res, next) => {
    const path = req.url?.split('?')[0]
    // Caddy's file server adds the slash the same way; the browser keeps
    // the #fragment across the redirect.
    if (path === '/n') { res.statusCode = 301; res.setHeader('location', '/n/' + (req.url?.slice(2) ?? '')); res.end(); return }
    if (!path?.startsWith('/n/')) return next()
    const file = path.slice(3) || 'index.html'
    const source = staticFiles.get(file)
    if (source) {
      res.setHeader('content-type', file.endsWith('.css') ? 'text/css' : 'text/html; charset=utf-8')
      res.setHeader('cache-control', 'no-cache')
      res.end(readFileSync(resolve(directory, source)))
      return
    }
    if (file === 'open.js' || file === 'weekly.js') {
      script(file).then(code => { res.setHeader('content-type', 'text/javascript'); res.setHeader('cache-control', 'no-cache'); res.end(code) },
        () => { res.statusCode = 500; res.end() })
      return
    }
    res.statusCode = 404; res.end()
  }
}

/**
 * The short-link page, https://<host>/n/#<short link>: see app/src/short-link.ts.
 * Development bundles it on each request, `vite preview` serves what the
 * build wrote, and a web build writes it to app/short-link/dist. The desktop
 * build leaves it out: the desktop app opens links itself and sends other
 * pages on its origin to the system browser.
 */
export function shortLinkPage(desktop: boolean): Plugin {
  let building = false
  return {
    name: 'kithmoot-short-link-page',
    configResolved(config) { building = config.command === 'build' },
    configureServer(server) {
      server.middlewares.use(serve(bundle, root))
      server.watcher.add([root, ...Object.values(entries).map(file => resolve(import.meta.dirname, file))])
    },
    configurePreviewServer(server) {
      server.middlewares.use(serve(async file => readFileSync(resolve(shortLinkOut, file), 'utf8'), shortLinkOut))
    },
    async closeBundle() {
      if (!building || desktop) return
      mkdirSync(shortLinkOut, { recursive: true })
      for (const [file, source] of staticFiles) writeFileSync(resolve(shortLinkOut, file), readFileSync(resolve(root, source)))
      for (const file of Object.keys(entries) as Script[]) writeFileSync(resolve(shortLinkOut, file), await bundle(file))
    },
  }
}
