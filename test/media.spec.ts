import { test, expect, type Browser, type Page } from '@playwright/test'
import { openRoomUrl, withRelays } from './relays.js'
import { createRoom, expectToSeeAndHear, inbound, joinWithMedia, newDeviceContext, offerPairing, open, openCall, openCallEffects, leaveRoom, remoteAudioCount, remotePictures, startSlowAckRelay, turnOnMedia, chooseCallMore, join } from './browser.js'

/**
 * Can you actually see and hear the other person?
 *
 * e2e.spec.ts answers a different question - whether the roster groups two
 * devices of one person into one tile - and it answers it well. But it asks
 * nothing about media, and on 29 August 2026 that gap hid the worst bug this
 * project has had: WebRTC negotiated, ICE connected, frames decoded at 20fps
 * on both sides, and **not one `<video>` or `<audio>` element ever reached
 * the page**. A room where everybody is present, correctly grouped, and
 * completely invisible and silent. 686 unit tests were green throughout.
 *
 * The cause was a subscription that went nowhere: the mesh does not exist
 * until `join()` builds it, and `RoomSession.onRemoteTrack` used to forward
 * straight to it, so subscribing first - which is what the app does, and the
 * only order with no window for a track to arrive unheard - returned a no-op
 * and dropped every track for the life of the call. A unit test now covers
 * that specific hole (session.test.ts), but a unit test could not have found
 * it, because nothing was wrong with any unit. What was wrong was the whole
 * path, end to end, in a real browser.
 *
 * So these assertions are deliberately made from the far end of that path -
 * the pixels and the samples, never the plumbing:
 *
 *   see  - `framesDecoded` rising AND the `<video>` element's own pixels,
 *          sampled off a canvas, non-flat and CHANGING between two samples.
 *          A black box that decodes frames is still a black box, and a
 *          frozen last frame is not a call.
 *   hear - `totalAudioEnergy` above zero, which Chromium only reports for
 *          audio that reached a sink. An `<audio>` element nobody attached
 *          reports exactly zero, which is how the silent room looked.
 *
 * Real public relays and real synthetic media, like e2e.spec.ts, and out of
 * `npm test` for the same reason: it inherits real relay weather.
 */

test('two people in a room can see and hear each other', async ({ browser, baseURL }, testInfo) => {
  test.skip(!baseURL, 'no baseURL resolved from playwright.config.ts')

  const contextA = await newDeviceContext(browser, baseURL!)
  const contextB = await newDeviceContext(browser, baseURL!)
  try {
    await contextA.addInitScript(() => {
      const captures: MediaStream[] = []
      Object.assign(window, { __testCaptures: captures })
      const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
      navigator.mediaDevices.getUserMedia = async constraints => {
        const stream = await original(constraints)
        captures.push(stream)
        return stream
      }
    })
    const pageA = await contextA.newPage()
    const pageB = await contextB.newPage()
    for (const page of [pageA, pageB]) await page.setViewportSize({ width: 1440, height: 900 })

    const url = await createRoom(pageA, baseURL!)
    await joinWithMedia(pageA, url, 'Ada')
    await open(pageB, url, 'Bob')
    // A plain link offers no media at the door: in first, then on.
    await expect(pageB.locator('#joinMediaChoice')).toBeHidden()
    await join(pageB)
    await expect(pageB.locator('#roomArea')).toBeVisible()
    await turnOnMedia(pageB)

    // Both directions. A one-way call is a bug that has shipped before in
    // other projects precisely because only one side was ever asserted.
    await expectToSeeAndHear(pageA, 'Ada')
    await expectToSeeAndHear(pageB, 'Bob')

    // A desktop browser sends its camera's own shape, here the 4:3 test
    // camera, including the no-effects fast path; only a phone held upright
    // crops to portrait (call-layout.spec.ts). Assert decoded dimensions at
    // the receiving end, not preview styling.
    for (const page of [pageA, pageB]) {
      const video = page.locator('#room .participant[data-self="false"] video:not(.screenPreview)').first()
      await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.videoWidth / v.videoHeight)).toBeCloseTo(4 / 3, 3)
    }

    await openCallEffects(pageA, 'Background')
    await pageA.locator('#effectModes button[data-mode="off"]').click()
    await expect(pageA.locator('#effectMode')).toHaveText('off')
    await pageA.keyboard.press('Escape')
    await expect.poll(() => pageB.locator('#room .participant[data-self="false"] video:not(.screenPreview)').first()
      .evaluate((v: HTMLVideoElement) => v.videoWidth / v.videoHeight)).toBeCloseTo(4 / 3, 3)
    await expectToSeeAndHear(pageB, 'Bob')

    // Laptop faces must be readable and the chat tools must remain separate.
    // Your own picture is the exception on purpose: in a call of two it
    // floats small over the other person (app/src/call-stage.ts), as it does
    // in any phone call app, and has its own floor.
    for (const tile of await pageA.locator('#room .participant[data-floating]').all()) {
      expect((await tile.boundingBox())!.width, 'your own floating picture is smaller than a readable thumbnail').toBeGreaterThanOrEqual(160)
    }
    for (const tile of await pageA.locator('#room .participant:has(video):not([data-floating])').all()) {
      const bounds = (await tile.boundingBox())!
      expect(bounds.width, 'a participant video is still a tiny thumbnail').toBeGreaterThanOrEqual(256)
      const video = (await tile.locator('video').first().boundingBox())!
      expect(video.height).toBeGreaterThanOrEqual(160)
    }
    // The tools row shows only when it has something in it (Next unread,
    // Back to results); when it shows, it must sit above the chat.
    const tools = await pageA.locator('.conversationTools').boundingBox()
    const chat = (await pageA.locator('#chatViewport').boundingBox())!
    if (tools && tools.height > 0) expect(tools.y + tools.height, 'conversation tools overlap the chat').toBeLessThanOrEqual(chat.y + 1)
    await pageA.screenshot({ path: testInfo.outputPath('desktop-readable-call.png') })

    // Model capture being ended by the OS, independently of the still-live
    // canvas and Web Audio outputs. Foreground recovery must restore actual
    // moving pictures and audio at the other participant.
    await pageA.evaluate(() => {
      const streams = (window as unknown as { __testCaptures: MediaStream[] }).__testCaptures
      streams.forEach(stream => stream.getTracks().forEach(track => track.stop()))
      window.dispatchEvent(new Event('focus'))
    })
    await expect.poll(() => pageA.evaluate(() =>
      (window as unknown as { __testCaptures: MediaStream[] }).__testCaptures.length,
    )).toBeGreaterThanOrEqual(4)
    // A reopened camera is blurred whole until the background effect has
    // seen the new source (see `useCamera` in video-pipeline.ts), which is a
    // flat picture by design. Wait that out rather than sampling inside it.
    await expect.poll(async () => (await pageB.evaluate(remotePictures))[0]?.spread ?? 0, {
      message: "Bob's picture of Ada never came back from the camera reopening", timeout: 30_000,
    }).toBeGreaterThan(3)
    await expectToSeeAndHear(pageB, 'Bob')
    const recoveredEnergy = (await pageB.evaluate(inbound)).audioEnergy
    await expect.poll(async () => (await pageB.evaluate(inbound)).audioEnergy).toBeGreaterThan(recoveredEnergy)
    await expect(pageA.locator('#toggleMic')).toHaveAttribute('data-on', 'true')
    await expect(pageA.locator('#toggleCamera')).toHaveAttribute('data-on', 'true')

    // WebKit can retain a connected receiver element but pause it during a
    // peer rebuild. The reconciliation loop must resume that state too.
    const remoteVideo = pageA.locator('#room .participant:not(:has-text("(you)")) video').first()
    // Paused, and proved paused by its own event: reading `paused` back
    // afterwards raced the very loop under test, which on a slow machine had
    // already resumed it.
    expect(await remoteVideo.evaluate(video => new Promise<boolean>(resolve => {
      const el = video as HTMLVideoElement
      el.addEventListener('pause', () => resolve(true), { once: true })
      el.pause()
      setTimeout(() => resolve(el.paused), 1000)
    }))).toBe(true)
    await expect.poll(() => remoteVideo.evaluate(video => !(video as HTMLVideoElement).paused), {
      message: 'a connected but paused receiver was not resumed', timeout: 10_000,
    }).toBe(true)

    // A rapid route rebuild can leave Chromium decoding a receiver after its
    // media element was lost. Remove the sink to model that browser edge;
    // the receiver reconciliation must put the live picture back.
    await pageA.locator('#room .participant:not(:has-text("(you)")) video').first().evaluate(element => {
      const video = element as HTMLVideoElement
      // Model a browser-issued receiver id distinct from the sender advert,
      // while retaining the already established receiver-to-slot binding.
      const track = (video.srcObject as MediaStream).getVideoTracks()[0]!
      Object.defineProperty(track, 'id', { value: `receiver-${track.id}`, configurable: true })
      video.pause(); video.remove()
    })
    await expect.poll(async () => (await pageA.evaluate(remotePictures)).length, {
      message: 'a live receiver whose video element disappeared was not restored', timeout: 10_000,
    }).toBeGreaterThan(0)
    await expect.poll(() => pageA.locator('#room .participant:not(:has-text("(you)")) video').first().evaluate(video => !(video as HTMLVideoElement).paused), {
      message: 'the restored receiver must resume playback', timeout: 10_000,
    }).toBe(true)
    await expectToSeeAndHear(pageA, 'Ada after receiver recovery')

    // And you are in the room too: your own picture sits in your own tile
    // in the grid, beside everybody else's, not only in the preview strip
    // above the toggles. The preview strip is for before you join.
    const ownTile = pageA.locator('#room .participant', { hasText: '(you)' })
    await expect(ownTile.locator('video'), "Ada's own picture is not in her tile").toHaveCount(1)
    await expect(ownTile.locator('video')).toHaveClass(/localCameraPreview/)
    await expect.poll(() => ownTile.locator('video').evaluate(video => getComputedStyle(video).transform))
      .toMatch(/^matrix\(-1, 0, 0, 1,/)
    await expect(pageA.locator('#room .participant:not(:has-text("(you)")) video').first()).not.toHaveClass(/localCameraPreview/)
    await expect(pageA.locator('#local video')).toHaveCount(0)
  } finally {
    await contextA.close()
    await contextB.close()
  }
})

test('a nearby device can silence feedback without losing its camera', async ({ browser, baseURL }) => {
  test.skip(!baseURL, 'no baseURL resolved from playwright.config.ts')

  const laptop = await newDeviceContext(browser, baseURL!)
  const phone = await newDeviceContext(browser, baseURL!)
  try {
    const pageLaptop = await laptop.newPage()
    const pagePhone = await phone.newPage()
    const url = await createRoom(pageLaptop, baseURL!, undefined, 'Laptop')

    await joinWithMedia(pageLaptop, url, 'Laptop')
    // This deliberately uses the ordinary invitation, reproducing the easy
    // mistake that pairing-only suppression cannot recognise.
    await joinWithMedia(pagePhone, url, 'Phone')
    await expectToSeeAndHear(pageLaptop, 'Laptop')
    await expectToSeeAndHear(pagePhone, 'Phone')

    // The switch is folded under "Two devices, mirror, agents" in the call controls.
    await chooseCallMore(pagePhone, 'Use beside another device')
    await expect(pagePhone.locator('#toggleCompanion')).toHaveAttribute('aria-pressed', 'true')
    await expect(pagePhone.locator('#toggleMic')).toHaveAttribute('data-on', 'false')
    await expect(pagePhone.locator('#toggleCamera')).toHaveAttribute('data-on', 'true')
    await expect(pagePhone.locator('#companionNote')).toBeVisible()
    await expect.poll(() => pagePhone.locator('#room audio').evaluateAll(audio =>
      audio.length > 0 && audio.every(el => (el as HTMLAudioElement).muted),
    )).toBe(true)

    // The laptop still receives a live picture from the silenced phone.
    await expect.poll(async () => (await pageLaptop.evaluate(remotePictures)).length).toBeGreaterThan(0)

    // Choosing the microphone again is the obvious way out. It restores this
    // device as a complete call endpoint rather than leaving two active modes.
    await pagePhone.locator('#toggleMic').click()
    await expect(pagePhone.locator('#toggleCompanion')).toHaveAttribute('aria-pressed', 'false')
    await expect(pagePhone.locator('#toggleMic')).toHaveAttribute('data-on', 'true')
    await expect(pagePhone.locator('#companionNote')).toBeHidden()
    await expect.poll(() => pagePhone.locator('#room audio').evaluateAll(audio =>
      audio.some(el => !(el as HTMLAudioElement).muted),
    )).toBe(true)
  } finally {
    await laptop.close()
    await phone.close()
  }
})

/**
 * Sharing a screen must not cost you your face.
 *
 * A device with its camera on that starts a screen share sends a SECOND
 * video track, and the room used to hang both on one `<video>` per device,
 * keyed by tag - so the screen share silently replaced the camera on
 * everybody else's screen. Two tracks decoding and one picture visible.
 * This is also the shape of the project's own headline claim (a laptop
 * sharing a screen beside a phone holding a camera), one device short of it.
 */
async function verifyShareStop(browser: Browser, baseURL: string, bothSharing: boolean): Promise<void> {
  const contextA = await newDeviceContext(browser, baseURL)
  const contextB = await newDeviceContext(browser, baseURL)
  try {
    const pageA = await contextA.newPage()
    const pageB = await contextB.newPage()

    const url = await createRoom(pageA, baseURL)
    await joinWithMedia(pageA, url, 'Ada')
    await joinWithMedia(pageB, url, 'Bob')

    await expect
      .poll(async () => (await pageB.evaluate(remotePictures)).length, { timeout: 90_000 })
      .toBe(1)

    await pageA.locator('#toggleScreen').click()
    await expect(pageA.locator('#toggleScreen')).toHaveAttribute('data-on', 'true')
    await expect(pageA.locator('#toggleScreen')).toHaveAttribute('aria-label', 'Stop screen sharing')
    await expect(pageA.locator('#toggleScreen .callFull')).toHaveText('Stop sharing')

    // Two inbound video streams, and - the part that regressed - two
    // pictures on screen rather than one that got overwritten.
    await expect
      .poll(async () => (await pageB.evaluate(inbound)).videoStreams, {
        message: 'the screen share never reached Bob as a second stream',
        timeout: 90_000,
      })
      .toBe(2)

    await expect
      .poll(async () => (await pageB.evaluate(remotePictures)).length, {
        message: 'the screen share replaced the camera instead of joining it',
        timeout: 90_000,
      })
      .toBe(2)

    const pictures = await pageB.evaluate(remotePictures)
    for (const picture of pictures) {
      expect(picture.spread, 'one of the two pictures is a flat colour').toBeGreaterThan(3)
    }

    const remoteShare = pageB.locator('#room .participant[data-self="false"] video.screenPreview')
    const otherShare = pageA.locator('#room .participant[data-self="false"] video.screenPreview')
    if (bothSharing) {
      await pageB.locator('#toggleScreen').click()
      await expect(otherShare).toBeVisible()
    }

    await remoteShare.evaluate((video: HTMLVideoElement, direction) => {
      const track = (video.srcObject as MediaStream).getVideoTracks()[0]
      const { __pcs } = window as unknown as { __pcs: RTCPeerConnection[] }
      for (const pc of __pcs) {
        const transceiver = pc.getTransceivers().find(value => value.receiver.track === track)
        if (!transceiver) continue
        pc.addEventListener('signalingstatechange', () => {
          if (pc.signalingState === 'stable' && transceiver.currentDirection === direction) {
            document.documentElement.dataset.testShareAtStop = video.isConnected ? 'retained' : 'removed'
          }
        })
        return
      }
      throw new Error('The remote screen preview has no receiver')
    }, bothSharing ? 'sendonly' : 'inactive')
    await pageA.locator('#toggleScreen').click()
    await expect(pageA.locator('#toggleScreen')).toHaveAttribute('data-on', 'false')
    await expect(pageA.locator('#toggleScreen')).toHaveAttribute('aria-label', 'Screen share')
    await expect(pageB.locator('html')).toHaveAttribute('data-test-share-at-stop', 'removed')
    await expect(remoteShare).toHaveCount(0)
    await expect.poll(async () => (await pageB.evaluate(remotePictures)).length).toBe(1)
    if (bothSharing) {
      const at = await otherShare.evaluate((video: HTMLVideoElement) => video.currentTime)
      await expect.poll(() => otherShare.evaluate((video: HTMLVideoElement) => video.currentTime)).toBeGreaterThan(at)
    }
  } finally {
    await contextA.close()
    await contextB.close()
  }
}

test('a screen share arrives alongside the camera, not instead of it', async ({ browser, baseURL }) => {
  test.skip(!baseURL, 'no baseURL resolved from playwright.config.ts')
  await verifyShareStop(browser, baseURL!, false)
})

test('a one-way screen stop clears that preview while the other share continues', async ({ browser, baseURL }) => {
  test.skip(!baseURL, 'no baseURL resolved from playwright.config.ts')
  await verifyShareStop(browser, baseURL!, true)
})

/**
 * The claim on the tin, with media in it.
 *
 * "Bring a phone for camera and mic and a laptop for a screen share, and
 * everyone else sees ONE participant with three tracks, not two strangers."
 * e2e.spec.ts proves the grouping - one tile, two devices, one badge - and
 * proves it well, but it proves it about LABELS. Nothing until now asserted
 * that the two devices of that one person actually deliver two live pictures
 * to the person watching, which is the difference between the claim and a
 * caption.
 *
 * So: Ada's laptop shares a screen, Ada's phone carries the camera, and the
 * assertion is made from Cara's screen - one tile, two pictures, both moving.
 */
test('two cameras of one person are two equal angles in their tile, for everyone', async ({ browser, baseURL }) => {
  test.skip(!baseURL, 'no baseURL resolved from playwright.config.ts')
  const laptop = await newDeviceContext(browser, baseURL!)
  const phone = await newDeviceContext(browser, baseURL!)
  const watcher = await newDeviceContext(browser, baseURL!)
  try {
    const pageLaptop = await laptop.newPage()
    const pagePhone = await phone.newPage()
    const pageCara = await watcher.newPage()
    const url = await createRoom(pageLaptop, baseURL!)
    await open(pageLaptop, url, 'Ada')
    await join(pageLaptop)
    await expect(pageLaptop.locator('#roomArea')).toBeVisible()
    await turnOnMedia(pageLaptop)
    const pairUrl = await offerPairing(pageLaptop)
    await Promise.all([open(pagePhone, pairUrl, 'Ada'), pageLaptop.getByRole('button', { name: 'Add device', exact: true }).click()])
    await join(pagePhone)
    await expect(pagePhone.locator('#roomArea')).toBeVisible()
    await openCall(pagePhone)
    await pagePhone.locator('#toggleCamera').click()
    await expect(pagePhone.locator('#toggleCamera')).toHaveAttribute('data-on', 'true')
    await open(pageCara, url, 'Cara')
    await join(pageCara)
    await expect(pageCara.locator('#roomArea')).toBeVisible()
    await turnOnMedia(pageCara)

    // Both angles, each half of the tile and side by side or stacked, never
    // one in the corner of the other: for the third person, and for Ada's own
    // laptop, whose own tile holds its camera and the phone's.
    for (const [page, who] of [[pageCara, 'Cara'], [pageLaptop, 'the laptop']] as const) {
      await expect.poll(async () => page.evaluate(() => {
        const tile = Array.from(document.querySelectorAll('#room .participant'))
          .find(box => box.querySelectorAll(':scope > .media > video:not(.screenPreview)').length >= 2)
        if (!tile) return 'no tile with two cameras'
        const box = tile.getBoundingClientRect()
        const [a, b] = Array.from(tile.querySelectorAll(':scope > .media > video:not(.screenPreview)')).map(video => video.getBoundingClientRect())
        const half = (side: number, whole: number) => Math.abs(side - whole / 2) <= 4
        const across = half(a!.width, box.width) && half(b!.width, box.width) && Math.abs(a!.height - box.height) <= 4 && Math.abs(b!.height - box.height) <= 4 && b!.left >= a!.right - 4
        const stacked = half(a!.height, box.height) && half(b!.height, box.height) && Math.abs(a!.width - box.width) <= 4 && Math.abs(b!.width - box.width) <= 4 && b!.top >= a!.bottom - 4
        return across || stacked ? 'two equal angles' : `a ${Math.round(a!.width)}x${Math.round(a!.height)}, b ${Math.round(b!.width)}x${Math.round(b!.height)} in ${Math.round(box.width)}x${Math.round(box.height)}`
      }), { message: `${who} sees Ada's two cameras as two equal angles`, timeout: 90_000 }).toBe('two equal angles')
    }
  } finally {
    await Promise.all([laptop.close(), phone.close(), watcher.close()])
  }
})

test('one person on two devices delivers two live pictures to everybody else', async ({
  browser,
  baseURL,
}) => {
  test.skip(!baseURL, 'no baseURL resolved from playwright.config.ts')

  const laptop = await newDeviceContext(browser, baseURL!)
  const phone = await newDeviceContext(browser, baseURL!)
  const watcher = await newDeviceContext(browser, baseURL!)
  try {
    const pageLaptop = await laptop.newPage()
    const pagePhone = await phone.newPage()
    const pageCara = await watcher.newPage()

    const url = await createRoom(pageLaptop, baseURL!)

    // The laptop: a screen share and nothing else. It goes in first, and it
    // has to: both the screen-share button and the pass for a second device
    // are inside the room now, and the offer lives only as long as the page
    // that made it, so this page stays put from here on.
    await open(pageLaptop, url, 'Ada')
    await join(pageLaptop)
    await expect(pageLaptop.locator('#roomArea')).toBeVisible()
    await openCall(pageLaptop)
    await pageLaptop.locator('#toggleScreen').click()
    await expect(pageLaptop.locator('#toggleScreen')).toHaveAttribute('data-on', 'true')
    const pairUrl = await offerPairing(pageLaptop)

    // The phone: a separate context, so separate localStorage - it opens the
    // PAIRING link and becomes a second device of Ada rather than a second
    // Ada. Camera and mic, as a phone would, turned on once it is in.
    await Promise.all([open(pagePhone, pairUrl, 'Ada'), pageLaptop.getByRole('button', { name: 'Add device', exact: true }).click()])
    await join(pagePhone)
    await expect(pagePhone.locator('#roomArea')).toBeVisible()
    await turnOnMedia(pagePhone)

    // Cara: somebody else entirely, and the only screen that matters here.
    await open(pageCara, url, 'Cara')
    await join(pageCara)
    await expect(pageCara.locator('#roomArea')).toBeVisible()
    await turnOnMedia(pageCara)

    // One person, two devices - the grouping e2e.spec.ts guards, restated
    // here only because the media assertion below is meaningless without it.
    const grouped = pageCara.locator('#room .participant.linked')
    await expect(grouped).toHaveCount(1, { timeout: 90_000 })
    await expect(grouped.locator('h3')).toContainText('2 devices')

    // Both devices receive Cara's audio, but exactly one may play it: two
    // nearby speakers feeding one live mic is the feedback loop this paired-
    // device role exists to break. Claims use Nostr's whole-second clock, so
    // devices opened inside one second may tie; which one wins that tie is
    // immaterial as long as only one monitor is live.
    await expect.poll(() => pageLaptop.locator('#room audio').count(), { timeout: 60_000 }).toBeGreaterThan(0)
    await expect.poll(() => pagePhone.locator('#room audio').count(), { timeout: 60_000 }).toBeGreaterThan(0)
    await expect.poll(async () => {
      const [laptopLive, phoneLive] = await Promise.all([
        pageLaptop.locator('#room audio').evaluateAll(audio => audio.some(el => !(el as HTMLAudioElement).muted)),
        pagePhone.locator('#room audio').evaluateAll(audio => audio.some(el => !(el as HTMLAudioElement).muted)),
      ])
      return Number(laptopLive) + Number(phoneLive)
    }).toBe(1)

    // Explicitly choose the phone, then stop and restart the laptop share.
    // Sharing must not take the listening role, including with no local mic.
    await pagePhone.evaluate(() => (document.getElementById('listenHere') as HTMLButtonElement).click())
    await expect(pagePhone.locator('#monitorIndicator')).toHaveText('Sound plays on this device.')
    await pageLaptop.locator('#toggleScreen').click()
    await pageLaptop.locator('#toggleScreen').click()
    await expect(pageLaptop.locator('#toggleScreen')).toHaveAttribute('data-on', 'true')
    await expect(pagePhone.locator('#monitorIndicator')).toHaveText('Sound plays on this device.')
    await expect(pageLaptop.locator('#monitorIndicator')).toContainText('other device')

    // A listening-only device retains its explicit choice without a local
    // track. The sound alone is the deliberate split, behind More (3 December
    // 2026); the line's own control would bring the microphone too.
    await pageLaptop.locator('#toggleScreen').click()
    await pageLaptop.locator('#callExtras').click()
    await pageLaptop.locator('#callMoreMenu [data-action="listenHere"]').click()
    await expect(pageLaptop.locator('#monitorIndicator')).toHaveText('Sound plays on this device.')
    await pageLaptop.locator('#toggleScreen').click()
    await expect(pageLaptop.locator('#monitorIndicator')).toHaveText('Sound plays on this device.')

    // The phone filming Ada, seen on her laptop, is her self-view: mirrored
    // there like a mirror, and the right way round for everybody else.
    await expect(pageLaptop.locator('#room video.ownCameraView')).toHaveCount(1, { timeout: 60_000 })
    expect(await pageLaptop.locator('#room video.ownCameraView').evaluate(video => getComputedStyle(video).transform)).toBe('matrix(-1, 0, 0, 1, 0, 0)')
    await expect(pageCara.locator('video.ownCameraView')).toHaveCount(0)

    // And the part nothing checked before: TWO live pictures, in that one
    // tile, from that one person.
    await expect
      .poll(async () => (await pageCara.evaluate(remotePictures)).length, {
        message: "Cara sees fewer than two pictures from Ada's two devices",
        timeout: 90_000,
      })
      .toBe(2)

    // Both paired devices must also display their own other camera/share.
    for (const page of [pageLaptop, pagePhone]) {
      const own = page.locator('#room .participant:has-text("(you)") video')
      await expect(own).toHaveCount(2)
      await expect.poll(() => own.evaluateAll(elements => elements.every(element => {
        const video = element as HTMLVideoElement
        return video.readyState >= 2 && video.videoWidth > 0 && !video.paused
      })), { message: 'our other device picture is missing', timeout: 60_000 }).toBe(true)
      const firstFrames = await own.evaluateAll(elements => elements.map(element => (element as HTMLVideoElement).getVideoPlaybackQuality().totalVideoFrames))
      await expect.poll(() => own.evaluateAll((elements, previous) => elements.every((element, index) =>
        (element as HTMLVideoElement).getVideoPlaybackQuality().totalVideoFrames > previous[index]!), firstFrames),
        { message: 'our other device picture is not advancing' }).toBe(true)
      await expect.poll(() => page.locator('#room .participant:has-text("(you)") audio').evaluateAll(elements =>
        elements.every(element => (element as HTMLAudioElement).muted)),
        { message: 'our other microphone must stay muted here' }).toBe(true)
    }

    const first = await pageCara.evaluate(remotePictures)
    for (const picture of first) {
      expect(picture.spread, 'one of the two pictures is a flat colour').toBeGreaterThan(3)
    }

    await pageCara.waitForTimeout(3000)
    const second = await pageCara.evaluate(remotePictures)
    expect(
      second.some((p, i) => p.hash !== first[i]!.hash),
      'neither picture is moving',
    ).toBe(true)
  } finally {
    await laptop.close()
    await phone.close()
    await watcher.close()
  }
})

/**
 * Most people join a call with their camera and microphone off and turn
 * things on later, so a device with nothing to send is not an edge case -
 * it is the common one.
 *
 * It used to get nothing at all. A connection with no transceivers produces
 * an offer with no m-lines, which negotiates nothing and gathers no
 * candidates, so both sides ended `closed` and the route ladder escalated a
 * pair that was never going to connect through assist and forwarder to TURN.
 * The room then stayed broken after the person turned their camera on,
 * because the peers had been closed and were never rebuilt.
 */
test('somebody who joins with nothing on still sees and hears the room', async ({
  browser,
  baseURL,
}) => {
  test.skip(!baseURL, 'no baseURL resolved from playwright.config.ts')

  const speaking = await newDeviceContext(browser, baseURL!)
  const listening = await newDeviceContext(browser, baseURL!)
  try {
    const pageAda = await speaking.newPage()
    const pageBob = await listening.newPage()

    const url = await createRoom(pageAda, baseURL!)
    await joinWithMedia(pageAda, url, 'Ada')

    // Bob brings nothing at all.
    await open(pageBob, url, 'Bob')
    await join(pageBob)
    await expect(pageBob.locator('#roomArea')).toBeVisible()

    await expectToSeeAndHear(pageBob, 'Bob (who brought nothing)')

    // And he is a full participant, not a spectator: turning his camera on
    // has to reach Ada, on the connection that was built without it. He
    // brought nothing, so this is the first time he has opened the call.
    await openCall(pageBob)
    await pageBob.locator('#toggleCamera').click()
    await expect(pageBob.locator('#toggleCamera')).toHaveAttribute('data-on', 'true')
    await expect
      .poll(async () => (await pageAda.evaluate(remotePictures)).length, {
        message: "Bob's camera never reached Ada after he turned it on",
        timeout: 90_000,
      })
      .toBe(1)
  } finally {
    await speaking.close()
    await listening.close()
  }
})

/**
 * Turning a camera off has to look off to everybody else.
 *
 * Stopping a track locally is invisible on the wire: the sender stays in
 * place, sends nothing, and says nothing, so the far end holds the last
 * frame it decoded and shows it for the rest of the call. Nothing published
 * the change either - `publishActiveTracks()` was called when media was
 * turned ON and not when it was turned off - so a person who switched their
 * camera off carried on sitting on everybody else's screen, frozen
 * mid-gesture. "Off" that does not look off is a promise the room is not
 * keeping, and this is the test that holds it to it.
 */
test('turning a camera off takes the picture off everybody else screen', async ({
  browser,
  baseURL,
}) => {
  test.skip(!baseURL, 'no baseURL resolved from playwright.config.ts')

  const contextA = await newDeviceContext(browser, baseURL!)
  const contextB = await newDeviceContext(browser, baseURL!)
  try {
    const pageA = await contextA.newPage()
    const pageB = await contextB.newPage()

    const url = await createRoom(pageA, baseURL!)
    await joinWithMedia(pageA, url, 'Ada')
    await joinWithMedia(pageB, url, 'Bob')

    await expect
      .poll(async () => (await pageB.evaluate(remotePictures)).length, { timeout: 90_000 })
      .toBe(1)
    await pageA.locator('#toggleCamera').click()
    await expect(pageA.locator('#toggleCamera')).toHaveAttribute('data-on', 'false')

    await expect
      .poll(async () => (await pageB.evaluate(remotePictures)).length, {
        message: "Ada's last frame is still on Bob's screen",
        timeout: 60_000,
      })
      .toBe(0)

    // And it comes back - once, not as a second picture beside the stale one.
    await pageA.locator('#toggleCamera').click()
    await expect(pageA.locator('#toggleCamera')).toHaveAttribute('data-on', 'true')
    await expect
      .poll(async () => (await pageB.evaluate(remotePictures)).length, {
        message: 'the camera did not come back, or came back twice',
        timeout: 90_000,
      })
      .toBe(1)
  } finally {
    await contextA.close()
    await contextB.close()
  }
})

/**
 * BUG: the person who started the room could see and hear whoever joined,
 * and the joiner could see and hear nobody.
 *
 * Whoever is already in a room answers an arrival by opening a connection
 * and offering, the instant the announcement reaches them. The joiner's
 * `join()` used to build the mesh - the thing that subscribes to signals -
 * only after every relay had acknowledged the announcement, a full round
 * trip after it had been broadcast. A signal is ephemeral: a relay delivers
 * it to whoever is subscribed when it arrives and keeps it for nobody. So
 * the host's offer, the one carrying the host's camera and microphone, went
 * to a subscription that did not exist yet. The joiner's own offer came
 * later and was answered, and the call came up one way.
 *
 * The CI relay's round trip is under a millisecond, and this never once
 * showed on it. So this room is pinned to a relay whose acknowledgement lags
 * its delivery by nearly half a second - a slow public relay, made
 * deterministic - and the assertion is made from the joiner's screen, with
 * a bound: the host's picture has to arrive well inside the route timer.
 * Arriving after it would mean the first offer was lost and the ladder
 * rebuilt the pair, which is the bug with a recovery bolted on, not the
 * absence of the bug.
 */
test('whoever starts the room is seen and heard by a joiner, however slow the relay is to acknowledge', async ({
  browser,
  baseURL,
}) => {
  test.skip(!baseURL, 'no baseURL resolved from playwright.config.ts')
  // This case pins the room to a relay on loopback, and Chromium's
  // local-network-access rules stop a page served from a public https origin
  // opening a ws:// socket to 127.0.0.1 - the join fails with "every relay
  // rejected the event" before anything under test has run. A page served
  // from localhost (the CI and local configuration) is itself loopback and
  // may. So against a deployed site this case is skipped, and the deployed
  // build is covered by the ordinary two-person case over public relays.
  test.skip(
    !['localhost', '127.0.0.1', '[::1]'].includes(new URL(baseURL ?? 'http://invalid/').hostname),
    'a public https origin cannot open a ws:// relay on loopback (local network access)',
  )

  const relay = await startSlowAckRelay(7778, 400)
  const contextA = await newDeviceContext(browser, baseURL!)
  const contextB = await newDeviceContext(browser, baseURL!)
  try {
    const pageA = await contextA.newPage()
    const pageB = await contextB.newPage()

    const url = await createRoom(pageA, baseURL!, [relay.url])
    await joinWithMedia(pageA, url, 'Ada')
    await joinWithMedia(pageB, url, 'Bob')
    const joined = Date.now()

    // The direction that was dead: the joiner receiving the host.
    await expect
      .poll(async () => (await pageB.evaluate(inbound)).framesDecoded, {
        message:
          "Bob is not decoding Ada's video inside the route timer - the host's first offer was lost and nothing " +
          'made up for it in time',
        timeout: 8_000,
      })
      .toBeGreaterThan(0)
    test.info().annotations.push({
      type: 'first frame from the host',
      description: `${Date.now() - joined}ms after the joiner joined`,
    })

    await expectToSeeAndHear(pageB, 'Bob (who joined second)')
    await expectToSeeAndHear(pageA, 'Ada (who started the room)')
  } finally {
    await contextA.close()
    await contextB.close()
    await relay.stop()
  }
})

test('somebody who leaves is gone from everybody else at once', async ({ browser, baseURL }) => {
  test.skip(!baseURL, 'no baseURL resolved from playwright.config.ts')

  // Jitsi drops a tile the moment somebody hangs up. Before the farewell
  // carried `left`, the app had no Leave control at all and a closed tab
  // said nothing: everybody else kept the tile for PRESENCE_TTL_SECONDS,
  // and their mesh spent that time escalating a volunteer, a forwarder and
  // then TURN chasing a device that had gone.
  const contextA = await newDeviceContext(browser, baseURL!)
  const contextB = await newDeviceContext(browser, baseURL!)
  try {
    const pageA = await contextA.newPage()
    const pageB = await contextB.newPage()

    const url = await createRoom(pageA, baseURL!)
    await joinWithMedia(pageA, url, 'Ada')
    await joinWithMedia(pageB, url, 'Bob')
    await expect(pageB.locator('#room .participant'), 'Bob never saw Ada').toHaveCount(2, { timeout: 60_000 })

    // Leaving is in the room's details, with everything else that is not
    // the conversation.
    await leaveRoom(pageA)

    // Well inside the 75 s presence timeout: this is the farewell arriving,
    // not the sweep catching up.
    await expect(pageB.locator('#room .participant'), 'Ada lingered after leaving').toHaveCount(1, {
      timeout: 15_000,
    })
    // And Ada is back at the door of the same room, able to rejoin.
    await expect(pageA.locator('#join')).toBeVisible({ timeout: 15_000 })
    await expect(pageA.locator('#roomArea')).toBeHidden()
  } finally {
    await contextA.close()
    await contextB.close()
  }
})

/**
 * Taking the microphone back from your other device.
 *
 * A person on a phone and a laptop has one microphone between them: the
 * device that claimed it last wins, and the other mutes itself on every
 * render. The laptop's unmute used to stamp its claim with its own clock,
 * so a phone whose clock ran ahead - or one that had just stamped past the
 * newest claim, as the Android client does - kept the microphone, and the
 * laptop's unmute was undone on the next render. From the person's side:
 * the sound stopped, and nothing brought it back.
 *
 * The phone here runs twenty seconds fast. The laptop must still win.
 */
test('the laptop takes the microphone back from a paired phone whose clock runs ahead', async ({
  browser,
  baseURL,
}) => {
  test.skip(!baseURL, 'no baseURL resolved from playwright.config.ts')

  const laptop = await newDeviceContext(browser, baseURL!)
  const phone = await newDeviceContext(browser, baseURL!)
  await phone.addInitScript(() => {
    const real = Date.now
    Date.now = () => real() + 20_000
  })
  try {
    const pageLaptop = await laptop.newPage()
    const pagePhone = await phone.newPage()

    const url = await createRoom(pageLaptop, baseURL!)
    await open(pageLaptop, url, 'Ada')
    await join(pageLaptop)
    await expect(pageLaptop.locator('#roomArea')).toBeVisible()
    await openCall(pageLaptop)
    await pageLaptop.locator('#toggleMic').click()
    await expect(pageLaptop.locator('#micIndicator')).toHaveText('Mic on · this device')
    const pairUrl = await offerPairing(pageLaptop)

    await Promise.all([open(pagePhone, pairUrl, 'Ada'), pageLaptop.getByRole('button', { name: 'Add device', exact: true }).click()])
    await join(pagePhone)
    await expect(pagePhone.locator('#roomArea')).toBeVisible()
    await openCall(pagePhone)
    await pagePhone.locator('#toggleMic').click()

    // The phone picked the microphone up last, so it has it.
    await expect(pagePhone.locator('#micIndicator')).toHaveText('Mic on · this device', { timeout: 60_000 })
    await expect(pageLaptop.locator('#micIndicator')).toHaveText('Your microphone is on your other device.', { timeout: 60_000 })

    // The laptop takes it back, and keeps it past the next few renders.
    await pageLaptop.locator('#claimMic').click()
    await expect(pageLaptop.locator('#micIndicator')).toHaveText('Mic on · this device', { timeout: 30_000 })
    await expect(pagePhone.locator('#micIndicator')).toHaveText('Your microphone is on your other device.', { timeout: 30_000 })
    await pageLaptop.waitForTimeout(3000)
    await expect(pageLaptop.locator('#micIndicator')).toHaveText('Mic on · this device')
  } finally {
    await laptop.close()
    await phone.close()
  }
})
