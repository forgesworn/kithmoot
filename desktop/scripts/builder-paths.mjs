import { readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, relative } from 'node:path'

/**
 * Stops a release if any packaged file contains the builder's home folder.
 * Native builds can embed it through debug info, compiler caches or source
 * maps, and with it the builder's account and other projects' names.
 */
export async function assertNoBuilderPaths(directory, home = homedir()) {
  if (!home || home === '/') throw new Error('The builder home folder is unknown, so packaged files cannot be checked')
  const needle = Buffer.from(home)
  const found = []
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const file = join(entry.parentPath, entry.name)
    if ((await readFile(file)).includes(needle)) found.push(relative(directory, file))
  }
  if (found.length) throw new Error(`Packaged files contain the builder home folder: ${found.join(', ')}`)
}
