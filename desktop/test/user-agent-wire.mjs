// Drives real requests from the desktop shell to a local server and checks
// what they carry: the page's fetch, a WebSocket upgrade and the main
// process's net.fetch (the path the update checks use). None may name the app
// or Electron, or give a full Chrome version, in the User-Agent or the
// sec-ch-ua client hints. Needs an Electron binary:
//   ELECTRON_EXECUTABLE=/abs/path/to/Electron node desktop/test/user-agent-wire.mjs
import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron, expect } from '@playwright/test'
import { stopIsolatedApp } from './isolated-app.mjs'
import { leaksVersion } from '../user-agent.mjs'

const desktop = fileURLToPath(new URL('../', import.meta.url))
const executablePath = process.env.ELECTRON_EXECUTABLE
assert.ok(executablePath && isAbsolute(executablePath), 'Supply an Electron test executable')
const fixture = await mkdtemp(join(tmpdir(), 'kithmoot-user-agent-'))
const appDir = join(fixture, 'app')
const seen = []
const server = createServer((request, response) => {
  seen.push({ via: `http ${request.url}`, headers: request.headers })
  if (request.url === '/') {
    // Ask for the full-version hints too, to see whether the shell would send them.
    response.writeHead(200, { 'content-type': 'text/html', 'accept-ch': 'Sec-CH-UA-Full-Version-List, Sec-CH-UA-Full-Version, Sec-CH-UA-Platform-Version', 'critical-ch': 'Sec-CH-UA-Full-Version-List' })
    response.end('<!doctype html><title>wire</title><script src="/page.js"></script>')
  } else if (request.url === '/redirect') {
    response.writeHead(302, { location: '/redirected' })
    response.end()
  } else if (request.url === '/page.js') {
    response.writeHead(200, { 'content-type': 'text/javascript' })
    response.end(`fetch('/page-fetch').then(() => { new WebSocket('ws://127.0.0.1:${server.address().port}/socket'); window.pageDone = true })`)
  } else response.end('ok')
})
server.on('upgrade', (request, socket) => { seen.push({ via: 'websocket', headers: request.headers }); socket.destroy() })
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
let app, appChild, profile
try {
  await mkdir(appDir, { recursive: true })
  for (const name of await readdir(desktop)) {
    if (/\.(mjs|cjs)$/.test(name) || name === 'package.json') await copyFile(join(desktop, name), join(appDir, name))
  }
  const pkg = JSON.parse(await readFile(join(appDir, 'package.json'), 'utf8'))
  await writeFile(join(appDir, 'package.json'), JSON.stringify({ ...pkg, main: 'wire-fixture.mjs' }))
  // The real reducer, applied the way desktop/main.mjs applies it: before ready.
  await writeFile(join(appDir, 'wire-fixture.mjs'), `
import { app, BrowserWindow, net } from 'electron'
import { applyReducedUserAgent } from './user-agent.mjs'
app.setName('KithMoot')
globalThis.defaultUserAgent = app.userAgentFallback
globalThis.reducedUserAgent = applyReducedUserAgent(app)
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } })
  globalThis.fetched = await net.fetch('http://127.0.0.1:${port}/net-fetch', { cache: 'no-store' }).then(r => r.status)
  // The update fetches refuse a redirect: the server must never see the second request.
  globalThis.redirectRefused = await net.fetch('http://127.0.0.1:${port}/redirect', { cache: 'no-store', redirect: 'error', credentials: 'omit' }).then(() => false, () => true)
  await win.loadURL('http://127.0.0.1:${port}/')
})
`)
  profile = join(fixture, 'profile')
  const env = { ...process.env, KITHMOOT_DESKTOP_TEST_PROFILE: profile }
  app = await electron.launch({ executablePath, args: [appDir, `--user-data-dir=${profile}`], env, timeout: 30000 })
  appChild = app.process()
  await expect.poll(() => seen.some(entry => entry.via === 'websocket'), { timeout: 20000 }).toBe(true)
  const reduced = await app.evaluate(() => globalThis.reducedUserAgent)
  const original = await app.evaluate(() => globalThis.defaultUserAgent)
  const versions = await app.evaluate(({ app }) => ({ app: app.getVersion(), electron: process.versions.electron, chrome: process.versions.chrome }))
  assert.ok(leaksVersion(original, versions.app, versions.electron) || /Electron\//.test(original), 'the default string was expected to name Electron')
  assert.equal(leaksVersion(reduced, versions.app, versions.electron), false, reduced)
  assert.match(reduced, new RegExp(`Chrome/${versions.chrome.split('.')[0]}\\.0\\.0\\.0 Safari/537\\.36$`))
  assert.equal(await app.evaluate(() => globalThis.redirectRefused), true, 'net.fetch with redirect: error must refuse a redirect')
  assert.equal(seen.some(entry => entry.via === 'http /redirected'), false, 'the redirect target was fetched')
  const vias = new Set(seen.map(entry => entry.via.split(' ')[0] === 'http' ? entry.via : entry.via))
  for (const wanted of ['http /net-fetch', 'http /redirect', 'http /page-fetch', 'websocket']) assert.ok(vias.has(wanted), `no ${wanted} request seen`)
  const report = []
  for (const { via, headers } of seen) {
    assert.equal(headers['user-agent'], reduced, `${via}: User-Agent`)
    for (const [name, value] of Object.entries(headers)) {
      // Platform hints name the operating system, not this app; only the browser hints are held to the rule.
      if (!/^sec-ch-ua(?:-full-version(?:-list)?)?$/.test(name)) continue
      assert.ok(!/electron/i.test(value), `${via}: ${name} names Electron: ${value}`)
      assert.ok(!/\d+\.\d+\.\d+/.test(value), `${via}: ${name} carries a full version: ${value}`)
      assert.ok(!value.includes(versions.electron), `${via}: ${name}`)
    }
    report.push({ via, ua: headers['user-agent'], 'sec-ch-ua': headers['sec-ch-ua'] ?? null, 'sec-ch-ua-full-version-list': headers['sec-ch-ua-full-version-list'] ?? null, 'sec-ch-ua-platform-version': headers['sec-ch-ua-platform-version'] ?? null })
  }
  console.log(JSON.stringify({ status: 'pass', reduced, original, requests: report }, null, 2))
} finally {
  if (app) await stopIsolatedApp({ process: () => appChild, close: () => app.close() }, profile).catch(() => {})
  server.closeAllConnections()
  server.close()
  await rm(fixture, { recursive: true, force: true })
  // Nothing of ours may keep the run alive and the shared lock held.
  setTimeout(() => process.exit(process.exitCode ?? 0), 2000).unref()
}
