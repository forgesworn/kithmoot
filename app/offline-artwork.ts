import { readFileSync } from 'node:fs'
import type { Plugin } from 'vite'

/** Pin each stable artwork URL to the reviewed bytes for this release. */
export function offlineArtwork(): Plugin {
  const receipt = JSON.parse(readFileSync(new URL('../artwork/derivatives-v1.json', import.meta.url), 'utf8')) as {
    outputs: { output: { path: string; sha256: string } }[]
  }
  const files = Object.fromEntries(receipt.outputs.filter(({ output }) => output.path.startsWith('app/public/'))
    .map(({ output }) => [output.path.slice('app/public/'.length), Buffer.from(output.sha256, 'hex').toString('base64')]))
  const source = 'self.kithmootArtwork = ' + JSON.stringify(files) + '\n' +
    readFileSync(new URL('offline-artwork-worker.js', import.meta.url), 'utf8')
  return {
    name: 'offline-artwork',
    generateBundle() { this.emitFile({ type: 'asset', fileName: 'artwork-pack-sw.js', source }) },
    configureServer(server) {
      server.middlewares.use('/j/artwork-pack-sw.js', (_req, res) => {
        res.setHeader('Content-Type', 'text/javascript'); res.end(source)
      })
    },
  }
}
