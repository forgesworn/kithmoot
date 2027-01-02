import { test, expect, type Page } from '@playwright/test'
import { createRoom, expectToSeeAndHear, inbound, join, joinWithMedia, newDeviceContext, open, openCall, SYNTHETIC_MIC, turnOnMicrophone } from './browser.js'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { bytesToHex } from '@noble/hashes/utils'

async function paintedBrightness(page: Page, clip: { x: number; y: number; width: number; height: number }): Promise<number> {
  const screenshot = await page.screenshot({ clip })
  return page.evaluate(async png => {
    const picture = new Image()
    picture.src = `data:image/png;base64,${png}`
    await picture.decode()
    const surface = document.createElement('canvas')
    surface.width = picture.width
    surface.height = picture.height
    const context = surface.getContext('2d')!
    context.drawImage(picture, 0, 0)
    const { data } = context.getImageData(0, 0, surface.width, surface.height)
    let total = 0
    for (let i = 0; i < data.length; i += 4) total += data[i] + data[i + 1] + data[i + 2]
    return total / (3 * surface.width * surface.height)
  }, screenshot.toString('base64'))
}

test('an undecoded receiver does not halve an existing camera', async ({ browser, baseURL }) => {
  const context = await newDeviceContext(browser, baseURL!)
  try {
    const page = await context.newPage()
    await page.setViewportSize({ width: 1440, height: 900 })
    const url = await createRoom(page, baseURL!)
    await joinWithMedia(page, url, 'Ada')
    const tile = page.locator('#room .participant[data-self="true"]')
    const camera = tile.locator('video').first()
    await expect.poll(() => camera.evaluate(el => (el as HTMLVideoElement).videoWidth)).toBeGreaterThan(0)
    await expect.poll(() => camera.evaluate(el => el.getBoundingClientRect().width)).toBeGreaterThan(100)
    const cameraFraction = async () => (await camera.boundingBox())!.width / (await tile.boundingBox())!.width
    await expect.poll(cameraFraction).toBeGreaterThan(0.95)
    await tile.locator('.media').first().evaluate(holder => {
      const pending = document.createElement('video')
      pending.className = 'awaitingFrame'
      holder.append(pending)
    })
    // Give the stage's mutation observer time to process the extra sink.
    await page.waitForTimeout(500)
    expect(await cameraFraction()).toBeGreaterThan(0.95)
    // A second live camera still gets a real slot; only the pending sink
    // was excluded. Reuse the synthetic stream rather than another device.
    await camera.evaluate(el => {
      el.parentElement!.querySelector('.awaitingFrame')!.remove()
      const second = el.cloneNode() as HTMLVideoElement
      second.srcObject = (el as HTMLVideoElement).srcObject
      el.parentElement!.append(second)
      void second.play()
    })
    await expect.poll(cameraFraction).toBeCloseTo(0.5, 1)
  } finally { await context.close() }
})

test('a remote camera becomes visible when its first frame is ready', async ({ browser, baseURL }) => {
  const a = await newDeviceContext(browser, baseURL!), b = await newDeviceContext(browser, baseURL!)
  await b.addInitScript(() => {
    const browserWindow: Window = window
    const schedule = browserWindow.setInterval.bind(browserWindow)
    browserWindow.setInterval = (handler, delay, ...args) => {
      // Hold the periodic tile check so only the browser's media events can
      // reveal this picture. Leave other timers and real decoding running.
      if (delay === 1_000 && typeof handler === 'function' && handler.toString().includes('tile-orphaned')) {
        document.documentElement.dataset.videoWatchdogHeld = 'true'
        return schedule(() => {}, delay)
      }
      return schedule(handler, delay, ...args)
    }
  })
  try {
    const ada = await a.newPage(), bob = await b.newPage()
    const url = await createRoom(ada, baseURL!)
    await joinWithMedia(ada, url, 'Ada')
    await joinWithMedia(bob, url, 'Bob')
    await expect(bob.locator('html')).toHaveAttribute('data-video-watchdog-held', 'true')
    const camera = bob.locator('#room .participant[data-self="false"] video:not(.screenPreview)').first()
    await expect.poll(() => camera.evaluate(el => (el as HTMLVideoElement).videoWidth)).toBeGreaterThan(0)
    await expect(camera).not.toHaveClass(/\bawaitingFrame\b/, { timeout: 2_000 })
  } finally { await a.close(); await b.close() }
})

interface StuckSink {
  /** The receiver behind the first remote camera: its track is the one that must come back. */
  receiver?: RTCRtpReceiver
  sink?: HTMLVideoElement
  /** What the app assigned, and still reads back, while the sink really plays nothing or one held picture. */
  masked?: MediaProvider
  since: number
  rebinds: number
  /** The stuck sink as it stood when the app next changed its source. */
  before?: { width: number; frames: number; arriving: boolean; stuckFor: number }
}

for (const held of [false, true]) test(`a remote camera whose first sink ${held ? 'stalls on its opening picture' : 'never paints'} is handed the same track again`, async ({ browser, baseURL }) => {
  const a = await newDeviceContext(browser, baseURL!), b = await newDeviceContext(browser, baseURL!)
  try {
    for (const context of [a, b]) await context.addInitScript(SYNTHETIC_MIC)
    await b.addInitScript(held => {
      const page = window as unknown as { __pcs: RTCPeerConnection[]; __stuckSink: StuckSink }
      const fault: StuckSink = { since: 0, rebinds: 0 }
      page.__stuckSink = fault
      const native = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'srcObject')!
      // Drawn once and never again, so the picture cannot move.
      const heldPicture = (sink: HTMLMediaElement) => {
        const canvas = document.createElement('canvas')
        canvas.width = 320; canvas.height = 180
        const paint = canvas.getContext('2d')!, stream = canvas.captureStream(0)
        // Wait until the sink is loading the stream, or it could miss the only frame.
        sink.addEventListener('loadstart', () => {
          paint.fillStyle = '#efb64c'; paint.fillRect(0, 0, 320, 180)
          paint.fillStyle = '#26765b'; paint.fillRect(80, 40, 100, 100)
          ;(stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack).requestFrame()
        }, { once: true })
        return stream
      }
      Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', {
        ...native,
        get(this: HTMLMediaElement) {
          return this === fault.sink && fault.masked ? fault.masked : native.get!.call(this)
        },
        set(this: HTMLMediaElement, source: MediaProvider | null) {
          const track = source instanceof MediaStream ? source.getVideoTracks()[0] : undefined
          // Only a tile's camera sink is labelled with a receiver's track.
          // Local previews, shares and detached videos are left alone.
          const receiver = this instanceof HTMLVideoElement && track && this.dataset.track === track.id && !this.classList.contains('screenPreview')
            ? page.__pcs.flatMap(pc => pc.getReceivers()).find(candidate => candidate.track === track) : undefined
          if (receiver && source && !fault.receiver) {
            fault.receiver = receiver
            fault.sink = this as HTMLVideoElement
            fault.masked = source
            fault.since = performance.now()
            native.set!.call(this, held ? heldPicture(this) : new MediaStream())
            return
          }
          // A sink with a picture is emptied before a new one takes the
          // track, so look at it on its first change, whatever that is.
          if (this === fault.sink && fault.masked) {
            const { totalVideoFrames, droppedVideoFrames } = fault.sink!.getVideoPlaybackQuality()
            fault.before = {
              width: fault.sink!.videoWidth,
              frames: totalVideoFrames - droppedVideoFrames,
              arriving: fault.receiver!.getSynchronizationSources().length > 0,
              stuckFor: performance.now() - fault.since,
            }
            fault.masked = undefined
          }
          if (receiver && receiver === fault.receiver) fault.rebinds++
          native.set!.call(this, source)
        },
      })
    }, held)
    const ada = await a.newPage(), bob = await b.newPage()
    const url = await createRoom(ada, baseURL!)
    await joinWithMedia(ada, url, 'Ada')
    await joinWithMedia(bob, url, 'Bob')
    const state = () => bob.evaluate(async () => {
      const { receiver, rebinds, before } = (window as unknown as { __stuckSink: StuckSink }).__stuckSink
      let packets = 0
      if (receiver) (await receiver.getStats()).forEach(row => { if (row.type === 'inbound-rtp') packets += row.packetsReceived ?? 0 })
      const sameTrack = receiver !== undefined
        && [...document.querySelectorAll<HTMLVideoElement>('#room .participant[data-self="false"] video:not(.screenPreview)')]
          .some(video => (video.srcObject as MediaStream | null)?.getVideoTracks()[0] === receiver.track)
      return { injected: receiver !== undefined, packets, arriving: (receiver?.getSynchronizationSources().length ?? 0) > 0, rebinds, before, sameTrack }
    })
    // The fault is in place, on a receiver that real camera packets reach.
    await expect.poll(async () => (await state()).injected, { message: 'the stuck sink was never injected' }).toBe(true)
    await expect.poll(async () => (await state()).packets, { message: 'no camera packets reach the stuck sink\'s receiver' }).toBeGreaterThan(0)
    await expect.poll(async () => (await state()).arriving, { message: 'the stuck sink\'s receiver delivers no frames' }).toBe(true)
    await expect.poll(async () => (await bob.evaluate(inbound)).audioEnergy, { message: 'Bob hears nothing' }).toBeGreaterThan(0)

    await expect.poll(async () => (await state()).rebinds, {
      message: 'the stuck sink was never given its track again', timeout: 45_000,
    }).toBeGreaterThan(0)
    const before = (await state()).before!
    expect(before, `the sink was not ${held ? 'holding its picture' : 'blank'} when its track came back`).toMatchObject({ width: held ? 320 : 0, arriving: true })
    expect(held ? [1, 2] : [0], 'the stuck sink painted the wrong number of frames').toContain(before.frames)
    // A frozen picture is repaired after 15 seconds in any case. That must
    // not be what rescued this one.
    if (held) expect(before.stuckFor, 'only the slow freeze repair brought the track back').toBeLessThan(15_000)
    const heard = (await bob.evaluate(inbound)).audioEnergy
    await expectToSeeAndHear(bob, 'Bob')
    expect((await state()).sameTrack, 'the picture came back on a different track').toBe(true)
    await expect.poll(async () => (await bob.evaluate(inbound)).audioEnergy, { message: 'the sound stopped' }).toBeGreaterThan(heard)
  } finally { await a.close(); await b.close() }
})

for (const { role, path } of [
  { role: 'camera', path: 'settled' },
  { role: 'screen share', path: 'settled' },
  { role: 'camera', path: 'interrupted' },
  { role: 'screen share', path: 'interrupted' },
  { role: 'screen share', path: 'expired' },
] as const) {
  const interrupted = path !== 'settled'
  const title = path === 'expired'
    ? 'an interrupted screen share clears after its recovery window'
    : path === 'interrupted'
      ? `interrupted video negotiation keeps the ${role} visible until its replacement paints`
      : `the ${role} stays painted after its outgoing track ends, until its replacement paints`
  test(title, async ({ browser, baseURL }) => {
    const sender = await newDeviceContext(browser, baseURL!), receiver = await newDeviceContext(browser, baseURL!)
    try {
      const ada = await sender.newPage(), bob = await receiver.newPage()
      if (role === 'screen share') await bob.setViewportSize({ width: 1440, height: 900 })
      const url = await createRoom(ada, baseURL!)
      await joinWithMedia(ada, url, 'Ada')
      await joinWithMedia(bob, url, 'Bob')
      if (role === 'screen share') {
        await ada.locator('#toggleScreen').click()
        await expect(ada.locator('#toggleScreen')).toHaveAttribute('data-on', 'true')
      }
      const selector = role === 'camera' ? 'video:not(.screenPreview)' : 'video.screenPreview'
      const picture = bob.locator('#room .participant[data-self="false"]').locator(`${selector}:not(.awaitingFrame)`).first()
      await expect(picture).toBeVisible()
      const replaceReceiver = () => picture.evaluate((original: HTMLVideoElement, interrupted) => {
        const track = (original.srcObject as MediaStream).getVideoTracks()[0]!
        const { __pcs } = window as unknown as { __pcs: RTCPeerConnection[] }
        const pc = __pcs.find(pc => pc.getTransceivers().some(transceiver => transceiver.receiver.track === track))!
        if (pc.signalingState !== 'stable' || pc.connectionState !== 'connected') return
        const getTransceivers = pc.getTransceivers.bind(pc)
        const transceivers = getTransceivers()
        const old = transceivers.find(transceiver => transceiver.receiver.track === track)!
        const replacement = track.clone()
        const parent = original.parentElement!
        if (!interrupted) {
          // Let media events run while the application is waiting to hear
          // that the replacement has a frame ready for composition.
          const request = HTMLVideoElement.prototype.requestVideoFrameCallback
          HTMLVideoElement.prototype.requestVideoFrameCallback = function (callback) {
            if (this.dataset.track !== replacement.id) return request.call(this, callback)
            return request.call(this, (now, metadata) => {
              parent.dataset.handoffAwaitingPresentation = 'true'
              window.addEventListener('test-present-negotiated-video', () => {
                HTMLVideoElement.prototype.requestVideoFrameCallback = request
                callback(now, metadata)
              }, { once: true })
            })
          }
        }
        const streamSource = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'srcObject')!
        let connectReplacement: (() => void) | undefined
        Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', {
          ...streamSource,
          set(this: HTMLMediaElement, source: MediaProvider | null) {
            if (source instanceof MediaStream && source.getVideoTracks()[0] === replacement) {
              connectReplacement = () => streamSource.set!.call(this, source)
              return
            }
            streamSource.set!.call(this, source)
          },
        })
        // Model renegotiation finishing with a replacement receiver, before
        // its first frame and without a browser track event.
        Object.defineProperty(old, 'currentDirection', { configurable: true, value: 'sendonly' })
        const incoming = {
          currentDirection: 'sendrecv', receiver: { track: replacement },
        } as RTCRtpTransceiver
        pc.getTransceivers = () => [...transceivers, incoming]
        const surviving = transceivers.filter(transceiver => transceiver !== old)
        const resume = () => {
          Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', streamSource)
          if (interrupted) {
            const retry = track.clone()
            pc.getTransceivers = () => [...surviving, incoming, {
              currentDirection: 'sendrecv', receiver: { track: retry },
            } as RTCRtpTransceiver]
            parent.dataset.handoffRetry = retry.id
            pc.dispatchEvent(new Event('signalingstatechange'))
            return
          }
          connectReplacement?.()
        }
        window.addEventListener('test-resume-negotiated-video', resume, { once: true })
        window.addEventListener('test-stop-outgoing-video', () => {
          track.stop()
          track.dispatchEvent(new Event('ended'))
        }, { once: true })
        if (interrupted) {
          window.addEventListener('test-interrupt-negotiated-video', () => {
            Object.defineProperty(incoming, 'currentDirection', { value: 'inactive' })
            pc.getTransceivers = () => [...surviving, incoming]
            replacement.stop()
            replacement.dispatchEvent(new Event('ended'))
            pc.dispatchEvent(new Event('signalingstatechange'))
          }, { once: true })
        }
        pc.dispatchEvent(new Event('signalingstatechange'))
        return {
          oldVisible: original.isConnected && original.checkVisibility({ opacityProperty: true }),
          replacementWaiting: [...parent.querySelectorAll('video')].some(video =>
            video.classList.contains('awaitingFrame') && video.dataset.track === replacement.id),
          outgoingId: track.id,
          trackId: replacement.id,
        }
      }, interrupted)
      let result: Awaited<ReturnType<typeof replaceReceiver>>
      await expect.poll(async () => (result = await replaceReceiver()) !== undefined).toBe(true)
      expect(result!).toMatchObject({ oldVisible: true, replacementWaiting: true })
      await expect(picture).not.toHaveAttribute('data-track', result!.trackId)
      if (interrupted) {
        const continuity = await picture.evaluate(async (original: HTMLVideoElement) => {
          const visible = () => original.isConnected && original.checkVisibility({ opacityProperty: true })
          window.dispatchEvent(new Event('test-interrupt-negotiated-video'))
          if (!visible()) return 'lost on end'
          // Keep the old frame through both periodic media checks while the
          // peer has no replacement to offer.
          const until = performance.now() + 2_100
          while (performance.now() < until) {
            await new Promise(requestAnimationFrame)
            if (!visible()) return 'lost during recovery'
          }
          return 'visible'
        })
        expect(continuity).toBe('visible')
        if (path === 'expired') {
          await expect(picture).toBeHidden({ timeout: 3_500 })
          return
        }
      } else if (role === 'screen share') {
        // The incoming video was cloned before the window changed size. On
        // the frame that replaces the old picture it needs the latest slot.
        const before = (await picture.boundingBox())!
        await bob.setViewportSize({ width: 900, height: 650 })
        await expect.poll(async () => {
          const resized = (await picture.boundingBox())!
          return Math.max(Math.abs(resized.width - before.width), Math.abs(resized.height - before.height))
        }).toBeGreaterThan(20)
        await picture.evaluate((outgoing: HTMLVideoElement, trackId) => {
          const parent = outgoing.parentElement!
          const incoming = [...parent.querySelectorAll<HTMLVideoElement>('video')].find(video => video.dataset.track === trackId)!
          const rect = outgoing.getBoundingClientRect()
          const observer = new MutationObserver(() => {
            if (outgoing.isConnected || incoming.classList.contains('awaitingFrame')) return
            const next = incoming.getBoundingClientRect()
            const change = Math.max(...(['x', 'y', 'width', 'height'] as const).map(key => Math.abs(rect[key] - next[key])))
            parent.dataset.handoffShift = String(change)
            observer.disconnect()
          })
          observer.observe(parent, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] })
        }, result!.trackId)
      }
      if (!interrupted) {
        // A visible video element can still paint black. Sample its centre
        // while the old stream has ended and the replacement is held back.
        const area = (await picture.boundingBox())!
        const clip = {
          x: Math.round(area.x + area.width * 0.25),
          y: Math.round(area.y + area.height * 0.25),
          width: Math.round(area.width * 0.5),
          height: Math.round(area.height * 0.5),
        }
        const before = await paintedBrightness(bob, clip)
        expect(before).toBeGreaterThan(15)
        await bob.evaluate(() => window.dispatchEvent(new Event('test-stop-outgoing-video')))
        for (let sample = 0; sample < 4; sample++) {
          expect(await paintedBrightness(bob, clip)).toBeGreaterThan(before * 0.35)
        }
      }
      await bob.evaluate(() => window.dispatchEvent(new Event('test-resume-negotiated-video')))
      if (!interrupted) {
        const tile = bob.locator('#room .participant[data-self="false"]')
        const incoming = tile.locator(`${selector}[data-track="${result!.trackId}"]`)
        const outgoing = tile.locator(`${selector}[data-track="${result!.outgoingId}"]`)
        await expect.poll(() => incoming.evaluate((video: HTMLVideoElement) => video.videoWidth)).toBeGreaterThan(0)
        await expect(outgoing).toBeVisible({ timeout: 500 })
        await expect(incoming).toHaveClass(/\bawaitingFrame\b/, { timeout: 500 })
        await expect(incoming.locator('..')).toHaveAttribute('data-handoff-awaiting-presentation', 'true', { timeout: 500 })
        await bob.evaluate(() => window.dispatchEvent(new Event('test-present-negotiated-video')))
      }
      const trackId = interrupted
        ? await picture.locator('..').getAttribute('data-handoff-retry')
        : result!.trackId
      expect(trackId).toBeTruthy()
      await expect(picture).toHaveAttribute('data-track', trackId!)
      if (role === 'screen share' && !interrupted) {
        const shift = await picture.locator('..').getAttribute('data-handoff-shift')
        expect(shift).not.toBeNull()
        expect(Number(shift), 'the replacement should appear in the resized screen slot immediately').toBeLessThan(3)
      }
      await expect.poll(() => picture.evaluate(video => (video as HTMLVideoElement).getVideoPlaybackQuality().totalVideoFrames)).toBeGreaterThan(5)
    } finally { await sender.close(); await receiver.close() }
  })
}

test('CPU pressure trims the camera through mute changes and leaves the shared screen alone', async ({ browser, baseURL }) => {
  const a = await newDeviceContext(browser, baseURL!), b = await newDeviceContext(browser, baseURL!)
  try {
    for (const context of [a, b]) await context.addInitScript(SYNTHETIC_MIC)
    await a.addInitScript(() => {
      // Substitute only the cause reported by the encoder. Use the browser's
      // own timestamps, track identifiers, frame counts and sender budgets.
      const win = window as unknown as { __observePeer(pc: RTCPeerConnection): void; __busy?: boolean }
      win.__observePeer = pc => {
        const stats = pc.getStats.bind(pc)
        pc.getStats = async selector => {
          const report = await stats(selector)
          if (!win.__busy) return report
          const changed = new Map()
          report.forEach((row, id) => changed.set(id, row.type === 'outbound-rtp' && row.kind === 'video'
            ? { ...row, qualityLimitationReason: 'cpu' } : row))
          return changed as RTCStatsReport
        }
      }
    })
    const ada = await a.newPage(), bob = await b.newPage()
    const room = await createRoom(ada, baseURL!)
    await joinWithMedia(ada, room, 'Ada')
    await joinWithMedia(bob, room, 'Bob')
    await expectToSeeAndHear(bob, 'Bob')
    const senders = () => ada.evaluate(() => {
      const pcs = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs
      return pcs.filter(pc => pc.connectionState === 'connected').flatMap(pc => pc.getSenders())
        .filter(s => s.track?.kind === 'video').map(s => {
          const e = s.getParameters().encodings[0]
          return { id: s.track!.id, active: e.active, bitrate: e.maxBitrate, fps: e.maxFramerate, scale: e.scaleResolutionDownBy }
        })
    })
    const camera = (await senders())[0].id
    await ada.locator('#toggleScreen').click()
    await expect(bob.locator('#room .participant[data-self="false"] video.screenPreview:not(.awaitingFrame)').first()).toBeVisible()
    const share = (await senders()).find(s => s.id !== camera)
    expect(share?.active).toBe(true)
    const mic = ada.locator('#toggleMic')
    await mic.click()
    await expect(mic).toHaveAttribute('data-on', 'false')
    await ada.evaluate(() => { (window as unknown as { __busy: boolean }).__busy = true })
    const budget = async () => (await senders()).find(s => s.id === camera)
    await expect.poll(budget, { timeout: 20_000 }).toMatchObject({ active: true, bitrate: 300_000, fps: 15 })
    await mic.click()
    await expect(mic).toHaveAttribute('data-on', 'true')
    await expect.poll(budget, { timeout: 25_000 }).toMatchObject({ active: true, bitrate: 120_000, fps: 10 })
    await mic.click()
    await expect(mic).toHaveAttribute('data-on', 'false')
    // Both tracks must still decode through another poll with the mic off.
    const frames = () => bob.evaluate(async () => {
      const pcs = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs
      const received: Record<string, number> = {}
      for (const pc of pcs) (await pc.getStats()).forEach(s => {
        if (s.type === 'inbound-rtp' && s.kind === 'video' && s.framesDecoded) received[s.id] = s.framesDecoded
      })
      return received
    })
    const before = await frames()
    expect(Object.keys(before)).toHaveLength(2)
    await expect.poll(async () => {
      const next = await frames()
      return Math.min(...Object.keys(before).map(id => next[id] - before[id]))
    }, { timeout: 15_000 }).toBeGreaterThan(22)
    expect(await budget()).toMatchObject({ active: true, bitrate: 120_000, fps: 10 })
    expect((await senders()).find(s => s.id === share!.id)).toEqual(share)
  } finally { await a.close(); await b.close() }
})

test('a stopped fixed-slot share leaves the stage and can restart on the same receiver', async ({ browser, baseURL }) => {
  const sender = await newDeviceContext(browser, baseURL!)
  const receiver = await newDeviceContext(browser, baseURL!)
  try {
    for (const context of [sender, receiver]) {
      await context.addInitScript(() => sessionStorage.setItem('kithmoot.callProfile', '2'))
    }
    const ada = await sender.newPage(), bob = await receiver.newPage()
    const room = await createRoom(ada, baseURL!)
    await joinWithMedia(ada, room, 'Ada')
    await joinWithMedia(bob, room, 'Bob')
    const share = ada.locator('#toggleScreen')
    const picture = bob.locator('#room .participant[data-self="false"] video.screenPreview:not(.awaitingFrame)').first()
    const waitForPicture = async () => {
      await expect(picture).toBeVisible()
      await expect.poll(() => picture.evaluate((video: HTMLVideoElement) => video.videoWidth)).toBeGreaterThan(0)
      return picture.getAttribute('data-track')
    }

    await share.click()
    await expect(share).toHaveAttribute('data-on', 'true')
    const firstReceiver = await waitForPicture()
    expect(firstReceiver).toBeTruthy()

    await share.click()
    await expect(share).toHaveAttribute('data-on', 'false')
    await expect(picture).toBeHidden({ timeout: 12_000 })

    await share.click()
    await expect(share).toHaveAttribute('data-on', 'true')
    expect(await waitForPicture()).toBe(firstReceiver)
  } finally {
    await Promise.all([sender.close(), receiver.close()])
  }
})

test('recovery leaves a paused parked picture alone until media resumes', async ({ browser, baseURL }) => {
  test.setTimeout(150_000)
  const a = await newDeviceContext(browser, baseURL!)
  const b = await newDeviceContext(browser, baseURL!)
  try {
    const ada = await a.newPage(), bob = await b.newPage()
    const url = await createRoom(ada, baseURL!)
    await joinWithMedia(ada, url, 'Ada')
    await joinWithMedia(bob, url, 'Bob')
    await expect.poll(() => bob.evaluate(inbound).then(stats => stats.framesDecoded), { timeout: 90_000 }).toBeGreaterThan(10)
    const video = bob.locator('#room .participant[data-self="false"] video:not(.screenPreview)').first()
    await expect(video).toBeVisible()
    await video.evaluate(el => {
      const video = el as HTMLVideoElement
      const clock = video.currentTime
      const quality = video.getVideoPlaybackQuality.bind(video)
      const frozenQuality = quality()
      Object.defineProperty(video, 'currentTime', { configurable: true, get: () => clock })
      video.getVideoPlaybackQuality = () => frozenQuality
      const original = RTCRtpReceiver.prototype.getSynchronizationSources
      RTCRtpReceiver.prototype.getSynchronizationSources = () => []
      ;(window as unknown as { resumePicture: () => void }).resumePicture = () => {
        delete (video as unknown as Record<string, unknown>).currentTime
        video.getVideoPlaybackQuality = quality
        RTCRtpReceiver.prototype.getSynchronizationSources = original
      }
      ;(window as unknown as { stalledPicture: HTMLVideoElement }).stalledPicture = video
    })
    // Let the previous RTP sample expire. Then model a meeting/leave control
    // parking the sink independently of network health; a temporary gap no
    // longer parks a camera which the sender still advertises.
    await bob.waitForTimeout(7000)
    await video.evaluate(el => document.getElementById('parked')!.append(el))
    await expect.poll(() => bob.evaluate(() => (window as unknown as { stalledPicture: HTMLVideoElement }).stalledPicture.parentElement?.id), { timeout: 15_000 }).toBe('parked')
    // Observe several two-second recovery ticks, including brief restores.
    const restored = await bob.evaluate(async () => {
      const video = (window as unknown as { stalledPicture: HTMLVideoElement }).stalledPicture
      // Model a browser suspending a hidden sink. Its paused state alone
      // must not let recovery counteract the watchdog's park decision.
      video.pause()
      let restored = false
      const observer = new MutationObserver(() => { if (video.parentElement?.id !== 'parked') restored = true })
      observer.observe(document.body, { childList: true, subtree: true })
      await new Promise(resolve => setTimeout(resolve, 6500))
      observer.disconnect()
      return restored
    })
    expect(restored).toBe(false)
    await bob.evaluate(() => (window as unknown as { resumePicture: () => void }).resumePicture())
    await expect.poll(() => bob.evaluate(() => (window as unknown as { stalledPicture: HTMLVideoElement }).stalledPicture.closest('.participant') !== null), { timeout: 10_000 }).toBe(true)
  } finally { await a.close(); await b.close() }
})

test('decoded video is not rebound after a stalled playback clock crosses the recovery deadline', async ({ browser, baseURL }) => {
  const a = await newDeviceContext(browser, baseURL!), b = await newDeviceContext(browser, baseURL!)
  try {
    const ada = await a.newPage(), bob = await b.newPage()
    const url = await createRoom(ada, baseURL!)
    await joinWithMedia(ada, url, 'Ada')
    await joinWithMedia(bob, url, 'Bob')
    const video = bob.locator('#room .participant[data-self="false"] video:not(.screenPreview):not(.awaitingFrame)').first()
    await expect(video).toBeVisible()
    await expect.poll(() => bob.evaluate(inbound).then(stats => stats.framesDecoded)).toBeGreaterThan(10)
    const result = await video.evaluate(async el => {
      const video = el as HTMLVideoElement, source = video.srcObject, clock = video.currentTime
      const before = video.getVideoPlaybackQuality().totalVideoFrames
      Object.defineProperty(video, 'currentTime', { configurable: true, get: () => clock })
      try {
        // The recovery watchdog resets a decoder after 15 seconds. Keep RTP
        // and decoded frames real while withholding only its playback clock.
        await new Promise(resolve => setTimeout(resolve, 20_000))
        return { sameStream: video.srcObject === source, frames: video.getVideoPlaybackQuality().totalVideoFrames - before }
      } finally { delete (video as unknown as Record<string, unknown>).currentTime }
    })
    expect(result.sameStream, 'a healthy decoder was reset by the watchdog').toBe(true)
    expect(result.frames).toBeGreaterThan(20)
  } finally { await a.close(); await b.close() }
})

test('slow decoder recovery keeps camera and share pictures until they recover or stop', async ({ browser, baseURL }) => {
  test.setTimeout(120_000)
  const sender = await newDeviceContext(browser, baseURL!), receiver = await newDeviceContext(browser, baseURL!)
  try {
    const ada = await sender.newPage(), bob = await receiver.newPage()
    const url = await createRoom(ada, baseURL!)
    await joinWithMedia(ada, url, 'Ada')
    await joinWithMedia(bob, url, 'Bob')
    await ada.locator('#toggleScreen').click()
    await expect(ada.locator('#toggleScreen')).toHaveAttribute('data-on', 'true')
    const gallery = bob.locator('#room .participant[data-self="false"]')
    const camera = gallery.locator('video:not(.screenPreview, .awaitingFrame)')
    const share = gallery.locator('video.screenPreview:not(.awaitingFrame)')
    await expect(camera).toBeVisible()
    await expect(share).toBeVisible()
    await expect.poll(() => bob.evaluate(inbound).then(stats => stats.framesDecoded)).toBeGreaterThan(30)
    const originals = await Promise.all([camera.elementHandle(), share.elementHandle()])
    await gallery.evaluate(tile => {
      const originals = [...tile.querySelectorAll<HTMLVideoElement>('video:not(.awaitingFrame)')]
      const camera = originals.find(picture => !picture.classList.contains('screenPreview'))!
      const [cameraTrack] = (camera.srcObject as MediaStream).getVideoTracks()
      const delayed = new Map<MediaStreamTrack, () => void>()
      const descriptor = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'srcObject')!
      for (const picture of originals) {
        const [track] = (picture.srcObject as MediaStream).getVideoTracks()
        const clock = picture.currentTime
        const quality = picture.getVideoPlaybackQuality()
        // Trigger the normal watchdog via its playback readings. Real packets
        // and pixels are still arriving at both of the original sinks.
        Object.defineProperty(picture, 'currentTime', { configurable: true, get: () => clock })
        picture.getVideoPlaybackQuality = () => quality
        delayed.set(track!, () => {})
      }
      Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', {
        ...descriptor,
        set(this: HTMLMediaElement, source: MediaProvider | null) {
          const track = source instanceof MediaStream ? source.getVideoTracks()[0] : undefined
          if (!(this instanceof HTMLVideoElement) || !track || !delayed.has(track)) {
            descriptor.set!.call(this, source)
            return
          }
          descriptor.set!.call(this, null)
          delayed.set(track, () => descriptor.set!.call(this, source))
          const role = this.classList.contains('screenPreview') ? 'share' : 'camera'
          document.body.setAttribute(`data-recovering-${role}`, '')
        },
      })
      window.addEventListener('resume-test-camera', () => {
        Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', descriptor)
        delayed.get(cameraTrack!)?.()
      }, { once: true })
    })
    const body = bob.locator('body')
    await expect(body).toHaveAttribute('data-recovering-camera', '', { timeout: 30_000 })
    await expect(body).toHaveAttribute('data-recovering-share', '', { timeout: 30_000 })
    const decoded = (await bob.evaluate(inbound)).framesDecoded
    // Let the old three-second handoff timeout and its next poll pass.
    await bob.waitForTimeout(4_250)
    expect((await bob.evaluate(inbound)).framesDecoded).toBeGreaterThan(decoded)
    const stillVisible = await Promise.all(originals.map(picture =>
      picture!.evaluate(video => video.isConnected && video.checkVisibility({ opacityProperty: true })),
    ))
    expect(stillVisible, 'the camera and the presentation should still be visible').toEqual([true, true])

    await bob.evaluate(() => window.dispatchEvent(new Event('resume-test-camera')))
    await expect.poll(() => originals[0]!.evaluate(video => video.isConnected)).toBe(false)
    await expect(camera).toBeVisible()
    await expect.poll(() => camera.evaluate(video => (video as HTMLVideoElement).getVideoPlaybackQuality().totalVideoFrames)).toBeGreaterThan(10)
    await expect(share).toBeVisible()

    // Withdrawal wins even if the replacement share is still undecoded.
    await ada.locator('#toggleScreen').click()
    await expect(share).toHaveCount(0)
    await expect(camera).toBeVisible()
  } finally { await sender.close(); await receiver.close() }
})

test('call connection details distinguish a joined caller waiting for media from live playback', async ({ browser, baseURL }, testInfo) => {
  const a = await newDeviceContext(browser, baseURL!), b = await newDeviceContext(browser, baseURL!)
  try {
    await a.addInitScript(SYNTHETIC_MIC)
    for (const context of [a, b]) {
      await context.addInitScript(() => {
        const allowOffer = new Promise<void>(resolve => {
          window.addEventListener('test-allow-call-offer', () => resolve(), { once: true })
        })
        const createOffer = RTCPeerConnection.prototype.createOffer
        RTCPeerConnection.prototype.createOffer = async function (this: RTCPeerConnection, ...args: unknown[]) {
          await allowOffer
          return Reflect.apply(createOffer, this, args)
        }
      })
    }
    const ada = await a.newPage(), bob = await b.newPage()
    const url = await createRoom(ada, baseURL!)
    for (const [page, name] of [[ada, 'Ada'], [bob, 'Bob']] as const) {
      await open(page, url, name)
      await join(page)
      await openCall(page)
    }
    await turnOnMicrophone(ada)
    await expect(bob.locator('#toggleMic')).toHaveAttribute('data-on', 'false')
    await bob.locator('#callExtras').click()
    await bob.getByRole('menuitem', { name: 'Connection details…' }).click()
    const panel = bob.getByRole('dialog', { name: 'Connection details' })
    await expect(panel).toBeVisible()
    await expect(panel).toContainText('Ada')
    await expect(panel).toContainText('Waiting for media connection')
    await expect(panel).toContainText('No received audio measured')
    await expect(panel).toContainText('Playback feeds · None')

    await Promise.all([ada, bob].map(page => page.evaluate(() => window.dispatchEvent(new Event('test-allow-call-offer')))))
    await expect(panel).toContainText('Direct to the other device')
    await expect(panel).toContainText('Received audio · 1 stream ·')
    await expect(panel).toContainText('Playback feeds · Microphone')
    await expect(panel).toContainText('No inbound video measurements')
    await ada.locator('#toggleCamera').click()
    await expect(ada.locator('#toggleCamera')).toHaveAttribute('data-on', 'true')
    await expect(panel).toContainText('frames decoded')
    const before = await bob.evaluate(inbound).then(stats => stats.framesDecoded)
    await expect.poll(() => bob.evaluate(inbound).then(stats => stats.framesDecoded)).toBeGreaterThan(before + 20)
    for (const width of [1440, 768, 390, 320]) {
      await bob.setViewportSize({ width, height: 850 })
      expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    }
    await bob.screenshot({ path: testInfo.outputPath('connection-details-phone.png') })
    await panel.getByRole('button', { name: 'Close Connection details' }).click()
    await expect(panel).not.toBeVisible()
    await expect(bob.locator('#callExtras')).toBeFocused()
    await bob.waitForTimeout(2500)
    await expect(bob.locator('#callConnectionsContent')).toBeEmpty()
    await bob.locator('#callExtras').click()
    await bob.getByRole('menuitem', { name: 'Connection details…' }).click()
    await expect(panel).toContainText('Ada')
    await bob.keyboard.press('Escape')
    await expect(panel).not.toBeVisible()
    await expect(bob.locator('#callExtras')).toBeFocused()
  } finally { await a.close(); await b.close() }
})

test('an advertised camera stays visible through a temporary gap in playback and RTP telemetry', async ({ browser, baseURL }) => {
  const a = await newDeviceContext(browser, baseURL!)
  const b = await newDeviceContext(browser, baseURL!)
  try {
    const ada = await a.newPage(), bob = await b.newPage()
    const url = await createRoom(ada, baseURL!)
    await joinWithMedia(ada, url, 'Ada')
    await joinWithMedia(bob, url, 'Bob')
    const video = bob.locator('#room .participant[data-self="false"] video:not(.screenPreview):not(.awaitingFrame)').first()
    await expect(video).toBeVisible()
    await expect.poll(() => bob.evaluate(inbound).then(stats => stats.framesDecoded)).toBeGreaterThan(10)
    const before = await video.evaluate(el => (el as HTMLVideoElement).getVideoPlaybackQuality().totalVideoFrames)
    const result = await video.evaluate(async el => {
      const video = el as HTMLVideoElement, container = video.parentElement!
      const clock = video.currentTime
      const sources = RTCRtpReceiver.prototype.getSynchronizationSources
      Object.defineProperty(video, 'currentTime', { configurable: true, get: () => clock })
      RTCRtpReceiver.prototype.getSynchronizationSources = () => []
      let hidden = false
      const observer = new MutationObserver(() => { if (video.parentElement !== container || !video.checkVisibility()) hidden = true })
      observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style'] })
      try {
        // Beyond the six-second RTP grace and across several recovery ticks.
        await new Promise(resolve => setTimeout(resolve, 9500))
        return { hidden, frames: video.getVideoPlaybackQuality().totalVideoFrames }
      } finally {
        observer.disconnect()
        delete (video as unknown as Record<string, unknown>).currentTime
        RTCRtpReceiver.prototype.getSynchronizationSources = sources
      }
    })
    expect(result.hidden, 'the watchdog hid the caller during missing progress telemetry').toBe(false)
    expect(result.frames, 'the picture must continue decoding').toBeGreaterThan(before)
    await expect(video).toBeVisible()
  } finally { await a.close(); await b.close() }
})

test('a caller without a roster name keeps their locally saved contact name with profile lookups off', async ({ browser, baseURL }) => {
  const secret = generateSecretKey(), pubkey = getPublicKey(secret)
  const a = await newDeviceContext(browser, baseURL!)
  const b = await newDeviceContext(browser, baseURL!)
  await a.addInitScript(pubkey => {
    localStorage.setItem('kithmoot.profiles.enabled', 'false')
    const now = Math.floor(Date.now() / 1000)
    localStorage.setItem('kithmoot.contact.v1.' + pubkey, JSON.stringify({
      p: pubkey, name: 'Rowan', rz: 'a'.repeat(64), eph: 'fixture', relays: [], boxes: [],
      issued: now, expires: now + 3600, readAt: now,
    }))
  }, pubkey)
  await b.addInitScript(secret => localStorage.setItem('kithmoot.participant', secret), bytesToHex(secret))
  try {
    const ada = await a.newPage(), peer = await b.newPage()
    const url = await createRoom(ada, baseURL!)
    await joinWithMedia(ada, url, 'Ada')
    await joinWithMedia(peer, url, '')
    const tile = ada.locator(`#room .participant[data-participant="${pubkey}"]`)
    await expect(tile).toBeVisible()
    await expect(tile).toHaveAttribute('data-name', 'Rowan')
    await expect(tile.locator('video:not(.awaitingFrame)')).toBeVisible()
    expect(await ada.evaluate(() => localStorage.getItem('kithmoot.profiles.enabled'))).toBe('false')
  } finally { await a.close(); await b.close() }
})
