import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { build } from 'esbuild'
import { readFile } from 'node:fs/promises'

export async function trialServer(modules = { browser: 'test/rtp-stage.browser.ts', worker: 'test/rtp-stage.worker.ts' }) {
  execFileSync(process.execPath, ['scripts/check-fleetwing.mjs'])
  const wasm = await readFile('app/src/vendor/fleetwing/forgesworn_sframe_bg.wasm')
  const assets = new Map([['/', ['text/html', '<!doctype html><script type="module" src="/browser.js"></script>']],
    ['/silence.js', ['text/javascript', await readFile('test/rtp-silence.worklet.js')]],
    ['/fleetwing.wasm', ['application/wasm', wasm]]])
  for (const [module, source] of Object.entries(modules)) {
    const bundle = await build({ entryPoints: [source], bundle: true, format: 'esm', write: false })
    assets.set('/' + module + '.js', ['text/javascript', bundle.outputFiles[0].contents])
  }
  const http = createServer((req, res) => {
    const asset = assets.get(req.url)
    if (!asset) return res.writeHead(404).end()
    res.writeHead(200, { 'content-type': asset[0], 'cache-control': 'no-store' }).end(asset[1])
  })
  return http
}
