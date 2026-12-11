import { stageWindowHelper } from './window-helper.mjs'
import { assertNoBuilderPaths } from './builder-paths.mjs'
import { packager } from '@electron/packager'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { basename, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { hashFile, stageHelper, writeManifest } from './spry-helper.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const { version } = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'))
// The built-in call relay's helper at resources\spry\spry-node.exe. Unsigned,
// like the app.
const helper = await stageHelper('win32-x64')
await writeManifest({ 'win32-x64': helper.sha256 }, { version: helper.version })
const windowHelper = await stageWindowHelper('win32', 'x64')
const [directory] = await packager({
  dir: root,
  out: resolve(root, 'out'),
  name: 'KithMoot',
  executableName: 'KithMoot',
  platform: 'win32',
  arch: 'x64',
  electronVersion: '44.9.3',
  appVersion: version,
  overwrite: true,
  asar: true,
  extraResource: [helper.dir, windowHelper.dir],
  icon: resolve(root, 'artifacts/KithMoot.ico'),
  ignore: [/^\/compositors($|\/)/, /^\/native($|\/)/, /^\/out($|\/)/, /^\/artifacts($|\/)/, /^\/icons($|\/)/, /^\/test-results($|\/)/, /^\/test($|\/)/, /^\/scripts($|\/)/, /^\/README.md$/],
})

await writeFile(resolve(directory, 'README.txt'), `KithMoot ${version} - Windows x64 portable preview

Extract the whole ZIP, then open KithMoot.exe. Keep the folder together.
Requires a current 64-bit Windows 10 or Windows 11 system.
Camera, microphone and screen capture use Windows and Chromium permission controls.
Share an area is available; screen audio uses Windows loopback capture where supported.
The Chromium sandbox remains enabled.
To hide the window and keep receiving calls, choose File → Keep listening for calls. Reopen from the tray.
Your encrypted local profile lives separately under the current Windows account and survives replacing this folder.
KithMoot updates itself: it checks for a new version, verifies the download against a signed manifest, and asks before restarting. Keep this folder somewhere you can write to, or updates are switched off.
To remove the application, close it and delete the extracted folder. Remove its profile separately only if you also want to erase this device's local KithMoot state.
This preview is not Authenticode signed. Windows may identify its publisher as unknown or block it under local security policy.
`)

const executable = await readFile(resolve(directory, 'KithMoot.exe'))
if (executable[0] !== 0x4d || executable[1] !== 0x5a) throw new Error('Windows executable has no MZ header')
const peOffset = executable.readUInt32LE(0x3c)
if (executable.toString('ascii', peOffset, peOffset + 4) !== 'PE\0\0') throw new Error('Windows executable has no PE header')
if (executable.readUInt16LE(peOffset + 4) !== 0x8664) throw new Error('Windows executable is not x64')
await readFile(resolve(directory, 'resources/app.asar'))
if (await hashFile(resolve(directory, 'resources/spry/spry-node.exe')) !== helper.sha256) throw new Error('The bundled relay helper does not match its manifest')

await assertNoBuilderPaths(directory)

const archiveName = `KithMoot-${version}-windows-x64.zip`
const archive = resolve(root, 'out', archiveName)
const zipped = spawnSync('zip', ['-X', '-q', '-r', archive, basename(directory)], {
  cwd: resolve(directory, '..'),
  stdio: 'inherit',
})
if (zipped.status !== 0) throw new Error('Windows archive failed')
const hash = createHash('sha256').update(await readFile(archive)).digest('hex')
await writeFile(`${archive}.sha256`, `${hash}  ${archiveName}\n`)
console.log(`${hash}  ${archive}`)
console.log('Unsigned Windows preview: Authenticode publisher verification is not available.')
