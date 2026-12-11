import { stageCompositorCompanions } from './compositor-companions.mjs'
import { stageWindowHelper } from './window-helper.mjs'
import { stageWaylandWindowHelper } from './wayland-window-helper.mjs'
import { packager } from '@electron/packager'
import { readFile, copyFile, chmod, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { hashFile, stageHelper, writeManifest } from './spry-helper.mjs'
const companions = await stageCompositorCompanions()
const root = fileURLToPath(new URL('../', import.meta.url))
const { version } = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'))
// The built-in call relay's helper for each architecture, at
// resources/spry/spry-node; one manifest in the app names both hashes.
const helpers = { x64: await stageHelper('linux-x64'), arm64: await stageHelper('linux-arm64') }
await writeManifest({ 'linux-x64': helpers.x64.sha256, 'linux-arm64': helpers.arm64.sha256 }, { version: helpers.x64.version })
for (const arch of ['x64', 'arm64']) {
  const windowHelper = await stageWindowHelper('linux', arch)
  const waylandHelper = await stageWaylandWindowHelper(arch)
  const [directory] = await packager({
    dir: root, out: resolve(root, 'out'), name: 'KithMoot', executableName: 'kithmoot',
    platform: 'linux', arch, electronVersion: '44.9.3', appVersion: version,
    overwrite: true, asar: true, extraResource: [helpers[arch].dir, windowHelper.dir, waylandHelper.dir, companions],
    ignore: [/^\/compositors($|\/)/, /^\/native($|\/)/, /^\/out($|\/)/, /^\/artifacts($|\/)/, /^\/icons($|\/)/, /^\/test-results($|\/)/, /^\/test($|\/)/, /^\/scripts($|\/)/, /^\/README.md$/],
  })
  const bundledHelper = resolve(directory, 'resources/spry/spry-node')
  await chmod(bundledHelper, 0o755)
  await chmod(resolve(directory, 'resources/wayland-window-helper/wayland-window'), 0o755)
  if (await hashFile(bundledHelper) !== helpers[arch].sha256) throw new Error(`The bundled relay helper for ${arch} does not match its manifest`)
  await copyFile(resolve(root, 'icons/kithmoot-512.png'), resolve(directory, 'kithmoot.png'))
  await copyFile(resolve(root, 'scripts/install-linux.py'), resolve(directory, 'install.py'))
  await chmod(resolve(directory, 'install.py'), 0o755)
  await writeFile(resolve(directory, 'README.txt'), `KithMoot ${version} - Linux ${arch}\n\nExtract this folder, then run: python3 install.py\nInstalls for your user only, without sudo, and adds KithMoot to Applications.\nRequires a current desktop Linux with glibc, GTK3, NSS, ALSA and a notification service.\nRun kithmoot directly from this folder for a portable preview.\nDo not disable Chromium's sandbox. Your distro must allow unprivileged user namespaces.\nDock counts require a launcher supporting LauncherEntry (such as KDE or Ubuntu Dock).\nThe window title also shows the count. GNOME setups may need a dock extension.\nEnable notifications in KithMoot's notification controls; previews are private by default.\nZen bell has its own switch and Preview sound button. Bells are muted during calls.\nTo hide the window and keep receiving calls, choose File → Keep listening for calls. Reopen from the tray or Applications. Quitting stops delivery.\nShare area floats a crop frame on X11. On Wayland it opens a preview: choose a screen, drag a box, share only that box.\nDirect drawings on native Wayland require the opt-in GNOME or Plasma companion. See resources/drawing/README.md; run python3 resources/drawing/install.py gnome (or plasma).\nTo share one app’s sound, start an ordinary screen or window share, then choose Share app sound. The pactl and parec tools (pulseaudio-utils on Debian and Ubuntu) are required.\nQuiet rooms are read only while open.\nKithMoot updates itself: it verifies each download against a signed manifest and asks before restarting. The Debian package updates through apt instead.\nLocal preview; packages are not repository-signed.\n`)
  const archive = resolve(root, `out/KithMoot-${version}-linux-${arch}.tar.gz`)
  const result = spawnSync('tar', ['-czf', archive, '-C', resolve(directory, '..'), directory.split('/').pop()], { env: { ...process.env, COPYFILE_DISABLE: '1' }, stdio: 'inherit' })
  if (result.status !== 0) throw new Error('Archive failed')
  const hash = createHash('sha256').update(await readFile(archive)).digest('hex')
  await writeFile(`${archive}.sha256`, `${hash}  ${archive.split('/').pop()}\n`)
  console.log(`${hash}  ${archive}`)
}
// The same builds as Debian packages, for the signed APT repository.
const { buildDeb } = await import('./package-deb.mjs')
for (const arch of ['x64', 'arm64']) await buildDeb({ source: resolve(root, `out/KithMoot-linux-${arch}`), arch, version })
