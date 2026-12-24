import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { test, expect, type Browser, type BrowserContext, type ElementHandle, type Page } from '@playwright/test'
import { SYNTHETIC_MIC, closeSettings, openSettings, chooseCallLayout, createRoom, inbound, joinWithMedia, newDeviceContext, open, turnOnMedia, join as joinDoor } from './browser.js'
import { MAX_PORTRAIT_GALLERY_CROP, slotAspect, TILE_GAP, type SlotShape } from '../app/src/call-layout.js'

/**
 * The call stage: one box for every face, calm when people come and go.
 *
 * The owner's word for the old stage was "disconcerting": cameras were 4:3
 * boxes sized by a CSS grid, a screen share was whatever shape its picture
 * was, a camera that was off was a pill, and a share decoding late moved
 * everybody. This walks one call from two people to eight and asserts the
 * thing the eye notices first - evenly spaced cards, with upright cameras
 * filling narrower cards - and that nothing moves while
 * nobody joins, leaves or resizes anything.
 *
 * Two people are real: two browsers on a real call, so the tiles are the
 * ones `render()` builds and the share is a real share. Everybody past them
 * is a stand-in tile of the same shape with a canvas for a camera: eight
 * browsers each encoding for seven others is more than a laptop running the
 * suite can carry, and the layout does not care where a picture came from.
 *
 * Screenshots go to CALL_LAYOUT_SHOTS when it is set.
 */

// A click that cannot land should fail where it is, not eat the whole test.
test.use({ actionTimeout: 30_000 })

const SHOTS = process.env.CALL_LAYOUT_SHOTS ?? resolve('test-results/call-layout')
/** Stand-ins past the two real people; `false` is a camera that is off. */
const STAND_INS: [string, boolean][] = [['Cy', true], ['Di', false], ['Ed', true], ['Flo', false], ['Gus', true], ['Hal', false]]

interface Box { x: number; y: number; width: number; height: number }

async function join(browser: Browser, baseURL: string, url: string, name: string, contexts: BrowserContext[]): Promise<Page> {
  const context = await newDeviceContext(browser, baseURL)
  contexts.push(context)
  const page = await context.newPage()
  await page.setViewportSize({ width: 1440, height: 900 })
  // Into a call that is already on, as a person would: the room says there
  // is a call, and they join it.
  await open(page, url, name)
  await joinDoor(page)
  await expect(page.locator('#roomArea')).toBeVisible()
  await expect(page.locator('#callToggle')).toHaveText('Join call', { timeout: 60_000 })
  await turnOnMedia(page)
  return page
}

/**
 * Somebody on the call, as far as the stage can tell: a tile shaped the way
 * `render()` shapes one, with a canvas standing in for a camera.
 */
async function addStandIns(page: Page, people: [string, boolean, ('portrait' | 'tall')?][]): Promise<void> {
  await page.evaluate(list => {
    const room = document.getElementById('room')!
    for (const [index, [name, camera, orientation]] of list.entries()) {
      const box = document.createElement('div')
      box.className = 'participant onCall'
      box.dataset.participant = `stand-in-${name}`
      box.dataset.self = 'false'
      box.dataset.name = name
      const heading = document.createElement('h3')
      const label = document.createElement('span')
      label.className = 'name'
      label.textContent = name
      heading.append(label)
      box.append(heading)
      if (camera) {
        const canvas = document.createElement('canvas')
        canvas.width = orientation === 'tall' ? 216 : orientation === 'portrait' ? 270 : 640
        canvas.height = 480
        const ctx = canvas.getContext('2d')!
        const hue = (index * 67) % 360
        const draw = () => {
          ctx.fillStyle = `hsl(${hue} 35% 30%)`; ctx.fillRect(0, 0, canvas.width, canvas.height)
          ctx.fillStyle = `hsl(${hue} 45% 70%)`; ctx.beginPath(); ctx.arc(canvas.width / 2, 260, 110, 0, Math.PI * 2); ctx.fill()
        }
        draw(); setInterval(draw, 500)
        const video = document.createElement('video')
        video.muted = true; video.autoplay = true; video.playsInline = true
        video.srcObject = canvas.captureStream(2)
        const media = document.createElement('div')
        media.className = 'media'
        media.append(video)
        box.append(media)
      }
      room.append(box)
    }
  }, people)
}

/** Every tile the stage is showing, as the page lays it out. */
async function tiles(page: Page): Promise<{ name: string; box: Box; floating: boolean; camera: string; portraitAspect: number | null }[]> {
  return page.locator('#room[data-layout] > .participant:not([data-layout-hidden])').evaluateAll(els => els.map(el => {
    const r = el.getBoundingClientRect()
    const box = el as HTMLElement
    const cameras = box.querySelectorAll<HTMLVideoElement>('.media > video:not(.screenPreview)')
    return {
      name: box.dataset.name ?? '',
      box: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
      floating: box.hasAttribute('data-floating'),
      camera: box.dataset.camera ?? '',
      portraitAspect: cameras.length === 1 && cameras[0]!.videoWidth > 0 && cameras[0]!.videoHeight > cameras[0]!.videoWidth ? cameras[0]!.videoWidth / cameras[0]!.videoHeight : null,
    }
  }))
}

async function settle(page: Page, count: number): Promise<void> {
  await expect.poll(async () => (await tiles(page)).length, { timeout: 90_000, message: `never showed ${count} tiles` }).toBe(count)
  // Pictures land over a few seconds and the gallery's shape follows its
  // cameras, so wait for the shape to be decided, nothing to be pending and
  // every tile to hold still for 500 ms, then assert nothing moves.
  let last = '', since = Date.now()
  await expect.poll(async () => {
    const room = page.locator('#room')
    const gallery = (await room.getAttribute('data-layout')) === 'gallery'
    if (gallery && (!(await room.getAttribute('data-slot-shape')) || await room.getAttribute('data-slot-shape-pending'))) { last = ''; since = Date.now(); return false }
    const signature = JSON.stringify((await tiles(page)).map(tile => [tile.name, tile.box]))
    if (signature !== last) { last = signature; since = Date.now(); return false }
    return Date.now() - since >= 500
  }, { timeout: 13_000, intervals: [100], message: 'the stage never settled' }).toBe(true)
}

/** A gallery keeps one card shape at a time. */
function expectSameBox(list: { name: string; box: Box }[], label: string): void {
  const [first] = list
  const aspect = first.box.width / first.box.height
  const shapes: SlotShape[] = ['wide', 'square', 'upright']
  expect(Math.min(...shapes.map(shape => Math.abs(aspect - slotAspect(shape)))), label).toBeLessThan(0.02)
  for (const tile of list) {
    expect(Math.abs(tile.box.height - first.box.height), `${label}: ${tile.name} is ${tile.box.height}px tall, ${first.name} is ${first.box.height}px`).toBeLessThanOrEqual(1)
    expect(Math.abs(tile.box.width - first.box.width), `${label}: ${tile.name} is ${tile.box.width}px wide, ${first.name} is ${first.box.width}px`).toBeLessThanOrEqual(1)
  }
}

/** Camera cards share a height, with narrower cards for portrait feeds. */
function expectFramedCards(list: { name: string; box: Box; portraitAspect: number | null }[], label: string): void {
  const wide = list.find(tile => tile.portraitAspect === null)!
  for (const tile of list) {
    expect(Math.abs(tile.box.height - wide.box.height), `${label}: ${tile.name} has the common card height`).toBeLessThanOrEqual(2)
    if (tile.portraitAspect === null) {
      expect(Math.abs(tile.box.width - wide.box.width), `${label}: ${tile.name} has the wide card width`).toBeLessThanOrEqual(1)
    } else {
      expect(tile.box.width, `${label}: ${tile.name} has a narrower portrait card`).toBeLessThan(wide.box.width)
    }
  }
}

function expectGalleryCards(list: Awaited<ReturnType<typeof tiles>>, label: string): void {
  if (list.every(card => card.portraitAspect === null)) {
    expectSameBox(list, label)
    return
  }
  for (const card of list) {
    const { width, height, x, y } = card.box
    expect(width, `${label}: ${card.name} has a readable card`).toBeGreaterThanOrEqual(88)
    if (card.portraitAspect !== null) {
      expect(width / height, `${label}: ${card.name} has an upright card`).toBeLessThan(1)
    }
    for (const other of list) {
      if (other === card) continue
      const overlaps = x < other.box.x + other.box.width && x + width > other.box.x
        && y < other.box.y + other.box.height && y + height > other.box.y
      expect(overlaps, `${label}: ${card.name} and ${other.name} have separate cards`).toBe(false)
    }
  }
}

async function shot(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: `${SHOTS}/${test.info().project.name}-${name}.png` })
}

async function ringSettled(tile: import('@playwright/test').Locator): Promise<void> {
  await expect.poll(() => tile.evaluate(el => getComputedStyle(el).boxShadow)).toContain(' 4px')
}

/** The strip is one column or one row, and no wider than about a fifth of
 *  the room's long side: the stage is what the room is looking at. */
async function expectSlimStrip(page: Page, strip: { box: Box }[], label: string): Promise<void> {
  const xs = strip.map(tile => tile.box.x + tile.box.width / 2)
  const ys = strip.map(tile => tile.box.y + tile.box.height / 2)
  // Portrait pictures are centred inside their equal slots: their left
  // edges differ from a landscape neighbour, but the strip's centre stays.
  const vertical = Math.max(...xs) - Math.min(...xs) <= 1
  expect(vertical || Math.max(...ys) - Math.min(...ys) <= 1, `${label}: the strip is more than one column or row`).toBe(true)
  const ordered = strip.map(tile => tile.box).sort((a, b) => vertical ? a.y - b.y : a.x - b.x)
  for (let i = 1; i < ordered.length; i++) {
    const before = ordered[i - 1]!, current = ordered[i]!
    expect(vertical ? current.y : current.x, `${label}: neighbouring strip pictures overlap`).toBeGreaterThanOrEqual((vertical ? before.y + before.height : before.x + before.width) - 1)
  }
  const room = await page.locator('#room').evaluate(el => ({ width: el.clientWidth, height: el.clientHeight }))
  const widest = Math.max(...strip.map(tile => tile.box.width))
  expect(widest, `${label}: the widest thumbnail is ${widest}px in a ${room.width}px room`).toBeLessThanOrEqual(Math.max(162, Math.max(room.width, room.height) * 0.23))
}

async function chooseView(page: Page, label: 'Gallery' | 'Speaker' | 'Screen'): Promise<void> {
  await chooseCallLayout(page, label)
  // Choosing puts the More menu away, so read the state off the layout
  // button whether or not it is drawn.
  await expect(page.locator('#callView .callViewChoice button', { hasText: new RegExp(`^${label}$`) })).toHaveAttribute('aria-pressed', 'true')
}

type PictureMeasurements = Record<string, { samples: number; shareDrift: number; cameraOverlap: number; shareCameraOverlap: number }>
interface PictureSampler {
  beginPictureMeasurement(): void
  finishPictureMeasurement(): PictureMeasurements
}

test('live pictures stay in their slots when shared screens start and stop', async ({ browser, baseURL }, info) => {
  test.skip(!['chromium', 'chromium-desktop'].includes(info.project.name), 'Synthetic screen capture needs Chromium')
  const context = await newDeviceContext(browser, baseURL!, { reducedMotion: 'no-preference' })
  try {
    const viewer = await context.newPage()
    await viewer.setViewportSize({ width: 1280, height: 800 })
    await createRoom(viewer, baseURL!)
    await turnOnMedia(viewer)
    await addStandIns(viewer, [['Bob', true], ['Cleo', true]])
    await settle(viewer, 3)
    const cameras = viewer.locator('#room > .participant > .media > video:not(.screenPreview):visible')
    await expect(cameras).toHaveCount(3)
    await expect.poll(() => cameras.evaluateAll(els => els.every(el => (el as HTMLVideoElement).currentTime > 0))).toBe(true)
    await viewer.evaluate(() => {
      const room = document.querySelector<HTMLElement>('#room')!
      let frame = 0
      let results: PictureMeasurements = {}
      const overlap = (a: DOMRect, b: DOMRect) => {
        const width = Math.min(a.right, b.right) - Math.max(a.left, b.left)
        const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
        return Math.max(0, Math.min(width, height))
      }
      const measure = () => {
        const shares: DOMRect[] = [], cameras: DOMRect[] = []
        let shareDrift = 0
        for (const video of room.querySelectorAll<HTMLVideoElement>('video:not(.awaitingFrame, [data-gallery-off-page])')) {
          if (video.currentTime <= 0) continue
          const rect = video.getBoundingClientRect()
          if (!rect.width || !rect.height) continue
          if (video.classList.contains('screenPreview')) {
            if (!video.style.left) continue
            const tile = video.closest<HTMLElement>('.participant')!
            const actual = tile.getBoundingClientRect(), stage = room.getBoundingClientRect()
            shareDrift = Math.max(shareDrift,
              Math.abs(actual.x - (stage.x + room.clientLeft - room.scrollLeft + parseFloat(tile.style.left))),
              Math.abs(actual.y - (stage.y + room.clientTop - room.scrollTop + parseFloat(tile.style.top))))
            shares.push(rect)
          } else cameras.push(rect)
        }
        const key = `${room.dataset.layout}/${shares.length}`
        const sample = results[key] ??= { samples: 0, shareDrift: 0, cameraOverlap: 0, shareCameraOverlap: 0 }
        sample.samples++
        sample.shareDrift = Math.max(sample.shareDrift, Math.round(shareDrift))
        for (const [i, camera] of cameras.entries()) {
          for (const other of cameras.slice(i + 1)) sample.cameraOverlap = Math.max(sample.cameraOverlap, Math.round(overlap(camera, other)))
          for (const share of shares) sample.shareCameraOverlap = Math.max(sample.shareCameraOverlap, Math.round(overlap(camera, share)))
        }
        frame = requestAnimationFrame(measure)
      }
      Object.assign(window, {
        beginPictureMeasurement: () => { results = {}; frame = requestAnimationFrame(measure) },
        finishPictureMeasurement: () => { cancelAnimationFrame(frame); return results },
      })
    })

    const rooms: { count: number; measurement: PictureMeasurements }[] = []
    const shares = viewer.locator('#room video.screenPreview:not(.awaitingFrame):visible')
    for (const [sender, count] of [['Bob', 1], ['Cleo', 2], ['Bob', 1], ['Cleo', 0]] as const) {
      await viewer.evaluate(() => (window as unknown as PictureSampler).beginPictureMeasurement())
      const visibleBeforePositioning = await viewer.locator(`[data-participant="stand-in-${sender}"] > .media`).evaluate(async holder => {
        const existing = holder.querySelector<HTMLVideoElement>('video.screenPreview')
        if (existing) {
          for (const track of (existing.srcObject as MediaStream).getTracks()) track.stop()
          existing.remove()
          return false
        }
        const video = document.createElement('video')
        video.className = 'screenPreview awaitingFrame'
        video.autoplay = true
        video.muted = true
        video.playsInline = true
        video.srcObject = await navigator.mediaDevices.getDisplayMedia({ video: true })
        holder.append(video)
        await video.play()
        await new Promise<void>(resolve => video.requestVideoFrameCallback(() => resolve()))
        video.classList.remove('awaitingFrame')
        return !video.style.left && getComputedStyle(video).visibility === 'visible'
      })
      expect(visibleBeforePositioning, `${sender}'s picture before the stage assigns its slot`).toBe(false)
      await expect(shares).toHaveCount(count, { timeout: 60_000 })
      await expect(viewer.locator('#room')).toHaveAttribute('data-layout', count ? 'share' : 'gallery')
      // Include the first painted frame and the full duration of any CSS transition.
      await viewer.evaluate(() => new Promise<void>(resolve => {
        const end = performance.now() + 240
        const wait = (now: number) => { if (now >= end) resolve(); else requestAnimationFrame(wait) }
        requestAnimationFrame(wait)
      }))
      const measurement = await viewer.evaluate(() => (window as unknown as PictureSampler).finishPictureMeasurement())
      rooms.push({ count, measurement })
      if (sender === 'Bob' && count === 1) {
        for (const size of [{ width: 1170, height: 500 }, { width: 1360, height: 450 }, { width: 1280, height: 800 }]) {
          await viewer.setViewportSize(size)
          await expect(viewer.locator('#room')).toHaveAttribute('data-layout', 'share')
          await expect(shares).toBeInViewport({ ratio: .95 })
          await expect(viewer.locator('#leaveCall')).toBeInViewport({ ratio: 1 })
        }
      }
    }
    await info.attach('picture-geometry', { body: JSON.stringify(rooms, null, 2), contentType: 'application/json' })
    for (const [i, { count, measurement }] of rooms.entries()) {
      expect(measurement[`${count ? 'share' : 'gallery'}/${count}`]?.samples).toBeGreaterThan(0)
      for (const [mode, sample] of Object.entries(measurement)) {
        const name = `transition ${i + 1}, ${mode}`
        expect.soft(sample.shareDrift, `${name}: a share must stay anchored to the stage`).toBeLessThanOrEqual(2)
        expect.soft(sample.cameraOverlap, `${name}: cameras must stay in separate slots`).toBeLessThanOrEqual(2)
        expect.soft(sample.shareCameraOverlap, `${name}: shares and cameras must stay in separate slots`).toBeLessThanOrEqual(2)
      }
    }
  } finally {
    await context.close()
  }
})

test('cameras have separate visible slots as soon as the desktop stage appears after a resize', async ({ browser, baseURL }, info) => {
  test.skip(!['chromium', 'chromium-desktop'].includes(info.project.name), 'Synthetic camera fixture needs Chromium')
  const context = await newDeviceContext(browser, baseURL!, { reducedMotion: 'no-preference' })
  try {
    const viewer = await context.newPage()
    await viewer.setViewportSize({ width: 1280, height: 800 })
    await createRoom(viewer, baseURL!)
    await turnOnMedia(viewer)
    await addStandIns(viewer, [['Bob', true], ['Cleo', true]])
    await settle(viewer, 3)
    const stage = viewer.locator('#room')
    const cameras = stage.locator('> .participant > .media > video:not(.screenPreview)')
    await expect.poll(() => cameras.evaluateAll(videos =>
      videos.filter(video => (video as HTMLVideoElement).currentTime > 0).length,
    )).toBe(3)

    for (const size of [{ width: 1280, height: 530 }, { width: 580, height: 800 }]) {
      await viewer.setViewportSize(size)
      if (size.width < 700) {
        await expect(stage).toHaveAttribute('data-compact-stage')
      } else {
        await expect(viewer.locator('html')).toHaveAttribute('data-call-first')
      }
      await expect(stage).toHaveAttribute('data-layout', 'gallery')
      for (const camera of await cameras.all()) await expect(camera).toBeInViewport({ ratio: .95 })
      await stage.evaluate(room => {
        // This listener runs after the app handles resize. The new viewport
        // needs its gallery before a frame can paint the fallback cards.
        const firstLayout = new Promise<{ mode: string | null; missing: number; overlap: boolean }>(resolve => {
          window.addEventListener('resize', () => {
            const stageRect = room.getBoundingClientRect()
            const pictures = [...room.querySelectorAll('video:not(.screenPreview, .awaitingFrame)')]
            const visible = pictures.filter(picture => picture.checkVisibility({ visibilityProperty: true }))
              .map(picture => picture.getBoundingClientRect()).filter(box => box.width > 0 && box.height > 0
                && box.left >= stageRect.left && box.right <= stageRect.right
                && box.top >= stageRect.top && box.bottom <= stageRect.bottom)
            const overlap = visible.some((a, index) => visible.slice(index + 1).some(b =>
              Math.min(a.right, b.right) - Math.max(a.left, b.left) > 2
              && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 2,
            ))
            resolve({ mode: room.getAttribute('data-layout'), missing: 3 - visible.length, overlap })
          }, { once: true })
        })
        Object.assign(window, { firstLayout })
      })
      await viewer.setViewportSize({ width: 1280, height: 800 })
      await expect(stage).toHaveAttribute('data-layout', 'gallery')
      const first = await viewer.evaluate(() => (window as Window & { firstLayout?: Promise<unknown> }).firstLayout)
      expect(first, `first desktop layout after resizing from ${size.width} × ${size.height}`).toEqual({ mode: 'gallery', missing: 0, overlap: false })
    }
  } finally {
    await context.close()
  }
})

test('a narrow desktop browser keeps the same camera stage as the window shrinks', async ({ browser, baseURL }) => {
  const context = await newDeviceContext(browser, baseURL!)
  try {
    const viewer = await context.newPage()
    await viewer.setViewportSize({ width: 1280, height: 800 })
    await createRoom(viewer, baseURL!)
    await turnOnMedia(viewer)
    await addStandIns(viewer, [['Bob', true], ['Cleo', true]])
    await settle(viewer, 3)
    const stage = viewer.locator('#room')
    const cameras = stage.locator('> .participant > .media > video:not(.screenPreview)')
    await expect(cameras).toHaveCount(3)
    for (const size of [{ width: 650, height: 440 }, { width: 960, height: 650 }, { width: 650, height: 440 }]) {
      await stage.evaluate((room, width) => {
        const first = new Promise<number>(resolve => {
          const sample = () => {
            if (innerWidth !== width) { requestAnimationFrame(sample); return }
            const stage = room.getBoundingClientRect()
            const visible = [...room.querySelectorAll('video:not(.screenPreview, .awaitingFrame, [data-gallery-off-page])')]
              .filter(picture => picture.checkVisibility({ visibilityProperty: true }))
              .map(picture => picture.getBoundingClientRect())
              .filter(box => box.width > 2 && box.height > 2 && box.left >= stage.left - 2 && box.right <= stage.right + 2
                && box.top >= stage.top - 2 && box.bottom <= stage.bottom + 2)
            resolve(visible.length)
          }
          requestAnimationFrame(sample)
        })
        Object.assign(window, { compactResizePictures: first })
      }, size.width)
      await viewer.setViewportSize(size)
      const first = await viewer.evaluate(() => (window as Window & { compactResizePictures?: Promise<number> }).compactResizePictures)
      expect(first, `all pictures fit on the first frame at ${size.width} × ${size.height}`).toBe(3)
      await expect(stage).toHaveAttribute('data-layout', 'gallery')
      for (const camera of await cameras.all()) await expect(camera).toBeInViewport({ ratio: 0.95 })
      await expect(viewer.locator('#leaveCall')).toBeInViewport({ ratio: 0.95 })
    }
  } finally {
    await context.close()
  }
})

test('an upright gallery camera fills its card beside a landscape camera', async ({ browser, baseURL }) => {
  const context = await newDeviceContext(browser, baseURL!)
  try {
    const page = await context.newPage()
    await page.setViewportSize({ width: 1440, height: 900 })
    const url = await createRoom(page, baseURL!)
    await joinWithMedia(page, url, 'Ada')
    await addStandIns(page, [['Bob', true], ['Cleo', true], ['Portrait camera on a phone', true, 'portrait']])
    const room = page.locator('#room')
    const upright = room.locator('[data-name="Portrait camera on a phone"]')
    const camera = upright.locator('video')
    const pin = upright.getByRole('button', { name: 'Pin Portrait camera on a phone' })
    await expect(room).toHaveAttribute('data-layout', 'gallery')
    await expect.poll(() => camera.evaluate((video: HTMLVideoElement) => video.videoWidth)).toBe(270)
    await pin.focus()
    await upright.evaluate(tile => tile.classList.add('speaking'))
    await mkdir(SHOTS, { recursive: true })
    await shot(page, 'portrait-camera-in-a-mixed-gallery')

    const geometry = () => upright.evaluate(tile => {
      const slot = tile.getBoundingClientRect()
      const video = tile.querySelector('video')!
      const picture = video.getBoundingClientRect()
      const label = tile.querySelector('h3')!.getBoundingClientRect()
      const pin = tile.querySelector('.tilePin')!.getBoundingClientRect()
      const slotStyle = getComputedStyle(tile), pictureStyle = getComputedStyle(video)
      const ratio = video.videoWidth / video.videoHeight * picture.height / picture.width
      return {
        hasSlotRing: slotStyle.boxShadow !== 'none',
        hasPictureRing: pictureStyle.boxShadow !== 'none',
        inset: picture.left - slot.left,
        fullWidth: picture.width === slot.width,
        fullHeight: picture.height === slot.height,
        sourceKept: Math.min(ratio, 1 / ratio),
        controlsOnPicture: [label, pin].every(control => control.left >= picture.left && control.right <= picture.right),
      }
    })
    await expect.poll(geometry).toMatchObject({
      hasSlotRing: true, hasPictureRing: false, inset: 0, fullWidth: true, fullHeight: true, controlsOnPicture: true,
    })
    expect((await geometry()).sourceKept).toBeGreaterThanOrEqual(1 - MAX_PORTRAIT_GALLERY_CROP - 0.005)
    const cards = await tiles(page)
    const portrait = cards.find(card => card.name === 'Portrait camera on a phone')!.box
    const row = cards.filter(card => card.box.y === portrait.y).map(card => card.box).sort((a, b) => a.x - b.x)
    expect(row).toHaveLength(2)
    expect(portrait.height).toBe(row[0].height)
    expect(portrait.width).toBeLessThan(row[0].width)
    expect(row[1].x - row[0].x - row[0].width).toBe(TILE_GAP)

    await page.emulateMedia({ forcedColors: 'active' })
    await expect(upright).toHaveCSS('outline-style', 'solid')
  } finally {
    await context.close()
  }
})

test('a wide camera fills its own card in an upright phone gallery', async ({ browser, baseURL }, info) => {
  test.skip(info.project.name !== 'chromium', 'The phone gallery is exercised with touch Chromium')
  const context = await newDeviceContext(browser, baseURL!, { isMobile: true, hasTouch: true })
  try {
    const page = await context.newPage()
    await page.setViewportSize({ width: 390, height: 844 })
    const url = await createRoom(page, baseURL!)
    await joinWithMedia(page, url, 'Ada')
    await addStandIns(page, [['Bob', true, 'portrait'], ['Cleo', true, 'portrait'], ['Drew', true]])
    const room = page.locator('#room')
    await expect(room).toHaveAttribute('data-slot-shape', 'upright')
    const camera = room.locator('[data-name="Drew"] video')
    await camera.evaluate((video: HTMLVideoElement) => {
      const stream = video.srcObject as MediaStream
      const track = stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack
      track.canvas.width = 854
    })
    await expect.poll(() => camera.evaluate((video: HTMLVideoElement) => video.videoWidth)).toBe(854)
    await settle(page, 4)
    await mkdir(SHOTS, { recursive: true })
    await shot(page, 'wide-camera-in-upright-gallery')
    await expect.poll(() => camera.evaluate((video: HTMLVideoElement) => {
      const card = video.closest('.participant')!
      const slot = card.getBoundingClientRect(), picture = video.getBoundingClientRect()
      const name = card.querySelector('h3')!.getBoundingClientRect()
      return {
        fillsCard: Math.abs(picture.height - slot.height) <= 1,
        keepsPicture: picture.width / picture.height >= video.videoWidth / video.videoHeight * .595,
        nameOnPicture: name.top >= picture.top && name.bottom <= picture.bottom,
      }
    })).toEqual({ fillsCard: true, keepsPicture: true, nameOnPicture: true })
  } finally {
    await context.close()
  }
})

test('a six-person mixed gallery fits tall phones and Ada without padding', async ({ browser, baseURL }, info) => {
  const context = await newDeviceContext(browser, baseURL!, { reducedMotion: 'reduce' })
  try {
    const page = await context.newPage()
    await page.setViewportSize({ width: 1600, height: 950 })
    const url = await createRoom(page, baseURL!)
    await joinWithMedia(page, url, 'Ada')
    await addStandIns(page, [['Bea', true, 'tall'], ['Cy', true], ['Dee', true, 'tall'], ['Eli', true], ['Fran', false]])
    const gallery = page.locator('#room')
    const pictures = gallery.locator('.participant video:not(.screenPreview)')
    await expect(pictures).toHaveCount(5)
    const cameras = await pictures.elementHandles()
    await expect(gallery).toHaveAttribute('data-slot-shape', 'square')
    await expect(page.locator('#galleryPager')).toBeHidden()
    // A desktop browser keeps the original 4:3 test camera, as the app does.
    const selfAspect = 4 / 3
    await expect.poll(() => pictures.evaluateAll(videos => videos.map(element => {
      const video = element as HTMLVideoElement
      return video.videoHeight ? video.videoWidth / video.videoHeight : 0
    }))).toEqual([selfAspect, 9 / 20, 4 / 3, 9 / 20, 4 / 3])
    await page.screenshot({ path: info.outputPath('six-person-1600.png') })

    const streams = await pictures.evaluateAll(videos => videos.map(video => ((video as HTMLVideoElement).srcObject as MediaStream).id))
    for (const width of [1600, 1360]) {
      await page.setViewportSize({ width, height: 950 })
      await expect(page.locator('#galleryPager')).toBeHidden()
      await expect.poll(() => gallery.evaluate(room => {
        const cards = Array.from(room.querySelectorAll<HTMLElement>(':scope > .participant:not([data-layout-hidden])'))
        return cards.filter(card => {
          const camera = card.querySelector('video:not(.screenPreview)') as HTMLVideoElement | null
          if (!camera) return false
          const tile = card.getBoundingClientRect()
          const picture = camera.getBoundingClientRect()
          const name = card.querySelector('h3')!.getBoundingClientRect()
          return Math.abs(tile.width / tile.height - camera.videoWidth / camera.videoHeight) > .03 ||
            Math.abs(picture.width - tile.width) > 1 || Math.abs(picture.height - tile.height) > 1 ||
            name.left < picture.left || name.right > picture.right
        }).map(card => card.dataset.name)
      }), { timeout: 3_000 }).toEqual([])
      await expect(gallery.locator('[data-name="Ada"] h3')).toBeInViewport({ ratio: 1 })
      await page.screenshot({ path: info.outputPath(`six-person-${width}.png`) })
    }
    expect(await Promise.all(cameras.map(camera => camera.evaluate(video => ({
      attached: video.isConnected,
      stream: ((video as HTMLVideoElement).srcObject as MediaStream).id,
    }))))).toEqual(streams.map(stream => ({ attached: true, stream })))
  } finally {
    await context.close()
  }
})

test('portrait feeds fill their gallery cards on narrow and wide stages', async ({ browser, baseURL }, info) => {
  test.skip(!['chromium', 'chromium-desktop'].includes(info.project.name), 'Synthetic camera fixture needs Chromium')
  const context = await newDeviceContext(browser, baseURL!, { reducedMotion: 'reduce' })
  try {
    const page = await context.newPage()
    await page.setViewportSize({ width: 1440, height: 900 })
    const url = await createRoom(page, baseURL!)
    await joinWithMedia(page, url, 'Ada')
    // Ada's real camera keeps the pane live while resizing. The stand-ins
    // supply tile shapes to the gallery but do not advertise call tracks.
    await addStandIns(page, [['Bea', true, 'tall'], ['Cy', true, 'portrait'], ['Dee', false]])
    const room = page.locator('#room')
    const cameras = room.locator('[data-name="Bea"] video, [data-name="Cy"] video')
    await expect(cameras).toHaveCount(2)
    const live = await cameras.elementHandles()
    const narrowWidth = info.project.name === 'chromium-desktop' ? 960 : 390
    for (const width of [1440, narrowWidth, 1440]) {
      await page.setViewportSize({ width, height: 900 })
      await expect(room).toHaveAttribute('data-layout', 'gallery')
      await expect(page.locator('#galleryPager')).toBeHidden()
      await expect(room.locator('[data-name="Dee"][data-camera="off"]')).toBeVisible()
      await expect.poll(() => cameras.evaluateAll((videos, cropLimit) => videos.map(element => {
        const video = element as HTMLVideoElement
        const card = video.closest('.participant')!
        const tile = card.getBoundingClientRect()
        const picture = video.getBoundingClientRect()
        const name = card.querySelector('h3')!.getBoundingClientRect()
        const cameraAspect = video.videoWidth / video.videoHeight
        const slotAspect = tile.width / tile.height
        const retained = Math.min(cameraAspect / slotAspect, slotAspect / cameraAspect)
        return retained >= 1 - cropLimit - 0.01 &&
          (getComputedStyle(video).objectFit === 'cover' || Math.abs(cameraAspect - slotAspect) < 0.01) &&
          picture.width === tile.width && picture.height === tile.height &&
          name.left >= picture.left && name.right <= picture.right && name.bottom <= picture.bottom
      }), MAX_PORTRAIT_GALLERY_CROP)).toEqual([true, true])
      await page.screenshot({ path: info.outputPath(`portrait-gallery-${width}.png`) })
    }
    for (const camera of live) expect(await camera.evaluate(video => video.isConnected)).toBe(true)
  } finally {
    await context.close()
  }
})

test('a tall mixed gallery gives a portrait row space without adding padding', async ({ browser, baseURL }, info) => {
  const context = await newDeviceContext(browser, baseURL!, { reducedMotion: 'reduce' })
  try {
    const page = await context.newPage()
    await page.setViewportSize({ width: 950, height: 1040 })
    const url = await createRoom(page, baseURL!)
    await joinWithMedia(page, url, 'Ada')
    await addStandIns(page, [['Bea', true, 'tall'], ['Cy', true, 'portrait']])
    await settle(page, 3)
    await expect(page.locator('#galleryPager')).toBeHidden()
    const gallery = page.locator('#room')
    const pictures = gallery.locator('video:not(.screenPreview)')
    await expect.poll(() => pictures.evaluateAll(videos => videos.map(element => {
      const video = element as HTMLVideoElement
      const card = video.closest('.participant')!.getBoundingClientRect()
      const picture = video.getBoundingClientRect()
      return video.videoWidth > 0 && Math.abs(card.width / card.height - video.videoWidth / video.videoHeight) < .01
        && Math.abs(card.width - picture.width) <= 1 && Math.abs(card.height - picture.height) <= 1
    }))).toEqual([true, true, true])
    const cards = await tiles(page)
    const ada = cards.find(card => card.name === 'Ada')!.box
    const cy = cards.find(card => card.name === 'Cy')!.box
    expect(cy.height).toBeGreaterThan(ada.height + 24)
    expect(cy.y - ada.y - ada.height).toBe(TILE_GAP)
    await page.screenshot({ path: info.outputPath('mixed-gallery-tall.png') })
  } finally {
    await context.close()
  }
})

test('one tall camera gets a filled card in a mostly wide gallery', async ({ browser, baseURL }, info) => {
  const context = await newDeviceContext(browser, baseURL!, { reducedMotion: 'reduce' })
  try {
    const page = await context.newPage()
    await page.setViewportSize({ width: 1920, height: 590 })
    const url = await createRoom(page, baseURL!)
    await joinWithMedia(page, url, 'Ada')
    await addStandIns(page, [['Bea', true, 'tall'], ['Cy', true], ['Dee', true]])
    await settle(page, 4)

    const room = page.locator('#room')
    await expect(room).toHaveAttribute('data-slot-shape', 'wide')
    await expect(page.locator('#galleryPager')).toBeHidden()
    const bea = room.locator('[data-name="Bea"]')
    const framing = await bea.evaluate(card => {
      const video = card.querySelector('video')!
      const tile = card.getBoundingClientRect()
      const picture = video.getBoundingClientRect()
      const name = card.querySelector('h3')!.getBoundingClientRect()
      return {
        width: tile.width, height: tile.height, aspect: video.videoWidth / video.videoHeight,
        fills: tile.width === picture.width && tile.height === picture.height && getComputedStyle(video).objectFit === 'cover',
        readable: name.left >= picture.left && name.right <= picture.right && name.bottom <= picture.bottom,
      }
    })
    expect(framing.aspect).toBeCloseTo(9 / 20, 2)
    expect(framing.width / framing.height).toBeCloseTo(framing.aspect, 2)
    expect(framing.fills && framing.readable).toBe(true)
    const cards = await tiles(page)
    expect(cards.every(({ box }) => Math.abs(box.height - framing.height) <= 1)).toBe(true)
    expect(framing.height).toBeGreaterThan(220)
    await page.screenshot({ path: info.outputPath('mostly-wide-gallery.png') })
  } finally {
    await context.close()
  }
})

test('a medium desktop window keeps the pictures and chat usable together', async ({ browser, baseURL }) => {
  const contexts: BrowserContext[] = []
  try {
    const context = await newDeviceContext(browser, baseURL!)
    contexts.push(context)
    const viewer = await context.newPage()
    await viewer.setViewportSize({ width: 1440, height: 900 })
    const url = await createRoom(viewer, baseURL!)
    await joinWithMedia(viewer, url, 'Ada')
    const sharer = await join(browser, baseURL!, url, 'Bob', contexts)
    await addStandIns(viewer, [['Cleo', true, 'portrait']])
    const stage = viewer.locator('#room')
    const cameras = stage.locator('video:not(.screenPreview, .awaitingFrame, [data-gallery-off-page]):visible')
    const rooms = viewer.locator('#listColumn')
    await expect(cameras).toHaveCount(3)
    await expect(rooms).toBeVisible()

    await viewer.setViewportSize({ width: 960, height: 650 })
    await expect(rooms).toBeHidden()
    await expect(viewer.locator('#chatInput')).toBeInViewport({ ratio: 1 })
    await expect(viewer.locator('#leaveCall')).toBeInViewport({ ratio: 1 })
    await expect(cameras).toHaveCount(3)
    await expect(viewer.locator('#galleryPager')).toBeHidden()

    await sharer.locator('#toggleScreen').click()
    const presentation = stage.locator('video.screenPreview:not(.awaitingFrame):visible')
    await expect(presentation).toHaveCount(1)
    await expect.poll(async () => (await presentation.boundingBox())?.width ?? 0).toBeGreaterThan(300)
    await expect(presentation).toBeInViewport({ ratio: 1 })
    await expect(viewer.locator('#chatInput')).toBeInViewport({ ratio: 1 })
    const portrait = stage.locator('[data-name="Cleo"] video:not(.screenPreview)')
    const thumbnail = () => portrait.evaluate((video: HTMLVideoElement) => {
      const tile = video.closest('.participant')!.getBoundingClientRect()
      const picture = video.getBoundingClientRect()
      const sourceAspect = video.videoWidth / video.videoHeight
      return {
        width: tile.width, height: tile.height, padding: tile.width - picture.width, sourceAspect,
        sourceHeightKept: Math.min(1, sourceAspect * picture.height / picture.width),
        stream: (video.srcObject as MediaStream).id,
      }
    })
    await expect.poll(async () => (await thumbnail()).padding).toBe(0)
    const upright = await thumbnail()
    expect(upright.height).toBeGreaterThan(upright.width)
    const stageBeforeRotation = await presentation.boundingBox()
    await portrait.evaluate((video: HTMLVideoElement) => {
      const camera = (video.srcObject as MediaStream).getVideoTracks()[0] as CanvasCaptureMediaStreamTrack
      camera.canvas.width = 640
    })
    await expect.poll(async () => (await thumbnail()).width).toBeGreaterThan(upright.width)
    expect(await presentation.boundingBox()).toEqual(stageBeforeRotation)
    expect((await thumbnail()).stream).toBe(upright.stream)
    await portrait.evaluate((video: HTMLVideoElement) => {
      const camera = (video.srcObject as MediaStream).getVideoTracks()[0] as CanvasCaptureMediaStreamTrack
      camera.canvas.width = 270
    })
    await expect.poll(thumbnail).toEqual(upright)
    await portrait.evaluate((video: HTMLVideoElement) => {
      const camera = (video.srcObject as MediaStream).getVideoTracks()[0] as CanvasCaptureMediaStreamTrack
      camera.canvas.width = 216
    })
    await expect.poll(async () => {
      const live = await thumbnail()
      return live.sourceAspect === 216 / 480 && live.padding <= 3 && live.sourceHeightKept >= .74
    }, { message: 'the taller camera uses its card with at least three quarters of the original picture height' }).toBe(true)
    await expect.poll(() => portrait.evaluate((video: HTMLVideoElement) => {
      const sample = document.createElement('canvas')
      sample.width = sample.height = 1
      const ctx = sample.getContext('2d')!
      ctx.drawImage(video, video.videoWidth / 2, video.videoHeight / 2, 1, 1, 0, 0, 1, 1)
      const [red, , , alpha] = ctx.getImageData(0, 0, 1, 1).data
      return video.checkVisibility({ visibilityProperty: true }) && alpha === 255 && red! > 120
    })).toBe(true)
    expect((await thumbnail()).stream).toBe(upright.stream)
    expect(await presentation.boundingBox()).toEqual(stageBeforeRotation)
    await shot(viewer, 'tall-portrait-camera-in-share-strip')

    await viewer.locator('#backToRooms').click()
    await expect(rooms).toBeVisible()
    const currentRoom = rooms.locator('#roomList .open[aria-current="true"]')
    await expect(currentRoom).toBeFocused()
    await currentRoom.click()
    await expect(rooms).toBeHidden()
    await expect(presentation).toBeInViewport({ ratio: 1 })

    const heldPicture = await presentation.elementHandle() as ElementHandle<HTMLVideoElement>
    const showsPresentation = () => heldPicture.evaluate(video => {
      if (!video.isConnected || !video.matches('#room video.screenPreview:not(.awaitingFrame)') ||
        !video.checkVisibility({ opacityProperty: true, visibilityProperty: true }) ||
        video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return false
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 1
      const ctx = canvas.getContext('2d')!
      // The synthetic slide has a mint stripe on the right edge.
      ctx.drawImage(video, Math.floor(video.videoWidth * 0.96), Math.floor(video.videoHeight / 2), 1, 1, 0, 0, 1, 1)
      const [red, green, blue] = ctx.getImageData(0, 0, 1, 1).data
      return green! > 120 && green! - red! > 40 && blue! > red!
    })
    await expect.poll(showsPresentation).toBe(true)
    const drawsBeforeResize = await sharer.evaluate(() => {
      const source = window.__syntheticPresentation
      if (!source) throw new Error('The synthetic presentation is missing')
      source.pauseUntilMs = Infinity
      return source.drawnFrames
    })
    for (const width of [1090, 1100, 1110, 1120, 1200]) {
      await viewer.setViewportSize({ width, height: 710 })
      await expect(presentation).toBeInViewport({ ratio: 1 })
      expect(await showsPresentation(), `the held slide is visible at ${width}px`).toBe(true)
      await expect(cameras).toHaveCount(3)
      // The compact name and pin still need room when the card gets small.
      await expect.poll(async () => (await thumbnail()).padding).toBeLessThanOrEqual(10)
      for (const camera of await cameras.all()) {
        await expect(camera).toBeInViewport({ ratio: 0.95 })
      }
    }
    await expect(rooms).toBeVisible()
    expect(await sharer.evaluate(() => window.__syntheticPresentation?.drawnFrames)).toBe(drawsBeforeResize)
    const heldFrames = await heldPicture.evaluate(video => video.getVideoPlaybackQuality().totalVideoFrames)
    await sharer.evaluate(() => { window.__syntheticPresentation!.pauseUntilMs = performance.now() })
    await expect.poll(() => heldPicture.evaluate(video => video.getVideoPlaybackQuality().totalVideoFrames)).toBeGreaterThan(heldFrames + 3)

    await viewer.setViewportSize({ width: 1440, height: 900 })
    await expect(rooms).toBeVisible()
    await expect(presentation).toBeInViewport({ ratio: 1 })
    await expect(cameras).toHaveCount(3)
  } finally {
    await Promise.all(contexts.map(context => context.close()))
  }
})

test('Fleetwing camera paging changes the actual sender and preserves speech in a 32-tile gallery', async ({ browser, baseURL }) => {
  const contexts = await Promise.all([0, 1].map(() => newDeviceContext(browser, baseURL!)))
  try {
    const [viewer, publisher] = await Promise.all(contexts.map(async context => {
      await context.addInitScript(SYNTHETIC_MIC)
      const page = await context.newPage()
      await page.setViewportSize({ width: 1440, height: 900 })
      await page.goto(baseURL!)
      await openSettings(page, 'Calls')
      await page.getByRole('checkbox', { name: /Require Fleetwing/ }).check()
      await closeSettings(page)
      return page
    }))
    const url = await createRoom(viewer, baseURL!)
    await open(publisher, url, 'Bo')
    await joinDoor(publisher)
    await turnOnMedia(viewer)
    await turnOnMedia(publisher)
    for (const page of [viewer, publisher]) {
      await expect(page.locator('#fleetwingCall')).toContainText('Received signed media', { timeout: 20000 })
      await expect.poll(async () => (await page.evaluate(inbound)).framesDecoded).toBeGreaterThan(5)
    }
    await chooseView(viewer, 'Gallery')
    // Only the two endpoints exchange media. Extra tiles exercise the real
    // pager without creating thirty more capture pipelines on the test host.
    await addStandIns(viewer, Array.from({ length: 30 }, (_, i) => ['Guest ' + i, false]))
    const pager = viewer.locator('#galleryPager')
    await expect(viewer.locator('#galleryPageStatus')).toHaveAttribute('aria-label', /, 32 tiles$/)
    const sending = () => publisher.evaluate(() => {
      const pcs = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs
      return pcs.filter(pc => pc.connectionState === 'connected').flatMap(pc =>
        pc.getSenders().filter(s => s.track?.kind === 'video').map(s => s.getParameters().encodings[0].active))
    })
    await pager.getByRole('button', { name: 'Next gallery page' }).focus()
    await viewer.keyboard.press('End')
    await expect.poll(sending).toEqual([false])
    const stopped = await viewer.evaluate(inbound)
    await expect.poll(async () => (await viewer.evaluate(inbound)).audioEnergy).toBeGreaterThan(stopped.audioEnergy)
    await expect.poll(async () => (await publisher.evaluate(inbound)).framesDecoded).toBeGreaterThan(10)
    await pager.focus()
    await viewer.keyboard.press('Home')
    await expect.poll(sending).toEqual([true])
    await expect.poll(async () => (await viewer.evaluate(inbound)).framesDecoded).toBeGreaterThan(stopped.framesDecoded + 5)

    // A popped-out share has a second sink for the same camera. Hiding
    // that camera there leaves only the presentation active.
    await publisher.locator('#toggleScreen').click()
    await expect(viewer.locator('#room video.screenPreview')).toBeVisible()
    await viewer.locator('#room .participant[data-name="Bo"] .shareExpand').click()
    const popupReady = viewer.waitForEvent('popup')
    await viewer.locator('dialog.shareViewer').getByRole('button', { name: 'Pop out', exact: true }).click()
    const popup = await popupReady
    await chooseView(viewer, 'Gallery')
    await pager.focus()
    await pager.press('End')
    const ownerCamera = popup.locator('.shareOwnerCamera video')
    const cameraFrames = () => ownerCamera.evaluate((video: HTMLVideoElement) => video.getVideoPlaybackQuality().totalVideoFrames)
    const start = await cameraFrames()
    await expect.poll(cameraFrames).toBeGreaterThan(start + 10)
    await expect.poll(sending).toEqual([true, true])
    await popup.getByRole('button', { name: 'Hide camera', exact: true }).click()
    await expect.poll(async () => (await sending()).filter(Boolean)).toHaveLength(1)
    const presentation = popup.locator('.shareStage > video')
    const shareTime = await presentation.evaluate((video: HTMLVideoElement) => video.currentTime)
    await expect.poll(() => presentation.evaluate((video: HTMLVideoElement) => video.currentTime)).toBeGreaterThan(shareTime)
    await popup.getByRole('button', { name: 'Show camera', exact: true }).click()
    await expect.poll(sending).toEqual([true, true])
  } finally { await Promise.all(contexts.map(context => context.close())) }
})

test('32 people keep their gallery page and sustained voices get priority on page one and on stage', async ({ browser, baseURL }) => {
  const context = await newDeviceContext(browser, baseURL!)
  try {
    const viewer = await context.newPage()
    await viewer.setViewportSize({ width: 1440, height: 900 })
    await createRoom(viewer, baseURL!)
    await turnOnMedia(viewer)
    await addStandIns(viewer, Array.from({ length: 31 }, (_, index) => [`Guest ${index + 1}`, index === 30]))

    const stage = viewer.locator('#room')
    const pager = viewer.locator('#galleryPager')
    const offPageSpeakers = pager.locator('.gallerySpeaking')
    const last = stage.locator('[data-name="Guest 31"]')
    const first = stage.locator('[data-name="Guest 1"]')
    // The page count is spoken in full; the pager shows only "1 of 3", to keep it to one row.
    await expect(viewer.locator('#galleryPageStatus')).toHaveAttribute('aria-label', /, 32 tiles$/)
    await expect(last).toHaveAttribute('data-layout-hidden')
    await expect(first).not.toHaveAttribute('data-layout-hidden')
    await expect(offPageSpeakers).toBeEmpty()
    const { width, height } = (await first.boundingBox())!
    await shot(viewer, '32-gallery-first-page')
    const next = pager.getByRole('button', { name: 'Next gallery page' })
    await next.focus()
    await viewer.keyboard.press('End')
    await expect(last).not.toHaveAttribute('data-layout-hidden')
    await expect(next).toBeDisabled()
    await expect(pager).toBeFocused({ timeout: 3_000 })
    const finalCard = (await last.boundingBox())!
    expect({ width: finalCard.width, height: finalCard.height }).toEqual({ width, height })
    await shot(viewer, '32-gallery-final-page')
    await last.evaluate(tile => tile.classList.add('speaking'))
    await expect(viewer.locator('#speakingNow')).toContainText('Guest 31')
    await expect(first).toHaveAttribute('data-layout-hidden')
    await first.evaluate(tile => tile.classList.add('speaking'))
    await expect(offPageSpeakers).toHaveText('Speaking off page: Guest 1')
    await first.evaluate(tile => tile.classList.remove('speaking'))
    await expect(offPageSpeakers).toBeEmpty()
    await viewer.keyboard.press('Home')
    await expect(last).not.toHaveAttribute('data-layout-hidden')
    await expect(pager).toHaveAttribute('data-page', '1')
    await expect(first).not.toHaveAttribute('data-layout-hidden')

    // A second sustained voice should make page one without taking focus
    // away from someone who is about to activate a person's controls.
    const otherSpeaker = stage.locator('[data-name="Guest 30"]')
    await expect(otherSpeaker).toHaveAttribute('data-layout-hidden')
    const visible = stage.locator('.participant:not([data-layout-hidden])')
    const names = await visible.evaluateAll(tiles => tiles.map(tile => (tile as HTMLElement).dataset.name))
    const focusedName = names.filter(name => name?.startsWith('Guest ') && name !== 'Guest 31').at(-1)!
    const focusedPin = stage.getByRole('button', { name: `Pin ${focusedName}`, exact: true })
    await focusedPin.focus()
    await otherSpeaker.evaluate(tile => tile.classList.add('speaking'))
    await expect(otherSpeaker).not.toHaveAttribute('data-layout-hidden')
    await expect(focusedPin).toBeFocused({ timeout: 3_000 })
    await otherSpeaker.evaluate(tile => tile.classList.remove('speaking'))

    await chooseCallLayout(viewer, 'Speaker')
    await expect(last).toHaveAttribute('data-featured')
    const speakerWidth = (await last.boundingBox())!.width
    expect(speakerWidth).toBeGreaterThan((await first.boundingBox())!.width)
    await first.evaluate(tile => tile.classList.add('speaking'))
    await expect(last).toHaveAttribute('data-featured')
    await last.evaluate(tile => tile.classList.remove('speaking'))
    await expect(first).toHaveAttribute('data-featured')
    await expect(last).not.toHaveAttribute('data-featured')
  } finally {
    await context.close()
  }
})

test('three cameras belonging to one person have separate visible slots', async ({ browser, baseURL }, info) => {
  test.skip(!['chromium', 'chromium-desktop'].includes(info.project.name), 'Synthetic camera fixture needs Chromium')
  const context = await newDeviceContext(browser, baseURL!, { reducedMotion: 'reduce' })
  try {
    const page = await context.newPage()
    await page.setViewportSize({ width: 1728, height: 996 })
    const url = await createRoom(page, baseURL!)
    await joinWithMedia(page, url, 'Ada')
    // Same DOM contract as render(): one participant, a holder per device.
    // Audio-only holders must not consume a camera slot.
    await page.evaluate(() => {
      const box = document.createElement('div')
      box.className = 'participant onCall'
      box.dataset.participant = 'three-camera-fixture'
      box.dataset.name = 'Three devices'
      const heading = document.createElement('h3'); heading.textContent = 'Three devices'; box.append(heading)
      const feeds = [
        { colour: '#3972c8', label: 'Phone', width: 270, height: 480 },
        { colour: '#248556', label: 'Tablet', width: 450, height: 480 },
        { colour: '#c58b23', label: 'Upright camera', width: 384, height: 480 },
      ]
      for (const { colour, label, width, height } of feeds) {
        const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height
        const ctx = canvas.getContext('2d')!
        ctx.fillStyle = colour; ctx.fillRect(0, 0, width, height)
        ctx.fillStyle = '#fff'; ctx.font = '32px sans-serif'; ctx.fillText(label, 24, 100)
        const video = document.createElement('video')
        video.muted = true; video.autoplay = true; video.playsInline = true
        video.srcObject = canvas.captureStream(2)
        const holder = document.createElement('div'); holder.className = 'media'; holder.append(video); box.append(holder)
        const audioOnly = document.createElement('div'); audioOnly.className = 'media'; audioOnly.append(document.createElement('audio')); box.append(audioOnly)
      }
      document.getElementById('room')!.append(box)
    })
    const cameras = page.locator('[data-participant="three-camera-fixture"] video')
    await expect(cameras).toHaveCount(3)
    await expect.poll(() => cameras.evaluateAll(videos => videos.every(v => (v as HTMLVideoElement).videoWidth > 0))).toBe(true)
    const overlaps = () => cameras.evaluateAll(videos => {
      const boxes = videos.map(video => video.getBoundingClientRect())
      return boxes.flatMap((a, i) => boxes.slice(i + 1).flatMap((b, j) => {
        const width = Math.min(a.right, b.right) - Math.max(a.left, b.left)
        const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
        return width > 1 && height > 1 ? [`cameras ${i} and ${i + j + 1} overlap`] : []
      }))
    })
    for (const size of [{ width: 1728, height: 996 }, { width: 1440, height: 900 }, { width: 1280, height: 720 }]) {
      await page.setViewportSize(size)
      await expect.poll(overlaps, { message: `${size.width}: each device camera needs its own slot` }).toEqual([])
      await expect.poll(() => cameras.evaluateAll(videos => videos.map(video => {
        const camera = video as HTMLVideoElement
        const { width, height } = camera.getBoundingClientRect()
        return { aspectMatches: Math.abs(width / height - camera.videoWidth / camera.videoHeight) < .04, fit: getComputedStyle(camera).objectFit }
      })), { timeout: 5_000, message: `${size.width}: every portrait feed fills a slot in its own shape` })
        .toEqual(Array.from({ length: 3 }, () => ({ aspectMatches: true, fit: 'cover' })))
      for (const camera of await cameras.all()) await expect(camera).toBeInViewport({ ratio: 1 })
      for (const selector of ['#toggleMic', '#toggleCamera', '#callExtras', '#leaveCall']) {
        await expect(page.locator(selector), `${size.width}: ${selector}`).toBeInViewport({ ratio: 1 })
      }
      if (size.width === 1728) {
        const preview = (await page.locator('#room > .participant[data-floating]').boundingBox())!
        const group = (await page.locator('[data-participant="three-camera-fixture"]').boundingBox())!
        expect(preview.width).toBeGreaterThan(176)
        expect(preview.y - group.y - group.height).toBeGreaterThanOrEqual(TILE_GAP - 1)
      }
      await page.screenshot({ path: info.outputPath(`three-cameras-${size.width}.png`) })
    }
    // A camera ending closes its slot; later devices must not keep a stale index.
    await cameras.nth(1).evaluate(video => {
      const stream = (video as HTMLVideoElement).srcObject
      if (stream instanceof MediaStream) for (const track of stream.getTracks()) track.stop()
      video.parentElement!.remove()
    })
    await expect(cameras).toHaveCount(2)
    await expect.poll(overlaps).toEqual([])
    await expect.poll(() => cameras.evaluateAll(videos => videos.every(video => {
      const camera = video as HTMLVideoElement
      const { width, height } = camera.getBoundingClientRect()
      return Math.abs(width / height - camera.videoWidth / camera.videoHeight) < .04
    }))).toBe(true)
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(page.locator('#room')).toHaveAttribute('data-compact-stage')
    for (const camera of await cameras.all()) await expect(camera).toBeInViewport({ ratio: .95 })
    await expect.poll(overlaps).toEqual([])
    await page.locator('#callChatToggle').click()
    await expect(page.locator('#room')).not.toHaveAttribute('data-layout')
    await expect.poll(() => cameras.evaluateAll(videos => videos.every(video => {
      const style = (video as HTMLElement).style
      return !video.hasAttribute('data-camera-index')
        && ['--camera-index', '--camera-offset', '--camera-span'].every(name => !style.getPropertyValue(name))
    }))).toBe(true)
    await page.locator('#callChatBarReturn').click()
    await page.setViewportSize({ width: 1280, height: 530 })
    await expect(page.locator('#room')).toHaveAttribute('data-layout', 'solo')
    for (const camera of await cameras.all()) await expect(camera).toBeInViewport({ ratio: .95 })
    await page.setViewportSize({ width: 1280, height: 720 })
    await expect(page.locator('#room')).toHaveAttribute('data-layout', 'solo')
    await expect.poll(overlaps).toEqual([])

    await page.setViewportSize({ width: 1728, height: 820 })
    await addStandIns(page, [['Bob', true], ['Cleo', true], ['Drew', true]])
    await expect(page.locator('#room')).toHaveAttribute('data-layout', 'gallery')
    await expect(page.locator('#room')).toHaveAttribute('data-slot-shape', 'wide')
    await settle(page, 5)
    const gallery = await tiles(page)
    const pair = gallery.find(person => person.name === 'Three devices')!.box
    const row = gallery.map(person => person.box).filter(box => Math.abs(box.y - pair.y) <= 2).sort((a, b) => a.x - b.x)
    expect(row.length).toBeGreaterThan(1)
    const index = row.indexOf(pair)
    const left = row[index - 1]
    const right = row[index + 1]
    if (left) expect(Math.abs(pair.x - (left.x + left.width) - TILE_GAP)).toBeLessThanOrEqual(2)
    if (right) expect(Math.abs(right.x - (pair.x + pair.width) - TILE_GAP)).toBeLessThanOrEqual(2)
    await page.screenshot({ path: info.outputPath('portrait-group-gallery.png') })
  } finally { await context.close() }
})

test('a narrow gallery uses the available width for portrait cameras and a share', async ({ browser, baseURL }, info) => {
  const context = await newDeviceContext(browser, baseURL!, { reducedMotion: 'reduce' })
  try {
    await context.addInitScript(() => {
      navigator.mediaDevices.getDisplayMedia = async () => {
        const canvas = document.createElement('canvas')
        canvas.width = 960
        canvas.height = 540
        const paint = canvas.getContext('2d')!
        const draw = () => {
          paint.fillStyle = '#063e58'
          paint.fillRect(0, 0, canvas.width, canvas.height)
          paint.fillStyle = '#62dbbe'
          paint.fillRect(canvas.width - 24, 0, 24, canvas.height)
        }
        const stream = canvas.captureStream(12)
        const track = stream.getVideoTracks()[0]!
        const getSettings = track.getSettings.bind(track)
        track.getSettings = () => ({ ...getSettings(), displaySurface: 'browser' })
        draw()
        setInterval(draw, 80)
        return stream
      }
    })
    const page = await context.newPage()
    await page.setViewportSize({ width: 950, height: 685 })
    const url = await createRoom(page, baseURL!)
    await joinWithMedia(page, url, 'Ada')
    await page.locator('#toggleScreen').click()
    await expect(page.locator('#room video.screenPreview')).toBeVisible()
    await chooseCallLayout(page, 'Gallery')
    await addStandIns(page, [['Bea', true, 'portrait'], ['Cy', true, 'portrait']])

    const room = page.locator('#room')
    await expect(room).toHaveAttribute('data-layout', 'gallery')
    await expect.poll(async () => {
      const stack = await tiles(page)
      const stage = (await room.boundingBox())!
      const share = await room.locator('video.screenPreview').boundingBox()
      const expand = await room.locator('.shareExpand[data-on-stage]').boundingBox()
      const beside = stack.find(({ name }) => name === 'Cy')?.box
      if (!share || !expand || !beside) return
      const slotLeft = beside.x + beside.width + TILE_GAP
      const slotRight = slotLeft + Math.floor(beside.height * 16 / 9)
      return {
        people: stack.length,
        portraits: stack.filter(({ box, portraitAspect }) => portraitAspect !== null &&
          Math.abs(box.width / box.height - portraitAspect) < 0.02).map(({ name }) => name).sort(),
        shareFollowsSource: Math.abs(share.width / share.height - 16 / 9) < 0.02,
        shareBesidePortrait: Math.abs(share.x + share.width / 2 - (slotLeft + slotRight) / 2) < 2 &&
          Math.abs(share.y + share.height - (beside.y + beside.height)) < 2,
        roomForExpand: expand.x >= slotLeft && expand.x + expand.width <= slotRight + 1 &&
          expand.y + expand.height <= share.y,
        rowUsesWidth: slotRight - beside.x > stage.width * 0.85,
      }
    }).toEqual({ people: 3, portraits: ['Bea', 'Cy'], shareFollowsSource: true,
      shareBesidePortrait: true, roomForExpand: true, rowUsesWidth: true })
    await page.screenshot({ path: info.outputPath('narrow-gallery-with-share.png') })
  } finally {
    await context.close()
  }
})

test('a new screen share fits its full Expand button on the first layout', async ({ browser, baseURL }) => {
  const viewerContext = await newDeviceContext(browser, baseURL!)
  const sharerContext = await newDeviceContext(browser, baseURL!)
  try {
    const viewer = await viewerContext.newPage(), sharer = await sharerContext.newPage()
    await viewer.setViewportSize({ width: 1320, height: 880 })
    const url = await createRoom(viewer, baseURL!)
    await joinWithMedia(viewer, url, 'Ada')
    await joinWithMedia(sharer, url, 'Bob')
    const room = viewer.locator('#room')
    await expect(room.locator('[data-name="Bob"] video:not(.awaitingFrame)')).toBeVisible()
    await room.evaluate(stage => {
      const observe = new MutationObserver(() => {
        const button = stage.querySelector<HTMLButtonElement>('[data-name="Bob"] .shareExpand[data-on-stage]')
        if (!button) return
        const rect = button.getBoundingClientRect(), bounds = stage.getBoundingClientRect()
        stage.dataset.firstShareButtonFits = String(rect.right <= bounds.right + 0.5
          && rect.left >= bounds.left - 0.5 && button.scrollWidth <= button.clientWidth + 1)
        observe.disconnect()
      })
      observe.observe(stage, { subtree: true, childList: true, attributeFilter: ['data-on-stage'] })
    })
    await sharer.locator('#toggleScreen').click()
    await expect(room).toHaveAttribute('data-first-share-button-fits', 'true')
    await room.getByRole('button', { name: 'Expand screen share from Bob' }).click()
    await expect(viewer.locator('dialog.shareViewer')).toBeVisible()
  } finally { await Promise.all([viewerContext.close(), sharerContext.close()]) }
})

for (const phone of [false, true]) {
  test(`gallery pages preserve live audio and an independent share viewer (${phone ? 'touch phone' : 'desktop'})`, async ({ browser, baseURL }) => {
    test.skip(test.info().project.name !== 'chromium', 'Chromium supplies the synthetic microphone, camera and touch input')
    const contexts: BrowserContext[] = []
    try {
      const context = await newDeviceContext(browser, baseURL!, phone ? { isMobile: true, hasTouch: true } : {})
      contexts.push(context)
      const page = await context.newPage()
      await page.setViewportSize(phone ? { width: 390, height: 844 } : { width: 1440, height: 900 })
      const url = await createRoom(page, baseURL!)
      await joinWithMedia(page, url, 'Ada')
      const bob = await join(browser, baseURL!, url, 'Bob', contexts)
      await bob.locator('#toggleScreen').click()
      await expect(page.locator('#room video.screenPreview')).toBeVisible()
      await page.locator('#room .participant[data-name="Bob"] .shareExpand').click()
      const popupReady = page.waitForEvent('popup')
      await page.locator('dialog.shareViewer').getByRole('button', { name: 'Pop out', exact: true }).click()
      const popup = await popupReady
      const popupVideo = popup.locator('.shareStage > video')
      await expect.poll(() => popupVideo.evaluate((video: HTMLVideoElement) => video.currentTime)).toBeGreaterThan(0)
      if (phone) await expect(page.locator('#room')).toHaveAttribute('data-compact-stage')
      await chooseView(page, 'Gallery')
      // Two real media participants plus layout stand-ins. This proves
      // paging behaviour, not a 26-person encoded-media capacity claim.
      await addStandIns(page, Array.from({ length: 24 }, (_, i) => [`Guest ${i}`, i % 3 !== 0] as [string, boolean]))
      const pager = page.locator('#galleryPager')
      await expect(pager).toBeVisible()
      await expect(pager).toHaveAttribute('data-page', '1')
      const bobCamera = page.locator('#room .participant[data-name="Bob"] video:not(.screenPreview)')
      await bobCamera.evaluate((video: HTMLVideoElement) => {
        const win = window as unknown as { __galleryCamera: HTMLVideoElement; __galleryTrack: MediaStreamTrack }
        win.__galleryCamera = video; win.__galleryTrack = (video.srcObject as MediaStream).getVideoTracks()[0]
      })
      const audioCount = await page.locator('#room audio').count()
      const energy = (await page.evaluate(inbound)).audioEnergy
      const popupTime = await popupVideo.evaluate((video: HTMLVideoElement) => video.currentTime)
      await pager.getByRole('button', { name: 'Next gallery page' }).click()
      await expect(pager).toHaveAttribute('data-page', '2')
      await expect.poll(() => bobCamera.evaluate((video: HTMLVideoElement) => video.paused)).toBe(true)
      await expect.poll(() => page.evaluate(inbound).then(stats => stats.audioEnergy)).toBeGreaterThan(energy)
      await expect.poll(() => popupVideo.evaluate((video: HTMLVideoElement) => video.currentTime)).toBeGreaterThan(popupTime)
      await expect(popup.locator('audio')).toHaveCount(0)
      await expect(page.locator('#room audio')).toHaveCount(audioCount)
      await expect(pager.locator('.gallerySpeaking')).toContainText('Bob')
      await addStandIns(page, [['Newcomer', false]])
      await expect(pager).toHaveAttribute('data-page', '2')

      // Keyboard controls leave page selection with the member; returning
      // uses the original element and received track, not another decoder.
      await pager.focus(); await pager.press('Home')
      await expect(pager).toHaveAttribute('data-page', '1')
      await expect.poll(() => bobCamera.evaluate((video: HTMLVideoElement) => !video.paused && video.currentTime > 0)).toBe(true)
      expect(await bobCamera.evaluate((video: HTMLVideoElement) => {
        const win = window as unknown as { __galleryCamera: HTMLVideoElement; __galleryTrack: MediaStreamTrack }
        return video === win.__galleryCamera && (video.srcObject as MediaStream).getVideoTracks()[0] === win.__galleryTrack
      })).toBe(true)
      if (phone) {
        const nextBox = (await pager.getByRole('button', { name: 'Next gallery page' }).boundingBox())!
        expect(nextBox.width).toBeGreaterThanOrEqual(44); expect(nextBox.height).toBeGreaterThanOrEqual(44)
        expect(nextBox.y + nextBox.height).toBeLessThanOrEqual(844)
        const cards = await tiles(page)
        expectGalleryCards(cards, 'phone gallery with portrait and desktop cameras')
        expect(await page.locator('#room').getAttribute('data-slot-shape')).toBe('upright')
        expect(new Set(cards.map(card => card.box.x)).size).toBeGreaterThan(1)
        await shot(page, 'phone-gallery-first-page')
        const tile = (await page.locator('#room .participant[data-name="Ada"] video:not(.screenPreview)').boundingBox())!
        const y = tile.y + tile.height / 2
        const input = await context.newCDPSession(page)
        await input.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 320, y }] })
        await input.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 80, y }] })
        await input.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
        await expect(pager).toHaveAttribute('data-page', '2')
        await input.detach()
      } else {
        await pager.press('End')
        await expect(pager.getByRole('button', { name: 'Next gallery page' })).toBeDisabled()
        await pager.press('PageUp')
        await expect(pager.getByRole('button', { name: 'Next gallery page' })).toBeEnabled()
      }
      await popup.close()
    } finally {
      for (const context of contexts) await context.close()
    }
  })
}

test('two upright pictures fill aligned cards in a one-to-one call', async ({ browser, baseURL }, info) => {
  const context = await newDeviceContext(browser, baseURL!, { reducedMotion: 'reduce' })
  try {
    await context.addInitScript(() => {
      localStorage.setItem('kithmoot.call.effectMode', 'off')
      const openDevice = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
      navigator.mediaDevices.getUserMedia = async constraints => {
        if (!constraints?.video) return openDevice(constraints)
        const canvas = document.createElement('canvas')
        canvas.width = 270; canvas.height = 480
        const ctx = canvas.getContext('2d')!
        const draw = () => {
          ctx.fillStyle = '#204458'; ctx.fillRect(0, 0, 270, 480)
          ctx.fillStyle = '#97cbd2'; ctx.beginPath(); ctx.arc(135, 230, 60, 0, 2 * Math.PI); ctx.fill()
        }
        draw(); setInterval(draw, 100)
        return canvas.captureStream(10)
      }
    })
    const page = await context.newPage()
    // Not 1440: there the stage is 648px wide, and Chrome on Linux and Windows
    // keeps a 15px classic scrollbar gutter inside it (`scrollbar-gutter:
    // stable`) that a Mac's overlay scrollbars do not take. That puts this
    // call on the other side of the solo layout's thresholds, with a smaller
    // self-view beside the caller. At 1480 the stage is 720px everywhere.
    await page.setViewportSize({ width: 1480, height: 900 })
    const url = await createRoom(page, baseURL!)
    await joinWithMedia(page, url, 'Ada')
    await addStandIns(page, [['Bea', true, 'portrait']])
    await expect(page.locator('#room')).toHaveAttribute('data-layout', 'solo')
    await expect.poll(async () => {
      const [ada, bea] = (await tiles(page)).sort((a, b) => a.name.localeCompare(b.name))
      return !!ada && !!bea && ada.portraitAspect === bea.portraitAspect && ada.portraitAspect !== null
        && ada.box.width >= 280 && ada.box.y === bea.box.y && ada.box.height === bea.box.height
        && Math.abs(ada.box.width - bea.box.width) <= 1
        && ada.box.x - bea.box.x - bea.box.width === TILE_GAP
    }).toBe(true)
    await page.screenshot({ path: info.outputPath('aligned-portrait-cameras.png') })
  } finally {
    await context.close()
  }
})

test('a remote phone camera keeps rendering through live rotation', async ({ browser, baseURL }, info) => {
  test.skip(!baseURL, 'no baseURL resolved')
  const publishesPortrait = info.project.name !== 'chromium-desktop'
  const contexts: BrowserContext[] = []
  const viewer = await newDeviceContext(browser, baseURL!, { reducedMotion: 'reduce' })
  const phone = await newDeviceContext(browser, baseURL!, {
    reducedMotion: 'reduce',
    ...(publishesPortrait ? { isMobile: true, hasTouch: true } : {}),
  })
  contexts.push(viewer, phone)
  await phone.addInitScript(() => {
    localStorage.setItem('kithmoot.call.effectMode', 'off')
    const native = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
    navigator.mediaDevices.getUserMedia = async constraints => {
      if (!constraints?.video) return native(constraints)
      const canvas = document.createElement('canvas')
      const draw = () => {
        const context = canvas.getContext('2d')!
        context.fillStyle = canvas.height > canvas.width ? '#21583d' : '#273da0'
        context.fillRect(0, 0, canvas.width, canvas.height)
        context.fillStyle = '#ffc85c'; context.fillRect(0, 0, canvas.width, 35)
        context.fillStyle = '#65dfba'; context.fillRect(0, canvas.height - 35, canvas.width, 35)
        context.fillStyle = '#fff'; context.font = '24px sans-serif'; context.fillText('Synthetic phone', 20, canvas.height / 2)
      }
      Object.assign(window, { rotateTestPhone: (portrait: boolean) => {
        canvas.width = portrait ? 360 : 640; canvas.height = portrait ? 640 : 360; draw()
      } })
      ;(window as unknown as { rotateTestPhone(portrait: boolean): void }).rotateTestPhone(true)
      const timer = setInterval(draw, 80), stream = canvas.captureStream(12)
      const track = stream.getVideoTracks()[0]!, stop = track.stop.bind(track)
      track.stop = () => { clearInterval(timer); stop() }
      if (constraints.audio) for (const audio of (await native({ audio: constraints.audio })).getAudioTracks()) stream.addTrack(audio)
      return stream
    }
  })
  try {
    const page = await viewer.newPage(), source = await phone.newPage()
    // Wider than 1440 for the scrollbar gutter: see the test above.
    await page.setViewportSize({ width: 1480, height: 900 })
    const url = await createRoom(page, baseURL!, undefined, 'Viewer')
    await joinWithMedia(page, url, 'Viewer')
    await source.setViewportSize(publishesPortrait ? { width: 390, height: 844 } : { width: 1440, height: 900 })
    await open(source, url, 'Phone'); await joinDoor(source)
    await expect(source.locator('#callToggle')).toHaveText('Join call', { timeout: 60_000 })
    await source.locator('#callToggle').click(); await source.locator('#toggleCamera').click()
    const tile = page.locator('#room > .participant[data-name="Phone"]')
    const camera = tile.locator('.media > video:not(.screenPreview)')
    const shape = () => camera.evaluate((video: HTMLVideoElement) => {
      const participant = video.closest('.participant')
      // The camera can move between tiles after Playwright resolves the locator.
      if (!participant || !video.isConnected) {
        return { natural: NaN, tile: NaN, picture: NaN, widthGap: NaN, heightGap: NaN, fit: '' }
      }
      const tile = participant.getBoundingClientRect(), picture = video.getBoundingClientRect()
      return { natural: video.videoWidth / video.videoHeight, tile: tile.width / tile.height, picture: picture.width / picture.height, widthGap: Math.abs(tile.width - picture.width), heightGap: Math.abs(tile.height - picture.height), fit: getComputedStyle(video).objectFit }
    })
    // The incoming colour proves that frames from the rotated source travelled
    // over the call even when the web camera publishes the same aspect ratio.
    const portraitPicture = () => camera.evaluate((video: HTMLVideoElement) => {
      const sample = document.createElement('canvas')
      sample.width = sample.height = 1
      const context = sample.getContext('2d')!
      context.drawImage(video, video.videoWidth / 2, video.videoHeight / 3, 1, 1, 0, 0, 1, 1)
      const [, green, blue] = context.getImageData(0, 0, 1, 1).data
      if (green! > blue! + 10) return true
      if (blue! > green! + 10) return false
      return null
    })
    await expect.poll(async () => (await shape()).natural, { timeout: 90_000 }).toBeCloseTo(9 / 16, 2)
    await expect.poll(async () => (await shape()).tile).toBeCloseTo(9 / 16, 2)
    await expect.poll(shape).toMatchObject({ widthGap: 0, heightGap: 0, fit: 'contain' })
    await expect.poll(portraitPicture).toBe(true)
    const pairBounds = async () => {
      const people = await tiles(page)
      const self = people.find(person => person.floating)!.box
      const phone = people.find(person => person.name === 'Phone')!.box
      const centreOffset = self.y + self.height / 2 - phone.y - phone.height / 2
      return { self, phone, centreOffset }
    }
    await expect.poll(async () => {
      const { self, phone, centreOffset } = await pairBounds()
      return self.width >= 300 && Math.abs(self.x - phone.x - phone.width - TILE_GAP) <= 1
        && centreOffset > 0 && centreOffset < (phone.height - self.height) / 4
    }, { message: 'the larger self-view sits near eye level beside the portrait caller' }).toBe(true)
    await info.attach('mixed-two-person-camera-bounds', { body: JSON.stringify(await pairBounds()), contentType: 'application/json' })
    await mkdir(SHOTS, { recursive: true }); await shot(page, 'portrait-camera-solo')
    await page.setViewportSize({ width: 960, height: 650 })
    await expect(page.locator('#chatInput')).toBeInViewport({ ratio: 1 })
    await expect.poll(async () => {
      const two = await tiles(page)
      const self = two.find(person => person.floating)?.box
      const phone = two.find(person => person.name === 'Phone')?.box
      return self && phone && self.width >= 180
        && self.x - phone.x - phone.width >= TILE_GAP - 1
    }, { message: 'the readable self-view clears the portrait camera in a short desktop stage' }).toBe(true)
    await shot(page, 'portrait-camera-solo-with-chat-960')
    await page.setViewportSize({ width: 1480, height: 900 })
    const stream = await camera.evaluate((video: HTMLVideoElement) => (video.srcObject as MediaStream).id)
    if (publishesPortrait) await source.setViewportSize({ width: 844, height: 390 })
    await source.evaluate(() => (window as unknown as { rotateTestPhone(portrait: boolean): void }).rotateTestPhone(false))
    await expect.poll(portraitPicture).toBe(false)
    if (publishesPortrait) {
      await expect.poll(async () => (await shape()).natural).toBeCloseTo(9 / 16, 2)
      await expect.poll(async () => (await shape()).tile).toBeCloseTo(9 / 16, 2)
    } else {
      await expect.poll(async () => (await shape()).natural).toBeCloseTo(16 / 9, 2)
      await expect(camera).not.toHaveAttribute('data-camera-orientation', 'portrait')
      // The chat column can leave the fitted stage narrower than it is tall.
      await expect.poll(async () => (await shape()).tile).toBeGreaterThan(9 / 16 + 0.1)
    }
    expect(await camera.evaluate((video: HTMLVideoElement) => (video.srcObject as MediaStream).id)).toBe(stream)
    await shot(page, 'portrait-camera-source-rotated')
    await source.evaluate(() => (window as unknown as { rotateTestPhone(portrait: boolean): void }).rotateTestPhone(true))
    await expect.poll(portraitPicture).toBe(true)
    await expect.poll(async () => (await shape()).tile).toBeCloseTo(9 / 16, 2)
    expect(await camera.evaluate((video: HTMLVideoElement) => (video.srcObject as MediaStream).id)).toBe(stream)
    await addStandIns(page, [['Friend', false]])
    await expect(page.locator('#room')).toHaveAttribute('data-layout', 'gallery')
    // The portrait card fills its width and keeps at least 75% of the source height.
    await expect.poll(async () => {
      const { tile, natural, widthGap, heightGap } = await shape()
      return widthGap === 0 && heightGap === 0 && natural / tile >= 0.74
    }).toBe(true)
    await tile.getByRole('button', { name: 'Pin Phone', exact: true }).click()
    await expect(page.locator('#room')).toHaveAttribute('data-layout', 'speaker')
    await expect.poll(async () => (await shape()).tile).toBeCloseTo(9 / 16, 2)
    await shot(page, 'portrait-camera-speaker')
    // Cross a presence heartbeat while watching every 50ms: a half-second
    // blank must not hide between two successful endpoint measurements.
    const continuity = await camera.evaluate(async (video: HTMLVideoElement) => {
      const stream = video.srcObject, holder = video.parentElement
      const canvas = document.createElement('canvas'); canvas.width = canvas.height = 16
      const context = canvas.getContext('2d', { willReadFrequently: true })!
      let samples = 0, blackSamples = 0, missingSamples = 0, replacedSamples = 0
      const timer = setInterval(() => {
        samples++
        if (!video.isConnected || video.parentElement !== holder || !video.checkVisibility()) missingSamples++
        if (video.srcObject !== stream) replacedSamples++
        context.drawImage(video, 0, 0, 16, 16)
        const pixels = context.getImageData(0, 0, 16, 16).data
        let light = 0
        for (let i = 0; i < pixels.length; i += 4) light += pixels[i] + pixels[i + 1] + pixels[i + 2]
        if (light / (16 * 16 * 3) < 4) blackSamples++
      }, 50)
      await new Promise(resolve => setTimeout(resolve, 22_000)); clearInterval(timer)
      return { samples, blackSamples, missingSamples, replacedSamples }
    })
    expect(continuity.samples).toBeGreaterThan(100)
    expect(continuity).toMatchObject({ blackSamples: 0, missingSamples: 0, replacedSamples: 0 })
    await test.info().attach('portrait-camera-continuity', { body: JSON.stringify(continuity), contentType: 'application/json' })
  } finally { for (const context of contexts) await context.close() }
})

test('every face is one box, from a call of two to a call of eight', async ({ browser, baseURL }) => {
  test.skip(!baseURL, 'no baseURL resolved')
  test.setTimeout(300_000)
  await mkdir(SHOTS, { recursive: true })
  const contexts: BrowserContext[] = []
  try {
    const first = await (async () => {
      // Measure layout endpoints, including a fixed share during scrolling.
      // Speaker changes can start another tile transition between geometry
      // reads; a sleep cannot settle continuously changing synthetic speech.
      const context = await newDeviceContext(browser, baseURL!, { reducedMotion: 'reduce' })
      contexts.push(context)
      const page = await context.newPage()
      await page.setViewportSize({ width: 1440, height: 900 })
      return page
    })()
    const url = await createRoom(first, baseURL!)
    await joinWithMedia(first, url, 'Ada')
    const pages = [first]

    // Two: a FaceTime call. The other person fills the stage, your own
    // picture floats in a corner.
    pages.push(await join(browser, baseURL!, url, 'Bob', contexts))
    const bobCamera = first.locator('#room > .participant[data-name="Bob"] .media > video:not(.screenPreview, .awaitingFrame)')
    await expect(bobCamera, "Bob's live camera is visible before checking the layout").toBeVisible({ timeout: 45_000 })
    await settle(first, 2)
    await expect(first.locator('#room')).toHaveAttribute('data-layout', 'solo')
    const two = await tiles(first)
    const mine = two.find(tile => tile.floating)!
    const theirs = two.find(tile => !tile.floating)!
    expect(mine, 'your own picture should float').toBeTruthy()
    expect(mine.name).toBe('Ada')
    // Portrait publication makes a narrower main picture; the other person
    // still gets most of the stage and our readable self-view stays smaller.
    expect(mine.box.width).toBeGreaterThanOrEqual(160)
    expect(theirs.box.width * theirs.box.height).toBeGreaterThan(mine.box.width * mine.box.height * 2)
    const otherRight = theirs.box.x + theirs.box.width
    if (mine.box.x < otherRight) {
      expect(mine.box.x + mine.box.width).toBeCloseTo(otherRight - 16, 0)
    } else {
      const stage = (await first.locator('#room').boundingBox())!
      expect(mine.box.x + mine.box.width).toBeLessThan(stage.x + stage.width)
    }
    expect(mine.box.y + mine.box.height).toBeCloseTo(theirs.box.y + theirs.box.height - 16, 0)
    await shot(first, '2-one-to-one')

    // The keyboard way to move it, remembered on this device.
    await chooseCallLayout(first, 'Move my picture')
    await expect.poll(async () => (await tiles(first)).find(tile => tile.floating)!.box.x).toBeLessThan(theirs.box.x + theirs.box.width / 2)
    expect(await first.evaluate(() => localStorage.getItem('kithmoot.call-self-corner'))).toBe('bottom-left')
    // And by dragging it to the top right.
    const floating = first.locator('#room > .participant[data-floating]')
    const start = await floating.boundingBox()
    const dragArea = (await first.locator('#room').boundingBox())!
    await first.mouse.move(start!.x + start!.width / 2, start!.y + start!.height / 2)
    await first.mouse.down()
    await first.mouse.move(dragArea.x + dragArea.width * .8, dragArea.y + dragArea.height * .15, { steps: 8 })
    await first.mouse.up()
    await expect.poll(() => first.evaluate(() => localStorage.getItem('kithmoot.call-self-corner'))).toBe('top-right')
    await first.waitForTimeout(400)
    await shot(first, '2-one-to-one-top-right')

    // Four, one of them with no camera: a common height and narrower portrait cards.
    await addStandIns(first, STAND_INS.slice(0, 2))
    await settle(first, 4)
    await expect(first.locator('#room')).toHaveAttribute('data-layout', 'gallery')
    const four = await tiles(first)
    expect(four.some(tile => tile.camera === 'off'), 'Di has no camera and should still have a tile').toBe(true)
    expectGalleryCards(four, '4 people, gallery')
    await shot(first, '4-gallery')

    await chooseView(first, 'Speaker')
    await expect(first.locator('#room')).toHaveAttribute('data-layout', 'speaker')
    await first.waitForTimeout(400)
    const speaker4 = await tiles(first)
    const featured = await first.locator('#room > .participant[data-featured]').getAttribute('data-name')
    expectFramedCards(speaker4.filter(tile => tile.name !== featured), '4 people, speaker strip')
    await shot(first, '4-speaker')
    expect(await first.evaluate(() => localStorage.getItem('kithmoot.call-view'))).toBe('speaker')
    await chooseView(first, 'Gallery')

    // Eight.
    await addStandIns(first, STAND_INS.slice(2))
    await settle(first, 8)
    const eight = await tiles(first)
    expectGalleryCards(eight, '8 people, gallery')
    await shot(first, '8-gallery')

    // Nothing moves while nobody joins or leaves, however the pictures are
    // getting on.
    await first.waitForTimeout(3000)
    expect(await tiles(first), 'a tile moved with nobody joining or leaving').toEqual(eight)

    await chooseView(first, 'Speaker')
    await first.waitForTimeout(400)
    const speaker8 = await tiles(first)
    const featured8 = await first.locator('#room > .participant[data-featured]').getAttribute('data-name')
    const speakerStrip8 = speaker8.filter(tile => tile.name !== featured8)
    expectFramedCards(speakerStrip8, '8 people, speaker strip')
    await expectSlimStrip(first, speakerStrip8, '8 people, speaker')
    await shot(first, '8-speaker')

    // Pin somebody: they take the big picture and keep it.
    const pinTarget = first.locator('#room > .participant', { hasText: 'Flo' })
    await pinTarget.hover()
    await pinTarget.getByRole('button', { name: 'Pin Flo' }).click()
    await expect(pinTarget).toHaveAttribute('data-featured', '')
    // Photograph the featured speaker and the rearranged strip.
    await first.mouse.move(0, 0)
    await first.waitForTimeout(500)
    await shot(first, '8-speaker-pinned')
    await pinTarget.getByRole('button', { name: 'Unpin Flo' }).click()

    // A share: the stage switches to it by itself, and people share a
    // thumbnail height beside it.
    await pages[1].locator('#toggleScreen').click()
    await expect(pages[1].locator('#toggleScreen')).toHaveAttribute('data-on', 'true')
    await expect(first.locator('#room')).toHaveAttribute('data-layout', 'share', { timeout: 60_000 })
    await expect(first.locator('#room video.screenPreview')).toBeVisible()
    // A visible track can still have no decoded dimensions. Its first
    // frame fits the picture inside the fixed stage, so measure scrolling
    // after decoding rather than comparing that fit with the empty slot.
    await expect.poll(() => first.locator('#room video.screenPreview').evaluate((video: HTMLVideoElement) =>
      video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0 && video.currentTime > 0
        && Math.abs(video.offsetHeight - video.offsetWidth * video.videoHeight / video.videoWidth) <= 1,
    ), { message: 'the shared screen has decoded before measuring its scroll position' }).toBe(true)
    // Hovering Flo to pin them scrolled the strip; start from the top.
    await first.locator('#room').evaluate(el => { el.scrollTop = 0; el.scrollLeft = 0 })
    await first.waitForTimeout(2000)
    const shared = await tiles(first)
    expect(shared).toHaveLength(8)
    expectFramedCards(shared, '8 people beside a share')
    await expectSlimStrip(first, shared, '8 people beside a share')
    const stage = await first.locator('#room video.screenPreview').boundingBox()
    const roomBox = (await first.locator('#room').boundingBox())!
    expect(stage!.width, 'the share should take most of the room').toBeGreaterThan(roomBox.width * 0.65)
    for (const tile of shared) {
      const overlapX = Math.min(tile.box.x + tile.box.width, stage!.x + stage!.width) - Math.max(tile.box.x, stage!.x)
      const overlapY = Math.min(tile.box.y + tile.box.height, stage!.y + stage!.height) - Math.max(tile.box.y, stage!.y)
      expect(overlapX > 1 && overlapY > 1, `${tile.name} sits on the share`).toBe(false)
    }
    await shot(first, '8-share')

    // Faces past the end of the room scroll; the share stays where it is.
    await first.locator('#room').evaluate(el => { el.scrollTop = el.scrollHeight; el.scrollLeft = el.scrollWidth })
    // The scroll event schedules the stage update; wait for that update
    // rather than reading before the share has followed the new offset.
    const drift = async () => {
      const scrolled = (await first.locator('#room video.screenPreview').boundingBox())!
      return Math.max(Math.abs(scrolled.y - stage!.y), Math.abs(scrolled.x - stage!.x))
    }
    await expect.poll(drift, { message: 'the share scrolled away with the faces', timeout: 3_000 }).toBeLessThanOrEqual(2)
    await shot(first, '8-share-scrolled')
    await first.locator('#room').evaluate(el => { el.scrollTop = 0; el.scrollLeft = 0 })

    // Hide people without video: the three with cameras off go.
    await chooseCallLayout(first, 'Hide people without video')
    await expect.poll(async () => (await tiles(first)).map(tile => tile.name).sort(), {
      message: 'all five cameras stay visible alongside the screen share',
    }).toEqual(['Ada', 'Bob', 'Cy', 'Ed', 'Gus'])
    await shot(first, '8-share-hide-no-video')
    expect(await first.evaluate(() => localStorage.getItem('kithmoot.call-hide-no-video'))).toBe('true')

    // The same stage in the dark theme, for the eye.
    await first.getByLabel('Hide people without video').evaluate(el => { (el as HTMLInputElement).click() })
    await first.emulateMedia({ colorScheme: 'dark' })
    await expect.poll(async () => (await tiles(first)).length).toBe(8)
    await first.waitForTimeout(500)
    await shot(first, '8-share-dark')
  } finally {
    for (const context of contexts) await context.close()
  }
})

test('the speaking cue is more than a colour, and is shown rather than spoken', async ({ browser, baseURL }) => {
  test.skip(!baseURL, 'no baseURL resolved')
  const contexts: BrowserContext[] = []
  try {
    const context = await newDeviceContext(browser, baseURL!)
    contexts.push(context)
    const page = await context.newPage()
    await page.setViewportSize({ width: 1440, height: 900 })
    const url = await createRoom(page, baseURL!)
    await joinWithMedia(page, url, 'Ada')
    await join(browser, baseURL!, url, 'Bob', contexts)
    const tile = page.locator('#room > .participant', { hasText: 'Bob' })
    await expect(tile).toHaveClass(/speaking/, { timeout: 30_000 })

    // A thicker ring and a solid label: the label's fill changes, not just
    // its hue, so the cue survives a colour it cannot be told by.
    // After the ring's 120ms ease in.
    // Polled: speech comes and goes, and on a slow runner one reading can
    // land in a pause, with the label back at rest for that moment.
    await ringSettled(tile)
    await expect.poll(() => tile.evaluate(el => {
      const label = el.querySelector('h3')!
      return { label: getComputedStyle(label).backgroundColor, ink: getComputedStyle(label).color }
    }), { timeout: 15_000 }).toEqual({ label: 'rgb(23, 96, 47)', ink: 'rgb(255, 255, 255)' })
    await expect(page.locator('#speakingNow')).toContainText('Bob')

    // B2: the h3's own colour is white on green, but `.name` set its own
    // colour and used to win the cascade back to the page's dark text in
    // light theme - about 2.3:1 on the green fill. It has to read white too.
    await page.emulateMedia({ colorScheme: 'light' })
    await expect.poll(() => tile.evaluate(el => getComputedStyle(el.querySelector('h3 .name')!).color)).toBe('rgb(255, 255, 255)')

    // Shown, never spoken: nothing on the call page announces speakers.
    await expect(page.locator('[aria-live] , [role="status"]').filter({ hasText: /speaking/i })).toHaveCount(0)
  } finally {
    for (const context of contexts) await context.close()
  }
})
