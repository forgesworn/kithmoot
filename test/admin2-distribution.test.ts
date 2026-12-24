import { afterEach, expect, test, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'vite'
import { admin2ProductCandidate } from '../app/admin2-product-candidate.js'
// @ts-expect-error Node-only preparation verifier has no browser declarations.
import { repositoryRoot, verifyCandidateDirectory } from '../scripts/admin2-product-candidate.mjs'

const scratch: string[] = []
afterEach(() => {
  vi.unstubAllEnvs()
  for (const root of scratch.splice(0)) rmSync(root, { recursive: true })
})

test.each([undefined, 'disabled', 'admin2'])('Vite packages only the expected MLS engines for %s', async profile => {
  const root = mkdtempSync(join(tmpdir(), 'kithmoot-profile-'))
  scratch.push(root)
  const publicDir = join(root, 'public')
  const otherEngines = ['vmls-wasm', 'vmls-wasm-invitation', 'vmls-wasm-admin-invitation']
  for (const dir of [...otherEngines, 'link-web']) {
    mkdirSync(join(publicDir, dir), { recursive: true })
    writeFileSync(join(publicDir, dir, 'fixture.wasm'), dir)
  }
  writeFileSync(join(root, 'index.html'), '<title>Profile test</title>')
  writeFileSync(join(publicDir, 'notify-sw.js'), '/* keep */')
  vi.stubEnv('VITE_MLS_INVITATION_PROFILE', profile)
  await build({ root, configFile: false, plugins: [admin2ProductCandidate()], logLevel: 'silent' })

  const dist = join(root, 'dist')
  const engines = readdirSync(dist).filter(name => name.startsWith('vmls-wasm')).sort()
  expect(engines).toEqual(profile === 'admin2' ? ['vmls-wasm-admin2-candidate'] : otherEngines.sort())
  expect(readFileSync(join(dist, 'link-web/fixture.wasm'), 'utf8')).toBe('link-web')
  expect(readFileSync(join(dist, 'notify-sw.js'), 'utf8')).toBe('/* keep */')
  for (const dir of otherEngines) expect(readFileSync(join(publicDir, dir, 'fixture.wasm'), 'utf8')).toBe(dir)
})

test('distribution check refuses stale precache entries and renamed engine copies', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'kithmoot-distribution-'))
  scratch.push(cwd)
  const dist = join(cwd, 'app/dist')
  const selected = join(dist, 'vmls-wasm-admin2-candidate')
  mkdirSync(selected, { recursive: true })
  for (const [name, bytes] of verifyCandidateDirectory()) {
    if (!name.endsWith('.d.ts')) writeFileSync(join(selected, name), bytes)
  }
  const check = () => spawnSync(process.execPath, [
    join(repositoryRoot, 'scripts/check-admin2-product-distribution.mjs'), 'admin2',
  ], { cwd, encoding: 'utf8' })
  const worker = join(dist, 'sw.js')
  writeFileSync(worker, '/* empty */')
  expect(check().status).toBe(0)
  writeFileSync(worker, 'precache("vmls-wasm-invitation/vmls_wasm_bg.wasm")')
  expect(check().stderr).toContain('Admin2 must not precache')
  writeFileSync(worker, '/* empty */')
  const duplicate = join(dist, 'another-name.bin')
  for (const dir of ['app/public/vmls-wasm', 'app/public/vmls-wasm-invitation', 'app/admin2-native']) {
    copyFileSync(join(repositoryRoot, dir, 'vmls_wasm_bg.wasm'), duplicate)
    expect(check().stderr).toContain('Admin2 emitted')
  }
  copyFileSync(join(selected, 'vmls_wasm_bg.wasm'), duplicate)
  expect(check().status).toBe(1)
  rmSync(duplicate)
  expect(check().status).toBe(0)
})

test('default production build omits the Admin2 candidate and keeps Private groups off', async () => {
  const root = mkdtempSync(join(tmpdir(), 'kithmoot-profile-'))
  scratch.push(root)
  const publicDir = join(root, 'public')
  mkdirSync(join(publicDir, 'vmls-wasm'), { recursive: true })
  writeFileSync(join(publicDir, 'vmls-wasm/fixture.wasm'), 'ordinary')
  writeFileSync(join(root, 'index.html'), '<title>Profile test</title>')
  await build({ root, configFile: false, plugins: [admin2ProductCandidate()], logLevel: 'silent' })
  const engines = readdirSync(join(root, 'dist')).filter(name => name.startsWith('vmls-wasm'))
  expect(engines).toEqual(['vmls-wasm'])
})

test('selected admin2 build rejects VITE_BROWSER_MLS_PREVIEW', async () => {
  const root = mkdtempSync(join(tmpdir(), 'kithmoot-profile-'))
  scratch.push(root)
  writeFileSync(join(root, 'index.html'), '<title>Profile test</title>')
  vi.stubEnv('VITE_MLS_INVITATION_PROFILE', 'admin2')
  vi.stubEnv('VITE_BROWSER_MLS_PREVIEW', 'true')
  await expect(build({ root, configFile: false, plugins: [admin2ProductCandidate()], logLevel: 'silent' }))
    .rejects.toThrow('Admin2 product candidate cannot mix with VITE_BROWSER_MLS_PREVIEW')
})
