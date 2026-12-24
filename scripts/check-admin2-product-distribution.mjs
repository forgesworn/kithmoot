#!/usr/bin/env node
/** Check emitted distributions against the exact tracked qualification source. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { candidatePin, repositoryRoot, verifyCandidateDirectory } from './admin2-product-candidate.mjs'
const rawProfile = process.argv[2]
const profile = rawProfile === 'auto'
  ? (process.env.VITE_MLS_INVITATION_PROFILE === 'admin2' ? 'admin2' : 'default')
  : rawProfile
if (profile !== 'default' && profile !== 'admin2') throw new Error('Usage: node scripts/check-admin2-product-distribution.mjs default|admin2|auto')
const target = process.argv[3] ?? 'web'
assert.ok(target === 'web' || target === 'desktop', 'Expected web or desktop')
const dist = resolve(target === 'desktop' ? 'desktop/web' : 'app/dist')
const output = resolve(dist, 'vmls-wasm-admin2-candidate')
const worker = resolve(dist, 'sw.js')
if (target === 'desktop') assert.equal(existsSync(worker), false, 'Desktop must not ship a service worker')
const serviceWorker = target === 'web' ? readFileSync(worker, 'utf8') : ''
assert.equal(serviceWorker.includes('vmls-wasm-admin2-candidate/'), false, 'Candidate runtime must not be precached')
const shared = resolve(repositoryRoot, 'app/public/vmls-wasm')
const ordinary = resolve(dist, 'vmls-wasm')
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
assert.equal(digest(readFileSync(resolve(shared, 'manifest.json'))),
  'db4fa9d2b7eaba8ccc70d06cdf37d0883e990318f80f57c5fef5a56b101c8051', 'Review the ordinary VMLS pin')
const manifest = JSON.parse(readFileSync(resolve(shared, 'manifest.json'), 'utf8'))
assert.notEqual(manifest.files['vmls_wasm_bg.wasm'], candidatePin.files['vmls_wasm_bg.wasm'])
// Check the bytes even if a second copy was renamed or moved out of its directory.
const copies = new Map()
for (const entry of readdirSync(dist, { recursive: true, withFileTypes: true })) {
  if (entry.isDirectory()) continue
  assert.ok(entry.isFile(), 'Expected a regular file in the distribution: ' + entry.name)
  const file = resolve(entry.parentPath, entry.name)
  const hash = digest(readFileSync(file))
  if (!copies.has(hash)) copies.set(hash, [])
  copies.get(hash).push(file)
}
assert.deepEqual(copies.get(candidatePin.files['vmls_wasm_bg.wasm']) ?? [],
  profile === 'default' ? [] : [resolve(output, 'vmls_wasm_bg.wasm')])
if (profile === 'default') {
  assert.equal(existsSync(output), false, 'Default distribution emitted Admin2 native runtime')
  assert.deepEqual(readdirSync(ordinary).sort(), ['manifest.json', ...Object.keys(manifest.files)].sort())
  assert.deepEqual(readFileSync(resolve(ordinary, 'manifest.json')), readFileSync(resolve(shared, 'manifest.json')))
  for (const [name, expected] of Object.entries(manifest.files)) {
    assert.equal(digest(readFileSync(resolve(ordinary, name))), expected, 'Ordinary VMLS distribution changed: ' + name)
  }
} else {
  assert.equal(serviceWorker.includes('vmls-wasm'), false, 'Admin2 must not precache any MLS runtime')
  assert.deepEqual(readdirSync(dist).filter(name => name.startsWith('vmls-wasm')), ['vmls-wasm-admin2-candidate'])
  assert.equal(copies.has(manifest.files['vmls_wasm_bg.wasm']), false, 'Admin2 emitted the ordinary VMLS runtime')
  for (const dir of ['app/public/vmls-wasm-invitation', 'app/admin2-native']) {
    const other = digest(readFileSync(resolve(repositoryRoot, dir, 'vmls_wasm_bg.wasm')))
    assert.equal(copies.has(other), false, 'Admin2 emitted a development runtime from ' + dir)
  }
  const files = verifyCandidateDirectory()
  assert.deepEqual(readdirSync(output).sort(), ['manifest.json', 'vmls_wasm.js', 'vmls_wasm_bg.wasm'].sort())
  for (const name of ['manifest.json', 'vmls_wasm.js', 'vmls_wasm_bg.wasm']) {
    const bytes = readFileSync(resolve(output, name))
    assert.deepEqual(bytes, files.get(name), `Selected distribution differs from exact native source: ${name}`)
    assert.equal(digest(bytes), name === 'manifest.json' ? candidatePin.manifest : candidatePin.files[name], `Selected distribution hash differs: ${name}`)
  }
}
console.log(`${target} ${profile} distribution verified`)
