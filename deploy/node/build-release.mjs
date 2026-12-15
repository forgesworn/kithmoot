#!/usr/bin/env node
import { build } from 'esbuild'
import { mkdirSync, readFileSync, writeFileSync, copyFileSync, chmodSync, existsSync, statSync, rmSync } from 'node:fs'
import { resolve, dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { writeReleaseArchive } from './release-archive.mjs'

// Inputs are supplied locally. This command makes no network request and never
// uploads binaries; publishing is the separate, signed release step.
const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const usage = 'Use --inputs DIRECTORY --output NEW_DIRECTORY --platform linux-arm64|linux-x64 [--archive NEW_FILE.tar.gz]'
const options = new Map()
for (let i = 2; i < process.argv.length; i += 2) {
  const key = process.argv[i], value = process.argv[i + 1]
  if (!['--inputs', '--output', '--platform', '--archive'].includes(key) || !value || options.has(key)) throw Error(usage)
  options.set(key, value)
}
if (!['--inputs', '--output', '--platform'].every(key => options.has(key)) || !['linux-arm64', 'linux-x64'].includes(options.get('--platform'))) throw Error('Explicit input directory, new output directory and Linux architecture are required')
const inputs = resolve(options.get('--inputs')), output = resolve(options.get('--output'))
const archive = options.has('--archive') ? resolve(options.get('--archive')) : undefined
if (existsSync(output)) throw Error('Release output must be a new directory')
if (archive && existsSync(archive)) throw Error('Release archive must be a new file')
// One timestamp for every archive entry, so a rebuild gives the same bytes:
// SOURCE_DATE_EPOCH when set, else the source commit's time.
const mtime = !archive ? undefined : process.env.SOURCE_DATE_EPOCH !== undefined ? Number(process.env.SOURCE_DATE_EPOCH)
  : Number(execFileSync('git', ['-C', repository, 'log', '-1', '--format=%ct'], { encoding: 'utf8' }).trim())
if (archive && (!Number.isSafeInteger(mtime) || mtime < 0)) throw Error('SOURCE_DATE_EPOCH must be whole seconds since 1970')
mkdirSync(output, { mode: 0o700 })
try {
const files = [], digest = value => createHash('sha256').update(value).digest('hex')
function add(path, source, executable = false) {
  const target = join(output, path); mkdirSync(dirname(target), { recursive: true, mode: 0o755 }); copyFileSync(source, target); chmodSync(target, executable ? 0o755 : 0o644)
}
add('runtime/bin/node', join(inputs, 'node'), true)
add('bin/spry-node', join(inputs, 'spry-node'), true); add('bin/wok-roomd', join(inputs, 'wok-roomd'), true)
// Each bundled program ships its own licence and third-party notices. Shelter
// is wok-roomd. A missing or empty file fails the build rather than shipping
// a binary without its notices.
for (const name of ['Node-LICENSE.txt', 'Spry-LICENSE.txt', 'Spry-NOTICE.txt', 'Spry-THIRD_PARTY_LICENSES.txt', 'Shelter-LICENSE.txt', 'Shelter-THIRD_PARTY_LICENSES.txt']) {
  const source = join(inputs, name)
  if (!existsSync(source) || !statSync(source).isFile() || statSync(source).size === 0) throw Error(`Bundled program needs its licence notice: ${name}`)
  add(`licenses/${name}`, source)
}
// Each bundled program's own publication record, so an operator can check
// where its binary came from: Node.js's signed checksums, Spry's release
// manifest, and Wok's release manifest with its publisher attestation.
for (const name of ['node-SHASUMS256.txt.asc', 'spry-release-manifest.json', 'wok-roomd-release.json', 'wok-roomd-release-attestation.json']) {
  const source = join(inputs, 'provenance', name)
  if (!existsSync(source) || !statSync(source).isFile() || statSync(source).size === 0) throw Error(`Bundled program needs its provenance record: provenance/${name}`)
  add(`provenance/${name}`, source)
}
for (const name of ['kithmoot-node.service', 'kithmoot-node-front.service']) add(`deploy/${name}`, join(repository, 'deploy/node', name))
mkdirSync(join(output, 'lib'), { mode: 0o755 })
const bundled = await build({ absWorkingDir: repository, entryPoints: ['bin/kithmoot-node.mjs'], outfile: join(output, 'lib/kithmoot-node.mjs'),
  plugins: [{ name: 'current-node-source', setup(build) {
    build.onResolve({ filter: /^\.\.\/dist\/src\// }, args => ({ path: resolve(repository, args.path.replace('../dist/', '').replace(/\.js$/, '.ts')) }))
  } }],
  platform: 'node', format: 'esm', bundle: true, target: 'node24', minify: true, legalComments: 'none', metafile: true,
  define: { 'process.env.WS_NO_BUFFER_UTIL': '"1"', 'process.env.WS_NO_UTF_8_VALIDATE': '"1"' },
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' } })
const notices = ['KithMoot Node release candidate, published for testing.', 'Licences and third-party notices for the bundled Node.js runtime, Spry and Shelter (wok-roomd) are in this directory.', readFileSync(join(repository, 'LICENSE'), 'utf8')]
const packages = new Map()
for (const file of Object.keys(bundled.metafile.inputs)) {
  let directory = dirname(resolve(repository, file))
  while (directory !== dirname(directory)) {
    const metadata = join(directory, 'package.json')
    if (existsSync(metadata)) {
      const pkg = JSON.parse(readFileSync(metadata, 'utf8'))
      if (pkg.name && !pkg.name.startsWith('@forgesworn/kithmoot')) packages.set(`${pkg.name}@${pkg.version}`, directory)
      break
    }
    directory = dirname(directory)
  }
}
for (const [name, directory] of [...packages].sort(([a], [b]) => a.localeCompare(b))) {
  const license = ['LICENSE', 'LICENSE.txt', 'LICENSE.md', 'LICENCE', 'license', 'license.txt'].map(file => join(directory, file)).find(existsSync)
  if (!license) throw Error(`Bundled package needs its licence notice: ${name}`)
  notices.push(`\n${name}\n${readFileSync(license, 'utf8')}`)
}
writeFileSync(join(output, 'licenses/NOTICE.txt'), notices.join('\n\n') + '\n', { mode: 0o644 })
writeFileSync(join(output, 'kithmoot-node'), '#!/bin/sh\nset -eu\nnode_release_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)\nexec "$node_release_dir/runtime/bin/node" "$node_release_dir/lib/kithmoot-node.mjs" "$@"\n', { mode: 0o755 })
chmodSync(join(output, 'kithmoot-node'), 0o755)
const provenance = JSON.parse(readFileSync(join(inputs, 'provenance.json'), 'utf8'))
if (!Array.isArray(provenance) || provenance.length !== 3) throw Error('Supply provenance for node, spry and shelter inputs')
const { readdirSync } = await import('node:fs')
function walk(directory, prefix = '') {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name, absolute = join(directory, entry.name)
    if (entry.isDirectory()) walk(absolute, path)
    else if (entry.isFile()) { const info = statSync(absolute); files.push({ path, bytes: info.size, sha256: digest(readFileSync(absolute)), executable: !!(info.mode & 0o111) }) }
    else throw Error('Release output contains an unexpected link or special file')
  }
}
walk(output); files.sort((a, b) => a.path.localeCompare(b.path))
const { NODE_VERSION } = await import(join(repository, 'src/node/kithmoot-node/version.ts'))
// A bundle whose three programs are all public is a public release; one with
// a private dependency can only be a private candidate (release.ts).
const distribution = provenance.every(value => value?.visibility === 'public') ? 'public-release' : 'private-candidate'
writeFileSync(join(output, 'release.json'), JSON.stringify({ v: 1, name: 'kithmoot-node', version: NODE_VERSION, platform: options.get('--platform'), distribution, dependencies: provenance, files }, null, 2) + '\n', { mode: 0o644 })
const verifier = await build({ entryPoints: [join(repository, 'src/node/kithmoot-node/release.ts')], bundle: true, platform: 'node', target: 'node24', format: 'esm', write: false })
const { verifyRelease } = await import('data:text/javascript;base64,' + Buffer.from(verifier.outputFiles[0].text).toString('base64'))
const verified = verifyRelease(output)
const packed = archive ? writeReleaseArchive(output, `kithmoot-node-${NODE_VERSION}-${options.get('--platform')}`, mtime, archive) : undefined
console.log(JSON.stringify({ distribution: verified.release.distribution, version: verified.release.version, platform: verified.release.platform, files: files.length, manifestSha256: verified.digest, ...(packed && { archive: { path: archive, ...packed } }) }))

} catch (error) { rmSync(output, { recursive: true, force: true }); throw error }
