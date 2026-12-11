import { collectAppDiagnostics } from './app-diagnostics.js'
import { test, expect, type Page } from '@playwright/test'
import { SLOT_ORDER } from '../src/peer-slots.js'
import { createRoom, inbound, newDeviceContext, open, openCall, SYNTHETIC_MIC, SYNTHETIC_SCREEN_WITH_AUDIO, chooseCallMore, join, turnOnMicrophone } from './browser.js'

/**
 * A shared tab's own sound, carried alongside its picture.
 *
 * During the 13 September 2026 dogfood call, nobody could hear a screen
 * share's audio: `getDisplayMedia` only ever asked for video, so a shared
 * tab's sound was never captured, let alone advertised or sent. These specs
 * drive the fix from the far end, the same way media.spec.ts does for the
 * camera and microphone: a real synthetic audio track, captured, advertised
 * as `screen-audio`, and heard on a live `<audio>` element at the far end -
 * never just "the roster says so".
 *
 * Chromium's fake desktop capture has no sound of its own, so the presenter
 * here brings a WebAudio oscillator through `SYNTHETIC_SCREEN_WITH_AUDIO`,
 * the same trick `SYNTHETIC_MIC` uses for the microphone.
 */

/** Share an area, behind More with the call's other ways to share: the
 *  bar itself keeps one Share. */
/** "Stop sharing" closes the chooser's own window, so the click can outlive
 *  the page it was made on: Playwright then reports the page closed, which
 *  here means the button did its job. */
async function stopSharingFrom(popup: Page): Promise<void> {
  await popup.getByRole('button', { name: 'Stop sharing' }).click().catch((err: Error) => {
    if (!popup.isClosed() && !/has been closed/.test(err.message)) throw err
  })
}

async function clickShareArea(page: Page): Promise<void> {
  await chooseCallMore(page, 'Share an area')
}

async function readDiagnostics(page: Page): Promise<{
  me: { publishing: string[]; screenAudio: { present: boolean; muted?: boolean; readyState?: string } }
  participants: { name: string; tracks: string[] }[]
  sounds: { role: string; inDocument: boolean; paused: boolean; muted: boolean }[]
}> {
  const text = await collectAppDiagnostics(page)
  return JSON.parse(text)
}

test('a screen share carries its own tab audio, and losing just the sound keeps the picture', async ({ browser, baseURL }) => {
  test.skip(!baseURL, 'no baseURL resolved from playwright.config.ts')

  const a = await newDeviceContext(browser, baseURL!)
  const b = await newDeviceContext(browser, baseURL!)
  try {
    // The presenter's context already carries the silent SYNTHETIC_SCREEN
    // from newDeviceContext; registering the audio-bearing version after it
    // means it runs second and wins, per addInitScript's ordering.
    await a.addInitScript(SYNTHETIC_SCREEN_WITH_AUDIO)
    const presenter = await a.newPage(), viewer = await b.newPage()

    const link = await createRoom(presenter, baseURL!)
    await open(presenter, link, 'Ada'); await join(presenter)
    await expect(presenter.locator('#roomArea')).toBeVisible()
    await open(viewer, link, 'Rowan'); await join(viewer)
    await expect(viewer.locator('#roomArea')).toBeVisible()
    await openCall(presenter); await openCall(viewer)

    await presenter.locator('#toggleScreen').click()
    await expect(presenter.locator('#toggleScreen')).toHaveAttribute('data-on', 'true')

    // Advertised, not just captured.
    await expect.poll(async () => (await readDiagnostics(presenter)).me.publishing).toContain('screen-audio')
    const withAudio = await readDiagnostics(presenter)
    expect(withAudio.me.screenAudio.present, 'the sharer does not think it has captured any sound').toBe(true)
    expect(withAudio.me.screenAudio.readyState).toBe('live')

    // No note when there is sound to share.
    await expect(presenter.locator('#screenAudioNote')).toBeHidden()

    // The viewer gets a live audio element, unmuted, actually carrying sound.
    const expand = viewer.getByRole('button', { name: 'Expand screen share from Ada' })
    await expect(expand).toBeVisible({ timeout: 60_000 })
    const remoteAudio = viewer.locator('#room .participant:not(:has-text("(you)")) audio')
    await expect(remoteAudio).toHaveCount(1, { timeout: 60_000 })
    await expect.poll(() => remoteAudio.evaluate((el) => (el as HTMLAudioElement).muted)).toBe(false)
    await expect
      .poll(() => remoteAudio.evaluate((el) => {
        const track = (el as HTMLAudioElement).srcObject instanceof MediaStream
          ? ((el as HTMLAudioElement).srcObject as MediaStream).getAudioTracks()[0]
          : undefined
        return track?.readyState
      }))
      .toBe('live')
    await expect.poll(() => viewer.evaluate(inbound).then(stats => stats.audioEnergy)).toBeGreaterThan(0)
    const adaMic = viewer.locator('#callAudioActivity .audioSignal', { hasText: 'Ada' })
    await expect(adaMic.locator('.audioSignalState')).toHaveText('Off')
    await expect(adaMic.locator('.audioEnvelope')).toHaveAttribute('d', 'M0 12H128')
    await expect(viewer.locator('#room .participant', { hasText: 'Ada' })).not.toHaveClass(/speaking/)

    // The browser ends the shared tab's sound on its own - a tab switch, on
    // a browser that ties system audio to a shared tab having focus - while
    // the picture keeps going. `MediaStreamTrack.stop()` never fires `ended`
    // (confirmed against this Chromium: readyState moves to "ended" but the
    // event does not fire), which is exactly why `screenTrack`'s own `ended`
    // listener exists for the browser's "Stop sharing" button rather than
    // our own toggle calling it directly - and a synthetic WebAudio track's
    // source cannot be made to end itself the way a real capture's can. So
    // this fires the one event the app's listener actually reacts to, on
    // the exact track object it is sending - found via the sender it was
    // handed to - which is what real display-audio ending looks like from
    // the app's side regardless of why the browser decided to end it.
    await presenter.evaluate(() => {
      const pcs = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs ?? []
      for (const pc of pcs) {
        const sender = pc.getSenders().find((s) => s.track?.kind === 'audio' && s.track.readyState === 'live')
        if (sender?.track) { sender.track.dispatchEvent(new Event('ended')); return }
      }
      throw new Error('no live outbound audio sender found')
    })

    await expect.poll(async () => (await readDiagnostics(presenter)).me.publishing).not.toContain('screen-audio')
    const afterAudioEnded = await readDiagnostics(presenter)
    expect(afterAudioEnded.me.publishing, 'the picture must survive its sound ending on its own').toContain('screen')
    expect(afterAudioEnded.me.screenAudio.present).toBe(false)
    // The note appears once the share is left with no sound.
    await expect(presenter.locator('#screenAudioNote')).toBeVisible()
    // The viewer's picture is untouched; only the sound goes quiet.
    await expect(expand).toBeVisible()
    await expect(remoteAudio).toHaveCount(0, { timeout: 10_000 })

    // Stopping the share removes the picture's advert too, and the viewer's
    // Expand control goes with it.
    await presenter.locator('#toggleScreen').click()
    await expect(presenter.locator('#toggleScreen')).toHaveAttribute('data-on', 'false')
    await expect(presenter.locator('#screenAudioNote')).toBeHidden()
    const stopped = await readDiagnostics(presenter)
    expect(stopped.me.publishing).not.toContain('screen')
    expect(stopped.me.publishing).not.toContain('screen-audio')
    await expect(expand).toBeHidden({ timeout: 10_000 })
  } finally {
    await a.close(); await b.close()
  }
})

test('a listener silences withdrawn screen sound even while its audio is still arriving', async ({ browser, baseURL }) => {
  const sender = await newDeviceContext(browser, baseURL!)
  const receiver = await newDeviceContext(browser, baseURL!)
  try {
    for (const context of [sender, receiver]) {
      await context.addInitScript(() => sessionStorage.setItem('kithmoot.callProfile', '2'))
    }
    await sender.addInitScript(SYNTHETIC_MIC)
    const presenter = await sender.newPage()
    const viewer = await receiver.newPage()
    const link = await createRoom(presenter, baseURL!)
    await open(presenter, link, 'Ada'); await join(presenter); await openCall(presenter)
    await open(viewer, link, 'Rowan'); await join(viewer); await openCall(viewer)
    await turnOnMicrophone(presenter)

    // A second live route carrying a delayed copy of the same microphone.
    await presenter.evaluate(() => {
      const display = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices)
      const { ctx, stream } = (window as unknown as { __syntheticMic: { ctx: AudioContext; stream: MediaStream } }).__syntheticMic
      navigator.mediaDevices.getDisplayMedia = async (options) => {
        const picture = (await display(options)).getVideoTracks()[0]!
        const delay = ctx.createDelay()
        delay.delayTime.value = 0.12
        const delayed = ctx.createMediaStreamDestination()
        ctx.createMediaStreamSource(stream).connect(delay).connect(delayed)
        const track = delayed.stream.getAudioTracks()[0]!
        track.contentHint = 'music'
        return new MediaStream([picture, track])
      }
    })
    await presenter.locator('#toggleScreen').click()
    const audioEnergy = (role: 'mic' | 'screen-audio') => viewer.evaluate(async slot => {
      const pcs = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs
      const receiver = pcs.find(pc => pc.connectionState === 'connected')?.getTransceivers()[slot]?.receiver
      if (!receiver) return 0
      let energy = 0
      for (const report of (await receiver.getStats()).values()) {
        if (report.type === 'inbound-rtp') energy += report.totalAudioEnergy ?? 0
      }
      return energy
    }, SLOT_ORDER.indexOf(role))
    const playing = async () => (await readDiagnostics(viewer)).sounds
      .filter(sound => sound.inDocument && !sound.paused && !sound.muted)
      .map(sound => sound.role).sort()
    await expect.poll(playing, { timeout: 30_000 }).toEqual(['mic', 'screen-audio'])
    await expect.poll(() => audioEnergy('mic')).toBeGreaterThan(0)
    await expect.poll(() => audioEnergy('screen-audio')).toBeGreaterThan(0)
    await chooseCallMore(viewer, 'Connection details…')
    const panel = viewer.getByRole('dialog', { name: 'Connection details' })
    await expect(panel).toContainText('Received audio · 2 streams')
    await expect(panel).toContainText('Playback feeds · Microphone + Shared sound')

    // Withdraw the advert through the app while holding the old RTP sender
    // open, so the listener cannot rely on packets stopping at the same time.
    await presenter.evaluate(() => {
      const pcs = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs
      const sender = pcs.flatMap(pc => pc.getSenders()).find(sender => sender.track?.contentHint === 'music')
      if (!sender?.track) throw new Error('No outgoing screen sound')
      const replaceTrack = sender.replaceTrack.bind(sender)
      sender.replaceTrack = track => track ? replaceTrack(track) : Promise.resolve()
      sender.track.dispatchEvent(new Event('ended'))
    })
    await expect.poll(async () => (await readDiagnostics(viewer)).participants.find(person => person.name === 'Ada')?.tracks
      .map(track => track.split('@')[0])).toEqual(expect.arrayContaining(['mic', 'screen']))
    await expect.poll(async () => (await readDiagnostics(viewer)).participants.find(person => person.name === 'Ada')?.tracks
      .some(track => track.startsWith('screen-audio@'))).toBe(false)
    await expect.poll(playing).toEqual(['mic'])
    const residualEnergy = await audioEnergy('screen-audio')
    await expect.poll(() => audioEnergy('screen-audio')).toBeGreaterThan(residualEnergy)
    await expect(panel.getByText('Playback feeds · Microphone', { exact: true })).toBeVisible()
    await expect(panel).toContainText('Received audio · 2 streams')
  } finally {
    await Promise.all([sender.close(), receiver.close()])
  }
})

test('a screen share with no captured audio still shares video, with a note by the toggle', async ({ browser, baseURL }) => {
  test.skip(!baseURL, 'no baseURL resolved from playwright.config.ts')

  // newDeviceContext already installs the silent SYNTHETIC_SCREEN - the
  // ordinary case for Firefox, Safari, a window share, or an unticked box.
  const a = await newDeviceContext(browser, baseURL!)
  const b = await newDeviceContext(browser, baseURL!)
  try {
    const presenter = await a.newPage(), viewer = await b.newPage()
    const link = await createRoom(presenter, baseURL!)
    await open(presenter, link, 'Ada'); await join(presenter)
    await expect(presenter.locator('#roomArea')).toBeVisible()
    await open(viewer, link, 'Rowan'); await join(viewer)
    await expect(viewer.locator('#roomArea')).toBeVisible()
    await openCall(presenter); await openCall(viewer)

    await presenter.locator('#toggleScreen').click()
    await expect(presenter.locator('#toggleScreen')).toHaveAttribute('data-on', 'true')

    await expect(presenter.locator('#screenAudioNote')).toBeVisible()
    await expect(presenter.locator('#screenAudioNote')).toHaveText(
      'No sound is shared. To share sound, share a browser tab and tick Share tab audio.',
    )

    const noAudio = await readDiagnostics(presenter)
    expect(noAudio.me.publishing).toContain('screen')
    expect(noAudio.me.publishing).not.toContain('screen-audio')
    expect(noAudio.me.screenAudio.present).toBe(false)

    // The share still works: the viewer gets the picture regardless.
    const expand = viewer.getByRole('button', { name: 'Expand screen share from Ada' })
    await expect(expand).toBeVisible({ timeout: 60_000 })
    await expect(viewer.locator('#room .participant:not(:has-text("(you)")) audio')).toHaveCount(0)

    await presenter.locator('#toggleScreen').click()
    await expect(presenter.locator('#screenAudioNote')).toBeHidden()
  } finally {
    await a.close(); await b.close()
  }
})

test('Linux app sound is opt-in and can stop without ending the picture', async ({ browser, baseURL }) => {
  const sender = await newDeviceContext(browser, baseURL!)
  const receiver = await newDeviceContext(browser, baseURL!)
  await sender.addInitScript(() => {
    let receive: ((pcm: Uint8Array | null) => void) | undefined
    let timer: ReturnType<typeof setInterval> | undefined
    const pcm = new Uint8Array(960 * 4)
    const view = new DataView(pcm.buffer)
    for (let frame = 0; frame < 960; frame++) {
      const sample = Math.round(6400 * Math.sin(frame * Math.PI / 30))
      view.setInt16(frame * 4, sample, true)
      view.setInt16(frame * 4 + 2, sample, true)
    }
    Object.assign(window, {
      endLinuxSound: () => receive?.(null),
      kithmootDesktop: {
        platform: 'linux',
        linuxAppAudio: {
          open: async () => {
            timer = setInterval(() => receive?.(pcm), 20)
            return 'Media player'
          },
          stop: () => clearInterval(timer),
          subscribe: (_lease: string, onData: (packet: Uint8Array | null) => void) => {
            receive = onData
            return () => { receive = undefined }
          },
        },
        shareAreaAction: () => {},
        setCallActive: () => {}, setUnread: () => {}, notify: () => {}, onOpenRoom: () => () => {},
      },
    })
  })
  try {
    const presenter = await sender.newPage(), viewer = await receiver.newPage()
    const link = await createRoom(presenter, baseURL!)
    await open(presenter, link, 'Ada'); await join(presenter); await openCall(presenter)
    await open(viewer, link, 'Rowan'); await join(viewer); await openCall(viewer)

    const share = presenter.locator('#toggleScreen')
    const appSound = presenter.locator('#shareLinuxAppAudio')
    const sound = viewer.locator('#room .participant:not(:has-text("(you)")) audio')
    const picture = viewer.getByRole('button', { name: 'Expand screen share from Ada' })
    await expect(appSound).toBeHidden()
    await share.click()
    await expect(picture).toBeVisible({ timeout: 60_000 })
    await expect(sound).toHaveCount(0)
    await expect(appSound).toHaveText('Share app sound')
    await appSound.click()
    await expect(presenter.locator('#screenAudioNote')).toHaveText('Sharing sound from Media player.')
    await expect(sound).toHaveCount(1)
    await expect.poll(() => viewer.evaluate(inbound).then(stats => stats.audioEnergy)).toBeGreaterThan(0)

    await presenter.evaluate(() => (window as unknown as { endLinuxSound(): void }).endLinuxSound())
    await expect(appSound).toHaveText('Share app sound')
    await expect(sound).toHaveCount(0)
    await expect(picture).toBeVisible()

    await appSound.click()
    await expect(sound).toHaveCount(1)
    await appSound.click()
    await expect(sound).toHaveCount(0)
    await expect(picture).toBeVisible()
    await share.click()
    await expect(appSound).toBeHidden()
    await expect(picture).toBeHidden()
  } finally {
    await Promise.all([sender.close(), receiver.close()])
  }
})

test('a desktop sharing area sends only its crop and covers invalid bounds', async ({ browser, baseURL }) => {
  const context = await newDeviceContext(browser, baseURL!)
  await context.addInitScript(() => {
    const w = window as any
    let rect: any = { x: .25, y: .25, width: .5, height: .5 }
    let listener: ((rect: any) => void) | undefined
    w.kithmootDesktop = {
      supportsShareArea: true,
      armShareArea: async () => true,
      shareAreaState: async () => rect,
      shareAreaAction: () => {},
      onShareAreaState: (fn: (rect: any) => void) => { listener = fn; return () => { listener = undefined } },
      setCallActive: () => {}, setUnread: () => {}, notify: () => {}, onOpenRoom: () => () => {},
    }
    w.__areaBounds = (next: any) => { rect = next; listener?.(next) }
    navigator.mediaDevices.getDisplayMedia = async () => {
      const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 480
      const ctx = canvas.getContext('2d')!
      const paint = () => { ctx.fillStyle = 'red'; ctx.fillRect(0, 0, 640, 480); ctx.fillStyle = '#00ff00'; ctx.fillRect(160, 120, 320, 240) }
      paint()
      const timer = setInterval(paint, 33)
      const stream = canvas.captureStream(30)
      w.__rawAreaTrack = stream.getVideoTracks()[0]
      w.__rawAreaTrack.addEventListener('ended', () => clearInterval(timer))
      return stream
    }
  })
  try {
    const page = await context.newPage()
    const link = await createRoom(page, baseURL!)
    await open(page, link, 'Ada'); await join(page)
    await expect(page.locator('#roomArea')).toBeVisible()
    await openCall(page)
    const popped = page.waitForEvent('popup')
    await clickShareArea(page)
    const popup = await popped
    await popup.getByRole('button', { name: 'Start sharing', exact: true }).click()
    await expect(page.locator('#toggleScreen')).toHaveAttribute('data-on', 'true')
    const preview = page.locator('video.screenPreview')
    await expect.poll(() => preview.evaluate((video: HTMLVideoElement) => [video.videoWidth, video.videoHeight])).toEqual([320, 240])
    const pixels = () => preview.evaluate((video: HTMLVideoElement) => {
      const canvas = document.createElement('canvas'); canvas.width = 3; canvas.height = 3
      const ctx = canvas.getContext('2d')!; ctx.drawImage(video, 0, 0, 3, 3)
      return Array.from(ctx.getImageData(0, 0, 3, 3).data).filter((_, i) => i % 4 !== 3)
    })
    await expect.poll(pixels).toEqual(Array.from({ length: 9 }, () => [0, 255, 0]).flat())
    await page.evaluate(() => (window as any).__areaBounds(null))
    // The cover (app/src/share-cover.ts) is a pattern in two dark colours,
    // and nothing of the picture, which here is pure red and pure green.
    await expect.poll(async () => Math.max(...await pixels())).toBeLessThan(60)
    await page.evaluate(() => (window as any).__areaBounds({ x: .25, y: .25, width: .5, height: .5 }))
    await expect.poll(pixels).toEqual(Array.from({ length: 9 }, () => [0, 255, 0]).flat())
    await popup.evaluate(() => { (window.opener as any).__rawAreaTrack = (window as any).__rawAreaTrack })
    await stopSharingFrom(popup)
    await expect(page.locator('#toggleScreen')).toHaveAttribute('data-on', 'false')
    expect(await page.evaluate(() => (window as any).__rawAreaTrack.readyState)).toBe('ended')
  } finally { await context.close() }
})

test('a window or unlabelled share withholds this device\'s own preview and never takes its own stage; a tab share keeps it', async ({ browser, baseURL }) => {
  // Reported from a real call on the Mac desktop app: sharing the KithMoot
  // window put the share on the sharer's own stage, inside itself. The
  // system picker does not say which window was chosen, so any window, and
  // any share with no hint at all, is withheld. See `mayShowItself`.
  const context = await newDeviceContext(browser, baseURL!)
  const viewers = await newDeviceContext(browser, baseURL!)
  await context.addInitScript(() => {
    const w = window as any
    w.__surface = 'window'
    navigator.mediaDevices.getDisplayMedia = async () => {
      const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 480
      const ctx = canvas.getContext('2d')!
      const paint = () => { ctx.fillStyle = '#00ff00'; ctx.fillRect(0, 0, 640, 480) }
      paint()
      const timer = setInterval(paint, 33)
      const stream = canvas.captureStream(30)
      const track = stream.getVideoTracks()[0]!
      track.addEventListener('ended', () => clearInterval(timer))
      const surface = w.__surface
      const settings = track.getSettings.bind(track)
      track.getSettings = () => ({ ...settings(), ...(surface ? { displaySurface: surface } : {}) }) as MediaTrackSettings
      return stream
    }
  })
  try {
    const page = await context.newPage()
    const link = await createRoom(page, baseURL!)
    await open(page, link, 'Ada'); await join(page)
    await expect(page.locator('#roomArea')).toBeVisible()
    await openCall(page)
    const viewer = await viewers.newPage()
    await open(viewer, link, 'Bob'); await join(viewer)
    await openCall(viewer)
    const preview = page.locator('video.screenPreview')
    const guarded = () => preview.evaluate((v: HTMLVideoElement) => v.classList.contains('selfMirrorGuard') && v.srcObject === null)
    for (const surface of ['window', undefined, 'monitor']) {
      await page.evaluate(next => { (window as any).__surface = next }, surface)
      await page.locator('#toggleScreen').click()
      await expect(page.locator('#toggleScreen')).toHaveAttribute('data-on', 'true')
      await expect.poll(guarded, { message: `${surface ?? 'no hint'}: own preview withheld` }).toBe(true)
      if (surface === 'window') {
        await expect(page.getByRole('button', { name: 'Share active · Local preview paused' })).toBeDisabled()
        const received = viewer.locator('#room .participant[data-self="false"] video.screenPreview')
        await expect.poll(() => received.evaluate((video: HTMLVideoElement) => {
          if (video.readyState < 2) return 0
          const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1
          const context = canvas.getContext('2d')!
          context.drawImage(video, 0, 0, 1, 1)
          return context.getImageData(0, 0, 1, 1).data[1]
        })).toBeGreaterThan(200)
      }
      await page.locator('#toggleScreen').click()
      await expect(page.locator('#toggleScreen')).toHaveAttribute('data-on', 'false')
    }
    await page.evaluate(() => { (window as any).__surface = 'browser' })
    await page.locator('#toggleScreen').click()
    await expect(page.locator('#toggleScreen')).toHaveAttribute('data-on', 'true')
    await expect.poll(guarded).toBe(false)
    await expect.poll(() => preview.evaluate((v: HTMLVideoElement) => v.videoWidth)).toBeGreaterThan(0)
  } finally { await Promise.all([context.close(), viewers.close()]) }
})

test('a full-screen area withholds this device\'s own live preview to avoid a mirror, and restores it once the area shrinks', async ({ browser, baseURL }) => {
  // Reported from a real call: an area sized to the whole screen captures
  // the display it sits on, and this device's own preview tile of its own
  // share - visible on that same display - was captured inside its own
  // capture. See `applySelfMirrorGuard` and `self-mirror-guard.ts`.
  const context = await newDeviceContext(browser, baseURL!)
  await context.addInitScript(() => {
    const w = window as any
    let rect: any = { x: 0, y: 0, width: 1, height: 1 }
    let listener: ((rect: any) => void) | undefined
    w.kithmootDesktop = {
      supportsShareArea: true,
      armShareArea: async () => true,
      shareAreaState: async () => rect,
      shareAreaAction: () => {},
      onShareAreaState: (fn: (rect: any) => void) => { listener = fn; return () => { listener = undefined } },
      setCallActive: () => {}, setUnread: () => {}, notify: () => {}, onOpenRoom: () => () => {},
    }
    w.__areaBounds = (next: any) => { rect = next; listener?.(next) }
    navigator.mediaDevices.getDisplayMedia = async () => {
      const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 480
      canvas.getContext('2d')!.fillRect(0, 0, 640, 480)
      const stream = canvas.captureStream(30)
      w.__rawAreaTrack = stream.getVideoTracks()[0]
      return stream
    }
  })
  try {
    const page = await context.newPage()
    const link = await createRoom(page, baseURL!)
    await open(page, link, 'Ada'); await join(page)
    await expect(page.locator('#roomArea')).toBeVisible()
    await openCall(page)
    const popped = page.waitForEvent('popup')
    await clickShareArea(page)
    const popup = await popped
    await popup.getByRole('button', { name: 'Start sharing', exact: true }).click()
    await expect(page.locator('#toggleScreen')).toHaveAttribute('data-on', 'true')
    const preview = page.locator('video.screenPreview')
    // Withheld while the area covers the whole display: no live picture
    // behind the notice, which is exactly what stops the recursion.
    await expect.poll(() => preview.evaluate((v: HTMLVideoElement) => v.classList.contains('selfMirrorGuard'))).toBe(true)
    await expect.poll(() => preview.evaluate((v: HTMLVideoElement) => v.srcObject === null)).toBe(true)
    // Shrinking the area to an ordinary crop is no longer a whole-display
    // capture, and restores the live preview.
    await page.evaluate(() => (window as any).__areaBounds({ x: .25, y: .25, width: .5, height: .5 }))
    await expect.poll(() => preview.evaluate((v: HTMLVideoElement) => v.classList.contains('selfMirrorGuard'))).toBe(false)
    await expect.poll(() => preview.evaluate((v: HTMLVideoElement) => v.srcObject !== null)).toBe(true)
    await popup.evaluate(() => { (window.opener as any).__rawAreaTrack = (window as any).__rawAreaTrack })
    await stopSharingFrom(popup)
    await expect(page.locator('#toggleScreen')).toHaveAttribute('data-on', 'false')
  } finally { await context.close() }
})

test('cancelling an area chooser stops screen and audio returned afterwards', async ({ browser, baseURL }) => {
  const context = await newDeviceContext(browser, baseURL!)
  await context.addInitScript(() => {
    const w = window as any
    w.kithmootDesktop = {
      supportsShareArea: true,
      armShareArea: async () => true,
      shareAreaState: async () => ({ x: .25, y: .25, width: .5, height: .5 }),
      shareAreaAction: () => {}, onShareAreaState: () => () => {},
      setCallActive: () => {}, setUnread: () => {}, notify: () => {}, onOpenRoom: () => () => {},
    }
    navigator.mediaDevices.getDisplayMedia = () => new Promise(resolve => {
      // Keep the synthetic sources in the owner: closing the popup must not
      // itself end them and hide a leak in the application's cancellation.
      const owner = window.opener as any
      const canvas = owner.document.createElement('canvas')
      canvas.width = 32; canvas.height = 32
      canvas.getContext('2d').fillRect(0, 0, 32, 32)
      const audio = new owner.AudioContext()
      const destination = audio.createMediaStreamDestination()
      const stream = canvas.captureStream(1)
      stream.addTrack(destination.stream.getAudioTracks()[0])
      owner.__lateAreaTracks = stream.getTracks()
      owner.__lateAreaAudio = audio
      owner.__resolveAreaCapture = () => resolve(stream)
    })
  })
  try {
    const page = await context.newPage()
    const link = await createRoom(page, baseURL!)
    await open(page, link, 'Ada'); await join(page)
    await expect(page.locator('#roomArea')).toBeVisible()
    await openCall(page)
    const popped = page.waitForEvent('popup')
    await clickShareArea(page)
    const popup = await popped
    await popup.getByRole('button', { name: 'Start sharing', exact: true }).click()
    await expect.poll(() => page.evaluate(() => (window as any).__lateAreaTracks?.map((t: MediaStreamTrack) => t.readyState))).toEqual(['live', 'live'])
    await popup.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect.poll(() => popup.isClosed()).toBe(true)
    await page.evaluate(() => (window as any).__resolveAreaCapture())
    await expect.poll(() => page.evaluate(() => (window as any).__lateAreaTracks.map((t: MediaStreamTrack) => t.readyState))).toEqual(['ended', 'ended'])
    await expect(page.locator('#toggleScreen')).toHaveAttribute('data-on', 'false')
    await page.evaluate(() => (window as any).__lateAreaAudio.close())
  } finally { await context.close() }
})
