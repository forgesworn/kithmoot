import { describe, it, expect } from 'vitest'
import { DEFAULT_STUN_URLS, LEGACY_DEFAULT_ICE_URLS } from '../src/ice-defaults.js'
import { readFileSync, readdirSync } from 'node:fs'
import { join, extname } from 'node:path'
import { fileURLToPath } from 'node:url'

// Catch default public STUN addresses introduced outside the ICE resolver.

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url))
const SCAN_ROOTS = ['app/src', 'src', 'server']
const PUBLIC_STUN_HOSTS = ['stun.l.google.com', 'stun.cloudflare.com']
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mjs', '.js', '.html'])
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git'])

function isTestFile(name: string): boolean {
  return /\.(test|spec)\.[cm]?[jt]sx?$/.test(name)
}

function walk(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      out.push(...walk(join(dir, entry.name)))
    } else if (entry.isFile() && SOURCE_EXTENSIONS.has(extname(entry.name)) && !isTestFile(entry.name)) {
      out.push(join(dir, entry.name))
    }
  }
  return out
}

describe('no public STUN server in default calls', () => {
  it('recognises the retired Google URL while naming no default STUN server', () => {
    expect(LEGACY_DEFAULT_ICE_URLS).toEqual(['stun:stun.l.google.com:19302'])
    expect(DEFAULT_STUN_URLS).toEqual([])
  })

  it('keeps public STUN hosts out of shipped source except the retired link marker', () => {
    const offenders: string[] = []
    for (const root of SCAN_ROOTS) {
      for (const file of walk(join(REPO_ROOT, root))) {
        const relative = file.slice(REPO_ROOT.length)
        const source = readFileSync(file, 'utf8').toLowerCase()
        const active = relative === 'src/ice-defaults.ts' ? source.replace(LEGACY_DEFAULT_ICE_URLS[0]!, '') : source
        if (PUBLIC_STUN_HOSTS.some(host => active.includes(host))) offenders.push(relative)
      }
    }
    expect(offenders).toEqual([])
  })
})
