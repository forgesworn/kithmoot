// Control-plane check only. A separate Chromium context owns each test
// identity. Envelopes cross a loopback NIP-01 relay. The controller copies
// one signed synthetic marker per publication in memory, without codecs.
import { chromium } from '@playwright/test'
import { build } from 'esbuild'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import { strict as assert } from 'node:assert'

execFileSync(process.execPath, ['scripts/check-fleetwing.mjs'])
const wasm = await readFile('app/src/vendor/fleetwing/forgesworn_sframe_bg.wasm')
const bundle = await build({ stdin: { contents: `
  export { StageGrants } from './test/realtime-grants.ts'
  export { newPublication } from './src/realtime/wire.ts'
  export { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
`, resolveDir: process.cwd() }, bundle: true, format: 'esm', write: false })
const hex = n => randomBytes(n).toString('hex')
const room = hex(32), call = hex(16)
const relay = spawn(process.execPath, ['test/ws-relay.mjs'], {
  env: { ...process.env, RELAY_HOST: '127.0.0.1', RELAY_PORT: '0', RELAY_OK_DELAY_MS: '0' },
  stdio: ['ignore', 'pipe', 'inherit'],
})
const exited = once(relay, 'exit')
const http = createServer((req, res) => {
  if (req.url === '/') res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html>')
  else if (req.url === '/grants.js') res.writeHead(200, { 'content-type': 'text/javascript' }).end(bundle.outputFiles[0].contents)
  else if (req.url === '/fleetwing.wasm') res.writeHead(200, { 'content-type': 'application/wasm' }).end(wasm)
  else res.writeHead(404).end()
})
let browser
try {
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  const url = await Promise.race([
    once(relay.stdout, 'data', { signal: AbortSignal.timeout(5000) }).then(([line]) => String(line).trim().split(' ').pop()),
    exited.then(() => { throw Error('Test relay failed to start') }),
  ])
  assert.match(url, /^ws:\/\/127\.0\.0\.1:\d+$/)
  browser = await chromium.launch({ args: ['--disable-audio-output'] })
  const pages = []
  async function addDevice(presenter) {
    const page = await browser.newPage()
    await page.goto('http://127.0.0.1:' + http.address().port)
    const device = await page.evaluate(async ({ url, presenter }) => {
      const { StageGrants, newPublication, generateSecretKey, getPublicKey } = await import('/grants.js')
      const secret = generateSecretKey(), sender = getPublicKey(secret)
      let grants, group, tracks
      window.endpoint = {
        describe() {
          const pair = role => ({ sender, role, audio: newPublication(sender), video: newPublication(sender) })
          return [pair('camera'), ...(presenter ? [pair('screen')] : [])]
        },
        listen(plan) {
          tracks = plan.sources.flat().flatMap(s => [
            [s.video, s.role], [s.audio, s.role === 'camera' ? 'mic' : 'screen-audio'],
          ])
          grants = new StageGrants(url, secret.slice())
          return grants.listen(plan)
        },
        publish: () => grants.publish(),
        status: () => grants.status(),
        seal() {
          group = grants.start()
          return tracks.flatMap(([pub, role], index) => pub.sender === sender
            ? [[index, Array.from(group.sender(pub, role).seal(Uint8Array.of(index), Uint8Array.of(1)))]] : [])
        },
        verify(markers) {
          let verified = 0
          for (const [index, bytes] of markers) {
            const [pub, role] = tracks[index]
            if (pub.sender === sender) continue
            const data = group.receiver(pub, role).open(Uint8Array.from(bytes), Uint8Array.of(1))
            if (data.length !== 1 || data[0] !== index) throw Error('Wrong publication marker')
            verified++
          }
          if (!grants.withdraw()) throw Error('Grant withdrawal failed')
          grants.close()
          return verified
        },
      }
      return sender
    }, { url, presenter })
    return { page, member: { device, join: hex(16) } }
  }
  // Limit simultaneous renderer startup on smaller machines.
  for (let i = 0; i < 32; i += 4)
    pages.push(...await Promise.all([0, 1, 2, 3].map(offset => addDevice(i + offset < 2))))
  const all = (method, arg) => Promise.all(pages.map(({ page }) =>
    page.evaluate(({ method, arg }) => window.endpoint[method](arg), { method, arg })))
  async function exchange() {
    const audience = { room, call, epoch: 1, generation: hex(16), members: pages.map(p => p.member) }
    const sources = await all('describe')
    const start = performance.now()
    assert((await all('listen', { audience, sources })).every(Boolean))
    const subscribed = performance.now()
    assert((await all('publish')).every(sent => sent === 31))
    for (;;) {
      const status = await all('status')
      assert(status.every(s => !s.rejected && s.sent === 31))
      if (status.every(s => s.accepted === 31)) break
      assert(performance.now() - subscribed < 30_000, 'Incomplete grant delivery')
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    const exchanged = performance.now()
    const markers = (await all('seal')).flat()
    assert.equal(markers.length, 68)
    assert.equal(new Set(markers.map(([index]) => index)).size, 68)
    const counts = await all('verify', markers)
    assert(counts.every((n, i) => n === (i < 2 ? 64 : 66)))
    return { envelopes: 32 * 31, markers: markers.length, verified: counts.reduce((a, b) => a + b),
      subscriptionMs: Math.round(subscribed - start), exchangeMs: Math.round(exchanged - subscribed) }
  }
  const initial = await exchange()
  await pages.pop().page.close()
  pages.push(await addDevice(false))
  const afterReplacement = await exchange()
  console.log(JSON.stringify({ chromium: browser.version(), contexts: pages.length, initial, afterReplacement }))
} finally {
  http.close()
  relay.kill('SIGTERM')
  await Promise.all([exited, browser?.close()])
}
