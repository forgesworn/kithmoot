import { collectAppDiagnostics } from './app-diagnostics.js'
import { test, expect, type Page } from '@playwright/test'
import { createRoom, joinWithMedia, newDeviceContext, remotePictures, openCall, open, turnOnMedia, chooseCallMore, callMoreState, chooseCallLayout, join } from './browser.js'
import { execFileSync } from 'node:child_process'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { arch, hostname, platform, totalmem } from 'node:os'

// Opt-in real-time stress run. Ordinary CI retains the short journeys.
const soakSeconds = Number(process.env.RECORDING_SOAK_SECONDS ?? 0)
if (!Number.isSafeInteger(soakSeconds) || soakSeconds < 0 || soakSeconds > 3600) {
  throw new Error('RECORDING_SOAK_SECONDS must be an integer from 0 to 3600')
}

test.use({ trace: { mode: 'retain-on-failure', screenshots: false, snapshots: true, sources: true } })

/** Synthetic coloured cameras and shares; real call, compositor, muxer and
 * file decoder. Colour changes make frozen or substituted exports observable. */
async function syntheticMedia(page: Page, colour: string): Promise<void> {
  await page.addInitScript(({ colour }) => {
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
    const track = (colour: string) => {
      const canvas = document.createElement('canvas')
      canvas.width = 640; canvas.height = 360
      const context = canvas.getContext('2d')!
      let phase = 0
      const paint = () => {
        context.fillStyle = colour; context.fillRect(0, 0, 640, 360)
        context.fillStyle = '#ffffff'; context.fillRect((phase++ * 10) % 640, 8, 12, 24)
      }
      paint()
      const timer = setInterval(paint, 67)
      const video = canvas.captureStream(15).getVideoTracks()[0]!
      const stop = video.stop.bind(video)
      video.stop = () => { clearInterval(timer); stop() }
      return video
    }
    navigator.mediaDevices.getUserMedia = async constraints => {
      const stream = constraints?.audio ? await original({ audio: constraints.audio }) : new MediaStream()
      if (constraints?.video) stream.addTrack(track(colour))
      return stream
    }
    navigator.mediaDevices.getDisplayMedia = async () => new MediaStream([track((window as unknown as { shareColour?: string }).shareColour ?? '#ffd000')])
  }, { colour })
}

/** Decode the actual saved file, rather than trusting a stream/notice flag. */
async function exportedMedia(page: Page): Promise<{ duration: number; videoDuration: number; preview: string; energy: number; red: number; blue: number; yellow: number; green: number; width: number; height: number; cameraBlue: { samples: number; width: number; height: number; frames: Array<{ at: number; samples: number; width: number; height: number }> } }> {
  return page.locator('#recordingSave').evaluate(async (link: HTMLAnchorElement) => {
    const bytes = await (await fetch(link.href)).arrayBuffer()
    const audio = new AudioContext()
    let duration = 0, energy = 0
    try {
      const decoded = await audio.decodeAudioData(bytes)
      duration = decoded.duration
      const samples = decoded.getChannelData(0)
      for (const sample of samples) energy += sample * sample
      energy = Math.sqrt(energy / samples.length)
    } finally { await audio.close() }
    const video = document.createElement('video')
    video.muted = true; video.playsInline = true; video.src = link.href
    const loaded = new Promise<void>((resolve, reject) => {
      video.addEventListener('loadeddata', () => resolve(), { once: true })
      video.addEventListener('error', () => reject(new Error('saved video did not decode')), { once: true })
    })
    await loaded
    await video.play()
    const canvas = document.createElement('canvas')
    canvas.width = video.videoWidth; canvas.height = video.videoHeight
    const context = canvas.getContext('2d')!
    const colours = { red: 0, blue: 0, yellow: 0, green: 0 }
    const insetFrames: Array<{ at: number; samples: number; width: number; height: number }> = []
    // Play all frames, retaining colour evidence from before/after share
    // replacement and pause. Sample every 100ms to keep this bounded.
    await new Promise<void>((resolve, reject) => {
      const timer = setInterval(() => {
        context.drawImage(video, 0, 0)
        const data = context.getImageData(0, 0, canvas.width, canvas.height).data
        const found = { red: 0, blue: 0, yellow: 0, green: 0 }
        let cameraSamples = 0, left = canvas.width, right = 0, top = canvas.height, bottom = 0
        for (let i = 0; i < data.length; i += 16) {
          const r = data[i]!, g = data[i + 1]!, b = data[i + 2]!
          if (r > 150 && g < 80 && b < 80) found.red++
          if (b > 150 && r < 80 && g < 80) found.blue++
          if (r > 150 && g > 100 && b < 80) found.yellow++
          if (g > 150 && r < 80 && b < 80) found.green++
        }
        // The screen-camera export's camera inset, above its label, read at
        // every pixel. A fourth-pixel stride lands up to three pixels inside
        // each edge, so it read a 78-pixel inset as 73 unless the codec bled
        // blue past the left edge. Evidence must come from this camera, not
        // a blue shared screen.
        for (let y = 502; y < 642; y++) {
          for (let x = 976; x < 1256; x++) {
            const i = (y * canvas.width + x) * 4
            if (data[i + 2]! > 150 && data[i]! < 80 && data[i + 1]! < 80) {
              cameraSamples++; left = Math.min(left, x); right = Math.max(right, x)
              top = Math.min(top, y); bottom = Math.max(bottom, y)
            }
          }
        }
        for (const key of Object.keys(found) as Array<keyof typeof found>) colours[key] = Math.max(colours[key], found[key])
        if (cameraSamples) insetFrames.push({ at: video.currentTime, samples: cameraSamples, width: right - left + 1, height: bottom - top + 1 })
      }, 100)
      const timeout = setTimeout(() => { clearInterval(timer); video.pause(); reject(new Error('saved video did not finish playback')) }, (duration + 10) * 1000)
      video.addEventListener('ended', () => { clearInterval(timer); clearTimeout(timeout); resolve() }, { once: true })
    })
    const videoDuration = video.currentTime
    video.pause(); video.removeAttribute('src'); video.load()
    // The inset's size is the middle of every sampled frame, not the frame
    // with the most blue. VP8 smears blue a few pixels past the inset's edges
    // in the export's first frames, and those smeared frames hold the most
    // blue, so picking by count measured the smear (84 for a 78-pixel inset).
    const middle = (values: number[]) => values.length ? values.sort((x, y) => x - y)[Math.floor((values.length - 1) / 2)]! : 0
    const cameraBlue = {
      samples: Math.max(0, ...insetFrames.map(frame => frame.samples)),
      width: middle(insetFrames.map(frame => frame.width)),
      height: middle(insetFrames.map(frame => frame.height)),
      frames: insetFrames,
    }
    return { duration, videoDuration, preview: canvas.toDataURL('image/png'), energy, ...colours, width: canvas.width, height: canvas.height, cameraBlue }
  })
}

async function previewTwoScreens(a: Page, b: Page, baseURL: string): Promise<void> {
  await syntheticMedia(a, '#ed2020'); await syntheticMedia(b, '#2020ed')
  const url = await createRoom(a, baseURL)
  await joinWithMedia(a, url, 'Ada')
  await open(b, url, 'Bob'); await join(b)
  await expect(b.locator('#callToggle')).toHaveText('Join call')
  await turnOnMedia(b)
  await expect.poll(async () => (await a.evaluate(remotePictures)).length).toBeGreaterThan(0)
  await b.evaluate(() => { (window as unknown as { shareColour: string }).shareColour = '#20ed20' })
  for (const page of [a, b]) {
    await openCall(page)
    await page.locator('#toggleScreen').click()
  }
  await expect(a.getByRole('button', { name: 'Expand screen share from Bob', exact: true })).toBeVisible()
  await chooseCallMore(a, 'Room mixer…')
  await a.getByRole('combobox', { name: 'Programme scene' }).selectOption({ label: 'Screen share' })
  await expect(a.getByText('Mix updated', { exact: true })).toBeVisible()
  await a.locator('#studioPreview').click()
  const preview = a.locator('#studioPreviewShare')
  await expect(preview.locator('option')).toHaveCount(3)
}

test('a blank or withdrawn preview needs a fresh choice before recording', async ({ browser, baseURL }) => {
  const host = await newDeviceContext(browser, baseURL!)
  const guest = await newDeviceContext(browser, baseURL!)
  try {
    const a = await host.newPage(), b = await guest.newPage()
    await previewTwoScreens(a, b, baseURL!)
    const preview = a.locator('#studioPreviewShare')
    const source = a.locator('#recordingShareSource')
    const confirm = a.locator('#actionConfirm')
    await a.locator('#studioRecord').click()
    await expect(source).toHaveValue('')
    await b.locator('#toggleScreen').click()
    await expect(source.locator('option')).toHaveCount(2)
    await expect(source).toHaveValue('')
    await confirm.click()
    await expect(source).toBeFocused()
    await expect(b.locator('#recordingBanner')).toBeHidden()
    await a.locator('#actionCancel').click()

    await b.locator('#toggleScreen').click()
    await expect(a.getByRole('button', { name: 'Expand screen share from Bob', exact: true })).toBeVisible()
    await chooseCallMore(a, 'Room mixer…')
    await a.locator('#studioPreview').click()
    const bob = await preview.locator('option').filter({ hasText: 'Bob' }).getAttribute('value')
    await preview.selectOption(bob!)
    await a.locator('#studioRecord').click()
    await expect(source).toHaveValue(bob!)
    await b.locator('#toggleScreen').click()
    await expect(source.locator('option:checked')).toContainText('unavailable')
    await expect(source).toHaveValue(bob!)
    await confirm.click()
    await expect(source).toBeFocused()
    await expect(b.locator('#recordingBanner')).toBeHidden()
    await source.selectOption({ index: 1 })
    await confirm.click()
    await expect(b.locator('#recordingBannerText')).toContainText('screen share with camera')
    await a.locator('#recordingStop').click()
  } finally { await Promise.all([host.close(), guest.close()]) }
})

test('programme recording keeps the previewed presenter when two screens are live', async ({ browser, baseURL }) => {
  const host = await newDeviceContext(browser, baseURL!)
  const guest = await newDeviceContext(browser, baseURL!)
  try {
    const a = await host.newPage(), b = await guest.newPage()
    await previewTwoScreens(a, b, baseURL!)
    const preview = a.locator('#studioPreviewShare')
    // The order of participants is not a contract. Choose the second presenter.
    const second = preview.locator('option').nth(2)
    const bob = (await second.innerText()).includes('Bob')
    const [wanted] = await preview.selectOption({ index: 2 })
    await expect.poll(() => a.locator('#studioPreviewVideo').evaluate((video: HTMLVideoElement) => {
      if (!video.videoWidth) return ''
      const context = document.createElement('canvas').getContext('2d')!
      context.drawImage(video, video.videoWidth / 2, video.videoHeight / 2, 1, 1, 0, 0, 1, 1)
      const [red, green] = context.getImageData(0, 0, 1, 1).data
      return green! > 150 ? red! > 150 ? 'yellow' : 'green' : ''
    })).toBe(bob ? 'green' : 'yellow')
    await a.locator('#studioRecord').click()
    const source = a.locator('#recordingShareSource')
    await expect(source).toHaveValue(wanted!, { timeout: 2500 })
    await a.locator('#actionConfirm').click()
    await expect(b.locator('#recordingBannerText')).toContainText('screen share with camera')
    await expect(a.locator('#recordingElapsed')).toHaveText(/0:0[2-9] recorded/)
    await a.locator('#recordingStop').click()
    await expect(a.locator('#recordingReady')).toBeVisible()
    const exported = await exportedMedia(a)
    expect(bob ? exported.green : exported.yellow).toBeGreaterThan(30_000)
    expect(bob ? exported.yellow : exported.green).toBeLessThan(5_000)
  } finally { await Promise.all([host.close(), guest.close()]) }
})

test('programme preview and recording use the shared scene and live master mute', async ({ browser, baseURL }) => {
  const host = await newDeviceContext(browser, baseURL!)
  const guest = await newDeviceContext(browser, baseURL!)
  try {
    const a = await host.newPage(), b = await guest.newPage()
    await syntheticMedia(a, '#ed2020'); await syntheticMedia(b, '#2020ed')
    const url = await createRoom(a, baseURL!)
    await joinWithMedia(a, url, 'Ada')
    await joinWithMedia(b, url, 'Bob')
    await expect.poll(async () => (await a.evaluate(remotePictures)).length).toBeGreaterThan(0)

    const openMixer = () => chooseCallMore(a, 'Room mixer…')
    await openMixer()
    await a.getByRole('combobox', { name: 'Programme scene' }).selectOption({ label: 'Speaker' })
    await expect(a.getByText('Mix updated', { exact: true })).toBeVisible()
    await a.getByRole('button', { name: 'Preview programme' }).click()
    const preview = a.locator('#studioPreviewVideo')
    await expect.poll(() => preview.evaluate((video: HTMLVideoElement) => video.videoWidth)).toBe(1280)
    await expect(b.locator('#recordingBanner')).toBeHidden()

    await a.getByRole('checkbox', { name: 'Mute in mix' }).check()
    await expect(a.getByText('Mix updated', { exact: true })).toBeVisible()
    await a.getByRole('button', { name: 'Record programme…' }).click()
    await expect(a.locator('input[name="recording-layout"][value="speaker"]')).toBeChecked()
    await expect.poll(() => preview.evaluate((video: HTMLVideoElement) => video.srcObject === null)).toBe(true)
    await a.locator('#actionConfirm').click()
    await expect(b.locator('#recordingBannerText')).toContainText('speaker video')
    const elapsed = async () => {
      const match = (await a.locator('#recordingElapsed').textContent())?.match(/^(\d+):(\d+) recorded$/)
      return match ? Number(match[1]) * 60 + Number(match[2]) : 0
    }
    await expect.poll(elapsed).toBeGreaterThanOrEqual(2)
    await openMixer()
    await a.getByRole('checkbox', { name: 'Mute in mix' }).uncheck()
    await expect(a.getByText('Mix updated', { exact: true })).toBeVisible()
    await a.getByRole('dialog', { name: 'Room mixer' }).getByRole('button', { name: 'Done' }).click()
    const unmutedAt = await elapsed()
    await expect.poll(elapsed).toBeGreaterThanOrEqual(unmutedAt + 2)
    await a.locator('#recordingStop').click()
    await expect(a.locator('#recordingReady')).toBeVisible()
    await expect(b.locator('#recordingBanner')).toBeHidden()
    const energy = await a.locator('#recordingSave').evaluate(async (link: HTMLAnchorElement) => {
      const bytes = await (await fetch(link.href)).arrayBuffer()
      const picture = document.createElement('video')
      picture.muted = true
      const loaded = new Promise<void>((resolve, reject) => {
        picture.onloadeddata = () => resolve()
        picture.onerror = () => reject(new Error('Saved programme video did not decode'))
      })
      picture.src = link.href
      await loaded
      const context = new AudioContext()
      try {
        const audio = await context.decodeAudioData(bytes)
        const channel = audio.getChannelData(0)
        const rms = (at: number) => {
          const start = Math.floor(at * audio.sampleRate)
          const length = Math.floor(audio.sampleRate / 2)
          let sum = 0
          for (const sample of channel.subarray(start, start + length)) sum += sample * sample
          return Math.sqrt(sum / length)
        }
        return { muted: rms(.5), live: rms(audio.duration - 1), width: picture.videoWidth, height: picture.videoHeight }
      } finally {
        picture.removeAttribute('src')
        picture.load()
        await context.close()
      }
    })
    expect(energy.muted).toBeLessThan(.001)
    expect(energy.live).toBeGreaterThan(.002)
    expect([energy.width, energy.height]).toEqual([1280, 720])
  } finally { await Promise.all([host.close(), guest.close()]) }
})

for (const { layout, phone } of [
  { layout: 'gallery', phone: false }, { layout: 'gallery', phone: true },
  { layout: 'speaker', phone: false }, { layout: 'screen-camera', phone: false },
] as const) {
  test(`${layout} recording exports chosen video and call audio on one timeline (${phone ? 'touch phone' : 'desktop'})`, async ({ browser, baseURL }, info) => {
    const soak = layout === 'gallery' && !phone && soakSeconds > 0
    if (soak) test.setTimeout(soakSeconds * 2200 + 180_000)
    const aContext = await newDeviceContext(browser, baseURL!, phone ? { isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } } : {})
    const bContext = await newDeviceContext(browser, baseURL!)
    try {
      const a = await aContext.newPage(), b = await bContext.newPage()
      await syntheticMedia(a, '#ed2020'); await syntheticMedia(b, '#2020ed')
      const url = await createRoom(a, baseURL!)
      await joinWithMedia(a, url, 'Ada')
      await open(b, url, 'Bob'); await join(b)
      // Wait for the advertised call before pressing Join. Starting two
      // independent call ids is not evidence of recording one shared call.
      await expect(b.locator('#callToggle')).toHaveText('Join call')
      await turnOnMedia(b)
      await expect.poll(async () => (await a.evaluate(remotePictures)).length).toBeGreaterThan(0)
      const cameraAspect = await a.locator('#room .participant[data-name="Bob"] video:not(.screenPreview)').evaluate((video: HTMLVideoElement) => video.videoWidth / video.videoHeight)
      if (layout === 'screen-camera') {
        await openCall(b)
        await b.locator('#toggleScreen').click()
        await expect(a.getByRole('button', { name: 'Expand screen share from Bob', exact: true })).toBeVisible()
      }
      await openCall(a)
      // Recording starts from More, where its consent is: offered, and not in the bar.
      await expect(a.locator('#callExtras')).toHaveAttribute('aria-expanded', 'false')
      await expect(a.locator('#recordToggle')).toBeEnabled()
      await expect(a.locator('#recordToggle')).toHaveAttribute('aria-label', 'Record call')
      expect(await callMoreState(a, 'Record call…'), 'More offers Record call…').not.toBeNull()
      await info.attach('record-control.png', { body: await a.screenshot(), contentType: 'image/png' })
      await expect(b.locator('#recordToggle')).toBeEnabled()
      await expect(b.locator('#recordingAuthorityHint')).toBeHidden()
      if (layout === 'gallery' && !phone) {
        await chooseCallMore(b, 'Record call…')
        await expect(b.locator('#actionDialog')).toBeVisible()
        await b.locator('#actionCancel').click()
        await expect(a.locator('#recordingBanner')).toBeHidden()
      }
      await chooseCallMore(a, 'Record call…')
      if (layout === 'gallery' && !phone) {
        await expect(a.locator('#actionCancel')).toBeFocused()
        await a.keyboard.press('Tab'); await expect(a.locator('#actionConfirm')).toBeFocused()
        await a.keyboard.press('Tab'); await expect(a.locator('input[value="audio"][name="recording-layout"]')).toBeFocused()
        await a.keyboard.press('ArrowDown'); await expect(a.locator('input[value="gallery"][name="recording-layout"]')).toBeChecked()
      }
      await a.locator(`input[name="recording-layout"][value="${layout}"]`).check()
      if (layout === 'screen-camera') await expect(a.locator('#recordingShareSource')).toContainText('Bob')
      await a.locator('#actionConfirm').click()
      await expect(b.locator('#recordingBannerText')).toContainText('Ada')
      await expect(b.locator('#recordingBannerText')).toContainText(layout === 'screen-camera' ? 'screen share with camera' : `${layout} video`)
      await expect(a.locator('#recordingElapsed')).toBeVisible()
      if (soak) {
        const cdp = await browser.newBrowserCDPSession()
        const samples: unknown[] = []
        const started = Date.now()
        const progressPath = info.outputPath('recording-soak-progress.json')
        const runtimeCommit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
        const host = { name: hostname(), platform: platform(), architecture: arch(), memoryBytes: totalmem(), browserVersion: browser.version() }
        try {
          while (Date.now() - started < soakSeconds * 1000) {
            await expect(a.locator('#recordingPause')).toHaveText('Pause recording')
            const processes = await cdp.send('SystemInfo.getProcessInfo')
            // Encoded Blob storage is outside the JavaScript heap. Include
            // browser-process RSS instead of presenting heap alone as memory.
            const pids = processes.processInfo.map(p => p.id).filter(pid => pid > 0)
            const rss = execFileSync('ps', ['-o', 'rss=', '-p', pids.join(',')], { encoding: 'utf8' })
              .trim().split(/\s+/).map(Number).reduce((sum, kib) => sum + kib * 1024, 0)
            const heap = await a.evaluate(() => {
              const memory = (performance as Performance & { memory?: { usedJSHeapSize: number; totalJSHeapSize: number } }).memory
              return memory ? { used: memory.usedJSHeapSize, allocated: memory.totalJSHeapSize } : undefined
            })
            samples.push({ wallSeconds: (Date.now() - started) / 1000, elapsed: await a.locator('#recordingElapsed').textContent(), browserRssBytes: rss, heap })
            await writeFile(progressPath, JSON.stringify({ runtimeCommit, host, requestedSeconds: soakSeconds, syntheticInputs: true, physicalPhoneAcceptance: false, phase: 'recording', samples }, null, 2))
            console.log(`Recording stress: ${Math.floor((Date.now() - started) / 1000)}s; browser RSS ${Math.round(rss / 1024 / 1024)} MiB`)
            await a.waitForTimeout(Math.min(60_000, Math.max(0, soakSeconds * 1000 - (Date.now() - started))))
          }
          await info.attach('recording-soak-progress.json', { path: progressPath, contentType: 'application/json' })
        } finally { await cdp.detach() }
      }
      await a.waitForTimeout(2400)
      // Pausing gallery DOM views must not freeze the independent export.
      if (layout === 'gallery') {
        await chooseCallLayout(a, 'Hide the gallery')
        await expect(a.locator('#whoIsHere')).toBeHidden()
        await a.waitForTimeout(1300)
        await chooseCallLayout(a, 'Show the gallery')
      }
      await a.locator('#recordingPause').click()
      await expect(a.locator('#recordingPause')).toHaveText('Resume recording')
      await a.waitForTimeout(1400)
      await a.locator('#recordingPause').click()
      if (layout === 'screen-camera') {
        await b.locator('#toggleScreen').click()
        await b.evaluate(() => { (window as unknown as { shareColour: string }).shareColour = '#20ed20' })
        await b.locator('#toggleScreen').click()
        await expect(a.getByRole('button', { name: 'Expand screen share from Bob', exact: true })).toBeVisible()
      }
      await a.waitForTimeout(2400)
      const text = await a.locator('#recordingElapsed').textContent()
      const [m, s] = text!.split(' ')[0]!.split(':').map(Number)
      const elapsed = m! * 60 + s!
      const diagnostic = JSON.parse(await collectAppDiagnostics(a))
      await info.attach('capture-inputs.json', { body: JSON.stringify({ participants: diagnostic.participants, pictures: diagnostic.pictures, recording: diagnostic.recording }, null, 2), contentType: 'application/json' })
      await a.locator('#recordingStop').click()
      await expect(a.locator('#recordingReady')).toBeVisible()
      await expect(b.locator('#recordingBanner')).toBeHidden()
      if (soak) {
        const downloadPromise = a.waitForEvent('download')
        await a.locator('#recordingSave').click()
        await (await downloadPromise).saveAs(info.outputPath('recording-soak.webm'))
        const file = await stat(info.outputPath('recording-soak.webm'))
        expect(file.size).toBeGreaterThan(0)
        expect(file.size).toBeLessThan(256 * 1024 * 1024)
        const path = info.outputPath('recording-soak-progress.json')
        const progress = JSON.parse(await readFile(path, 'utf8'))
        await writeFile(path, JSON.stringify({ ...progress, phase: 'playback', exportedBytes: file.size }, null, 2))
      }
      const exported = await exportedMedia(a)
      if (soak) await info.attach('recording-soak-export.json', {
        body: JSON.stringify({ requestedSeconds: soakSeconds, elapsedSeconds: elapsed, ...exported, preview: undefined, syntheticInputs: true, physicalPhoneAcceptance: false }),
        contentType: 'application/json',
      })
      await info.attach('export-last-frame.png', { body: Buffer.from(exported.preview.split(',')[1]!, 'base64'), contentType: 'image/png' })
      expect(exported.width).toBe(1280); expect(exported.height).toBe(720)
      expect(exported.duration).toBeGreaterThan(elapsed - 1)
      expect(exported.duration).toBeLessThan(elapsed + 2)
      expect(Math.abs(exported.videoDuration - exported.duration)).toBeLessThan(0.5)
      expect(exported.energy).toBeGreaterThan(0.001)
      if (layout === 'gallery') { expect(exported.red).toBeGreaterThan(5000); expect(exported.blue).toBeGreaterThan(5000) }
      if (layout === 'speaker') expect(Math.max(exported.red, exported.blue)).toBeGreaterThan(30_000)
      if (layout === 'screen-camera') {
        expect(exported.yellow).toBeGreaterThan(30_000)
        expect(exported.green).toBeGreaterThan(30_000)
        // The inset keeps the source's shape. A 9:16 camera fits at 78x138
        // here, so an old landscape-only count of 3000 sampled blue pixels
        // is larger than the entire portrait picture. Require most of the
        // fitted camera to be blue, at the right place and dimensions.
        const width = Math.floor(Math.min(280, 140 * cameraAspect))
        const height = Math.floor(width / cameraAspect)
        await info.attach('camera-inset-frames.json', { body: JSON.stringify({ expected: { width, height, cameraAspect }, frames: exported.cameraBlue.frames }, null, 2), contentType: 'application/json' })
        expect(exported.cameraBlue.samples).toBeGreaterThan(width * height * 0.85)
        expect(Math.abs(exported.cameraBlue.width - width)).toBeLessThanOrEqual(4)
        expect(Math.abs(exported.cameraBlue.height - height)).toBeLessThanOrEqual(2)
        expect(exported.red).toBeLessThan(1000)
      }
      if (soak) {
        const path = info.outputPath('recording-soak-progress.json')
        const progress = JSON.parse(await readFile(path, 'utf8'))
        await writeFile(path, JSON.stringify({ ...progress, phase: 'passed', audioDuration: exported.duration, videoDuration: exported.videoDuration }, null, 2))
        await info.attach('recording-soak-receipt.json', { path, contentType: 'application/json' })
      }
    } catch (error) {
      if (soak) {
        const path = info.outputPath('recording-soak-progress.json')
        const progress = JSON.parse(await readFile(path, 'utf8').catch(() => '{}'))
        await writeFile(path, JSON.stringify({ ...progress, phase: 'failed' }, null, 2))
      }
      throw error
    } finally { await aContext.close(); await bContext.close() }
  })
}
