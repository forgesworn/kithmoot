import { test, expect, type Page, type CDPSession, type BrowserContext } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { deriveRoom, generateRoomSecret } from '../src/room.js'
import { encodeRoomLink } from '../src/link.js'
import { testRelaysFor } from './relays.js'
import { createRoom, joinWithMedia, newDeviceContext, open, join, showChats, openSettings, closeSettings, SYNTHETIC_SCREEN } from './browser.js'

/**
 * A phone in a call with four other people, at the text sizes and widths
 * where the call used to stop being usable: large in-app text on top of a
 * large browser setting, a zoomed page, a phone on its side.
 *
 * Browser text scaling is emulated with CDP `Page.setFontSizes` (the default
 * font size the root's percentage is taken from); page zoom as a narrower CSS
 * viewport. The in-app size is chosen through the real Settings radios.
 * Every check is a measurement, and each takes a screenshot into
 * test-results/a11y/ named `<check>--<config>.png`.
 */

const OUT = 'test-results/a11y'
mkdirSync(OUT, { recursive: true })

type Size = 'standard' | 'large' | 'huge'
interface Config { id: string; w: number; h: number; size: Size; font: number }
const CONFIGS: Config[] = [
  { id: 'p393-std-100', w: 393, h: 851, size: 'standard', font: 16 },
  { id: 'p393-std-200', w: 393, h: 851, size: 'standard', font: 32 },
  { id: 'l780-std-100', w: 780, h: 360, size: 'standard', font: 16 },
  { id: 'p393-huge-100', w: 393, h: 851, size: 'huge', font: 16 },
  { id: 'p393-huge-150', w: 393, h: 851, size: 'huge', font: 24 },
  { id: 'p360-huge-150', w: 360, h: 780, size: 'huge', font: 24 },
  { id: 'p412-huge-150', w: 412, h: 915, size: 'huge', font: 24 },
  { id: 'zoom262-huge-100', w: 262, h: 567, size: 'huge', font: 16 },
  { id: 'l851-huge-150', w: 851, h: 393, size: 'huge', font: 24 },
]
const by = (...ids: string[]) => CONFIGS.filter(c => ids.includes(c.id))
const SIZE_LABEL: Record<Size, string> = { standard: 'Standard', large: 'Large', huge: 'Huge' }

const NAMES = ['Ada', 'Bobo (speak)', 'Cleo Fairweather-Longname', 'Dev']
const SIDE_ROOMS = ['Book club', 'Allotment society']

interface Box { top: number; bottom: number; left: number; right: number; width: number; height: number }

/** Everything the checks read, in one round trip. */
async function read(page: Page) {
  return page.evaluate(() => {
    const visible = (el: Element) => {
      const r = el.getBoundingClientRect()
      const s = getComputedStyle(el)
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'
    }
    const box = (sel: string): Box | null => {
      const el = document.querySelector(sel)
      if (!el || !visible(el)) return null
      const r = el.getBoundingClientRect()
      return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }
    }
    return { vw: innerWidth, vh: innerHeight, boxes: {
      callSurface: box('#callSurface'), callDock: box('#callDock'), chatViewport: box('#chatViewport'),
      dockMic: box('#callDockMic'), dockBack: box('#callDockBack'),
    } }
  })
}

const inside = (b: Box | null, vw: number, vh: number) => !!b && b.left >= -1 && b.top >= -1 && b.right <= vw + 1 && b.bottom <= vh + 1

/** Interactive elements under 44 px, outside the allowed few (a radio or checkbox is its label's target). */
async function smallTargets(page: Page, scope = 'body'): Promise<string[]> {
  return page.evaluate(scopeSel => {
    const root = document.querySelector(scopeSel) ?? document.body
    const out: string[] = []
    for (const el of root.querySelectorAll<HTMLElement>('button, a[href], input, select, summary, textarea, [role=button], [role=tab], [role=menuitem]')) {
      const s = getComputedStyle(el)
      const r = el.getBoundingClientRect()
      if (r.width === 0 || r.height === 0 || s.visibility === 'hidden' || s.display === 'none') continue
      if (r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) continue
      if (el.closest('[hidden], [inert]')) continue
      if (el instanceof HTMLInputElement && (el.type === 'radio' || el.type === 'checkbox')) {
        const label = el.closest('label') ?? (el.id ? document.querySelector(`label[for="${el.id}"]`) : null)
        if (label) { const l = label.getBoundingClientRect(); if (l.width >= 44 && l.height >= 44) continue }
      }
      if (el.className && typeof el.className === 'string' && /sr-only|skipLink/.test(el.className) && r.width <= 1) continue
      if (r.width < 43.5 || r.height < 43.5) out.push(`${el.id || el.className || el.tagName}:${(el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 24)} ${Math.round(r.width)}x${Math.round(r.height)}`)
    }
    return out
  }, scope)
}

test('large text and a phone in a call', async ({ browser, baseURL }) => {
  test.setTimeout(900_000)
  test.skip(test.info().project.name !== 'chromium', 'Chromium supplies the fake media')
  const phone = { viewport: { width: 393, height: 851 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2, colorScheme: 'dark' as const }
  const contextA = await newDeviceContext(browser, baseURL!, phone)
  const others: BrowserContext[] = await Promise.all(NAMES.map(() => newDeviceContext(browser, baseURL!, { colorScheme: 'dark', viewport: { width: 900, height: 700 } })))
  const sides = SIDE_ROOMS.map((name, i) => {
    const secret = generateRoomSecret()
    return { roomId: deriveRoom(secret).roomId, name, link: encodeRoomLink(baseURL!, { secret, name, relays: testRelaysFor(baseURL!) ?? [], iceUrls: [] }), openedAt: Math.floor(Date.now() / 1000) - i * 60, readAt: 0 }
  })
  await contextA.addInitScript(rooms => { for (const room of rooms) localStorage.setItem('kithmoot.room.' + room.roomId, JSON.stringify(room)) }, sides)
  // A phone browser with no screen capture: its share is refused (check 19).
  await contextA.addInitScript(() => { try { Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', { value: undefined, configurable: true, writable: true }) } catch { /* already gone */ } })
  const pageA = await contextA.newPage()
  // Fail fast: an action that cannot find its target is a finding, not a 25 minute wait.
  pageA.setDefaultTimeout(20_000)
  const cdp: CDPSession = await contextA.newCDPSession(pageA)
  let current: Config = CONFIGS[0]!

  async function setSize(size: Size): Promise<void> {
    const have = await pageA.evaluate(() => document.documentElement.dataset.textSize)
    if (have === size) return
    await openSettings(pageA, 'Display')
    await pageA.getByRole('radio', { name: SIZE_LABEL[size], exact: true }).check()
    await closeSettings(pageA)
  }
  async function configure(c: Config, goto: () => Promise<void>): Promise<void> {
    current = c
    // Font first, then the viewport: the page measures on resize.
    await cdp.send('Page.setFontSizes', { fontSizes: { standard: c.font, fixed: Math.round(c.font * 13 / 16) } })
    await pageA.setViewportSize({ width: c.w, height: c.h })
    await setSize(c.size)
    await pageA.evaluate(() => window.dispatchEvent(new Event('resize')))
    await goto()
    await pageA.waitForTimeout(600)
  }
  const shot = (check: string) => pageA.screenshot({ path: `${OUT}/${check}--${current.id}.png` })
  /** Run a measurement over configs, softly, so one failure does not hide the rest. */
  async function sweep(check: string, configs: Config[], goto: () => Promise<void>, assert: (c: Config) => Promise<void>): Promise<void> {
    await test.step(check, async () => {
      for (const c of configs) {
        await configure(c, goto)
        await shot(check)
        try { await assert(c) } catch (e) { expect.soft(false, `${check} @ ${c.id}: ${(e as Error).message}`).toBe(true) }
      }
    })
  }

  const toCall = async () => {
    if (await pageA.locator('#deviceControls').isVisible() && await pageA.locator('#toggleMic').isVisible()) return
    if (!await pageA.locator('#callDockBack').isVisible()) await showChats(pageA)
    await pageA.locator('#callDockBack').click()
    await expect(pageA.locator('#toggleMic')).toBeVisible()
  }
  const toOtherRoom = async () => {
    await showChats(pageA)
    await pageA.locator('#roomList').getByRole('button', { name: 'Open Book club', exact: true }).click()
    await expect(pageA.locator('#callDock')).toBeVisible()
  }
  const toList = async () => { await showChats(pageA); await expect(pageA.locator('#callDock')).toBeVisible() }

  try {
    // The room: Ada hosts and shares a screen; three more people join with media.
    const host = await others[0]!.newPage()
    await others[0]!.addInitScript(SYNTHETIC_SCREEN)
    const url = await createRoom(host, baseURL!, undefined, NAMES[0])
    await joinWithMedia(host, url, NAMES[0]!)
    for (const [i, name] of NAMES.slice(1).entries()) await joinWithMedia(await others[i + 1]!.newPage(), url, name)
    await open(pageA, url, 'Medium room tester')
    await join(pageA)
    await expect(pageA.locator('#roomArea')).toBeVisible()
    await pageA.locator('#callToggle:visible').first().click({ timeout: 15_000 })
    await expect(pageA.locator('#deviceControls')).toBeVisible({ timeout: 30_000 })
    await pageA.locator('#toggleMic').click()
    await expect(pageA.locator('#toggleMic')).toHaveAttribute('data-on', 'true')
    await host.locator('#toggleScreen').click().catch(() => {})
    // Five people in the call before anything is measured.
    await expect(pageA.locator('#room .participant')).toHaveCount(5, { timeout: 60_000 })
    await pageA.waitForTimeout(4_000)

    // 12 / 13: the text size cap and the measured states (read the root, not the layout).
    await test.step('text size is capped', async () => {
      const root = () => pageA.evaluate(() => getComputedStyle(document.documentElement).fontSize)
      for (const [font, size, want] of [[24, 'huge', '32px'], [32, 'huge', '32px'], [16, 'huge', '24px'], [16, 'large', '20px']] as const) {
        await cdp.send('Page.setFontSizes', { fontSizes: { standard: font, fixed: 13 } })
        await setSize(size)
        expect.soft(await root(), `browser ${font}px, in-app ${size}`).toBe(want)
      }
    })

    await test.step('fit attributes', async () => {
      const attrs = async (c: Config) => { await configure(c, toCall); return pageA.evaluate(() => ({ w: document.documentElement.hasAttribute('data-tight-width'), h: document.documentElement.hasAttribute('data-tight-height') })) }
      for (const id of ['p393-huge-150', 'p393-std-200', 'zoom262-huge-100']) expect.soft((await attrs(by(id)[0]!)).w, `tight-width at ${id}`).toBe(true)
      for (const id of ['l851-huge-150', 'l780-std-100', 'p393-huge-150']) expect.soft((await attrs(by(id)[0]!)).h, `tight-height at ${id}`).toBe(true)
      const std = await attrs(by('p393-std-100')[0]!)
      expect.soft(std, 'neither at p393-std-100').toEqual({ w: false, h: false })
      // A desktop with no touch, in-app Huge, browser 100%.
      const desk = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage()
      await desk.goto(baseURL!)
      for (const [w, h] of [[1440, 900], [1280, 720]]) {
        await desk.setViewportSize({ width: w, height: h })
        await desk.evaluate(() => { document.documentElement.style.fontSize = 'max(100%, min(150%, 32px))'; window.dispatchEvent(new Event('resize')) })
        expect.soft(await desk.evaluate(() => [document.documentElement.hasAttribute('data-tight-width'), document.documentElement.hasAttribute('data-tight-height')]), `desktop ${w}x${h} with Huge`).toEqual([false, false])
      }
      await desk.context().close()
    })

    // 5 / 7: the call view.
    await sweep('call controls fit', CONFIGS, toCall, async () => {
      const { vw, vh } = await read(pageA)
      for (const id of ['toggleMic', 'toggleCamera', 'callChatToggle', 'callExtras', 'leaveCall']) {
        const el = pageA.locator(`#${id}`)
        // On its side the controls are a column that scrolls; reachable by scrolling is on screen.
        if (vw > vh) await el.scrollIntoViewIfNeeded()
        const b = await el.boundingBox()
        expect(b, `${id} is on screen`).not.toBeNull()
        expect(b!.x >= -1 && b!.y >= -1 && b!.x + b!.width <= vw + 1 && b!.y + b!.height <= vh + 1, `${id} inside the viewport (${JSON.stringify(b)})`).toBe(true)
        expect(b!.width >= 43.5 && b!.height >= 43.5, `${id} is at least 44 x 44 (${Math.round(b!.width)}x${Math.round(b!.height)})`).toBe(true)
        const overrun = await el.evaluate(button => [...button.querySelectorAll<HTMLElement>('.callLabel, .callShort, .callFull, span')].filter(s => s.getBoundingClientRect().width > 0).some(s => s.scrollWidth > s.clientWidth + 1))
        expect(overrun, `${id} label overruns`).toBe(false)
      }
    })

    await sweep('no dead bands in the stage', by('p393-std-100', 'p393-huge-150'), toCall, async () => {
      const gap = await pageA.evaluate(() => {
        const stage = document.querySelector('#callStage')
        if (!stage) return 0
        const blocks = [...stage.children].filter(c => { const r = c.getBoundingClientRect(); return r.height > 0 && r.width > 0 && getComputedStyle(c).display !== 'none' })
          .map(c => c.getBoundingClientRect()).sort((a, b) => a.top - b.top)
        let max = 0
        for (let i = 1; i < blocks.length; i++) max = Math.max(max, blocks[i]!.top - blocks[i - 1]!.bottom)
        return max / innerHeight
      })
      expect(gap, 'largest vertical gap as a share of the viewport').toBeLessThan(0.15)
    })

    await sweep('gallery shows enough people', by('p393-huge-150', 'p393-std-200', 'l851-huge-150'), toCall, async c => {
      const gallery = pageA.locator('#callView').getByRole('button', { name: /^Gallery/ }).first()
      if (await gallery.isVisible().catch(() => false)) await gallery.click()
      const tiles = await pageA.evaluate(() => [...document.querySelectorAll('#room .participant')].map(el => el.getBoundingClientRect()).filter(r => r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth).map(r => Math.round(r.width)))
      const want = c.id === 'l851-huge-150' ? 1 : 3
      expect(tiles.length, `tiles on screen (${tiles.join(', ')})`).toBeGreaterThanOrEqual(want)
      if (c.id !== 'l851-huge-150') expect(tiles.filter(w => w >= 120).length, `tiles at least 120 px wide (${tiles.join(', ')})`).toBeGreaterThanOrEqual(want)
    })

    await sweep('names wrap before truncating', by('p393-huge-150'), toCall, async () => {
      const label = pageA.locator('#room .participant', { hasText: 'Cleo' }).first().locator('h3').first()
      const text = await label.evaluate(el => ({ shown: el.getBoundingClientRect().width, text: (el.textContent || '').trim(), lines: Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight || '16')) }))
      expect(text.text).toContain('Cleo Fairweather-Longname')
      const nameEl = label.locator('.name').first()
      const clipped = await nameEl.evaluate(el => el.scrollWidth > el.clientWidth + 1 && el.getBoundingClientRect().height < parseFloat(getComputedStyle(el).lineHeight || '16') * 1.5)
      expect(clipped, `name is cut off on one line (${text.lines} lines)`).toBe(false)
    })

    await sweep('speaking line wraps', by('p393-std-100', 'p393-huge-150'), toCall, async () => {
      // Whichever of the stage's line and the bar's line is drawn. The line
      // hides between bursts of speech, so find it and measure it in one read:
      // a second round trip can land after it has gone.
      const drawn = () => pageA.evaluate(() => {
        for (const el of document.querySelectorAll('#speakingNow, #speakingLine')) {
          const r = el.getBoundingClientRect()
          const s = getComputedStyle(el)
          if (r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && /\S/.test(el.textContent || '')) return { left: r.left, right: r.right, vw: innerWidth }
        }
        return null
      })
      let line = null as Awaited<ReturnType<typeof drawn>>
      await expect.poll(async () => (line = await drawn()), { timeout: 30_000, message: 'a speaking line is drawn with text' }).not.toBeNull()
      expect(line!.left, 'the line starts inside the viewport').toBeGreaterThanOrEqual(0)
      expect(line!.right, 'the line ends inside the viewport').toBeLessThanOrEqual(line!.vw + 1)
    })

    await sweep('speaking icon', by('p393-std-100'), toCall, async () => {
      await expect.poll(() => pageA.locator('#room .participant.speaking > h3 svg.speakingIcon use[href="#i-speaking"]').count(), { timeout: 30_000 }).toBeGreaterThan(0)
      expect(await pageA.locator('#room .participant:not(.speaking) > h3 svg.speakingIcon').count(), 'a tile that is not speaking has no speaker mark').toBe(0)
      await pageA.evaluate(() => { document.documentElement.style.filter = 'grayscale(1)' })
      await shot('speaking-grey')
      await pageA.evaluate(() => { document.documentElement.style.filter = '' })
    })

    await sweep('mic state in words and shape', by('p393-std-100'), toCall, async () => {
      for (const id of ['toggleMic']) {
        const mic = pageA.locator(`#${id}`)
        await expect(mic).not.toHaveAttribute('aria-pressed', /.*/)
        await expect(mic).toHaveAttribute('data-on', 'true')
        await expect(mic).toHaveAccessibleName('Mute')
        await expect(pageA.locator('#micIndicator')).toHaveText('Mic on · this device')
        const ink = await pageA.evaluate(() => { const p = document.createElement('i'); p.style.color = 'var(--text)'; document.body.append(p); const c = getComputedStyle(p).color; p.remove(); return [c, getComputedStyle(document.getElementById('micIndicator')!).color] })
        expect(ink[1], '#micIndicator ink is --text').toBe(ink[0])
        await mic.click()
        await expect(mic).toHaveAccessibleName('Unmute')
        await expect(mic).toHaveAttribute('data-on', 'false')
        await expect(pageA.locator('#micIndicator')).toHaveText('Muted · this device')
        await expect(pageA.locator('#micIndicator svg use')).toHaveAttribute('href', '#i-micOff')
        await expect(pageA.locator('#callShortcutAnnounce')).toContainText('Muted')
        await mic.click()
        await expect(mic).toHaveAccessibleName('Mute')
      }
    })

    await sweep('share refusal is explained', by('p393-std-100'), toCall, async () => {
      await pageA.evaluate(() => document.getElementById('toggleScreen')?.click())
      const status = pageA.locator('#status')
      await expect(status).toContainText("Screen sharing isn't available in this browser. To share your screen, use a desktop browser or the KithMoot Android app.")
      await expect(status.locator('svg use[href="#i-warn"]')).toHaveCount(1)
    })

    await test.step('mixer is reachable and fits', async () => {
      for (const c of by('p393-huge-150', 'p393-std-100')) {
        await configure(c, toCall)
        const mixer = pageA.locator('#openCallStudio')
        if (await mixer.isVisible()) {
          const b = await mixer.boundingBox()
          expect.soft(b!.width >= 43.5 && b!.height >= 43.5, `mixer button is at least 44 x 44 at ${c.id}`).toBe(true)
          expect.soft(await mixer.getAttribute('class') ?? '', 'no quiet class').not.toContain('quiet')
        } else {
          await pageA.locator('#callExtras').click()
          await pageA.getByRole('menuitem', { name: /Room mixer/ }).click()
        }
        if (!await pageA.locator('#callStudio').isVisible()) await mixer.click().catch(() => {})
        await expect(pageA.locator('#callStudio')).toBeVisible()
        const dialog = await pageA.locator('#callStudio').boundingBox()
        expect.soft(dialog!.x + dialog!.width <= (await read(pageA)).vw + 1, `mixer dialog inside the viewport at ${c.id}`).toBe(true)
        const ink = await pageA.evaluate(() => { const p = document.createElement('i'); p.style.color = 'var(--text)'; document.body.append(p); const c = getComputedStyle(p).color; p.remove(); return [c, getComputedStyle(document.querySelector('.callStudio h2')!).color] })
        expect.soft(ink[1], 'mixer title in --text').toBe(ink[0])
        await shot('mixer')
        if (c.id === 'p393-std-100') {
          await pageA.locator('#studioEqGraph').scrollIntoViewIfNeeded()
          await shot('eq')
        }
        expect.soft(await smallTargets(pageA, '#callStudio'), `mixer targets at ${c.id}`).toEqual([])
        await pageA.keyboard.press('Escape')
      }
    })

    // 1 / 3 / 14: the dock bar over another room.
    await sweep('dock bar is bounded', CONFIGS, toOtherRoom, async c => {
      const { vw, vh, boxes } = await read(pageA)
      const cap = vw > vh ? 0.33 : 0.4
      expect(boxes.callSurface, '#callSurface is on screen').not.toBeNull()
      expect(boxes.callSurface!.height, `#callSurface height ${Math.round(boxes.callSurface!.height)} of ${vh}`).toBeLessThanOrEqual(vh * cap + 1)
      expect(boxes.chatViewport?.height ?? 0, '#chatViewport is at least 35% of the height').toBeGreaterThanOrEqual(vh * 0.35 - 1)
      expect(inside(boxes.dockMic, vw, vh) && inside(boxes.dockBack, vw, vh), 'Mute and Return are visible and on screen').toBe(true)
      void c
    })
    await sweep('docked call is named once', CONFIGS, toOtherRoom, async () => {
      const found = await pageA.evaluate(() => {
        const vis = (el: Element) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' }
        const texts = [...document.querySelectorAll('body *')].filter(el => el.children.length === 0 && vis(el)).map(el => (el.textContent || '').trim())
        return { header: texts.filter(t => /^Call in /.test(t)), named: texts.filter(t => /^On a call in /.test(t)) }
      })
      expect(found.header, 'no "Call in ..." header').toEqual([])
      expect(found.named, 'exactly one element names the call').toHaveLength(1)
    })
    await sweep('room menu is never covered', CONFIGS, toOtherRoom, async () => {
      const menu = pageA.locator('#roomMenu')
      const b = await menu.boundingBox()
      expect(b, 'the room menu button is on screen').not.toBeNull()
      const hit = await pageA.evaluate(({ x, y }) => { const el = document.elementFromPoint(x, y); return el?.closest('#roomMenu') ? 'menu' : (el?.id || el?.className || el?.tagName) }, { x: b!.x + b!.width / 2, y: b!.y + b!.height / 2 })
      expect(hit, 'the centre of the room menu button hits the button').toBe('menu')
      await menu.click()
      await expect(pageA.locator('#roomMoreMenu')).toBeVisible()
      await pageA.keyboard.press('Escape')
    })

    // 2 / 11: the chats list with the call docked.
    await sweep('chats list keeps rows under the dock', CONFIGS, toList, async () => {
      const { vw, vh, boxes } = await read(pageA)
      const cap = vw > vh ? 0.33 : 0.4
      expect(boxes.callDock, 'the dock bar is visible').not.toBeNull()
      expect(boxes.callSurface!.height, 'dock bar share of the height').toBeLessThanOrEqual(vh * cap + 1)
      const rows = await pageA.evaluate(() => [...document.querySelectorAll('#roomList > li')].filter(li => { const r = li.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight && r.width > 0 }).length)
      expect(rows, 'rows fully inside the viewport').toBeGreaterThanOrEqual(vw > vh && vh < 420 ? 1 : 2)
      const status = (await pageA.locator('#callDockElapsed').textContent()) ?? ''
      expect(status, 'the status ends with the mic state').toMatch(/· (Mic on|Muted)$/)
      await pageA.locator('#callDockMic').click()
      await expect.poll(async () => (await pageA.locator('#callDockElapsed').textContent()) ?? '').not.toBe(status)
      await pageA.locator('#callDockMic').click()
    })
    await sweep('first chat row is not under the chips', CONFIGS, toList, async () => {
      const gap = await pageA.evaluate(() => {
        const first = document.querySelector('#roomList > li')?.getBoundingClientRect()
        const chips = document.querySelector('#chatFilters')?.getBoundingClientRect()
        return first && chips ? first.top - chips.bottom : 0
      })
      expect(gap, 'first row top minus chips bottom').toBeGreaterThanOrEqual(-1)
    })
    await sweep('names wrap in the chats list', by('p393-huge-150'), toList, async () => {
      const text = await pageA.locator('#roomList').getByText('Allotment society', { exact: false }).first().evaluate(el => ({ text: el.textContent, clipped: el.scrollWidth > el.clientWidth + 1 }))
      expect(text.text).toContain('Allotment society')
      expect(text.clipped, 'name is clipped').toBe(false)
    })

    await sweep('rail items do not overlap', by('l851-huge-150'), toOtherRoom, async () => {
      const items = await pageA.evaluate(() => [...document.querySelectorAll('#rail .railItem')].map(el => el.getBoundingClientRect()).filter(r => r.width > 0 && r.height > 0).map(r => ({ l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height })))
      for (const [i, a] of items.entries()) {
        expect(a.w >= 43.5 && a.h >= 43.5, `rail item ${i} is at least 44 x 44`).toBe(true)
        for (const b of items.slice(i + 1)) expect(a.l < b.r - 1 && b.l < a.r - 1 && a.t < b.b - 1 && b.t < a.b - 1, `rail items ${i} overlap`).toBe(false)
      }
    })

    await sweep('touch targets', by('p393-std-100', 'p393-huge-150', 'l851-huge-150'), toOtherRoom, async c => {
      expect(await smallTargets(pageA), `small targets at ${c.id}`).toEqual([])
    })

    // The six reports, after.
    await configure(by('p393-huge-150')[0]!, toCall); await expect(pageA.locator('#room .participant')).toHaveCount(5); await shot('report-4-controls')
    await configure(by('p393-huge-150')[0]!, toOtherRoom); await expect(pageA.locator('#room .participant')).toHaveCount(5); await shot('report-1-dock')
    await configure(by('p393-huge-150')[0]!, toList); await shot('report-2-list')
    await configure(by('p393-std-100')[0]!, toCall); await expect(pageA.locator('#room .participant')).toHaveCount(5); await shot('report-3-gallery'); await shot('report-6-tiles')
    await configure(by('p393-std-100')[0]!, toCall); await shot('report-5-eq')
  } finally {
    await contextA.close()
    for (const c of others) await c.close()
  }
})
