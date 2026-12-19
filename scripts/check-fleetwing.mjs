// npm builds use only checked-in bytes. Refresh from the same pinned release
// as the standalone preview with node scripts/check-fleetwing.mjs <archive>.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const digest = data => createHash('sha256').update(data).digest('hex')
const dir = 'app/src/vendor/fleetwing'
const files = ['forgesworn_sframe.js', 'forgesworn_sframe.d.ts', 'forgesworn_sframe_bg.wasm']
const notice = 'app/public/fleetwing-licences.txt'
const paths = [...files.map(name => join(dir, name)), notice]
const manifest = join(dir, 'sha256.json')
if (process.argv[2]) {
  const archive = readFileSync(process.argv[2])
  if (digest(archive) !== 'ffebc5a11bda595e840e4c347e8a18cac979f057cd569beada41dd9474602c18') {
    throw Error('Unexpected Fleetwing 0.1.0 archive')
  }
  const temp = mkdtempSync(join(tmpdir(), 'fleetwing-'))
  try {
    execFileSync('tar', ['-xzf', '-', '-C', temp], { input: archive })
    const base = join(temp, 'fleetwing-web-0.1.0')
    for (const name of files) writeFileSync(join(dir, name), readFileSync(join(base, name)))
    const texts = new Map()
    for (const path of ['LICENSE', 'THIRD_PARTY_NOTICES.txt', ...readdirSync(join(base, 'licences'), { recursive: true })
      .filter(path => path.includes('/')).sort().map(path => 'licences/' + path)]) {
      const body = readFileSync(join(base, path), 'utf8').trimEnd().replace(/[ \t]+$/gm, '')
      if (!texts.has(body)) texts.set(body, [])
      texts.get(body).push(path)
    }
    writeFileSync(notice, 'Fleetwing 0.1.0 · https://github.com/forgesworn/fleetwing/releases/tag/v0.1.0\n\n' +
      [...texts].map(([body, names]) => names.join('\n') + '\n\n' + body).join('\n\n') + '\n')
    writeFileSync(manifest, JSON.stringify(Object.fromEntries(paths.map(p => [p, digest(readFileSync(p))])), null, 2) + '\n')
  } finally { rmSync(temp, { recursive: true, force: true }) }
}
const expected = JSON.parse(readFileSync(manifest, 'utf8'))
for (const path of paths) {
  if (digest(readFileSync(path)) !== expected[path]) throw Error('Fleetwing checksum mismatch for ' + path)
}
