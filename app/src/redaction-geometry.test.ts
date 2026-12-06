import { describe, expect, it } from 'vitest'
import { FrameJump, HIDDEN_PLAN, HOLD_MS, JUMP_HOLD_MS, JUMP_SAMPLE, changedShare, PAD_DIP, RedactionTrail, coverCopy, cropPlan, crossesScales, effectiveSource, hull, planRedaction, refuseShare, type RedactionState } from './redaction-geometry.js'

const display = { id: '1', bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 }
const right = { id: '2', bounds: { x: 1440, y: 0, width: 1920, height: 1080 }, scaleFactor: 2 }
const box = (id: string, x: number, y: number, width: number, height: number, on = true) => ({ id, on, bounds: { x, y, width, height } })
const state = (over: Partial<RedactionState> = {}): RedactionState => ({ boxes: [], displays: [display, right], source: { kind: 'screen', displayId: '1' }, ...over })
const held = (s: RedactionState) => new RedactionTrail().next(s.boxes, 0)

describe('redaction geometry on a whole-screen share', () => {
  it('passes the picture untouched with no box on', () => {
    expect(planRedaction(state(), { width: 2880, height: 1800 }, [])).toEqual({ mode: 'pass' })
    const off = state({ boxes: [box('a', 100, 100, 200, 100, false)] })
    expect(planRedaction(off, { width: 2880, height: 1800 }, held(off))).toEqual({ mode: 'pass' })
  })

  it('maps a DIP box to frame pixels at the display scale, padded outwards', () => {
    const s = state({ boxes: [box('a', 100, 50, 200, 100)] })
    // A Retina frame: two pixels to every DIP.
    expect(planRedaction(s, { width: 2880, height: 1800 }, held(s))).toEqual({
      mode: 'boxes', rects: [{ x: (100 - PAD_DIP) * 2, y: (50 - PAD_DIP) * 2, width: (200 + 2 * PAD_DIP) * 2, height: (100 + 2 * PAD_DIP) * 2 }],
    })
    // A downscaled frame rounds outwards, never inwards.
    const plan = planRedaction(s, { width: 1000, height: 625 }, held(s))
    expect(plan.mode).toBe('boxes')
    const rect = plan.mode === 'boxes' ? plan.rects[0]! : undefined
    const k = 1000 / 1440
    expect(rect!.x).toBeLessThanOrEqual(100 * k)
    expect(rect!.x + rect!.width).toBeGreaterThanOrEqual(300 * k)
    expect(rect!.y + rect!.height).toBeGreaterThanOrEqual(150 * k)
  })

  it('clips a box hanging off the edge, and ignores one on another display', () => {
    const s = state({ boxes: [box('a', 1400, 850, 300, 300), box('b', 1600, 100, 200, 200)] })
    expect(planRedaction(s, { width: 1440, height: 900 }, held(s))).toEqual({ mode: 'boxes', rects: [{ x: 1397, y: 847, width: 43, height: 53 }] })
    const other = state({ boxes: [box('b', 1600, 100, 200, 200)] })
    expect(planRedaction(other, { width: 1440, height: 900 }, held(other))).toEqual({ mode: 'pass' })
  })

  it('maps onto a display with a non-zero origin', () => {
    const s = state({ boxes: [box('b', 1600, 100, 200, 200)], source: { kind: 'screen', displayId: '2' } })
    expect(planRedaction(s, { width: 1920, height: 1080 }, held(s))).toEqual({ mode: 'boxes', rects: [{ x: 157, y: 97, width: 206, height: 206 }] })
  })

  it('covers everything whenever it cannot be sure where a box falls', () => {
    const s = state({ boxes: [box('a', 100, 100, 200, 100)] })
    const frame = { width: 2880, height: 1800 }
    expect(planRedaction({ ...s, source: null }, frame, held(s))).toEqual({ mode: 'cover', reason: 'unknown' })
    expect(planRedaction({ ...s, source: { kind: 'window' } }, frame, held(s))).toEqual({ mode: 'cover', reason: 'window' })
    expect(planRedaction({ ...s, source: { kind: 'screen', displayId: '9' } }, frame, held(s))).toEqual({ mode: 'cover', reason: 'geometry' })
    // A picture whose shape is not the display's is not what we think it is.
    expect(planRedaction(s, { width: 1600, height: 1200 }, held(s))).toEqual({ mode: 'cover', reason: 'geometry' })
    expect(planRedaction(s, { width: 0, height: 0 }, held(s))).toEqual({ mode: 'cover', reason: 'geometry' })
    expect(planRedaction(s, frame, [{ x: NaN, y: 0, width: 10, height: 10 }])).toEqual({ mode: 'cover', reason: 'geometry' })
    // The track itself disagreeing with the main process is unknown too.
    expect(planRedaction(s, frame, held(s), 'window')).toEqual({ mode: 'cover', reason: 'unknown' })
  })

  it('believes a source only when the track agrees', () => {
    expect(effectiveSource({ kind: 'screen', displayId: '1' }, undefined)).toEqual({ kind: 'screen', displayId: '1' })
    expect(effectiveSource({ kind: 'screen', displayId: '1' }, 'monitor')).toEqual({ kind: 'screen', displayId: '1' })
    expect(effectiveSource({ kind: 'screen', displayId: '1' }, 'window')).toBeNull()
    expect(effectiveSource({ kind: 'window' }, 'monitor')).toBeNull()
    expect(effectiveSource({ kind: 'screen', displayId: '1' }, 'browser')).toBeNull()
    expect(effectiveSource(null, 'monitor')).toBeNull()
  })
})

describe('redaction while a box moves', () => {
  it('keeps the hull of the old and new places covered for a short time', () => {
    const trail = new RedactionTrail()
    expect(trail.next([box('a', 0, 0, 100, 100)], 0)).toEqual([{ x: 0, y: 0, width: 100, height: 100 }])
    const moved = trail.next([box('a', 50, 20, 100, 100)], 16)
    expect(moved).toContainEqual({ x: 50, y: 20, width: 100, height: 100 })
    expect(moved).toContainEqual(hull({ x: 0, y: 0, width: 100, height: 100 }, { x: 50, y: 20, width: 100, height: 100 }))
    expect(trail.next([box('a', 50, 20, 100, 100)], 16 + HOLD_MS + 1)).toEqual([{ x: 50, y: 20, width: 100, height: 100 }])
  })

  it('keeps a box turned off or closed covered for a short time', () => {
    const trail = new RedactionTrail()
    trail.next([box('a', 0, 0, 100, 100)], 0)
    expect(trail.next([box('a', 0, 0, 100, 100, false)], 10)).toEqual([{ x: 0, y: 0, width: 100, height: 100 }])
    expect(trail.next([], HOLD_MS + 20)).toEqual([])
    trail.next([box('b', 5, 5, 100, 100)], 1000)
    expect(trail.next([], 1010)).toEqual([{ x: 5, y: 5, width: 100, height: 100 }])
  })
})

describe('redaction inside an area share', () => {
  it('carries frame rectangles into the crop, rounded outwards and clipped', () => {
    const plan = { mode: 'boxes' as const, rects: [{ x: 300, y: 200, width: 100, height: 100 }, { x: 0, y: 0, width: 10, height: 10 }] }
    // A 400x300 crop at (200, 150), drawn at the same size.
    expect(cropPlan(plan, { x: 200, y: 150, width: 400, height: 300 }, { width: 400, height: 300 })).toEqual({ mode: 'boxes', rects: [{ x: 100, y: 50, width: 100, height: 100 }] })
    // Drawn at half size.
    expect(cropPlan(plan, { x: 200, y: 150, width: 400, height: 300 }, { width: 200, height: 150 })).toEqual({ mode: 'boxes', rects: [{ x: 50, y: 25, width: 50, height: 50 }] })
    // Wholly outside the crop.
    expect(cropPlan({ mode: 'boxes', rects: [{ x: 0, y: 0, width: 10, height: 10 }] }, { x: 200, y: 150, width: 400, height: 300 }, { width: 400, height: 300 })).toEqual({ mode: 'pass' })
    // A box straddling the crop edge is cut at the edge, not dropped.
    expect(cropPlan({ mode: 'boxes', rects: [{ x: 150, y: 100, width: 100, height: 100 }] }, { x: 200, y: 150, width: 400, height: 300 }, { width: 400, height: 300 })).toEqual({ mode: 'boxes', rects: [{ x: 0, y: 0, width: 50, height: 50 }] })
  })

  it('stays wholly covered on a plan that is, and on a nonsense crop', () => {
    expect(cropPlan({ mode: 'cover', reason: 'unknown' }, { x: 0, y: 0, width: 10, height: 10 }, { width: 10, height: 10 })).toEqual({ mode: 'cover', reason: 'unknown' })
    expect(cropPlan({ mode: 'boxes', rects: [{ x: 0, y: 0, width: 10, height: 10 }] }, { x: 0, y: 0, width: 0, height: 10 }, { width: 10, height: 10 })).toEqual({ mode: 'cover', reason: 'geometry' })
  })
})

describe('starting a share with boxes on', () => {
  it('refuses a single app while a box is on, and allows it with none on', () => {
    const on = state({ boxes: [box('a', 0, 0, 100, 100)], source: { kind: 'window' } })
    expect(refuseShare(on, undefined)).toMatch(/Share a window with redaction/)
    expect(refuseShare({ ...on, source: { kind: 'screen', displayId: '1' } }, 'window')).toMatch(/Share a window with redaction/)
    expect(refuseShare({ ...on, boxes: [box('a', 0, 0, 100, 100, false)] }, undefined)).toBeUndefined()
    expect(refuseShare({ ...on, source: { kind: 'screen', displayId: '1' } }, 'monitor')).toBeUndefined()
  })
})

describe('mixed-scale displays', () => {
  const hidpi = { ...display, scaleFactor: 2 }
  const plain = { ...right, scaleFactor: 1 }
  const frame = { width: 2880, height: 1800 }

  it('covers everything while an active box straddles displays at different scales', () => {
    const s = state({ displays: [hidpi, plain], boxes: [box('a', 1400, 100, 200, 100)] })
    expect(crossesScales(s.boxes[0]!.bounds, s.displays)).toBe(true)
    expect(planRedaction(s, frame, held(s))).toEqual({ mode: 'cover', reason: 'crossing' })
    // An unreported scale counts as different.
    const unknown = state({ displays: [hidpi, { ...plain, scaleFactor: undefined }], boxes: s.boxes })
    expect(planRedaction(unknown, frame, held(unknown))).toEqual({ mode: 'cover', reason: 'crossing' })
  })

  it('maps as usual when the box sits on one display, or straddles two at the same scale', () => {
    const one = state({ displays: [hidpi, plain], boxes: [box('a', 100, 100, 200, 100)] })
    expect(planRedaction(one, frame, held(one)).mode).toBe('boxes')
    const same = state({ displays: [hidpi, { ...plain, scaleFactor: 2 }], boxes: [box('a', 1400, 100, 200, 100)] })
    expect(planRedaction(same, frame, held(same)).mode).toBe('boxes')
    // Touching an edge is not crossing.
    expect(crossesScales({ x: 1240, y: 0, width: 200, height: 100 }, [hidpi, plain])).toBe(false)
  })

  it('covers everything while the hull of a move between them is still held', () => {
    const trail = new RedactionTrail()
    const displays = [hidpi, plain]
    trail.next([box('a', 1000, 100, 200, 100)], 0)
    const moved = trail.next([box('a', 1600, 100, 200, 100)], 16)
    expect(planRedaction(state({ displays }), frame, moved)).toEqual({ mode: 'cover', reason: 'crossing' })
  })
})

describe('after a display change', () => {
  it('covers everything until the settle deadline passes, then maps again', () => {
    const s = state({ boxes: [box('a', 100, 100, 200, 100)], settleUntil: 5000 })
    const frame = { width: 2880, height: 1800 }
    expect(planRedaction(s, frame, held(s), undefined, 4999)).toEqual({ mode: 'cover', reason: 'settling' })
    expect(planRedaction(s, frame, held(s), undefined, 5000).mode).toBe('boxes')
    // With no box on there is nothing to hide, settling or not.
    expect(planRedaction({ ...s, boxes: [] }, frame, [], undefined, 4000)).toEqual({ mode: 'pass' })
  })
})

describe('a share hidden on purpose', () => {
  it('is wholly covered, and stays so through a crop', () => {
    expect(HIDDEN_PLAN).toEqual({ mode: 'cover', reason: 'hidden' })
    expect(cropPlan(HIDDEN_PLAN, { x: 10, y: 10, width: 100, height: 100 }, { width: 50, height: 50 })).toEqual(HIDDEN_PLAN)
  })

  it('says so in words of its own, apart from every reason the page was unsure', () => {
    const words = (['hidden', 'settling', 'crossing', 'window', 'unknown', 'geometry'] as const).map(coverCopy)
    expect(new Set(words).size).toBe(words.length)
    expect(words[0]).toMatch(/^Your share is hidden\./)
    for (const word of words) expect(word).not.toMatch(/black/i)
  })
})

describe('a picture that jumps', () => {
  const cells = JUMP_SAMPLE.width * JUMP_SAMPLE.height
  const flat = (value: number) => new Uint8Array(cells).fill(value)
  // A desktop sliding in: every column moves along by a few cells.
  const stripes = (offset: number) => Uint8Array.from({ length: cells }, (_, i) => ((i % JUMP_SAMPLE.width) + offset) % 8 < 4 ? 30 : 220)

  it('a still picture, or one changing in a corner, is not a jump', () => {
    const jump = new FrameJump()
    expect(jump.next(flat(100), 0)).toBe(false)
    expect(jump.next(flat(100), 33)).toBe(false)
    const typing = flat(100); typing.fill(200, 0, Math.floor(cells * 0.1))
    expect(jump.next(typing, 66)).toBe(false)
  })

  it('a desktop sliding in covers the share from its first moved frame', () => {
    const jump = new FrameJump()
    jump.next(stripes(0), 0)
    expect(jump.next(stripes(2), 33)).toBe(true)
    expect(jump.next(stripes(4), 66)).toBe(true)
  })

  it('stays covered until the picture has been still for the hold', () => {
    const jump = new FrameJump()
    jump.next(stripes(0), 0)
    jump.next(stripes(2), 100)
    expect(jump.next(stripes(2), 100 + JUMP_HOLD_MS - 1)).toBe(true)
    expect(jump.next(stripes(2), 100 + JUMP_HOLD_MS)).toBe(false)
  })

  it('a first frame, or one after a reset, has nothing to jump from', () => {
    const jump = new FrameJump()
    expect(jump.next(stripes(0), 0)).toBe(false)
    jump.reset()
    expect(jump.next(stripes(3), 33)).toBe(false)
  })

  it('a sample of another size counts as wholly changed', () => {
    expect(changedShare(flat(1), new Uint8Array(4))).toBe(1)
  })

  it('has its own words for the cover', () => {
    expect(coverCopy('moving')).toMatch(/switching desktops/)
  })
})

