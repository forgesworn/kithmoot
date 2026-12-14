import { describe, expect, test } from 'vitest'
import {
  ActiveSpeaker, CORNER_KEY, GalleryShape, HIDE_SELF_KEY, MAX_PICTURE_CROP, MAX_PORTRAIT_GALLERY_CROP, MIN_TILE_WIDTH, MIN_UPRIGHT_TILE_WIDTH, SHAPE_HOLD_MS, SHAPE_SETTLE_MS, SOLO_MIN_ASPECT, TILE_ASPECT, TILE_GAP, UPRIGHT_TILE_ASPECT, VIEW_KEY,
  STRIP_FRACTION, StripOrder, bestGrid, cameraVote, pictureRect, slotAspect, splitAxis, cornerRect, orderStrip, stripTileWidth, effectiveMode, fitGroupClearOfPreview, fitRect, frameCameraGroup, gridRects, initialsOf, layoutCall, loadPrefs, nearestCorner, nextCorner, savePref, sideStrip, splitStage, underStrip,
  type Rect,
} from './call-layout.js'

const ids = (n: number) => Array.from({ length: n }, (_, i) => `p${i}`)
const same = (rects: Rect[]) => rects.every(r => r.width === rects[0].width && r.height === rects[0].height)
const overlaps = (a: Rect, b: Rect) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height

describe('bestGrid', () => {
  test('two people in a wide room sit side by side', () => {
    const grid = bestGrid(1200, 600, 2)
    expect(grid.columns).toBe(2)
    expect(grid.rows).toBe(1)
  })

  test('four people in a 16:9 room make two by two', () => {
    const grid = bestGrid(1600, 900, 4)
    expect([grid.columns, grid.rows]).toEqual([2, 2])
  })

  test('picks the column count with the biggest tile, whatever the count', () => {
    for (const [w, h] of [[1000, 700], [1400, 800], [700, 900], [1900, 500]]) {
      for (let n = 1; n <= 12; n++) {
        const grid = bestGrid(w, h, n)
        for (let columns = 1; columns <= n; columns++) {
          const rows = Math.ceil(n / columns)
          const other = Math.floor(Math.min((w - (columns - 1) * TILE_GAP) / columns, ((h - (rows - 1) * TILE_GAP) / rows) * TILE_ASPECT))
          expect(grid.tileWidth, `${n} in ${w}x${h}: ${columns} columns does better`).toBeGreaterThanOrEqual(other)
        }
        // And it fits.
        expect(grid.columns * grid.tileWidth + (grid.columns - 1) * TILE_GAP).toBeLessThanOrEqual(w)
        expect(grid.rows * grid.tileHeight + (grid.rows - 1) * TILE_GAP).toBeLessThanOrEqual(h)
      }
    }
  })

  test('holds the tile at the floor and lets rows run on rather than shrinking to thumbnails', () => {
    const grid = bestGrid(900, 300, 20, { minWidth: MIN_TILE_WIDTH })
    expect(grid.tileWidth).toBeGreaterThanOrEqual(MIN_TILE_WIDTH)
    expect(grid.columns * grid.tileWidth + (grid.columns - 1) * TILE_GAP).toBeLessThanOrEqual(900)
    expect(grid.rows * grid.columns).toBeGreaterThanOrEqual(20)
  })

  test('tiles are 16:9 in whole pixels', () => {
    const grid = bestGrid(1033, 677, 5)
    expect(Number.isInteger(grid.tileWidth) && Number.isInteger(grid.tileHeight)).toBe(true)
    expect(Math.abs(grid.tileWidth / grid.tileHeight - TILE_ASPECT)).toBeLessThan(0.02)
  })
})

describe('gridRects', () => {
  test('every tile is the same box, none overlap, all inside the area', () => {
    const area = { x: 10, y: 10, width: 1000, height: 640 }
    for (let n = 1; n <= 10; n++) {
      const rects = gridRects(area, n)
      expect(rects).toHaveLength(n)
      expect(same(rects)).toBe(true)
      for (const [i, a] of rects.entries()) {
        expect(a.x).toBeGreaterThanOrEqual(area.x)
        expect(a.y).toBeGreaterThanOrEqual(area.y)
        expect(a.x + a.width).toBeLessThanOrEqual(area.x + area.width)
        expect(a.y + a.height).toBeLessThanOrEqual(area.y + area.height)
        for (const b of rects.slice(i + 1)) expect(overlaps(a, b)).toBe(false)
      }
    }
  })

  test('a short last row is centred, not hung off the left', () => {
    const rects = gridRects({ x: 0, y: 0, width: 1000, height: 800 }, 3)
    expect(rects.filter(r => r.y === rects[0].y)).toHaveLength(2)
    const last = rects[2]
    expect(last.y).toBeGreaterThan(rects[0].y)
    expect(Math.abs(last.x + last.width / 2 - 500)).toBeLessThanOrEqual(1)
  })
})

describe('layoutCall', () => {
  const room = { width: 1000, height: 700 }
  test('a portrait camera gets a tall filled tile in a one-to-one call and follows rotation', () => {
    const input = { ...room, view: 'gallery' as const, people: ['me', 'phone'], self: 'me', shares: [] }
    const portrait = layoutCall({ ...input, cameraAspects: new Map([['phone', 9 / 16]]) })
    const phone = portrait.people.get('phone')!
    expect(Math.abs(phone.height - (room.height - 2 * TILE_GAP))).toBeLessThanOrEqual(1)
    expect(Math.abs(phone.width / phone.height - 9 / 16)).toBeLessThan(0.003)
    const self = portrait.people.get('me')!
    expect(self.x).toBeGreaterThanOrEqual(phone.x + phone.width - TILE_GAP)
    expect(self.width).toBeGreaterThan(250)
    const landscape = layoutCall(input).people.get('phone')!
    expect(landscape.width).toBeGreaterThan(landscape.height)
  })

  test('two portrait cameras share a height when there is room and stay readable when inset', () => {
    const input = { view: 'gallery' as const, people: ['me', 'phone'], self: 'me', shares: [], cameraAspects: new Map([['phone', 9 / 16], ['me', 9 / 16]]) }
    for (const [width, height, needsOverlay, minimum] of [
      [1000, 700, false, 190],
      [460, 450, false, MIN_TILE_WIDTH],
      [430, 450, false, 155],
      [360, 540, true, 160],
      [240, 348, true, 100],
    ] as const) {
      for (const selfCorner of ['top-left', 'top-right', 'bottom-left', 'bottom-right'] as const) {
        const out = layoutCall({ ...input, width, height, selfCorner })
        const main = out.people.get('phone')!, self = out.people.get('me')!
        expect(self.width).toBeGreaterThanOrEqual(minimum)
        expect(Math.abs(self.width / self.height - 9 / 16)).toBeLessThan(0.01)
        expect(overlaps(self, main)).toBe(needsOverlay)
        if (width >= 460) {
          expect(self.y).toBe(main.y)
          expect(self.height).toBe(main.height)
          expect(self.width).toBe(main.width)
          expect(main.height).toBeGreaterThanOrEqual((height - 2 * TILE_GAP) * .85)
        }
        if (needsOverlay) expect(self.width * self.height / (main.width * main.height)).toBeLessThan(0.34)
        expect(self.x).toBeGreaterThanOrEqual(needsOverlay ? main.x : TILE_GAP)
        expect(self.y).toBeGreaterThanOrEqual(main.y)
        expect(self.x + self.width).toBeLessThanOrEqual(needsOverlay ? main.x + main.width : width - TILE_GAP)
        expect(self.y + self.height).toBeLessThanOrEqual(main.y + main.height)
      }
    }
  })

  test('a short stage fits a full-height portrait feed beside a readable self-view', () => {
    const input = {
      width: 500, height: 308, view: 'gallery' as const, people: ['me', 'phone'],
      self: 'me', shares: [], cameraAspects: new Map([['phone', 9 / 16], ['me', 4 / 3]]),
    }
    for (const selfCorner of ['top-left', 'top-right', 'bottom-left', 'bottom-right'] as const) {
      const result = layoutCall({ ...input, selfCorner })
      const main = result.people.get('phone')!
      expect(main).toMatchObject({ y: TILE_GAP, width: 162, height: 288 })
      const preview = result.people.get('me')!
      expect(preview.width).toBeGreaterThanOrEqual(245)
      expect(preview.width / preview.height).toBeCloseTo(4 / 3, 2)
      const [left, right] = selfCorner.endsWith('left') ? [preview, main] : [main, preview]
      expect(right.x - left.x - left.width).toBe(TILE_GAP)
      expect(left.x).toBeCloseTo(input.width - right.x - right.width, 0)
    }
  })

  test('a two-person stage leaves room for a readable self-view with both sidebars open', () => {
    const input = {
      width: 540, height: 608, view: 'gallery' as const, people: ['me', 'phone'],
      self: 'me', shares: [], cameraAspects: new Map([['phone', 9 / 16], ['me', 16 / 9]]),
    }
    for (const selfCorner of ['top-left', 'top-right', 'bottom-left', 'bottom-right'] as const) {
      const out = layoutCall({ ...input, selfCorner })
      const phone = out.people.get('phone')!, self = out.people.get('me')!
      expect(self.width).toBeGreaterThanOrEqual(210)
      expect(phone.height).toBeGreaterThanOrEqual(500)
      expect(phone.width / phone.height).toBeCloseTo(9 / 16, 2)
      expect(Math.abs(self.height - self.width * 9 / 16)).toBeLessThanOrEqual(0.5)
      const [left, right] = selfCorner.endsWith('left') ? [self, phone] : [phone, self]
      expect(right.x - left.x - left.width).toBe(TILE_GAP)
      expect(left.x).toBeGreaterThanOrEqual(TILE_GAP)
      expect(right.x + right.width).toBeLessThanOrEqual(input.width - TILE_GAP)
    }
  })

  test('an upright camera and large self-view use the stage together when each can fit', () => {
    const input = {
      width: 710, height: 655, view: 'gallery' as const, people: ['me', 'phone'],
      self: 'me', shares: [], cameraAspects: new Map([['phone', 9 / 16], ['me', 4 / 3]]),
    }
    for (const selfCorner of ['top-left', 'top-right', 'bottom-left', 'bottom-right'] as const) {
      const out = layoutCall({ ...input, selfCorner })
      const phone = out.people.get('phone')!, self = out.people.get('me')!
      expect(phone.height).toBeGreaterThanOrEqual(633)
      expect(self.width).toBeGreaterThanOrEqual(245)
      const [left, right] = selfCorner.endsWith('left') ? [self, phone] : [phone, self]
      expect(right.x - left.x - left.width).toBe(TILE_GAP)
      expect(Math.abs(left.x - (input.width - right.x - right.width))).toBeLessThanOrEqual(1)
    }
  })

  test('the landscape self-view sits near eye level beside a tall caller', () => {
    const call = {
      height: 655, view: 'gallery' as const, people: ['me', 'ada'], self: 'me', shares: [],
      cameraAspects: new Map([['ada', 9 / 16], ['me', 4 / 3]]),
    }
    for (const [width, minPreviewWidth] of [[680, 320], [1000, 470]] as const) {
      for (const selfCorner of ['top-left', 'top-right', 'bottom-left', 'bottom-right'] as const) {
        const out = layoutCall({ ...call, width, selfCorner })
        const ada = out.people.get('ada')!, self = out.people.get('me')!
        const [left, right] = selfCorner.endsWith('left') ? [self, ada] : [ada, self]
        const centreOffset = self.y + self.height / 2 - ada.y - ada.height / 2
        expect(right.x - left.x - left.width).toBe(TILE_GAP)
        expect(self.width).toBeGreaterThanOrEqual(minPreviewWidth)
        expect(ada.height).toBeGreaterThanOrEqual((call.height - 2 * TILE_GAP) * .85)
        expect(self.width / self.height).toBeCloseTo(4 / 3, 2)
        expect(Math.abs(centreOffset)).toBeLessThan((ada.height - self.height) / 4)
        expect(centreOffset < 0).toBe(selfCorner.startsWith('top'))
      }
    }
  })

  test('a narrow portrait thumbnail keeps the portrait crop limit in a short call', () => {
    const sourceAspect = 9 / 20
    const out = layoutCall({
      width: 348, height: 350, view: 'share', people: ['me', 'phone', 'friend'],
      self: 'me', shares: [{ id: 'screen' }], cameraAspects: new Map([['phone', sourceAspect]]),
    })
    const card = out.people.get('phone')!
    expect(card.height).toBe(out.people.get('me')!.height)
    expect(card.width).toBeGreaterThanOrEqual(44)
    expect(card.width).toBeLessThan(out.people.get('me')!.width)
    const picture = pictureRect(card, sourceAspect, MAX_PORTRAIT_GALLERY_CROP)
    expect(card.width - picture.width).toBeLessThanOrEqual(3)
    expect(sourceAspect / (picture.width / picture.height)).toBeGreaterThanOrEqual(0.74)
    expect(out.contentWidth).toBe(348)
  })

  test('the featured portrait camera uses the full speaker-stage height', () => {
    const out = layoutCall({ ...room, view: 'speaker', people: ['phone', 'friend', 'me'], self: 'me', featured: 'phone', shares: [], cameraAspects: new Map([['phone', 9 / 16]]) })
    const phone = out.people.get('phone')!
    expect(phone.height).toBeGreaterThan(400)
    expect(Math.abs(phone.width / phone.height - 9 / 16)).toBeLessThan(0.003)
  })

  test('an upright speaker or screen uses spare width for thumbnails on a square stage', () => {
    const common = { width: 610, height: 590, people: ['phone', 'friend', 'me'], self: 'me' }
    const aspect = 9 / 20
    const speaker = layoutCall({ ...common, view: 'speaker', featured: 'phone', shares: [], cameraAspects: new Map([['phone', aspect]]) })
    const screen = layoutCall({ ...common, view: 'share', shares: [{ id: 'screen', aspect }] })
    const landscape = layoutCall({ ...common, view: 'share', shares: [{ id: 'screen', aspect: 16 / 9 }] })
    const narrow = layoutCall({ ...common, width: 320, height: 790, view: 'share', shares: [{ id: 'screen', aspect }] })
    const camera = speaker.people.get('phone')!
    const presentation = fitRect(screen.shares.get('screen')!, aspect)
    expect(camera.height).toBeGreaterThanOrEqual(568)
    expect(presentation.height).toBe(camera.height)
    expect(speaker.people.get('friend')!.x).toBeGreaterThan(camera.x + camera.width)
    expect(screen.people.get('friend')!.x).toBeGreaterThan(presentation.x + presentation.width)
    expect(landscape.people.get('phone')!.y).toBeGreaterThan(landscape.shares.get('screen')!.height)
    expect(narrow.people.get('phone')!.y).toBeGreaterThan(narrow.shares.get('screen')!.height)
    expect(layoutCall({ ...common, view: 'share', shares: [{ id: 'screen', aspect }], cameraAspects: new Map([['phone', aspect]]) }).shares)
      .toEqual(screen.shares)
  })
  test('a manual page keeps gallery mode and draws only its people and shares', () => {
    const out = layoutCall({ ...room, view: 'gallery', people: ids(24), self: 'p0', shares: [{ id: 'screen-a' }, { id: 'screen-b' }], gallery: { people: ['p11', 'p10'], shares: ['screen-b', 'screen-a'] } })
    expect(out.mode).toBe('gallery')
    expect([...out.people.keys()]).toEqual(['p11', 'p10'])
    expect([...out.shares.keys()]).toEqual(['screen-b', 'screen-a'])
    for (const rect of [...out.people.values(), ...out.shares.values()]) expect(rect.y + rect.height).toBeLessThanOrEqual(room.height)
  })

  test('a compact dock fits the selected nine-tile page without vertical overflow', () => {
    const width = 900, height = 180
    const out = layoutCall({ width, height, compact: true, view: 'gallery', people: ids(24), self: 'p0', shares: [], gallery: { people: ids(9), shares: [] } })
    expect(out.people.size).toBe(9)
    for (const rect of out.people.values()) {
      expect(rect.x).toBeGreaterThanOrEqual(0)
      expect(rect.y).toBeGreaterThanOrEqual(0)
      expect(rect.x + rect.width).toBeLessThanOrEqual(width)
      expect(rect.y + rect.height).toBeLessThanOrEqual(height)
    }
  })

  test('gallery: every person gets the identical box, with 2, 4 and 8 people', () => {
    for (const n of [3, 4, 8]) {
      const out = layoutCall({ ...room, view: 'gallery', people: ids(n), self: 'p0', shares: [] })
      expect(out.mode).toBe('gallery')
      expect(same([...out.people.values()])).toBe(true)
    }
  })

  test('a wide camera in an upright gallery has a picture-shaped card with its row position intact', () => {
    const input = {
      width: 390, height: 540, view: 'gallery' as const, galleryShape: 'upright' as const,
      people: ['ada', 'bob', 'clea'], self: 'ada', shares: [],
      cameraAspects: new Map([['bob', 9 / 16], ['clea', 9 / 16]]),
    }
    const before = layoutCall(input).people
    const after = layoutCall({ ...input, cameraAspects: new Map([...input.cameraAspects, ['ada', 16 / 9]]) }).people
    const ada = after.get('ada')!, slot = before.get('ada')!
    expect(ada.width).toBe(slot.width)
    expect(ada.height).toBeLessThan(slot.height)
    expect(Math.abs(ada.y + ada.height / 2 - slot.y - slot.height / 2)).toBeLessThanOrEqual(1)
    expect(pictureRect(ada, 16 / 9)).toEqual(ada)
    expect(after.get('bob')).toEqual(before.get('bob'))
    expect(after.get('clea')).toEqual(before.get('clea'))
  })

  test('a landscape share keeps its strip as the first frame arrives or the source resizes', () => {
    const input = { ...room, view: 'share' as const, people: ids(4), self: 'p0' }
    const initial = layoutCall({ ...input, shares: [{ id: 's' }] })
    for (const aspect of [4 / 3, 16 / 9, 21 / 9]) {
      expect(layoutCall({ ...input, shares: [{ id: 's', aspect }] })).toEqual(initial)
    }
  })

  test('two people: the other fills the stage and your own picture floats in the corner you left it', () => {
    const out = layoutCall({ ...room, view: 'gallery', people: ['me', 'you'], self: 'me', shares: [], selfCorner: 'top-left' })
    expect(out.mode).toBe('solo')
    expect(out.floating).toBe('me')
    const main = out.people.get('you')!
    const mine = out.people.get('me')!
    expect(main.width).toBeGreaterThan(room.width * 0.9)
    expect(mine.width).toBeGreaterThan(main.width * 0.28)
    expect(mine.width).toBeLessThan(main.width / 3)
    // Inside the main picture, in its top left.
    expect(mine.x).toBeGreaterThan(main.x)
    expect(mine.y).toBeGreaterThan(main.y)
    expect(mine.x + mine.width).toBeLessThan(main.x + main.width / 2)
    expect(mine.y + mine.height).toBeLessThan(main.y + main.height / 2)
  })

  test('two people in a narrow, tall pane: the other person fills it rather than a box across its middle', () => {
    const narrow = { width: 430, height: 720 }
    const out = layoutCall({ ...narrow, view: 'gallery', people: ['me', 'you'], self: 'me', shares: [] })
    const main = out.people.get('you')!
    expect(main.width).toBeGreaterThanOrEqual(narrow.width - 2 * TILE_GAP - 1)
    expect(main.height).toBeGreaterThanOrEqual(narrow.height - 2 * TILE_GAP - 1)
    // And never thinner than a phone held upright, however tall the pane.
    const tall = layoutCall({ width: 300, height: 1400, view: 'gallery', people: ['me', 'you'], self: 'me', shares: [] }).people.get('you')!
    expect(tall.width / tall.height).toBeGreaterThanOrEqual(SOLO_MIN_ASPECT - 0.01)
  })

  test('two people without yourself among them is an ordinary gallery', () => {
    expect(layoutCall({ ...room, view: 'gallery', people: ['a', 'b'], self: 'me', shares: [] }).mode).toBe('gallery')
  })

  test('a compact call while chatting elsewhere uses equal gallery tiles instead of a picture-in-picture overlay', () => {
    const out = layoutCall({width: 900, height: 180, view: 'gallery', people: ['me', 'you'], self: 'me', shares: [], compact: true})
    expect(out.mode).toBe('gallery')
    expect(out.floating).toBeUndefined()
    expect(out.people.get('me')!.width).toBe(out.people.get('you')!.width)
    expect(overlaps(out.people.get('me')!, out.people.get('you')!)).toBe(false)
  })

  test('speaker: the featured person is big and everybody else is one size in a strip', () => {
    const out = layoutCall({ ...room, width: 1400, view: 'speaker', people: ids(6), self: 'p0', shares: [], featured: 'p3' })
    expect(out.mode).toBe('speaker')
    expect(out.featured).toBe('p3')
    const main = out.people.get('p3')!
    const strip = ids(6).filter(id => id !== 'p3').map(id => out.people.get(id)!)
    expect(same(strip)).toBe(true)
    expect(main.width).toBeGreaterThan(strip[0].width * 2)
    for (const tile of strip) expect(overlaps(tile, main)).toBe(false)
  })

  test('speaker with nobody featured yet shows somebody other than yourself', () => {
    const out = layoutCall({ ...room, view: 'speaker', people: ['p0', 'p1', 'p2'], self: 'p0', shares: [] })
    expect(out.featured).toBe('p1')
  })

  test('share: the share takes the stage and people keep one size in a strip', () => {
    const out = layoutCall({ ...room, width: 1400, view: 'share', people: ids(5), self: 'p0', shares: [{ id: 's' }] })
    expect(out.mode).toBe('share')
    const stage = out.shares.get('s')!
    const strip = [...out.people.values()]
    expect(strip).toHaveLength(5)
    expect(same(strip)).toBe(true)
    expect(stage.width * stage.height).toBeGreaterThan(strip[0].width * strip[0].height * 5)
    for (const tile of strip) expect(overlaps(tile, stage)).toBe(false)
  })

  test('share is the view only while there is a share', () => {
    expect(effectiveMode({ view: 'share', people: ids(3), self: 'p0', shares: [] })).toBe('gallery')
    // And a share on the stage wins over the call-of-two picture.
    expect(effectiveMode({ view: 'share', people: ['me', 'you'], self: 'me', shares: [{ id: 's' }] })).toBe('share')
  })

  test('gallery with a share puts it in the grid at the same size as people', () => {
    const out = layoutCall({ ...room, view: 'gallery', people: ids(3), self: 'p0', shares: [{ id: 's' }] })
    expect(same([...out.people.values(), out.shares.get('s')!])).toBe(true)
  })

  test('a tall room puts the strip underneath, a wide one beside', () => {
    const tall = splitStage({ x: 0, y: 0, width: 700, height: 900 }, 4)
    for (const tile of tall.strip) expect(tile.y).toBeGreaterThanOrEqual(tall.stage.y + tall.stage.height)
    const wide = splitStage({ x: 0, y: 0, width: 1600, height: 700 }, 4)
    for (const tile of wide.strip) expect(tile.x).toBeGreaterThanOrEqual(wide.stage.x + wide.stage.width)
  })

  test('the strip goes wherever it leaves the bigger stage', () => {
    const area16x9 = (stage: Rect) => { const box = fitRect(stage, TILE_ASPECT); return box.width * box.height }
    for (const [width, height, count] of [[790, 430, 7], [1200, 700, 5], [900, 700, 9], [1400, 500, 3], [700, 900, 4]]) {
      const area = { x: 0, y: 0, width, height }
      const chosen = area16x9(splitStage(area, count).stage)
      expect(chosen, `${width}x${height} with ${count}`).toBe(Math.max(area16x9(sideStrip(area, count, TILE_GAP).stage), area16x9(underStrip(area, count, TILE_GAP).stage)))
    }
  })

  test('a crowded gallery scrolls rather than shrinking below the floor', () => {
    const out = layoutCall({ width: 800, height: 400, view: 'gallery', people: ids(30), self: 'p0', shares: [] })
    const tile = out.people.get('p0')!
    expect(tile.width).toBeGreaterThanOrEqual(MIN_TILE_WIDTH)
    expect(out.contentHeight).toBeGreaterThan(400)
  })
})

describe('the stage dominates', () => {
  const shapes: [number, number][] = [[1200, 620], [790, 430], [1400, 800], [700, 900], [1900, 500]]

  test('a strip is one column or one row, at most about a fifth of the long side', () => {
    for (const [width, height] of shapes) {
      for (const count of [1, 3, 7, 12]) {
        const area = { x: 0, y: 0, width, height }
        const { strip } = splitStage(area, count)
        const xs = new Set(strip.map(r => r.x))
        const ys = new Set(strip.map(r => r.y))
        expect(xs.size === 1 || ys.size === 1, `${width}x${height}, ${count}: more than one column and row`).toBe(true)
        const tile = stripTileWidth(area)
        expect(strip[0].width).toBeLessThanOrEqual(tile)
        expect(tile).toBeLessThanOrEqual(Math.max(160, Math.round(Math.max(width, height) * STRIP_FRACTION)))
      }
    }
  })

  test('a horizontal strip fits three cameras under the share and scrolls for a crowded call', () => {
    const room = { width: 408, height: 380, view: 'share' as const, shares: [{ id: 's' }] }
    const three = layoutCall({ ...room, people: ids(3) })
    expect(three.contentWidth).toBe(room.width)
    expect([...three.people.values()].map(rect => rect.width)).toEqual([122, 122, 122])

    for (const width of [380, 375, 360, 340, 304]) {
      const narrow = layoutCall({ ...room, width, people: ids(3) })
      const last = narrow.people.get('p2')!
      expect(narrow.contentWidth).toBe(width)
      expect(last.x + last.width).toBeLessThanOrEqual(width - TILE_GAP)
    }
    const belowFloor = layoutCall({ ...room, width: 270, people: ids(3) })
    expect(belowFloor.contentWidth).toBeGreaterThan(270)
    expect(belowFloor.people.get('p2')!.width).toBe(88)

    const eight = layoutCall({ ...room, people: ids(8) })
    expect(eight.contentWidth).toBeGreaterThan(room.width)
    expect(eight.people.get('p0')!.width).toBe(stripTileWidth({ x: 0, y: 0, width: 388, height: 360 }))
  })

  test('portrait thumbnails fit the picture and leave the Screen stage fixed in either strip position', () => {
    for (const [width, height] of [[408, 380], [1500, 700]]) {
      const input = { width, height, view: 'share' as const, people: ids(3), shares: [{ id: 's' }] }
      const before = layoutCall(input)
      const sourceAspect = 9 / 20
      const after = layoutCall({ ...input, cameraAspects: new Map([['p1', sourceAspect]]) })
      const stage = after.shares.get('s')!
      const [wide, portrait, last] = [...after.people.values()]
      expect(stage).toEqual(before.shares.get('s'))
      expect(portrait.height).toBe(wide.height)
      expect(portrait.width).toBeLessThan(wide.width)
      expect(pictureRect(portrait, sourceAspect, MAX_PORTRAIT_GALLERY_CROP)).toEqual(portrait)
      expect(after.contentWidth).toBe(width)
      expect(after.contentHeight).toBe(height)
      for (const thumbnail of [wide, portrait, last]) expect(overlaps(thumbnail, stage)).toBe(false)
      if (wide.y === portrait.y) {
        expect(portrait.x - (wide.x + wide.width)).toBe(TILE_GAP)
        expect(last.x - (portrait.x + portrait.width)).toBe(TILE_GAP)
      } else {
        expect(Math.abs((wide.x + wide.width / 2) - (portrait.x + portrait.width / 2))).toBeLessThanOrEqual(1)
        expect(portrait.y - (wide.y + wide.height)).toBe(TILE_GAP)
        expect(last.y - (portrait.y + portrait.height)).toBe(TILE_GAP)
      }
    }
  })

  test('an upright camera leads the Speaker strip without affecting the featured camera', () => {
    const input = { width: 1560, height: 720, view: 'speaker' as const, people: ids(4), shares: [], featured: 'p0', stripFirst: ['p3'] }
    const before = layoutCall(input)
    const after = layoutCall({ ...input, cameraAspects: new Map([['p3', 9 / 16]]) })
    expect(after.people.get('p0')).toEqual(before.people.get('p0'))
    expect([...after.people.keys()]).toEqual(['p0', 'p3', 'p1', 'p2'])
    expect(pictureRect(after.people.get('p3')!, 9 / 16)).toEqual(after.people.get('p3'))
  })

  test('with eight people beside a share, the share gets most of the room', () => {
    const out = layoutCall({ width: 790, height: 450, view: 'share', people: ids(8), self: 'p0', shares: [{ id: 's' }] })
    const stage = out.shares.get('s')!
    expect(stage.width).toBeGreaterThan(790 * 0.7)
    expect(out.contentHeight, 'faces that do not fit scroll').toBeGreaterThan(450)
  })

  test('the stage rides with the scroll, the strip does not', () => {
    const input = { width: 790, height: 450, view: 'share' as const, people: ids(8), self: 'p0', shares: [{ id: 's' }] }
    const still = layoutCall(input)
    const moved = layoutCall({ ...input, scroll: { x: 0, y: 200 } })
    expect(moved.shares.get('s')!.y).toBe(still.shares.get('s')!.y + 200)
    expect(moved.people.get('p3')).toEqual(still.people.get('p3'))
  })

  test('pinned and talking faces lead the strip', () => {
    expect(orderStrip(['a', 'b', 'c', 'd'], ['c', 'x', 'a', 'c'])).toEqual(['c', 'a', 'b', 'd'])
    const out = layoutCall({ width: 1400, height: 700, view: 'share', people: ids(5), self: 'p0', shares: [{ id: 's' }], stripFirst: ['p4'] })
    const top = Math.min(...[...out.people.values()].map(r => r.y))
    expect(out.people.get('p4')!.y).toBe(top)
  })
})

describe('StripOrder', () => {
  const present = new Set(['a', 'b', 'c'])

  test('moves a voice to the front only after the hold', () => {
    const order = new StripOrder(1500)
    expect(order.update(new Set(['b']), undefined, 0, present)).toEqual({ first: [], recheckIn: 1500 })
    expect(order.update(new Set(['b']), undefined, 1500, present).first).toEqual(['b'])
    order.update(new Set(['c']), undefined, 2000, present)
    expect(order.update(new Set(['c']), undefined, 3600, present).first).toEqual(['c', 'b'])
  })
  test('a cough does not move anybody', () => {
    const order = new StripOrder(1500)
    order.update(new Set(['b']), undefined, 0, present)
    expect(order.update(new Set(), undefined, 400, present).first).toEqual([])
  })
  test('the pinned person is always first', () => {
    const order = new StripOrder(1500)
    order.update(new Set(['b']), 'a', 0, present)
    expect(order.update(new Set(['b']), 'a', 2000, present).first).toEqual(['a', 'b'])
  })
  test('32 simultaneous voices stay in order and a continuing voice leads quiet participants', () => {
    const order = new StripOrder(1500)
    const roster = new Set(ids(32))
    order.update(roster, undefined, 0, roster)
    const first = order.update(roster, undefined, 1500, roster).first
    const reversed = new Set([...roster].reverse())
    expect(first).toHaveLength(32)
    expect(order.update(reversed, undefined, 2000, roster).first).toEqual(first)

    expect(order.update(new Set(['p31']), 'p8', 2500, roster).first.slice(0, 2)).toEqual(['p8', 'p31'])
    roster.delete('p31')
    expect(order.update(new Set(), undefined, 3000, roster).first).not.toContain('p31')
  })
})

describe('corners', () => {
  const area = { x: 0, y: 0, width: 1000, height: 600 }
  test('snaps to the nearest one', () => {
    expect(nearestCorner(area, 100, 100)).toBe('top-left')
    expect(nearestCorner(area, 900, 100)).toBe('top-right')
    expect(nearestCorner(area, 900, 500)).toBe('bottom-right')
    expect(nearestCorner(area, 100, 500)).toBe('bottom-left')
  })
  test('the keyboard walks all four, clockwise', () => {
    expect(nextCorner('top-left')).toBe('top-right')
    expect(nextCorner('top-right')).toBe('bottom-right')
    expect(nextCorner('bottom-right')).toBe('bottom-left')
    expect(nextCorner('bottom-left')).toBe('top-left')
  })
  test('a corner box sits inside its area', () => {
    const r = cornerRect(area, 'bottom-right', 200, 112, 16)
    expect(r.x + r.width).toBe(984)
    expect(r.y + r.height).toBe(584)
  })
  test('fitRect centres the biggest box', () => {
    expect(fitRect({ x: 0, y: 0, width: 1600, height: 450 }, 16 / 9)).toEqual({ x: 400, y: 0, width: 800, height: 450 })
  })
})

describe('ActiveSpeaker', () => {
  const everyone = ['a', 'b', 'c']

  test('starts on whoever is talking, or the first candidate', () => {
    expect(new ActiveSpeaker().update(new Set(), everyone, 0).current).toBe('a')
    expect(new ActiveSpeaker().update(new Set(['c']), everyone, 0).current).toBe('c')
  })

  test('holds for the hold time before following a new voice', () => {
    const speaker = new ActiveSpeaker(1500)
    speaker.update(new Set(['a']), everyone, 0)
    const early = speaker.update(new Set(['b']), everyone, 500)
    expect(early.current).toBe('a')
    expect(early.recheckIn).toBe(1500)
    expect(speaker.update(new Set(['b']), everyone, 1999).current).toBe('a')
    expect(speaker.update(new Set(['b']), everyone, 2000).current).toBe('b')
  })

  test('a short noise after silence leaves the current speaker on stage', () => {
    const speaker = new ActiveSpeaker(1500)
    speaker.update(new Set(['a']), everyone, 0)
    expect(speaker.update(new Set(['c']), everyone, 9000)).toEqual({ current: 'a', recheckIn: 1500 })
    expect(speaker.update(new Set(), everyone, 9500)).toEqual({ current: 'a' })
  })

  test('nobody takes the picture from somebody still talking', () => {
    const speaker = new ActiveSpeaker(1500)
    speaker.update(new Set(['a']), everyone, 0)
    expect(speaker.update(new Set(['a', 'b']), everyone, 5000).current).toBe('a')
  })

  test('silence keeps the last speaker', () => {
    const speaker = new ActiveSpeaker(1500)
    speaker.update(new Set(['b']), everyone, 0)
    expect(speaker.update(new Set(), everyone, 9000).current).toBe('b')
  })

  test('the longest talker wins when several start', () => {
    const speaker = new ActiveSpeaker(1500)
    speaker.update(new Set(['a']), everyone, 0)
    speaker.update(new Set(['c']), everyone, 100)
    speaker.update(new Set(['c', 'b']), everyone, 200)
    expect(speaker.update(new Set(['c', 'b']), everyone, 2000).current).toBe('c')
  })

  test('somebody who leaves hands the picture on at once', () => {
    const speaker = new ActiveSpeaker(1500)
    speaker.update(new Set(['a']), everyone, 0)
    expect(speaker.update(new Set(['b']), ['b', 'c'], 100).current).toBe('b')
  })
})

test('initials', () => {
  expect(initialsOf('Ada Lovelace')).toBe('AL')
  expect(initialsOf('bob')).toBe('B')
  expect(initialsOf('  ')).toBe('?')
  expect(initialsOf('Jean Luc Picard')).toBe('JP')
  expect(initialsOf('Bobo (speak)')).toBe('BS')
  expect(initialsOf('(Ada)')).toBe('A')
  expect(initialsOf('🙂 Ada')).toBe('A')
  expect(initialsOf('Ada')).toBe('A')
  expect(initialsOf('Medium room tester')).toBe('MT')
  expect(initialsOf('Łukasz Żółw')).toBe('ŁŻ')
  expect(initialsOf('42 Club')).toBe('4C')
  expect(initialsOf('🙂')).toBe('🙂')
  expect(initialsOf('((( )))')).toBe('?')
})

describe('prefs', () => {
  const store = () => {
    const map = new Map<string, string>()
    return { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), map }
  }
  test('defaults: gallery, bottom right, nothing hidden', () => {
    expect(loadPrefs(store())).toEqual({ view: 'gallery', corner: 'bottom-right', hideSelf: false, hideNoVideo: false })
  })
  test('round trip, under kithmoot. keys', () => {
    const s = store()
    savePref(s, VIEW_KEY, 'speaker')
    savePref(s, CORNER_KEY, 'top-left')
    savePref(s, HIDE_SELF_KEY, true)
    expect(loadPrefs(s)).toMatchObject({ view: 'speaker', corner: 'top-left', hideSelf: true })
    for (const key of s.map.keys()) expect(key.startsWith('kithmoot.')).toBe(true)
  })
  test('rubbish and a storage that throws both fall back to defaults', () => {
    const s = store()
    s.setItem(VIEW_KEY, 'share')
    s.setItem(CORNER_KEY, 'middle')
    expect(loadPrefs(s)).toMatchObject({ view: 'gallery', corner: 'bottom-right' })
    const throwing = { getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('denied') } }
    expect(loadPrefs(throwing).view).toBe('gallery')
    expect(() => savePref(throwing, VIEW_KEY, 'speaker')).not.toThrow()
  })
})

describe('GalleryShape', () => {
  const quiet = { reflow: false, joined: false }
  const reflow = { reflow: true, joined: false }
  const up = (upright: number, wide = 0) => ({ upright, wide })
  /** A shape that has settled on `shape` and is well past its settle window. */
  const settled = (shape: 'wide' | 'upright', hold = SHAPE_HOLD_MS) => {
    const gallery = new GalleryShape(hold)
    gallery.update(shape === 'upright' ? up(4) : up(0, 4), 0, reflow)
    expect(gallery.current).toBe(shape)
    return gallery
  }
  const later = SHAPE_SETTLE_MS + 1000

  test('starts wide with no votes', () => {
    const gallery = new GalleryShape()
    expect(gallery.current).toBe('wide')
    expect(gallery.update(up(0), 0, quiet)).toEqual({ shape: 'wide' })
  })

  test('the first votes of a call take effect at once', () => {
    expect(new GalleryShape().update(up(3, 1), 5, quiet)).toEqual({ shape: 'upright' })
  })

  test('mixed cameras get square cards regardless of their arrival order', () => {
    const gallery = settled('upright')
    const wide = settled('wide')
    expect(gallery.update(up(2, 2), later, reflow).shape).toBe('square')
    expect(wide.update(up(1, 2), later, reflow).shape).toBe('square')
  })

  test('a mixed call becomes square while the grid is settling after a join', () => {
    const gallery = new GalleryShape()
    gallery.update(up(3, 0), 0, quiet)
    expect(gallery.current).toBe('upright')
    expect(gallery.update(up(2, 2), 1000, quiet).shape).toBe('square')
    // A join opens the window again, even long after the first.
    const joined = settled('upright')
    expect(joined.update(up(2, 1), later, { reflow: true, joined: true }).shape).toBe('square')
  })

  test('no cameras keeps the shape', () => {
    const gallery = settled('upright')
    expect(gallery.update(up(0), later, quiet).shape).toBe('upright')
    expect(gallery.update(up(0), later + SHAPE_HOLD_MS * 3, quiet)).toEqual({ shape: 'upright' })
  })

  test('a new majority waits SHAPE_HOLD_MS and reports recheckIn', () => {
    const gallery = settled('upright')
    const first = gallery.update(up(1, 3), later, quiet)
    expect(first).toEqual({ shape: 'upright', pending: 'wide', recheckIn: SHAPE_HOLD_MS })
    expect(gallery.update(up(1, 3), later + 3000, quiet)).toEqual({ shape: 'upright', pending: 'wide', recheckIn: SHAPE_HOLD_MS - 3000 })
    expect(gallery.update(up(1, 3), later + SHAPE_HOLD_MS - 1, quiet).shape).toBe('upright')
    expect(gallery.update(up(1, 3), later + SHAPE_HOLD_MS, quiet)).toEqual({ shape: 'wide' })
  })

  test('a blip shorter than the hold changes nothing', () => {
    const gallery = settled('wide')
    expect(gallery.update(up(3, 1), later, quiet).pending).toBe('upright')
    expect(gallery.update(up(1, 3), later + 2000, quiet)).toEqual({ shape: 'wide' })
    // And the clock starts again for the next one, not from the first.
    expect(gallery.update(up(3, 1), later + 5000, quiet).recheckIn).toBe(SHAPE_HOLD_MS)
    expect(gallery.update(up(3, 1), later + 5000 + SHAPE_HOLD_MS - 1, quiet).shape).toBe('wide')
  })

  test('a reflow applies a waiting change at once', () => {
    const gallery = settled('wide')
    expect(gallery.update(up(3, 1), later, quiet).pending).toBe('upright')
    expect(gallery.update(up(3, 1), later + 100, reflow)).toEqual({ shape: 'upright' })
  })

  test('a join opens a settle window', () => {
    const gallery = settled('wide')
    expect(gallery.update(up(3, 1), later, { reflow: true, joined: true }).shape).toBe('upright')
    // A change inside the window is at once, with no reflow of its own.
    expect(gallery.update(up(0, 4), later + 2000, quiet).shape).toBe('wide')
    // Past it, the hold applies again.
    expect(gallery.update(up(4, 0), later + 2000 + SHAPE_SETTLE_MS + 1, quiet).pending).toBe('upright')
  })

  test('a different pending shape gets its own hold', () => {
    const gallery = settled('upright')
    expect(gallery.update(up(2, 2), later, quiet).pending).toBe('square')
    expect(gallery.update(up(1, 3), later + 2000, quiet)).toEqual({ shape: 'upright', pending: 'wide', recheckIn: SHAPE_HOLD_MS })
    expect(gallery.update(up(1, 3), later + SHAPE_HOLD_MS, quiet).shape).toBe('upright')
    expect(gallery.update(up(1, 3), later + SHAPE_HOLD_MS + 2000, quiet)).toEqual({ shape: 'wide' })
  })
})

describe('cameraVote', () => {
  test('one decoded camera votes by its shape; anything else abstains', () => {
    expect(cameraVote([])).toBeUndefined()
    expect(cameraVote([9 / 16])).toBe('upright')
    expect(cameraVote([4 / 3])).toBe('wide')
    expect(cameraVote([1])).toBe('wide')
    expect(cameraVote([9 / 16, 9 / 16])).toBeUndefined()
    expect(cameraVote([4 / 3, 9 / 16, 4 / 3])).toBeUndefined()
  })
})

describe('pictureRect', () => {
  const inside = (box: Rect, cell: Rect) => box.x >= cell.x && box.y >= cell.y && box.x + box.width <= cell.x + cell.width && box.y + box.height <= cell.y + cell.height
  const upright = { x: 40, y: 30, width: 202, height: 269 }
  const wide = { x: 40, y: 30, width: 309, height: 173 }

  test('a camera of the slot\'s kind fills the tile', () => {
    expect(pictureRect(upright, 9 / 16)).toEqual(upright)
    expect(pictureRect(wide, 4 / 3)).toEqual(wide)
    expect(pictureRect({ x: 0, y: 0, width: 240, height: 320 }, 9 / 16)).toEqual({ x: 0, y: 0, width: 240, height: 320 })
  })

  test('square cards preserve more of an upright camera and centre both orientations', () => {
    const square = { x: 0, y: 0, width: 240, height: 240 }
    const portrait = pictureRect(square, 9 / 16, MAX_PORTRAIT_GALLERY_CROP)
    const landscape = pictureRect(square, 16 / 9)
    expect(portrait).toEqual({ x: 30, y: 0, width: 180, height: 240 })
    expect(landscape).toEqual({ x: 0, y: 7, width: 240, height: 225 })
  })

  test('an upright camera in a wide slot keeps three quarters of the source height', () => {
    const box = pictureRect(wide, 9 / 16, MAX_PORTRAIT_GALLERY_CROP)
    expect(box.height).toBe(wide.height)
    expect(box.width).toBe(Math.round(wide.height * 3 / 4))
    expect(Math.abs(box.x + box.width / 2 - (wide.x + wide.width / 2))).toBeLessThanOrEqual(1)
    expect(box.y).toBe(wide.y)
  })

  test('a wide camera fills the width and nearly all the height of an upright slot', () => {
    const box = pictureRect(upright, 4 / 3)
    expect(box.width).toBe(upright.width)
    expect(box.height).toBeGreaterThan(upright.height * .92)
    expect(Math.abs(box.y + box.height / 2 - (upright.y + upright.height / 2))).toBeLessThanOrEqual(1)
    expect(box.x).toBe(upright.x)
  })

  test('an unknown aspect fills the tile', () => {
    expect(pictureRect(wide)).toEqual(wide)
    expect(pictureRect(upright, undefined)).toEqual(upright)
  })

  test('whatever the camera, the picture stays in the tile and respects the crop limit', () => {
    for (const cell of [wide, upright]) {
      for (let aspect = 0.4; aspect <= 2.5001; aspect += 0.05) {
        const maxCrop = aspect < 1 ? MAX_PORTRAIT_GALLERY_CROP : MAX_PICTURE_CROP
        const box = pictureRect(cell, aspect, maxCrop)
        expect(inside(box, cell), `${aspect} in ${cell.width}x${cell.height}`).toBe(true)
        expect(Math.min(cell.width - box.width, cell.height - box.height), `${aspect} touches an axis`).toBeLessThanOrEqual(1)
        // What the camera keeps of the axis it is cropped on, once cover-fitted to the box.
        const boxAspect = box.width / box.height
        const keeps = aspect < boxAspect ? aspect / boxAspect : boxAspect / aspect
        expect(keeps, `${aspect} in ${cell.width}x${cell.height} keeps ${keeps}`).toBeGreaterThanOrEqual(1 - maxCrop - 0.02)
      }
    }
  })
})

test('mixed device cameras each keep their shape across a wide and a tall stage', () => {
  const aspects = [9 / 16, 16 / 9, 4 / 5]
  const cases = [
    { width: 800, height: 360, axis: 'columns' },
    { width: 250, height: 650, axis: 'rows' },
  ] as const
  for (const { width, height, axis } of cases) {
    const group = frameCameraGroup({ x: 10, y: 10, width, height }, aspects)!
    expect(group.axis).toBe(axis)
    expect(group.spans.reduce((sum, span) => sum + span, 0)).toBeCloseTo(1)
    for (const [index, span] of group.spans.entries()) {
      const { width, height } = group.rect
      const fitted = axis === 'columns' ? width * span : height * span
      const natural = axis === 'columns' ? height * aspects[index] : width / aspects[index]
      expect(Math.abs(fitted - natural)).toBeLessThan(2)
    }
  }
})

test('grouped cameras leave a large self-view clear in each corner when there is room', () => {
  for (const corner of ['top-left', 'top-right', 'bottom-left', 'bottom-right'] as const) {
    const preview = cornerRect({ x: 10, y: 10, width: 880, height: 730 }, corner, 205, 367, 16)
    const group = { x: 10, y: 185, width: 880, height: 380 }
    expect(overlaps(group, preview)).toBe(true)
    const fitted = fitGroupClearOfPreview(group, preview, 900, 750, corner)
    expect(fitted.width).toBeGreaterThan(760)
    expect(overlaps(fitted, preview)).toBe(false)
  }
})

describe('splitAxis', () => {
  const tile = (width: number, height: number) => ({ x: 0, y: 0, width, height })
  test('cameras divide an upright tile in the way that keeps each closer to its own shape', () => {
    expect(splitAxis(tile(240, 320), [9 / 16, 9 / 16])).toBe('columns')
    expect(splitAxis(tile(240, 320), [4 / 3, 4 / 3])).toBe('rows')
  })
  test('in a tile wider than tall, two or three cameras of either kind line up', () => {
    for (const t of [tile(309, 173), tile(400, 300), tile(300, 200)]) {
      for (const aspect of [9 / 16, 4 / 3]) for (const n of [2, 3]) expect(splitAxis(t, Array(n).fill(aspect)), `${n} of ${aspect} in ${t.width}x${t.height}`).toBe('columns')
    }
  })
  test('with nothing decoded, a tall tile stacks and a wide one lines up', () => {
    expect(splitAxis(tile(240, 320), [])).toBe('rows')
    expect(splitAxis(tile(320, 240), [])).toBe('columns')
  })
})

describe('gallery rows', () => {
  test('a narrow gallery fits two tall cameras beside a landscape camera and share', () => {
    const people = ['ada', 'bea', 'cy']
    const cameraAspects = new Map([['ada', 16 / 9], ['bea', 9 / 16], ['cy', 9 / 16]])
    const input = { width: 468, height: 406, view: 'gallery' as const, people, self: 'ada',
      cameraAspects, galleryShape: 'square' as const }
    const layout = layoutCall({ ...input, shares: [{ id: 'slides' }] })
    const [ada, bea, cy] = [...layout.people.values()]
    const slides = layout.shares.get('slides')!
    expect(ada.width + bea.width + TILE_GAP).toBeGreaterThan(input.width - 3 * TILE_GAP)
    expect(bea.x - ada.x - ada.width).toBe(TILE_GAP)
    expect(slides.x - cy.x - cy.width).toBe(TILE_GAP)
    expect(cy.y - ada.y - ada.height).toBe(TILE_GAP)
    for (const [card, aspect] of [[ada, 16 / 9], [bea, 9 / 16], [cy, 9 / 16], [slides, 16 / 9]] as const) {
      expect(card.width / card.height).toBeCloseTo(aspect, 2)
    }
    expect(layoutCall({ ...input, shares: [{ id: 'slides', aspect: 9 / 16 }] })).toEqual(layout)
    const wider = layoutCall({ ...input, width: 520, cameraAspects: new Map(cameraAspects).set('ada', 4 / 3),
      shares: [{ id: 'slides' }] })
    expect(wider.people.get('bea')!.y).toBe(wider.people.get('ada')!.y)
    expect(wider.shares.get('slides')!.y).toBe(wider.people.get('cy')!.y)
  })

  test('three mixed cameras fit their own shapes in a tall or a wide gallery', () => {
    const people = ['ada', 'bob', 'cleo']
    const aspects = [16 / 9, 9 / 16, 9 / 16]
    const input = { view: 'gallery' as const, people, self: 'ada', shares: [], galleryShape: 'square' as const,
      cameraAspects: new Map(people.map((id, index) => [id, aspects[index]!])) }

    for (const { width, height, rows } of [{ width: 548, height: 546, rows: 2 }, { width: 980, height: 340, rows: 1 }]) {
      const layout = layoutCall({ ...input, width, height })
      expect([...layout.people.keys()]).toEqual(people)
      const boxes = [...layout.people.values()]
      const [ada, bob, cleo] = boxes
      expect(ada.height).toBeGreaterThanOrEqual(258)
      expect(new Set(boxes.map(box => box.y)).size).toBe(rows)
      expect(bob.y).toBe(cleo.y)
      expect(cleo.x - bob.x - bob.width).toBe(TILE_GAP)
      expect(Math.abs((rows === 2 ? bob.x : ada.x) + cleo.x + cleo.width - width)).toBeLessThanOrEqual(1)
      if (rows === 2) {
        expect(Math.abs(2 * ada.x + ada.width - width)).toBeLessThanOrEqual(1)
        expect(bob.y - ada.y - ada.height).toBe(TILE_GAP)
      }
      for (const [index, box] of boxes.entries()) {
        expect(box.height).toBe(ada.height)
        expect(box.width / box.height).toBeCloseTo(aspects[index]!, 2)
        expect(Math.min(box.x, box.y, width - box.x - box.width, height - box.y - box.height)).toBeGreaterThanOrEqual(TILE_GAP)
      }
    }
  })

  test('a phone gallery fits tall portrait feeds alongside a camera-off card', () => {
    const people = ['ada', 'bea', 'cy', 'dee']
    const cameras = new Map([['bea', 9 / 20], ['cy', 9 / 16], ['dee', 9 / 20]])
    for (const [width, height] of [[390, 620], [850, 650]]) {
      const result = layoutCall({ width, height, view: 'gallery', galleryShape: 'upright',
        people, self: 'ada', shares: [], cameraAspects: cameras, cameraOff: new Set(['ada']) })
      expect([...result.people.keys()]).toEqual(people)
      const cards = [...result.people.values()]
      for (const [id, aspect] of cameras) {
        const card = result.people.get(id)!
        expect(card.width / card.height).toBeCloseTo(aspect, 2)
        expect(card.width).toBeGreaterThanOrEqual(88)
      }
      expect(cards.some((card, index) => cards.slice(index + 1).some(next => overlaps(card, next)))).toBe(false)
      expect(cards.every(card => card.x >= TILE_GAP && card.y >= TILE_GAP &&
        card.x + card.width <= width - TILE_GAP && card.y + card.height <= height - TILE_GAP)).toBe(true)
    }
  })

  test('a narrow mixed gallery uses spare height for a portrait row', () => {
    const people = ['bea', 'ada', 'cy']
    const cameraAspects = new Map([['bea', 9 / 20], ['ada', 4 / 3], ['cy', 9 / 16]])
    for (const order of [people, [...people].reverse()]) {
      const result = layoutCall({ width: 410, height: 655, view: 'gallery', galleryShape: 'upright',
        people: order, self: 'ada', shares: [], cameraAspects })
      expect([...result.people.keys()]).toEqual(order)
      const ada = result.people.get('ada')!
      const cy = result.people.get('cy')!
      expect(result.people.get('bea')!.y).toBe(ada.y)
      expect(cy.height).toBeGreaterThan(ada.height * 1.45)
      expect(cy.height).toBeLessThanOrEqual(ada.height * 1.6)
      expect(Math.abs(cy.x + cy.width / 2 - 205)).toBeLessThanOrEqual(1)
      for (const [id, card] of result.people) {
        expect(card.width / card.height).toBeCloseTo(cameraAspects.get(id)!, 2)
        expect(card.x).toBeGreaterThanOrEqual(TILE_GAP)
        expect(card.y).toBeGreaterThanOrEqual(TILE_GAP)
        expect(card.x + card.width).toBeLessThanOrEqual(410 - TILE_GAP)
        expect(card.y + card.height).toBeLessThanOrEqual(655 - TILE_GAP)
      }
    }
  })

  test('a mostly wide gallery enlarges a tall phone where the other cameras keep their height', () => {
    const people = ['ada', 'bea', 'cy', 'dee']
    const wideCameras = new Map(people.map(id => [id, 4 / 3]))
    const input = { width: 1250, height: 400, view: 'gallery' as const, galleryShape: 'wide' as const,
      people, self: 'ada', shares: [] }
    const wide = layoutCall({ ...input, cameraAspects: wideCameras })
    const mixed = layoutCall({ ...input, cameraAspects: new Map(wideCameras).set('bea', 9 / 20) })
    const portrait = mixed.people.get('bea')!
    expect(portrait.height).toBeGreaterThan(wide.people.get('bea')!.height + 40)
    expect(portrait.width / portrait.height).toBeCloseTo(9 / 20, 2)
    for (const [id, card] of mixed.people) {
      expect(card.height).toBeGreaterThanOrEqual(wide.people.get(id)!.height)
      expect(card.y).toBe(portrait.y)
    }

    const narrow = { ...input, width: 475, height: 400 }
    const before = layoutCall({ ...narrow, cameraAspects: wideCameras })
    const after = layoutCall({ ...narrow, cameraAspects: new Map(wideCameras).set('bea', 9 / 20) })
    expect(after.people.get('cy')).toEqual(before.people.get('cy'))
    expect(after.people.get('dee')).toEqual(before.people.get('dee'))
  })

  const rooms: [number, number][] = [[628, 651], [468, 551], [212, 303], [880, 160]]
  for (const shape of ['wide', 'upright', 'square'] as const) {
    test(`landscape cameras keep their position in ${shape} rows as they decode`, () => {
      for (const [width, height] of rooms) {
        for (const n of [3, 4, 5, 8, 9]) {
          const base = { width, height, view: 'gallery' as const, people: ids(n), self: 'p0', shares: [], galleryShape: shape, compact: width === 880 }
          const out = layoutCall(base)
          const rects = [...out.people.values()]
          expect(rects, `${n} in ${width}x${height}`).toHaveLength(n)
          expect(same(rects)).toBe(true)
          expect(Math.abs(rects[0].width / rects[0].height - slotAspect(shape)), `${n} in ${width}x${height}`).toBeLessThan(0.02)
          const landscape = layoutCall({ ...base, cameraAspects: new Map(ids(n).map((id, i) => [id, i % 2 ? 16 / 9 : 4 / 3] as const)) })
          for (const [id, slot] of out.people) {
            const card = landscape.people.get(id)!
            expect(card).toMatchObject({ x: slot.x, width: slot.width })
            expect(card.height).toBeLessThanOrEqual(slot.height)
            expect(Math.abs(card.y + card.height / 2 - slot.y - slot.height / 2)).toBeLessThanOrEqual(1)
            if (shape === 'wide') expect(card).toEqual(slot)
          }
        }
      }
    })
  }
  test('upright cameras pack their row without changing its height, the next row, or the page', () => {
    const people = ids(12)
    const input = { width: 648, height: 650, view: 'gallery' as const, people, self: 'p0', shares: [],
      galleryShape: 'square' as const, gallery: { people: people.slice(0, 4), shares: [], capacity: 4 } }
    const wide = layoutCall(input)
    const upright = layoutCall({ ...input, cameraAspects: new Map([['p1', 9 / 16]]) })
    expect([...upright.people.keys()]).toEqual([...wide.people.keys()])
    expect(upright.contentHeight).toBe(wide.contentHeight)
    const [first, phone, third, last] = [...upright.people.values()]
    expect(phone.height).toBe(first.height)
    expect(phone.width / phone.height).toBeCloseTo(0.75, 2)
    expect(phone.x - (first.x + first.width)).toBe(TILE_GAP)
    expect(Math.abs(first.x + phone.x + phone.width - input.width)).toBeLessThanOrEqual(1)
    expect(third).toEqual(wide.people.get('p2'))
    expect(last).toEqual(wide.people.get('p3'))
  })
  test('an extra-tall camera fits its full frame on a gallery page when its card remains readable', () => {
    const people = ids(32)
    const input = { width: 648, height: 650, view: 'gallery' as const, people, self: 'p0', shares: [],
      galleryShape: 'square' as const, gallery: { people: people.slice(0, 4), shares: [], capacity: 4 } }
    const original = layoutCall(input)
    const fitted = layoutCall({ ...input, cameraAspects: new Map([['p1', 9 / 20]]) })
    const phone = fitted.people.get('p1')!
    expect(phone.width / phone.height).toBeCloseTo(9 / 20, 2)
    expect(phone.height).toBe(original.people.get('p1')!.height)
    expect(phone.y).toBe(original.people.get('p1')!.y)
    expect(fitted.people.get('p2')).toEqual(original.people.get('p2'))
    expect(fitted.people.get('p3')).toEqual(original.people.get('p3'))
  })
  test('two upright devices take up only their visible width in a landscape gallery row', () => {
    const people = ['ada', 'bob', 'cleo']
    const input = { width: 1200, height: 340, view: 'gallery' as const, people, self: 'ada', shares: [] }
    const group = [9 / 16, 9 / 16]
    const original = layoutCall(input)
    const grouped = layoutCall({ ...input, cameraGroups: new Map([['ada', group]]) })
    const [ada, bob, cleo] = [...grouped.people.values()]
    expect(ada.width).toBe(frameCameraGroup(original.people.get('ada')!, group)?.rect.width)
    expect(ada.height).toBe(bob.height)
    expect(bob.x - (ada.x + ada.width)).toBe(TILE_GAP)
    expect(Math.abs(ada.x + cleo.x + cleo.width - input.width)).toBeLessThanOrEqual(1)
  })
  test('with no shape given the gallery is wide', () => {
    const a = layoutCall({ width: 1000, height: 700, view: 'gallery', people: ids(5), self: 'p0', shares: [] })
    const b = layoutCall({ width: 1000, height: 700, view: 'gallery', people: ids(5), self: 'p0', shares: [], galleryShape: 'wide' })
    expect(a).toEqual(b)
  })
  test('a crowded upright gallery keeps its floor and scrolls', () => {
    const out = layoutCall({ width: 300, height: 300, view: 'gallery', people: ids(20), self: 'p0', shares: [], galleryShape: 'upright' })
    for (const rect of out.people.values()) expect(rect.width).toBeGreaterThanOrEqual(MIN_UPRIGHT_TILE_WIDTH)
    expect(out.contentHeight).toBeGreaterThan(300)
    expect(UPRIGHT_TILE_ASPECT).toBe(3 / 4)
  })
})

// Reviewed stage and thumbnail geometry at three window shapes.
describe('speaker, share and solo geometry', () => {
  const rooms: [number, number][] = [[1000, 700], [1400, 700], [790, 450]]
  const cameras = (n: number) => new Map(ids(n).flatMap((id, i) => i % 3 === 1 ? [[id, 9 / 16] as const] : i % 3 === 2 ? [[id, 3 / 4] as const] : []))
  const text = (out: ReturnType<typeof layoutCall>) => {
    const box = (r: Rect) => `${r.x},${r.y},${r.width},${r.height}`
    const entries = (m: Map<string, Rect>) => [...m].map(([id, r]) => `${id}=${box(r)}`).join(';')
    return `${out.mode}|f:${out.featured ?? '-'}|s:${out.floating ?? '-'}|${out.contentWidth}x${out.contentHeight}|${entries(out.people)}|${entries(out.shares)}`
  }
  const cases: [string, Parameters<typeof layoutCall>[0]][] = []
  for (const [width, height] of rooms) {
    for (const n of [3, 6, 9]) {
      const base = { width, height, people: ids(n), self: 'p0', cameraAspects: cameras(n) }
      cases.push([`speaker ${n} in ${width}x${height}`, { ...base, view: 'speaker', shares: [], featured: 'p2' }])
      cases.push([`speaker ${n} unfeatured in ${width}x${height}`, { ...base, view: 'speaker', shares: [] }])
      cases.push([`speaker ${n} with a share in ${width}x${height}`, { ...base, view: 'speaker', shares: [{ id: 's' }], featured: 'p1', stripFirst: ['p2'] }])
      cases.push([`share ${n} in ${width}x${height}`, { ...base, view: 'share', shares: [{ id: 's' }] }])
      cases.push([`share ${n} two shares in ${width}x${height}`, { ...base, view: 'share', shares: [{ id: 's', aspect: 16 / 9 }, { id: 't', aspect: 9 / 16 }], stripFirst: ['p4'] }])
      cases.push([`share ${n} scrolled in ${width}x${height}`, { ...base, view: 'share', shares: [{ id: 's' }], scroll: { x: 0, y: 120 } }])
    }
    for (const corner of ['top-left', 'top-right', 'bottom-left', 'bottom-right'] as const) {
      cases.push([`solo ${corner} in ${width}x${height}`, { width, height, view: 'gallery', people: ['me', 'phone'], self: 'me', shares: [], selfCorner: corner }])
      cases.push([`solo portrait both ${corner} in ${width}x${height}`, { width, height, view: 'gallery', people: ['me', 'phone'], self: 'me', shares: [], selfCorner: corner, cameraAspects: new Map([['phone', 9 / 16], ['me', 9 / 16]]) }])
    }
    cases.push([`solo portrait other in ${width}x${height}`, { width, height, view: 'speaker', people: ['me', 'phone'], self: 'me', shares: [], cameraAspects: new Map([['phone', 9 / 16]]) }])
  }
  cases.push(['solo narrow pane', { width: 430, height: 720, view: 'gallery', people: ['me', 'you'], self: 'me', shares: [] }])
  cases.push(['solo tall pane', { width: 300, height: 1400, view: 'gallery', people: ['me', 'you'], self: 'me', shares: [] }])
  cases.push(['speaker six wide', { width: 1400, height: 700, view: 'speaker', people: ids(6), self: 'p0', shares: [], featured: 'p3' }])
  cases.push(['speaker portrait featured', { width: 1000, height: 700, view: 'speaker', people: ['phone', 'friend', 'me'], self: 'me', featured: 'phone', shares: [], cameraAspects: new Map([['phone', 9 / 16]]) }])
  cases.push(['share five wide', { width: 1400, height: 700, view: 'share', people: ids(5), self: 'p0', shares: [{ id: 's' }] }])
  cases.push(['share eight in 790x450', { width: 790, height: 450, view: 'share', people: ids(8), self: 'p0', shares: [{ id: 's' }] }])
  cases.push(['share of two with a share', { width: 1000, height: 700, view: 'share', people: ['me', 'you'], self: 'me', shares: [{ id: 's' }] }])

  test('the reviewed geometry is stable', () => {
    const got = Object.fromEntries(cases.map(([label, input]) => [label, text(layoutCall(input))]))
    if (process.env.PRINT_GOLDEN) console.log(`GOLDEN${JSON.stringify(got, null, 1)}ENDGOLDEN`)
    expect(Object.keys(GOLDEN).length).toBe(cases.length)
    for (const [label, value] of Object.entries(got)) expect(value, label).toBe(GOLDEN[label])
  })
})

const GOLDEN: Record<string, string> = {
  "speaker 3 in 1000x700": "speaker|f:p2|s:-|1000x700|p2=137,10,510,680;p0=784,208,206,137;p1=835,355,103,137|",
  "speaker 3 unfeatured in 1000x700": "speaker|f:p1|s:-|1000x700|p1=201,10,382,679;p0=784,208,206,137;p2=835,355,103,137|",
  "speaker 3 with a share in 1000x700": "speaker|f:p1|s:-|1000x700|p1=201,10,382,679;p2=835,134,103,137;p0=784,281,206,137|s=784,428,206,137",
  "share 3 in 1000x700": "share|f:-|s:-|1000x700|p0=284,553,206,137;p1=500,553,103,137;p2=613,553,103,137|s=10,10,980,533",
  "share 3 two shares in 1000x700": "share|f:-|s:-|1000x700|p0=284,553,206,137;p1=500,553,103,137;p2=613,553,103,137|s=10,140,485,272;t=505,140,485,272",
  "share 3 scrolled in 1000x700": "share|f:-|s:-|1000x700|p0=284,553,206,137;p1=500,553,103,137;p2=613,553,103,137|s=10,130,980,533",
  "speaker 6 in 1000x700": "speaker|f:p2|s:-|1000x745|p2=137,10,510,680;p0=784,10,206,137;p1=835,157,103,137;p3=784,304,206,137;p4=835,451,103,137;p5=835,598,103,137|",
  "speaker 6 unfeatured in 1000x700": "speaker|f:p1|s:-|1000x745|p1=201,10,382,679;p0=784,10,206,137;p2=835,157,103,137;p3=784,304,206,137;p4=835,451,103,137;p5=835,598,103,137|",
  "speaker 6 with a share in 1000x700": "speaker|f:p1|s:-|1000x892|p1=201,10,382,679;p2=835,10,103,137;p0=784,157,206,137;p3=784,304,206,137;p4=835,451,103,137;p5=835,598,103,137|s=784,745,206,137",
  "share 6 in 1000x700": "share|f:-|s:-|1000x700|p0=63,553,206,137;p1=279,553,103,137;p2=392,553,103,137;p3=505,553,206,137;p4=721,553,103,137;p5=834,553,103,137|s=10,10,980,533",
  "share 6 two shares in 1000x700": "share|f:-|s:-|1000x700|p4=63,553,103,137;p0=176,553,206,137;p1=392,553,103,137;p2=505,553,103,137;p3=618,553,206,137;p5=834,553,103,137|s=10,140,485,272;t=505,140,485,272",
  "share 6 scrolled in 1000x700": "share|f:-|s:-|1000x700|p0=63,553,206,137;p1=279,553,103,137;p2=392,553,103,137;p3=505,553,206,137;p4=721,553,103,137;p5=834,553,103,137|s=10,130,980,533",
  "speaker 9 in 1000x700": "speaker|f:p2|s:-|1000x1186|p2=137,10,510,680;p0=784,10,206,137;p1=835,157,103,137;p3=784,304,206,137;p4=835,451,103,137;p5=835,598,103,137;p6=784,745,206,137;p7=835,892,103,137;p8=835,1039,103,137|",
  "speaker 9 unfeatured in 1000x700": "speaker|f:p1|s:-|1000x1186|p1=201,10,382,679;p0=784,10,206,137;p2=835,157,103,137;p3=784,304,206,137;p4=835,451,103,137;p5=835,598,103,137;p6=784,745,206,137;p7=835,892,103,137;p8=835,1039,103,137|",
  "speaker 9 with a share in 1000x700": "speaker|f:p1|s:-|1000x1333|p1=201,10,382,679;p2=835,10,103,137;p0=784,157,206,137;p3=784,304,206,137;p4=835,451,103,137;p5=835,598,103,137;p6=784,745,206,137;p7=835,892,103,137;p8=835,1039,103,137|s=784,1186,206,137",
  "share 9 in 1000x700": "share|f:-|s:-|1336x700|p0=10,553,206,137;p1=226,553,103,137;p2=339,553,103,137;p3=452,553,206,137;p4=668,553,103,137;p5=781,553,103,137;p6=894,553,206,137;p7=1110,553,103,137;p8=1223,553,103,137|s=10,10,980,533",
  "share 9 two shares in 1000x700": "share|f:-|s:-|1336x700|p4=10,553,103,137;p0=123,553,206,137;p1=339,553,103,137;p2=452,553,103,137;p3=565,553,206,137;p5=781,553,103,137;p6=894,553,206,137;p7=1110,553,103,137;p8=1223,553,103,137|s=10,140,485,272;t=505,140,485,272",
  "share 9 scrolled in 1000x700": "share|f:-|s:-|1336x700|p0=10,553,206,137;p1=226,553,103,137;p2=339,553,103,137;p3=452,553,206,137;p4=668,553,103,137;p5=781,553,103,137;p6=894,553,206,137;p7=1110,553,103,137;p8=1223,553,103,137|s=10,130,980,533",
  "solo top-left in 1000x700": "solo|f:phone|s:me|1000x700|phone=10,10,980,680;me=26,26,294,165|",
  "solo portrait both top-left in 1000x700": "solo|f:phone|s:me|1000x700|phone=505,10,381,679;me=114,10,381,679|",
  "solo top-right in 1000x700": "solo|f:phone|s:me|1000x700|phone=10,10,980,680;me=680,26,294,165|",
  "solo portrait both top-right in 1000x700": "solo|f:phone|s:me|1000x700|phone=114,10,381,679;me=505,10,381,679|",
  "solo bottom-left in 1000x700": "solo|f:phone|s:me|1000x700|phone=10,10,980,680;me=26,509,294,165|",
  "solo portrait both bottom-left in 1000x700": "solo|f:phone|s:me|1000x700|phone=505,10,381,679;me=114,10,381,679|",
  "solo bottom-right in 1000x700": "solo|f:phone|s:me|1000x700|phone=10,10,980,680;me=680,509,294,165|",
  "solo portrait both bottom-right in 1000x700": "solo|f:phone|s:me|1000x700|phone=114,10,381,679;me=505,10,381,679|",
  "solo portrait other in 1000x700": "solo|f:phone|s:me|1000x700|phone=124,10,382,679;me=516,470,360,203|",
  "speaker 3 in 1400x700": "speaker|f:p2|s:-|1400x700|p2=312,10,510,680;p0=1134,175,256,170;p1=1198,355,128,170|",
  "speaker 3 unfeatured in 1400x700": "speaker|f:p1|s:-|1400x700|p1=376,10,382,679;p0=1134,175,256,170;p2=1198,355,128,170|",
  "speaker 3 with a share in 1400x700": "speaker|f:p1|s:-|1400x700|p1=376,10,382,679;p2=1198,85,128,170;p0=1134,265,256,170|s=1134,445,256,170",
  "share 3 in 1400x700": "share|f:-|s:-|1400x700|p0=1134,85,256,170;p1=1198,265,128,170;p2=1198,445,128,170|s=10,10,1114,680",
  "share 3 two shares in 1400x700": "share|f:-|s:-|1400x700|p0=1134,85,256,170;p1=1198,265,128,170;p2=1198,445,128,170|s=269,11,595,334;t=269,355,595,334",
  "share 3 scrolled in 1400x700": "share|f:-|s:-|1400x700|p0=1134,85,256,170;p1=1198,265,128,170;p2=1198,445,128,170|s=10,130,1114,680",
  "speaker 6 in 1400x700": "speaker|f:p2|s:-|1400x910|p2=312,10,510,680;p0=1134,10,256,170;p1=1198,190,128,170;p3=1134,370,256,170;p4=1198,550,128,170;p5=1198,730,128,170|",
  "speaker 6 unfeatured in 1400x700": "speaker|f:p1|s:-|1400x910|p1=376,10,382,679;p0=1134,10,256,170;p2=1198,190,128,170;p3=1134,370,256,170;p4=1198,550,128,170;p5=1198,730,128,170|",
  "speaker 6 with a share in 1400x700": "speaker|f:p1|s:-|1400x1090|p1=376,10,382,679;p2=1198,10,128,170;p0=1134,190,256,170;p3=1134,370,256,170;p4=1198,550,128,170;p5=1198,730,128,170|s=1134,910,256,170",
  "share 6 in 1400x700": "share|f:-|s:-|1400x1090|p0=1134,10,256,170;p1=1198,190,128,170;p2=1198,370,128,170;p3=1134,550,256,170;p4=1198,730,128,170;p5=1198,910,128,170|s=10,10,1114,680",
  "share 6 two shares in 1400x700": "share|f:-|s:-|1400x1090|p4=1198,10,128,170;p0=1134,190,256,170;p1=1198,370,128,170;p2=1198,550,128,170;p3=1134,730,256,170;p5=1198,910,128,170|s=269,11,595,334;t=269,355,595,334",
  "share 6 scrolled in 1400x700": "share|f:-|s:-|1400x1090|p0=1134,10,256,170;p1=1198,190,128,170;p2=1198,370,128,170;p3=1134,550,256,170;p4=1198,730,128,170;p5=1198,910,128,170|s=10,130,1114,680",
  "speaker 9 in 1400x700": "speaker|f:p2|s:-|1400x1450|p2=312,10,510,680;p0=1134,10,256,170;p1=1198,190,128,170;p3=1134,370,256,170;p4=1198,550,128,170;p5=1198,730,128,170;p6=1134,910,256,170;p7=1198,1090,128,170;p8=1198,1270,128,170|",
  "speaker 9 unfeatured in 1400x700": "speaker|f:p1|s:-|1400x1450|p1=376,10,382,679;p0=1134,10,256,170;p2=1198,190,128,170;p3=1134,370,256,170;p4=1198,550,128,170;p5=1198,730,128,170;p6=1134,910,256,170;p7=1198,1090,128,170;p8=1198,1270,128,170|",
  "speaker 9 with a share in 1400x700": "speaker|f:p1|s:-|1400x1630|p1=376,10,382,679;p2=1198,10,128,170;p0=1134,190,256,170;p3=1134,370,256,170;p4=1198,550,128,170;p5=1198,730,128,170;p6=1134,910,256,170;p7=1198,1090,128,170;p8=1198,1270,128,170|s=1134,1450,256,170",
  "share 9 in 1400x700": "share|f:-|s:-|1400x1630|p0=1134,10,256,170;p1=1198,190,128,170;p2=1198,370,128,170;p3=1134,550,256,170;p4=1198,730,128,170;p5=1198,910,128,170;p6=1134,1090,256,170;p7=1198,1270,128,170;p8=1198,1450,128,170|s=10,10,1114,680",
  "share 9 two shares in 1400x700": "share|f:-|s:-|1400x1630|p4=1198,10,128,170;p0=1134,190,256,170;p1=1198,370,128,170;p2=1198,550,128,170;p3=1134,730,256,170;p5=1198,910,128,170;p6=1134,1090,256,170;p7=1198,1270,128,170;p8=1198,1450,128,170|s=269,11,595,334;t=269,355,595,334",
  "share 9 scrolled in 1400x700": "share|f:-|s:-|1400x1630|p0=1134,10,256,170;p1=1198,190,128,170;p2=1198,370,128,170;p3=1134,550,256,170;p4=1198,730,128,170;p5=1198,910,128,170;p6=1134,1090,256,170;p7=1198,1270,128,170;p8=1198,1450,128,170|s=10,130,1114,680",
  "solo top-left in 1400x700": "solo|f:phone|s:me|1400x700|phone=96,10,1208,679;me=112,26,360,203|",
  "solo portrait both top-left in 1400x700": "solo|f:phone|s:me|1400x700|phone=705,10,381,679;me=314,10,381,679|",
  "solo top-right in 1400x700": "solo|f:phone|s:me|1400x700|phone=96,10,1208,679;me=928,26,360,203|",
  "solo portrait both top-right in 1400x700": "solo|f:phone|s:me|1400x700|phone=314,10,381,679;me=705,10,381,679|",
  "solo bottom-left in 1400x700": "solo|f:phone|s:me|1400x700|phone=96,10,1208,679;me=112,470,360,203|",
  "solo portrait both bottom-left in 1400x700": "solo|f:phone|s:me|1400x700|phone=705,10,381,679;me=314,10,381,679|",
  "solo bottom-right in 1400x700": "solo|f:phone|s:me|1400x700|phone=96,10,1208,679;me=928,470,360,203|",
  "solo portrait both bottom-right in 1400x700": "solo|f:phone|s:me|1400x700|phone=314,10,381,679;me=705,10,381,679|",
  "solo portrait other in 1400x700": "solo|f:phone|s:me|1400x700|phone=324,10,382,679;me=716,470,360,203|",
  "speaker 3 in 790x450": "speaker|f:p2|s:-|790x450|p2=148,10,322,429;p0=618,112,162,108;p1=658,230,81,108|",
  "speaker 3 unfeatured in 790x450": "speaker|f:p1|s:-|790x450|p1=188,11,241,428;p0=618,112,162,108;p2=658,230,81,108|",
  "speaker 3 with a share in 790x450": "speaker|f:p1|s:-|790x450|p1=188,11,241,428;p2=658,53,81,108;p0=618,171,162,108|s=618,289,162,108",
  "share 3 in 790x450": "share|f:-|s:-|790x450|p0=618,53,162,108;p1=658,171,81,108;p2=658,289,81,108|s=10,10,598,430",
  "share 3 two shares in 790x450": "share|f:-|s:-|790x450|p0=618,53,162,108;p1=658,171,81,108;p2=658,289,81,108|s=122,11,373,209;t=122,230,373,209",
  "share 3 scrolled in 790x450": "share|f:-|s:-|790x450|p0=618,53,162,108;p1=658,171,81,108;p2=658,289,81,108|s=10,130,598,430",
  "speaker 6 in 790x450": "speaker|f:p2|s:-|790x600|p2=148,10,322,429;p0=618,10,162,108;p1=658,128,81,108;p3=618,246,162,108;p4=658,364,81,108;p5=658,482,81,108|",
  "speaker 6 unfeatured in 790x450": "speaker|f:p1|s:-|790x600|p1=188,11,241,428;p0=618,10,162,108;p2=658,128,81,108;p3=618,246,162,108;p4=658,364,81,108;p5=658,482,81,108|",
  "speaker 6 with a share in 790x450": "speaker|f:p1|s:-|790x718|p1=188,11,241,428;p2=658,10,81,108;p0=618,128,162,108;p3=618,246,162,108;p4=658,364,81,108;p5=658,482,81,108|s=618,600,162,108",
  "share 6 in 790x450": "share|f:-|s:-|790x718|p0=618,10,162,108;p1=658,128,81,108;p2=658,246,81,108;p3=618,364,162,108;p4=658,482,81,108;p5=658,600,81,108|s=10,10,598,430",
  "share 6 two shares in 790x450": "share|f:-|s:-|790x718|p4=658,10,81,108;p0=618,128,162,108;p1=658,246,81,108;p2=658,364,81,108;p3=618,482,162,108;p5=658,600,81,108|s=122,11,373,209;t=122,230,373,209",
  "share 6 scrolled in 790x450": "share|f:-|s:-|790x718|p0=618,10,162,108;p1=658,128,81,108;p2=658,246,81,108;p3=618,364,162,108;p4=658,482,81,108;p5=658,600,81,108|s=10,130,598,430",
  "speaker 9 in 790x450": "speaker|f:p2|s:-|790x954|p2=148,10,322,429;p0=618,10,162,108;p1=658,128,81,108;p3=618,246,162,108;p4=658,364,81,108;p5=658,482,81,108;p6=618,600,162,108;p7=658,718,81,108;p8=658,836,81,108|",
  "speaker 9 unfeatured in 790x450": "speaker|f:p1|s:-|790x954|p1=188,11,241,428;p0=618,10,162,108;p2=658,128,81,108;p3=618,246,162,108;p4=658,364,81,108;p5=658,482,81,108;p6=618,600,162,108;p7=658,718,81,108;p8=658,836,81,108|",
  "speaker 9 with a share in 790x450": "speaker|f:p1|s:-|790x1072|p1=188,11,241,428;p2=658,10,81,108;p0=618,128,162,108;p3=618,246,162,108;p4=658,364,81,108;p5=658,482,81,108;p6=618,600,162,108;p7=658,718,81,108;p8=658,836,81,108|s=618,954,162,108",
  "share 9 in 790x450": "share|f:-|s:-|790x1072|p0=618,10,162,108;p1=658,128,81,108;p2=658,246,81,108;p3=618,364,162,108;p4=658,482,81,108;p5=658,600,81,108;p6=618,718,162,108;p7=658,836,81,108;p8=658,954,81,108|s=10,10,598,430",
  "share 9 two shares in 790x450": "share|f:-|s:-|790x1072|p4=658,10,81,108;p0=618,128,162,108;p1=658,246,81,108;p2=658,364,81,108;p3=618,482,162,108;p5=658,600,81,108;p6=618,718,162,108;p7=658,836,81,108;p8=658,954,81,108|s=122,11,373,209;t=122,230,373,209",
  "share 9 scrolled in 790x450": "share|f:-|s:-|790x1072|p0=618,10,162,108;p1=658,128,81,108;p2=658,246,81,108;p3=618,364,162,108;p4=658,482,81,108;p5=658,600,81,108;p6=618,718,162,108;p7=658,836,81,108;p8=658,954,81,108|s=10,130,598,430",
  "solo top-left in 790x450": "solo|f:phone|s:me|790x450|phone=13,10,764,429;me=29,26,229,129|",
  "solo portrait both top-left in 790x450": "solo|f:phone|s:me|790x450|phone=400,11,240,428;me=150,11,240,428|",
  "solo top-right in 790x450": "solo|f:phone|s:me|790x450|phone=13,10,764,429;me=532,26,229,129|",
  "solo portrait both top-right in 790x450": "solo|f:phone|s:me|790x450|phone=150,11,240,428;me=400,11,240,428|",
  "solo bottom-left in 790x450": "solo|f:phone|s:me|790x450|phone=13,10,764,429;me=29,294,229,129|",
  "solo portrait both bottom-left in 790x450": "solo|f:phone|s:me|790x450|phone=400,11,240,428;me=150,11,240,428|",
  "solo bottom-right in 790x450": "solo|f:phone|s:me|790x450|phone=13,10,764,429;me=532,294,229,129|",
  "solo portrait both bottom-right in 790x450": "solo|f:phone|s:me|790x450|phone=150,11,240,428;me=400,11,240,428|",
  "solo portrait other in 790x450": "solo|f:phone|s:me|790x450|phone=89,11,241,428;me=340,220,360,203|",
  "solo narrow pane": "solo|f:you|s:me|430x720|you=10,10,410,700;me=214,587,190,107|",
  "solo tall pane": "solo|f:you|s:me|300x1400|you=10,451,280,497;me=84,825,190,107|",
  "speaker six wide": "speaker|f:p3|s:-|1400x910|p3=10,37,1114,626;p0=1134,10,256,170;p1=1134,190,256,170;p2=1134,370,256,170;p4=1134,550,256,170;p5=1134,730,256,170|",
  "speaker portrait featured": "speaker|f:phone|s:-|1000x700|phone=201,10,382,679;friend=784,208,206,137;me=784,355,206,137|",
  "share five wide": "share|f:-|s:-|1400x910|p0=1134,10,256,170;p1=1134,190,256,170;p2=1134,370,256,170;p3=1134,550,256,170;p4=1134,730,256,170|s=10,10,1114,680",
  "share eight in 790x450": "share|f:-|s:-|790x954|p0=618,10,162,108;p1=618,128,162,108;p2=618,246,162,108;p3=618,364,162,108;p4=618,482,162,108;p5=618,600,162,108;p6=618,718,162,108;p7=618,836,162,108|s=10,10,598,430",
  "share of two with a share": "share|f:-|s:-|1000x700|me=289,553,206,137;you=505,553,206,137|s=10,10,980,533"
}
