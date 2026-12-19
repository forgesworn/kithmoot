#!/usr/bin/env node
/**
 * Checks that the Private groups copy contains none of the words the design
 * forbids (spec section 9). It scans the string values in
 * app/src/private-groups/copy.ts and the release notes, not code identifiers,
 * so contract literals such as 'keeper' are not flagged.
 *
 *   node scripts/check-private-groups-copy.mjs [extra file ...]
 *
 * Exits 0 when clean and 1 when any forbidden word is found. The exceptions
 * the spec allows are "keeper" in C-P2-9 and C-P6-2a, and the engine's own
 * claim copy, which is not in these files.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const FORBIDDEN = [
  /audited/i, /metadata-free/i, /\bopen source\b/i, /untraceable/i, /\banonymous\b/i, /military-grade/i,
  /\bMLS\b/, /Admin2/i, /VMLS/i, /\bleaf\b/i, /\bwitness\b/i, /rendezvous/i, /\bbytes\b/i, /\bepoch\b/i,
  /removed members cannot read/i, /cannot read later messages/i, /—/, /!/,
]
const KEEPER = /\bkeeper\b/i
const KEEPER_ALLOWED = new Set(['C-P2-9', 'C-P6-2a'])

/** Pulls `'id': 'value'` pairs out of the copy module without importing TypeScript. */
function entries(source) {
  const found = []
  const pattern = /^\s*'([^']+)':\s*(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)'?"?)\s*,?\s*$/gm
  for (const match of source.matchAll(pattern)) found.push([match[1], match[2] ?? match[3] ?? ''])
  return found
}

const files = [join(root, 'app/src/private-groups/copy.ts'), ...process.argv.slice(2)]
let failures = 0
for (const file of files) {
  const source = readFileSync(file, 'utf8')
  const items = file.endsWith('.ts') ? entries(source) : [[file, source]]
  for (const [id, value] of items) {
    for (const pattern of FORBIDDEN) {
      if (pattern.test(value)) { console.error(`${file}: ${id}: forbidden ${pattern} in "${value}"`); failures++ }
    }
    if (KEEPER.test(value) && !KEEPER_ALLOWED.has(id)) { console.error(`${file}: ${id}: "keeper" is not allowed here`); failures++ }
  }
}
if (failures) process.exit(1)
console.log('Private groups copy is clean.')
