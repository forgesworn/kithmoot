import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { tmpdir } from 'node:os'

const name = 'fleetwing-web-0.1.0'
const sha = 'ffebc5a11bda595e840e4c347e8a18cac979f057cd569beada41dd9474602c18'
const temp = mkdtempSync(resolve(tmpdir(), 'kithmoot-meeting-'))
try {
  const archive = process.env.FLEETWING_ARCHIVE ?? resolve(temp, 'web.tar.gz')
  if (!process.env.FLEETWING_ARCHIVE) {
    execFileSync('curl', ['--proto', '=https', '--proto-redir', '=https', '--retry', '3', '-fsSL',
      'https://github.com/forgesworn/fleetwing/releases/download/v0.1.0/' + name + '.tar.gz', '-o', archive])
  }
  const bytes = readFileSync(archive)
  if (createHash('sha256').update(bytes).digest('hex') !== sha) throw Error('Fleetwing archive mismatch')
  execFileSync('tar', ['-xzf', '-', '-C', temp], { input: bytes })
  const web = resolve(temp, name), out = 'app/meeting/dist'
  mkdirSync(out, { recursive: true })
  const bundle = await build({
    entryPoints: ['app/meeting/browser.mjs'], format: 'esm', bundle: true, target: 'es2022',
    alias: { fleetwing: resolve(web, 'forgesworn_sframe.js') }, metafile: true,
    outfile: out + '/meeting.js', legalComments: 'eof', minify: true,
  })
  for (const file of ['index.html', 'meeting.css']) copyFileSync('app/meeting/' + file, out + '/' + file)
  copyFileSync(resolve(web, 'forgesworn_sframe_bg.wasm'), out + '/fleetwing.wasm')
  const notices = ['LICENSE', resolve(web, 'LICENSE'), resolve(web, 'THIRD_PARTY_NOTICES.txt')]
  for (const path of readdirSync(resolve(web, 'licences'), { recursive: true }).sort()) {
    if (path.includes('/')) notices.push(resolve(web, 'licences', path))
  }
  const packages = new Set(Object.keys(bundle.metafile.inputs).map(p => p.match(/^node_modules\/(?:@[^/]+\/)?[^/]+/)?.[0]).filter(Boolean))
  for (const path of packages) {
    const file = readdirSync(path).find(f => /^licen[cs]e(\..*)?$/i.test(f))
    if (!file) throw Error('Missing licence for ' + path)
    notices.push(resolve(path, file))
  }
  writeFileSync(out + '/notices.txt', notices.map(p => p.replace(web, 'Fleetwing').replace(process.cwd(), '.') +
    '\n\n' + readFileSync(p, 'utf8')).join('\n\n'))
} finally { rmSync(temp, { recursive: true, force: true }) }
