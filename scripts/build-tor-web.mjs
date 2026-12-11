import { build } from 'esbuild'
import { copyFile, mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const root = new URL('../', import.meta.url)
const out = new URL('app/tor-room/dist/', root)
await mkdir(out, { recursive: true })
await Promise.all([
  build({
    entryPoints: [fileURLToPath(new URL('app/src/tor-room-page.ts', root))],
    outfile: fileURLToPath(new URL('browser.js', out)),
    bundle: true,
    minify: true,
    platform: 'browser',
    target: 'es2022',
    format: 'iife',
    legalComments: 'eof',
  }),
  copyFile(new URL('app/tor-room/index.html', root), new URL('index.html', out)),
  copyFile(new URL('desktop/tor/room.js', root), new URL('room.js', out)),
  copyFile(new URL('desktop/tor/room.css', root), new URL('room.css', out)),
])
