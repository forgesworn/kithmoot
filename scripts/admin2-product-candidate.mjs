import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
export const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const candidateDirectory = resolve(repositoryRoot, 'app/admin2-qualification')
export const candidatePin = JSON.parse(readFileSync(resolve(repositoryRoot, 'app/src/mls-admin2-candidate-pin.json'), 'utf8'))
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
/** Bind the independently staged rebuild to this candidate's qualification scope. */
export function verifyCandidateDirectory(directory = candidateDirectory) {
  const files = new Map()
  const source = readFileSync(resolve(directory, 'manifest.json'))
  if (sha256(source) !== candidatePin.sourceManifest) throw new Error('Admin2 product candidate hash differs: manifest.json')
  const manifest = JSON.parse(source.toString('utf8'))
  if (manifest.sourceCommit !== candidatePin.sourceCommit || manifest.target !== 'web' ||
      manifest.sourceRepository !== 'https://github.com/forgesworn/vennel') throw new Error('Admin2 product candidate provenance differs')
  for (const [name, hash] of Object.entries(candidatePin.files)) {
    const bytes = readFileSync(resolve(directory, name))
    if (sha256(bytes) !== hash || manifest.files?.[name] !== hash) throw new Error(`Admin2 product candidate hash differs: ${name}`)
    files.set(name, bytes)
  }
  const candidate = Buffer.from(JSON.stringify({
    ...manifest, sourceManifest: candidatePin.sourceManifest, qualificationOnly: true, experimental: true,
    snapshotVersion: 5, profile: 'Vennel/invitation-admins/2', policy: 'designated-leaf-admins/1',
  }, null, 2) + '\n')
  if (sha256(candidate) !== candidatePin.manifest) throw new Error('Admin2 qualification manifest differs')
  files.set('manifest.json', candidate)
  return files
}
