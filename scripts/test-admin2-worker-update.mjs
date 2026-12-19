/** Compare two local browser distributions with their actual service workers.
 * The controlled page is empty. No room, account or external service is needed.
 */
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { relative, resolve, sep } from 'node:path'
import { chromium } from '@playwright/test'

const [previous, candidate] = process.argv.slice(2)
if (!previous || !candidate) throw new Error('Usage: node scripts/test-admin2-worker-update.mjs <default-dist> <admin2-dist>')
function distribution(directory) {
  const files = new Map()
  for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const file = resolve(entry.parentPath, entry.name)
    files.set('/j/' + relative(directory, file).split(sep).join('/'), file)
  }
  assert.ok(files.has('/j/sw.js'))
  return files
}
const before = distribution(previous)
const after = distribution(candidate)
assert.ok(before.has('/j/vmls-wasm-invitation/vmls_wasm_bg.wasm'))
assert.ok(after.has('/j/vmls-wasm-admin2-candidate/vmls_wasm_bg.wasm'))
let serving = before
const requests = { previous: [], candidate: [] }
// A nested poll URL avoids the app's navigation fallback and precache.
// Keep a controlled tab open while the next worker waits for activation.
const probe = '/j/worker-update-test/poll.html'
const server = createServer((req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  if (req.url === probe) {
    res.setHeader('Content-Type', 'text/html')
    return res.end('<title>Worker update test</title>')
  }
  const path = req.url.split('?')[0]
  if (path.startsWith('/j/vmls-wasm')) requests[serving === before ? 'previous' : 'candidate'].push(path)
  const file = serving.get(path)
  if (!file) { res.writeHead(404); res.end(); return }
  if (path.endsWith('.js')) res.setHeader('Content-Type', 'text/javascript')
  if (path.endsWith('.wasm')) res.setHeader('Content-Type', 'application/wasm')
  res.end(readFileSync(file))
})
const browser = await chromium.launch()
try {
  await new Promise((accept, reject) => server.once('error', reject).listen(0, '127.0.0.1', accept))
  const url = 'http://127.0.0.1:' + server.address().port + probe
  async function install() {
    const context = await browser.newContext()
    const setup = await context.newPage()
    await setup.goto(url)
    await setup.evaluate(async () => { window.registration = await navigator.serviceWorker.register('/j/sw.js') })
    await setup.waitForFunction(() => window.registration.active?.state === 'activated')
    const page = await context.newPage()
    await page.goto(url)
    await setup.close()
    assert.equal(await page.title(), 'Worker update test')
    assert.ok(await page.evaluate(() => !!navigator.serviceWorker.controller))
    return page
  }
  const cached = page => page.evaluate(async () => {
    const paths = []
    for (const name of await caches.keys()) {
      const cache = await caches.open(name)
      for (const request of await cache.keys()) paths.push(new URL(request.url).pathname)
    }
    if (!paths.includes('/j/index.html')) throw new Error('Missing app shell in Cache Storage')
    return paths.filter(path => path.startsWith('/j/vmls-wasm')).sort()
  })
  const page = await install()
  const original = await cached(page)
  assert.deepEqual(original, ['/j/vmls-wasm-invitation/vmls_wasm.js', '/j/vmls-wasm-invitation/vmls_wasm_bg.wasm'])
  assert.deepEqual(requests.previous.sort(), original)
  serving = after
  await page.evaluate(async () => {
    window.registration = await navigator.serviceWorker.ready
    await window.registration.update()
  })
  await page.waitForFunction(() => window.registration.waiting?.state === 'installed')
  const waiting = await cached(page)
  assert.deepEqual(waiting, original)
  await page.evaluate(() => {
    window.nextWorker = window.registration.waiting
    window.nextWorker.postMessage({ type: 'SKIP_WAITING' })
  })
  await page.waitForFunction(() => window.nextWorker.state === 'activated' && navigator.serviceWorker.controller === window.nextWorker)
  const activated = await cached(page)
  assert.deepEqual(activated, [])
  await page.reload()
  assert.ok(await page.evaluate(() => !!navigator.serviceWorker.controller))
  const afterReload = await cached(page)
  assert.deepEqual(afterReload, [])
  const fresh = await cached(await install())
  assert.deepEqual(fresh, [])
  assert.deepEqual(requests.candidate, [])
  console.log(JSON.stringify({ chromium: browser.version(), before: original.length, waiting: waiting.length,
    activated: activated.length, afterReload: afterReload.length, fresh: fresh.length,
    defaultMlsRequests: requests.previous.length, candidateMlsRequests: requests.candidate.length }))
} finally {
  await browser.close()
  server.close()
  server.closeAllConnections()
}
