import { chromium } from '@playwright/test'
import { build } from 'esbuild'
import assert from 'node:assert/strict'
import test from 'node:test'

test('private codes stay local, require a contact pin and stop the camera', { timeout: 90_000 }, async () => {
  const { outputFiles } = await build({
    stdin: { contents: `
      import { installInvitationQr } from './app/src/mls-invitation-qr-panel.ts'
      import { invitationQrFrames } from './app/src/mls-invitation-qr.ts'
      import { renderQr } from './app/src/qr.ts'
      import { renderInvitationScreens, readResponseScreens } from './app/src/mls-invitation-qr-lab.ts'
      const input = document.createElement('canvas')
      const source = document.createElement('canvas')
      input.width = input.height = 512
      const auth = btoa('a'.repeat(310)), response = btoa('r'.repeat(620))
      const incoming = invitationQrFrames(auth)
      const outgoing = invitationQrFrames(response, auth)
      const tracks = []
      let delayed = false, resolve
      Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
        getUserMedia: async args => {
          if (args.audio !== false) throw Error('Unexpected audio')
          // Keep sending the current code like a camera. A single change
          // between capture ticks can be lost when the worker replies early.
          const stream = input.captureStream(10)
          const timer = setInterval(() => {
            if (stream.active) input.getContext('2d').drawImage(source, 0, 0, 512, 512)
            else clearInterval(timer)
          }, 100)
          tracks.push(...stream.getTracks())
          if (delayed) await new Promise(r => { resolve = r })
          return stream
        },
      } })
      const outer = document.querySelector('dialog')
      const close = installInvitationQr(outer)
      outer.showModal()
      window.scanTest = {
        draw(i, back) { return renderQr(source, (back ? outgoing : incoming)[i], 512) },
        pending() { delayed = true },
        release() { resolve() },
        close, tracks: () => tracks.map(t => t.readyState),
        exact: () => document.querySelector('[data-private-invitation]').value === auth &&
          document.querySelector('[data-private-response]').value === response,
        async verify() {
          const original = new TextEncoder().encode('a'.repeat(310))
          const images = []
          for (const t of outgoing) {
            await renderQr(input, t, 512)
            images.push(input.toDataURL('image/png').split(',')[1])
          }
          const all = await readResponseScreens(original, [images[1], images[1], images[2], images[0]])
          return new TextDecoder().decode(all) === 'r'.repeat(620) &&
            await readResponseScreens(original, images.slice(1)) === undefined &&
            (await renderInvitationScreens(original)).length === 2 && !original.some(Boolean)
        }
      }
    `, resolveDir: process.cwd(), loader: 'ts' },
    define: { 'import.meta.env': '{}' }, bundle: true, write: false, platform: 'browser',
  })
  const browser = await chromium.launch({ channel: 'chromium', headless: true })
  try {
    const page = await browser.newPage()
    const requests = [], errors = []
    page.on('request', req => requests.push([new URL(req.url()).protocol, req.resourceType()]))
    page.on('pageerror', e => errors.push(e.name))
    await page.setContent('<dialog><input data-expected-inviter><label><textarea data-private-invitation></textarea></label><label><textarea data-private-response>old</textarea></label><p data-status></p></dialog>')
    await page.addScriptTag({ content: outputFiles[0].text })
    const click = name => page.getByRole('button', { name, exact: true }).click({ timeout: 5000 })
    const tracks = () => page.evaluate(() => window.scanTest.tracks())
    const draw = (i, back) => page.evaluate(([n, b]) => window.scanTest.draw(n, b), [i, back])
    const progress = n => page.waitForFunction(i => document.querySelector('[data-progress]').textContent.startsWith('Read ' + i + ' of'), n, { timeout: 8000 })
    const done = () => page.waitForFunction(() => !document.querySelector('dialog dialog').open, null, { timeout: 8000 })
    assert.equal(await page.evaluate(() => window.scanTest.verify()), true)
    await click('Scan invitation codes')
    assert.deepEqual(await tracks(), [])
    assert.match(await page.locator('[data-status]').innerText(), /independently/)
    await page.locator('[data-expected-inviter]').fill('ab'.repeat(32))
    await draw(1)
    await click('Scan invitation codes')
    await draw(1)
    await progress(1)
    await draw(0)
    await done()
    assert.equal(await page.locator('[data-private-response]').inputValue(), '')
    await click('Show invitation codes')
    await click('Pause')
    await click('Next code')
    await click('Close')
    await draw(0, true)
    await click('Scan response codes')
    await draw(0, true)
    await progress(1)
    await draw(2, true)
    await progress(2)
    await draw(1, true)
    await done()
    assert.equal(await page.evaluate(() => window.scanTest.exact()), true)
    assert.deepEqual(await tracks(), ['ended', 'ended'])
    await page.evaluate(() => window.scanTest.pending())
    await click('Scan response codes')
    await page.evaluate(() => { window.scanTest.close(); window.scanTest.release() })
    await page.waitForFunction(() => window.scanTest.tracks().every(t => t === 'ended'))
    assert.deepEqual(await tracks(), ['ended', 'ended', 'ended'])
    assert.deepEqual(errors, [])
    // Two inline workers, one per active scan. No network requests.
    assert.deepEqual(requests, [['blob:', 'script'], ['blob:', 'script']])
  } finally { await browser.close() }
})
