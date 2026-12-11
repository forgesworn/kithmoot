import { spawnSync } from 'node:child_process'

/** Flags that make `tar` record no owner, so a release archive carries no builder's account name. */
export function ownerFlags(versionText) {
  if (/\bbsdtar\b/.test(versionText)) return ['--numeric-owner', '--uid', '0', '--gid', '0']
  if (/\bGNU tar\b/.test(versionText)) return ['--numeric-owner', '--owner=0', '--group=0']
  throw new Error('This tar cannot record archives without the builder\'s account; use bsdtar or GNU tar')
}

/** Writes `parent/name` to the gzipped tarball `archive`, owned by uid and gid 0 with no names. */
export function createReleaseArchive(archive, parent, name, { tar = 'tar' } = {}) {
  const version = spawnSync(tar, ['--version'], { encoding: 'utf8' })
  if (version.status !== 0) throw new Error('tar is not available')
  const result = spawnSync(tar, ['-czf', archive, ...ownerFlags(version.stdout), '-C', parent, name], { env: { ...process.env, COPYFILE_DISABLE: '1' }, stdio: 'inherit' })
  if (result.status !== 0) throw new Error('Archive failed')
}
