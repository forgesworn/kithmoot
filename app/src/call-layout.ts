// Where every picture in a call goes, as arithmetic.
//
// The owner's word for the old call stage was "disconcerting": a camera was
// a 4:3 box sized by a CSS grid, a shared screen was whatever shape its
// picture happened to be, a camera that was off was a pill, and a share
// that decoded a moment late moved everything around it. This module is the
// replacement's rule, with no document in sight: given the space and who is
// in it, one answer for where each tile goes. `call-stage.ts` measures the
// room, asks, and writes the answer onto the page.
//
// Three promises it keeps, and the tests hold it to:
//
//  - Gallery tiles share row centres. The cards fit the visible pictures
//    while page capacity follows the overall camera mix. A small gallery
//    with upright cameras uses the camera shapes to pick the rows as well.
//    The grid waits for the new mix to hold or for a reflow already due.
//  - In Speaker and Share, the strip uses a common thumbnail height and
//    narrower cards for upright cameras. A camera turning inside the strip
//    can change its card without resizing the stage.
//  - The screen share, when there is one, gets the stage. A single upright
//    share can put the thumbnails beside it to use more of the stage.

/** Reference aspect for a presentation or a featured landscape camera. */
export const TILE_ASPECT = 16 / 9
/** Landscape gallery cards give faces and labels a little more height. */
export const GALLERY_TILE_ASPECT = 3 / 2
/** The narrowest the other person's picture is drawn in a call of two: the
 *  shape a phone held upright sends. In a narrow, tall call pane - the
 *  installed window with the conversation open beside it - a picture held
 *  to 4:3 was a box across the middle with the rest of the pane empty, so
 *  it takes the pane's own shape down to this and is cropped to fill it
 *  (`object-fit: cover`), the way a call on a phone fills the screen. */
export const SOLO_MIN_ASPECT = 9 / 16
/** Between tiles, and around the edge of the room, in CSS pixels. Leaves
 *  room for the speaking ring, which is drawn outside the tile. */
export const TILE_GAP = 10
/** Below this a face stops being readable, so the gallery scrolls rather
 *  than shrinking further. */
export const MIN_TILE_WIDTH = 176
/** Small calls can keep everyone visible on a narrow stage at this width. */
const SMALL_CALL_TILE_WIDTH = 120
/** Natural camera cards are fitted only when the entire gallery fits on one page. */
const MAX_FITTED_GALLERY_CARDS = 9
/** Let an upright row use spare height while keeping its size close to its neighbours. */
const MAX_GALLERY_ROW_SCALE = 1.6
/** The upright gallery shape shows at least three quarters of a phone's
 *  portrait picture, while giving the name room across the bottom. */
export const UPRIGHT_TILE_ASPECT = 3 / 4
/** The smallest upright card in a full gallery page. */
export const MIN_UPRIGHT_TILE_WIDTH = 108
/** The most of one axis a picture gives up to fill its slot by default. */
export const MAX_PICTURE_CROP = 0.4
/** Keep enough of an upright picture for it to read as portrait beside wide cameras. */
export const MAX_PORTRAIT_GALLERY_CROP = 0.25
/** Below this aspect the standard upright card would lose too much of the feed. */
const TALL_CAMERA_ASPECT = UPRIGHT_TILE_ASPECT * (1 - MAX_PORTRAIT_GALLERY_CROP)
/** How long a new camera mix must last before every tile moves. */
export const SHAPE_HOLD_MS = 8000
/** After the first camera of a call decodes, and after anyone joins, the
 *  grid is moving anyway: changes of shape take effect at once for this long. */
export const SHAPE_SETTLE_MS = 3000
/** The default minimum width of a strip tile beside a stage. */
export const STRIP_MIN_WIDTH = 160
export const STRIP_MAX_WIDTH = 256
/** Leave more height for faces than the 16:9 presentation needs. */
const STRIP_ASPECT = 3 / 2
/** The Pin control's touch target can be wider than a very narrow picture. */
const MIN_PORTRAIT_STRIP_WIDTH = 44
/** The smallest a horizontal thumbnail can be when the full row fits. */
const MIN_FITTED_STRIP_WIDTH = 112
/** Keep three cameras together through the narrow desktop stage breakpoints. */
const MIN_SMALL_STRIP_WIDTH = 88
/** A strip is at most this share of the stage's long side: the share or
 *  the speaker is what the room is looking at, and the faces are context. */
export const STRIP_FRACTION = 0.21
/** How long the big picture in Speaker view holds before it follows a new
 *  voice. Short enough to feel like it follows the conversation, long
 *  enough that a cough across the room does not swap the whole screen. */
export const SPEAKER_HOLD_MS = 1500

type CameraOrientation = 'wide' | 'upright'
export type SlotShape = CameraOrientation | 'square'
export type CallView = 'gallery' | 'speaker' | 'share'
export type Corner = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'
export const CORNERS: readonly Corner[] = ['top-left', 'top-right', 'bottom-right', 'bottom-left']

export interface Rect { x: number; y: number; width: number; height: number }

export interface Grid {
  columns: number
  rows: number
  tileWidth: number
  tileHeight: number
}

interface GridOptions {
  aspect?: number
  gap?: number
  minWidth?: number
  capacity?: number
  cardWidth?: (tile: Rect, index: number) => number
}

/**
 * The column count that makes `count` equal tiles of one aspect as big as
 * they can be in `width` by `height`, and the one tile size that goes with
 * it. Whole pixels, so every tile is exactly the same box.
 *
 * Past the point where the best answer is narrower than `minWidth`, the
 * tiles stay at the floor and the rows run past the bottom: the room
 * scrolls rather than turning people into thumbnails.
 */
export function bestGrid(width: number, height: number, count: number, options: GridOptions = {}): Grid {
  const aspect = options.aspect ?? TILE_ASPECT
  const gap = options.gap ?? TILE_GAP
  const minWidth = options.minWidth ?? 0
  const n = Math.max(1, Math.floor(count))
  const w = Math.max(0, width)
  const h = Math.max(0, height)

  let best: Grid = { columns: 1, rows: n, tileWidth: 0, tileHeight: 0 }
  for (let columns = 1; columns <= n; columns++) {
    const rows = Math.ceil(n / columns)
    const byWidth = (w - (columns - 1) * gap) / columns
    const byHeight = ((h - (rows - 1) * gap) / rows) * aspect
    const tileWidth = Math.floor(Math.max(0, Math.min(byWidth, byHeight)))
    // Strictly larger only: on a tie the fewer columns win, which keeps two
    // people side by side rather than stacked in a square room.
    if (tileWidth > best.tileWidth) best = { columns, rows, tileWidth, tileHeight: Math.floor(tileWidth / aspect) }
  }
  if (best.tileWidth >= minWidth || minWidth <= 0) return best

  const columns = Math.max(1, Math.min(n, Math.floor((w + gap) / (minWidth + gap))))
  const tileWidth = Math.max(Math.min(minWidth, Math.floor(w)), Math.floor((w - (columns - 1) * gap) / columns))
  return { columns, rows: Math.ceil(n / columns), tileWidth, tileHeight: Math.floor(tileWidth / aspect) }
}

/**
 * `count` tiles in `area`, with each row centred using its visible widths.
 * Narrower cards share the same row height and keep their position in the page.
 */
export function gridRects(area: Rect, count: number, options: GridOptions = {}): Rect[] {
  if (count <= 0) return []
  const gap = options.gap ?? TILE_GAP
  const grid = bestGrid(area.width, area.height, options.capacity ?? count, options)
  const rows = Math.ceil(count / grid.columns)
  const blockHeight = rows * grid.tileHeight + (rows - 1) * gap
  const top = area.y + Math.max(0, Math.floor((area.height - blockHeight) / 2))
  const rects: Rect[] = []
  const tile = { x: 0, y: 0, width: grid.tileWidth, height: grid.tileHeight }
  for (let row = 0; row < rows; row++) {
    const first = row * grid.columns
    const inRow = Math.min(grid.columns, count - first)
    const widths = Array.from({ length: inRow }, (_, i) => options.cardWidth?.(tile, first + i) ?? tile.width)
    const rowWidth = widths.reduce((sum, width) => sum + width, (inRow - 1) * gap)
    let x = area.x + Math.max(0, Math.floor((area.width - rowWidth) / 2))
    const y = top + row * (grid.tileHeight + gap)
    for (const width of widths) {
      rects.push({ x, y, width, height: tile.height })
      x += width + gap
    }
  }
  return rects
}

/** The biggest box of an aspect inside `area`, centred in it. */
export function fitRect(area: Rect, aspect: number): Rect {
  const width = Math.floor(Math.min(area.width, area.height * aspect))
  const height = Math.floor(width / aspect)
  return {
    x: area.x + Math.floor((area.width - width) / 2),
    y: area.y + Math.floor((area.height - height) / 2),
    width,
    height,
  }
}

/** One screen being shared. `aspect` helps place the strip for a single
 *  upright share and size the grid when there are several shares. */
export interface ShareInput { id: string; aspect?: number }

export interface LayoutInput {
  width: number
  height: number
  view: CallView
  /** Everybody to draw a tile for, in the room's order. */
  people: readonly string[]
  /** Decoded camera aspect for people with one camera. */
  cameraAspects?: ReadonlyMap<string, number>
  /** People whose camera is off, so their geometry need not wait for a frame. */
  cameraOff?: ReadonlySet<string>
  /** Decoded camera aspects for people whose entire camera group is ready. */
  cameraGroups?: ReadonlyMap<string, readonly number[]>
  /** This device's own person, when they are among `people`. */
  self?: string
  shares: readonly ShareInput[]
  /** A manual gallery page. Full membership still determines the mode;
   *  two tiles on a page of a larger call are not a one-to-one call. */
  gallery?: { people: readonly string[]; shares: readonly string[]; capacity?: number }
  /** The shape of every gallery tile, chosen by `GalleryShape`. Wide when
   *  absent. Only the gallery reads it. */
  galleryShape?: SlotShape
  /** A compact persistent gallery retains its page while fitting smaller tiles. */
  compact?: boolean
  /** Who the big picture is in Speaker view: a pin, else the voice. */
  featured?: string
  /** Where your own picture floats in a call of two. */
  selfCorner?: Corner
  /** Who goes first in a strip, in order: the pinned and the talking. */
  stripFirst?: readonly string[]
  /** How far the room is scrolled. A strip longer than the room scrolls;
   *  the stage is moved with the scroll so it stays in view. */
  scroll?: { x: number; y: number }
}

export type LayoutMode = 'gallery' | 'speaker' | 'share' | 'solo'

export interface LayoutResult {
  mode: LayoutMode
  /** Every person's tile, by id. */
  people: Map<string, Rect>
  /** Every share's place, by id. The picture sits inside it with
   *  `object-fit: contain`. */
  shares: Map<string, Rect>
  /** The person whose tile floats over the others: yourself, in a call of two. */
  floating?: string
  /** The featured person in Speaker view, or the other person in a call of two. */
  featured?: string
  /** How tall the content is, which can be taller than the room when a
   *  gallery has more people than fit at the minimum size. */
  contentHeight: number
  /** How wide the content is: wider than the room when a strip under the
   *  stage has more faces than fit across it. */
  contentWidth: number
}

/** The aspect of a gallery tile in each shape. */
export function slotAspect(shape: SlotShape): number {
  if (shape === 'upright') return UPRIGHT_TILE_ASPECT
  return shape === 'square' ? 1 : GALLERY_TILE_ASPECT
}

/** The narrowest a gallery tile gets in each shape before the room scrolls. */
export function slotFloor(shape: SlotShape, count = Infinity): number {
  if (shape === 'upright') return count <= 4 ? 88 : MIN_UPRIGHT_TILE_WIDTH
  if (shape === 'square') return count <= 4 ? 100 : 132
  return count <= 4 ? SMALL_CALL_TILE_WIDTH : MIN_TILE_WIDTH
}

/** Fit the cameras' own shapes, camera-off cards and the presentation in order.
 *  Start with the tallest common height across up to three rows. Give rows
 *  with upright cameras more room when a wider row leaves spare height. */
function fittedGalleryRows(area: Rect, aspects: readonly (number | null | undefined)[], shape: SlotShape, hasPresentation: boolean): Rect[] | undefined {
  if (aspects.some(aspect => aspect !== null && (aspect === undefined || !Number.isFinite(aspect) || aspect <= 0))) return undefined
  const cameras = aspects.filter(aspect => typeof aspect === 'number')
  if (cameras.length < 2 || !cameras.some(aspect => aspect < 1)) return undefined
  // Standard portrait cards and landscape cameras can share the regular
  // upright grid. Fit the rows when a phone sends a taller picture.
  if (!hasPresentation && shape === 'upright' && !cameras.some(aspect => aspect < TALL_CAMERA_ASPECT)) return undefined
  const ratios = aspects.map(aspect => aspect ?? slotAspect(shape))
  // The template for a presentation stays wide before and after its first
  // frame. The share renderer fits the source inside it, including tall shares.
  if (hasPresentation) ratios.push(TILE_ASPECT)
  const rowHeight = (row: readonly number[]) =>
    (area.width - (row.length - 1) * TILE_GAP) / row.reduce((sum, aspect) => sum + aspect, 0)

  let bestHeight = 0
  let bestShortestRowWidth = 0
  let bestRows: (readonly number[])[] = []
  const consider = (rows: (readonly number[])[]) => {
    const availableHeight = (area.height - (rows.length - 1) * TILE_GAP) / rows.length
    const height = Math.floor(Math.min(availableHeight, ...rows.map(rowHeight)))
    if (height < bestHeight || ratios.some(aspect => Math.floor(height * aspect) < slotFloor(aspect < 1 ? 'upright' : 'square', 4))) return
    const shortestRowWidth = Math.min(...rows.map(row =>
      row.reduce((sum, aspect) => sum + Math.floor(height * aspect), (row.length - 1) * TILE_GAP)))
    if (height === bestHeight && shortestRowWidth <= bestShortestRowWidth) return
    bestRows = rows
    bestHeight = height
    bestShortestRowWidth = shortestRowWidth
  }
  consider([ratios])
  for (let split = ratios.length - 1; split > 0; split--) {
    const first = ratios.slice(0, split)
    consider([first, ratios.slice(split)])
    if (ratios.length <= 4) continue
    for (let next = ratios.length - 1; next > split; next--) {
      consider([first, ratios.slice(split, next), ratios.slice(next)])
    }
  }
  if (!bestHeight) return undefined

  const gaps = (bestRows.length - 1) * TILE_GAP
  let first = 0
  const growth = bestRows.map(row => {
    const hasPortrait = aspects.slice(first, first + row.length).some(aspect => typeof aspect === 'number' && aspect < 1)
    first += row.length
    return !hasPresentation && hasPortrait ? Math.floor(Math.min(rowHeight(row), bestHeight * MAX_GALLERY_ROW_SCALE)) - bestHeight : 0
  })
  let remainingGrowth = growth.reduce((total, extra) => total + extra, 0)
  let spareHeight = Math.min(remainingGrowth, area.height - gaps - bestRows.length * bestHeight)
  const heights = growth.map(extra => {
    const added = remainingGrowth > 0 ? Math.floor(spareHeight * extra / remainingGrowth) : 0
    remainingGrowth -= extra
    spareHeight -= added
    return bestHeight + added
  })
  const blockHeight = heights.reduce((total, height) => total + height, gaps)
  let y = area.y + Math.floor((area.height - blockHeight) / 2)
  const rects: Rect[] = []
  for (const [index, row] of bestRows.entries()) {
    const height = heights[index]!
    const widths = row.map(aspect => Math.floor(height * aspect))
    const rowWidth = widths.reduce((sum, width) => sum + width, (row.length - 1) * TILE_GAP)
    let x = area.x + Math.floor((area.width - rowWidth) / 2)
    for (const width of widths) {
      rects.push({ x, y, width, height })
      x += width + TILE_GAP
    }
    y += height + TILE_GAP
  }
  return rects
}

/**
 * One person's vote on the gallery's shape, from the decoded shape of their
 * cameras. Somebody with no decoded camera, or with two or more cameras,
 * abstains: their tile is split between cameras of mixed shapes.
 */
export function cameraVote(aspects: readonly number[]): CameraOrientation | undefined {
  if (aspects.length !== 1) return undefined
  const [aspect] = aspects
  if (!Number.isFinite(aspect) || aspect <= 0) return undefined
  return aspect < 1 ? 'upright' : 'wide'
}

/**
 * Where a camera's picture sits inside its tile. It fills the tile when the
 * crop limit allows it. Otherwise it fills one axis and the picture is
 * centred within the slot. An unknown aspect fills the tile.
 */
export function pictureRect(cell: Rect, cameraAspect?: number, maxCrop = MAX_PICTURE_CROP): Rect {
  if (cameraAspect === undefined || !Number.isFinite(cameraAspect) || cameraAspect <= 0 || cell.width <= 0 || cell.height <= 0) return cell
  const slot = cell.width / cell.height
  const keep = 1 - maxCrop
  const aspect = cameraAspect < slot ? Math.min(slot, cameraAspect / keep) : Math.max(slot, cameraAspect * keep)
  // Within a pixel or so of the tile's own shape is the tile: a whole-pixel
  // tile is never exactly 16:9 or 3:4, and a sliver of mat would say otherwise.
  if (Math.abs(Math.log(aspect / slot)) < 0.015) return cell
  const fullHeight = aspect < slot
  const width = fullHeight ? Math.min(cell.width, Math.round(cell.height * aspect)) : cell.width
  const height = fullHeight ? cell.height : Math.min(cell.height, Math.round(cell.width / aspect))
  return {
    x: cell.x + Math.floor((cell.width - width) / 2),
    y: cell.y + Math.floor((cell.height - height) / 2),
    width,
    height,
  }
}

/**
 * Which way one person's cameras divide their tile: whichever gives equal
 * cells whose shape is closer, by ratio, to the shape of the pictures. With
 * nothing decoded to go on, a tall tile stacks and a wide one lines up.
 */
export function splitAxis(tile: Rect, cameraAspects: readonly number[]): 'columns' | 'rows' {
  const fallback = tile.height > tile.width ? 'rows' : 'columns'
  const known = cameraAspects.filter(aspect => Number.isFinite(aspect) && aspect > 0)
  if (known.length === 0 || tile.width <= 0 || tile.height <= 0) return fallback
  const mean = known.reduce((sum, aspect) => sum + Math.log(aspect), 0) / known.length
  const shape = tile.width / tile.height
  const columns = Math.abs(Math.log(shape / cameraAspects.length) - mean)
  const rows = Math.abs(Math.log(shape * cameraAspects.length) - mean)
  if (Math.abs(columns - rows) < 1e-9) return fallback
  return columns < rows ? 'columns' : 'rows'
}

/** Give each camera its own aspect whenever this person has an upright
 *  feed. Columns share a height and rows share a width. */
export function frameCameraGroup(tile: Rect, aspects: readonly number[]): {
  rect: Rect; axis: 'columns' | 'rows'; spans: number[]
} | undefined {
  if (aspects.length < 2 || !aspects.some(aspect => aspect < 1)
    || aspects.some(aspect => !Number.isFinite(aspect) || aspect <= 0)) return undefined
  const combinedWidth = aspects.reduce((sum, aspect) => sum + aspect, 0)
  const combinedHeight = aspects.reduce((sum, aspect) => sum + 1 / aspect, 0)
  const columns = fitRect(tile, combinedWidth)
  const rows = fitRect(tile, 1 / combinedHeight)
  if (rows.width * rows.height > columns.width * columns.height) {
    return { rect: rows, axis: 'rows', spans: aspects.map(aspect => 1 / (aspect * combinedHeight)) }
  }
  if (columns.width > 0 && columns.height > 0) {
    return { rect: columns, axis: 'columns', spans: aspects.map(aspect => aspect / combinedWidth) }
  }
}

/** Keep the self-view at its chosen size. Use the spare space above or
 *  beside it when the other person's cameras can still stay large. */
export function fitGroupClearOfPreview(group: Rect, preview: Rect, width: number, height: number, corner: Corner): Rect {
  if (group.x + group.width <= preview.x || preview.x + preview.width <= group.x
    || group.y + group.height <= preview.y || preview.y + preview.height <= group.y) return group
  const gap = TILE_GAP
  const previewAtTop = corner.startsWith('top')
  const previewOnLeft = corner.endsWith('left')
  const top = previewAtTop ? preview.y + preview.height + gap : gap
  const bottom = previewAtTop ? height - gap : preview.y - gap
  const left = previewOnLeft ? preview.x + preview.width + gap : gap
  const right = previewOnLeft ? width - gap : preview.x - gap
  const aspect = group.width / group.height
  const vertical = fitRect({ x: 0, y: top, width: group.width, height: Math.max(0, bottom - top) }, aspect)
  const horizontal = fitRect({ x: left, y: 0, width: Math.max(0, right - left), height: group.height }, aspect)
  const fitted = vertical.width >= horizontal.width ? vertical : horizontal
  if (fitted.width < group.width * .85) return group
  // Centre the fitted group on the axis it can share with the preview.
  if (fitted === vertical) return { ...fitted, x: Math.floor((width - fitted.width) / 2) }
  return { ...fitted, y: Math.floor((height - fitted.height) / 2) }
}

/** The effective view: Share needs a share, and a call of two is a
 *  FaceTime-style call whatever was picked, unless a share is on the stage. */
export function effectiveMode(input: Pick<LayoutInput, 'view' | 'people' | 'self' | 'shares' | 'compact'>): LayoutMode {
  const view = input.view === 'share' && input.shares.length === 0 ? 'gallery' : input.view
  if (view === 'share') return 'share'
  if (!input.compact && input.shares.length === 0 && input.people.length === 2 && input.self !== undefined && input.people.includes(input.self)) return 'solo'
  return view
}

/**
 * Where everything goes.
 *
 * Ids are opaque: people and shares share nothing but the room.
 */
export function layoutCall(input: LayoutInput): LayoutResult {
  const gap = TILE_GAP
  const area: Rect = { x: gap, y: gap, width: Math.max(0, input.width - 2 * gap), height: Math.max(0, input.height - 2 * gap) }
  const mode = effectiveMode(input)
  const people = new Map<string, Rect>()
  const shares = new Map<string, Rect>()
  const result: LayoutResult = { mode, people, shares, contentHeight: input.height, contentWidth: input.width }
  const cameraRect = (id: string, slot: Rect, fallbackAspect?: number): Rect => {
    const aspect = input.cameraAspects?.get(id)
    if (aspect !== undefined && Number.isFinite(aspect) && aspect > 0 && aspect < 1) return fitRect(slot, aspect)
    return fallbackAspect ? fitRect(slot, fallbackAspect) : slot
  }

  if (mode === 'solo') {
    const other = input.people.find(id => id !== input.self)!
    // The other person is the call. Wider than 16:9 is cropped less than
    // a letterbox would waste, so the stage takes the room's own shape up
    // to that, and down to an upright phone's - see `SOLO_MIN_ASPECT`.
    const roomAspect = area.height > 0 ? area.width / area.height : TILE_ASPECT
    let main = cameraRect(other, area, Math.min(TILE_ASPECT, Math.max(SOLO_MIN_ASPECT, roomAspect)))
    const selfAspect = input.cameraAspects?.get(input.self!)
    const aspect = selfAspect !== undefined && Number.isFinite(selfAspect) && selfAspect > 0 ? selfAspect : TILE_ASPECT
    // Keep the self-view readable when it fits. Above the width floor it
    // uses at most half the stage height.
    const margin = 16
    const preferredWidth = Math.max(190, Math.min(360, Math.round(main.width * 0.30)))
    const maxHeight = Math.min(Math.max(main.height / 2, MIN_TILE_WIDTH / aspect), main.height - margin * 2)
    const heightLimit = Math.max(0, maxHeight * aspect)
    const targetWidth = Math.min(preferredWidth, heightLimit)
    const insideWidth = main.width - margin * 2
    const outsideWidth = Math.min(main.x - area.x, area.x + area.width - main.x - main.width) - margin
    const corner = input.selfCorner ?? 'bottom-right'
    // A preview beside the caller can use up to two thirds of the stage height.
    const pairedHeight = Math.min(main.height - margin * 2, Math.max(maxHeight, main.height * 2 / 3))
    const pairedWidth = Math.floor(Math.min(360, pairedHeight * aspect, area.width - main.width - gap))
    const minPairedWidth = Math.min(MIN_UPRIGHT_TILE_WIDTH, Math.floor(targetWidth))
    const otherAspect = input.cameraAspects?.get(other)
    let preview: Rect
    if (otherAspect !== undefined && otherAspect > 0 && otherAspect < 1 && pairedWidth > 0 && pairedWidth >= minPairedWidth) {
      // Give the self-view more room when the caller can keep at least 85%
      // of its height. Both feeds keep their shape and sit side by side.
      const sameHeight = Math.floor(Math.min(main.height, (area.width - gap) / (otherAspect + aspect)))
      const equalHeight = aspect < 1 && sameHeight >= main.height * .85
      const widePreview = selfAspect === aspect && aspect >= 1
      // Give a live landscape preview the spare width beside an upright
      // caller. With both sidebars open, use up to 320px if the caller can
      // still keep 85% of its height.
      const preferredPairWidth = widePreview
        ? Math.min(Math.max(320, area.width - main.width - gap),
          Math.sqrt(main.width * main.height * aspect * .8),
          area.width - gap - Math.ceil(main.width * .86))
        : Math.min(224, area.width * .42)
      const readableWidth = Math.floor(Math.min(preferredPairWidth, pairedHeight * aspect))
      let width = pairedWidth
      if (equalHeight) {
        main = { ...main, y: area.y + Math.floor((area.height - sameHeight) / 2), width: Math.floor(sameHeight * otherAspect), height: sameHeight }
        width = Math.floor(sameHeight * aspect)
      } else if (readableWidth > width) {
        const fitted = fitRect({ ...area, width: area.width - gap - readableWidth }, otherAspect)
        const previewHeight = Math.round(readableWidth / aspect)
        if (fitted.height >= main.height * 0.85 && previewHeight <= fitted.height - margin * 2) {
          main = fitted
          width = readableWidth
        }
      }
      const pairWidth = main.width + gap + width
      const pairX = area.x + Math.floor((area.width - pairWidth) / 2)
      const onLeft = corner.endsWith('left')
      const x = onLeft ? pairX : pairX + main.width + gap
      const height = Math.round(width / aspect)
      preview = equalHeight ? { x, y: main.y, width, height: sameHeight }
        : widePreview ? { x, y: main.y + Math.round((main.height - height) * (corner.startsWith('top') ? 1 / 3 : 2 / 3)), width, height }
          : { ...cornerRect(main, corner, width, height, margin), x }
      main.x = onLeft ? pairX + width + gap : pairX
    } else {
      const beside = outsideWidth >= targetWidth
      // If only half of a readable inset fits beside a narrow feed, prefer the stage edge.
      const atEdge = insideWidth < Math.min(MIN_TILE_WIDTH, targetWidth) && outsideWidth >= targetWidth / 2
      const previewArea = beside || atEdge ? { ...main, x: area.x, width: area.width } : main
      // An inset keeps at least two thirds of the other camera visible.
      const overlayWidth = Math.sqrt(main.width * main.height * aspect / 3)
      let width = Math.min(targetWidth, overlayWidth, atEdge ? area.width : insideWidth)
      if (beside) width = Math.min(360, Math.max(targetWidth, Math.round(area.width * 0.30)), outsideWidth, heightLimit)
      width = Math.max(0, Math.floor(width))
      preview = cornerRect(previewArea, corner, width, Math.round(width / aspect), margin)
    }
    people.set(other, main)
    people.set(input.self!, preview)
    result.floating = input.self
    result.featured = other
    return result
  }

  if (mode === 'gallery') {
    const peopleOnPage = input.gallery?.people ?? input.people
    const sharesOnPage = input.gallery?.shares ?? input.shares.map(share => share.id)
    const shape = input.galleryShape ?? 'wide'
    const hasPresentation = input.shares.length === 1 && sharesOnPage.length === 1
    const tileCount = peopleOnPage.length + sharesOnPage.length
    const items = [...peopleOnPage.map(id => ({ id, share: false })), ...sharesOnPage.map(id => ({ id, share: true }))]
    const aspect = slotAspect(shape)
    const floor = slotFloor(shape, input.people.length + input.shares.length)
    const minWidth = input.compact ? 0 : input.gallery ? Math.min(floor, Math.floor(area.height * aspect)) : floor
    const rects = gridRects(area, items.length, {
      aspect, minWidth, capacity: input.gallery?.capacity,
      cardWidth: (tile, index) => {
        const item = items[index]
        if (item.share) return tile.width
        const group = input.cameraGroups?.get(item.id)
        if (group) return frameCameraGroup(tile, group)?.rect.width ?? tile.width
        const camera = input.cameraAspects?.get(item.id)
        if (camera === undefined || camera >= 1) return tile.width
        const useFullPicture = camera < TALL_CAMERA_ASPECT && Math.floor(tile.height * camera) >= slotFloor('upright', 4)
        return pictureRect(tile, camera, useFullPicture ? 0 : MAX_PORTRAIT_GALLERY_CROP).width
      },
    })
    if (!input.compact && (hasPresentation || input.shares.length === 0) && peopleOnPage.length === input.people.length
      && tileCount >= 3 && tileCount <= MAX_FITTED_GALLERY_CARDS) {
      const aspects = peopleOnPage.map(id => input.cameraOff?.has(id) ? null : input.cameraAspects?.get(id))
      const fitted = fittedGalleryRows(area, aspects, shape, hasPresentation)
      // In a mostly wide gallery, reflow only when a portrait gets taller
      // and every other tile can keep at least its current height.
      if (fitted && (shape !== 'wide' || hasPresentation || (
        fitted.every((card, index) => card.height >= rects[index]!.height)
        && fitted.some((card, index) => (aspects[index] ?? 1) < 1 && card.height > rects[index]!.height)
      ))) {
        for (const [index, id] of peopleOnPage.entries()) people.set(id, fitted[index]!)
        if (hasPresentation) shares.set(sharesOnPage[0]!, fitted[peopleOnPage.length]!)
        return result
      }
    }
    for (const [i, item] of items.entries()) {
      const slot = rects[i]
      if (item.share) shares.set(item.id, slot)
      else {
        const camera = input.cameraAspects?.get(item.id)
        // Wide cameras in upright rows can leave bands above and below the
        // feed. Frame the card around the picture without moving the row.
        people.set(item.id, camera !== undefined && camera >= 1 ? pictureRect(slot, camera) : slot)
      }
    }
    result.contentHeight = Math.max(input.height, bottomOf(rects) + gap)
    return result
  }

  // Speaker and Share: a stage and a strip.
  const onStage = mode === 'share'
    ? input.shares.map(share => share.id)
    : [pickFeatured(input)].filter((id): id is string => id !== undefined)
  const everyoneElse = mode === 'share'
    ? [...input.people]
    : [...input.people.filter(id => !onStage.includes(id)), ...input.shares.map(share => share.id)]
  const inStrip = orderStrip(everyoneElse, input.stripFirst ?? [])
  const featured = onStage[0]
  const featuredAspect = mode === 'speaker'
    ? (featured === undefined ? undefined : input.cameraAspects?.get(featured))
    : input.shares.length === 1 ? input.shares[0]?.aspect : undefined
  const uprightAspect = featuredAspect !== undefined && featuredAspect > 0 && featuredAspect < 1 ? featuredAspect : undefined
  const split = splitStage(area, inStrip.length, gap, uprightAspect)
  const scroll = input.scroll ?? { x: 0, y: 0 }
  // The stage rides along with the scroll, so paging through the faces
  // never takes the share or the speaker off the screen.
  const stage: Rect = { ...split.stage, x: split.stage.x + scroll.x, y: split.stage.y + scroll.y }
  const strip = frameStrip(area, split, inStrip.map(id => input.cameraAspects?.get(id)), gap)
  if (mode === 'speaker') {
    result.featured = featured
    if (featured !== undefined) people.set(featured, cameraRect(featured, stage, TILE_ASPECT))
  } else {
    const aspect = input.shares.length === 1 ? undefined : input.shares[0]?.aspect
    // One share gets the whole stage. More shares get equal slots.
    const slots = input.shares.length === 1 ? [stage] : gridRects(stage, input.shares.length, { aspect: aspect ?? TILE_ASPECT, gap })
    for (const [i, share] of input.shares.entries()) shares.set(share.id, slots[i])
  }
  const shareIds = new Set(input.shares.map(share => share.id))
  for (const [i, id] of inStrip.entries()) (shareIds.has(id) ? shares : people).set(id, strip[i])
  result.contentHeight = Math.max(input.height, bottomOf([split.stage, ...strip]) + gap)
  result.contentWidth = Math.max(input.width, strip.reduce((right, r) => Math.max(right, r.x + r.width), 0) + gap)
  return result
}

/** `ids` with any of `first` moved to the front, in `first`'s order. */
export function orderStrip(ids: readonly string[], first: readonly string[]): string[] {
  const lead = first.filter((id, i) => ids.includes(id) && first.indexOf(id) === i)
  return [...lead, ...ids.filter(id => !lead.includes(id))]
}

function pickFeatured(input: LayoutInput): string | undefined {
  if (input.featured !== undefined && input.people.includes(input.featured)) return input.featured
  return input.people.find(id => id !== input.self) ?? input.people[0]
}

function bottomOf(rects: readonly Rect[]): number {
  return rects.reduce((bottom, rect) => Math.max(bottom, rect.y + rect.height), 0)
}

/**
 * A stage and a strip of `count` equal tiles: ONE column beside the stage
 * or ONE row under it, whichever leaves the bigger featured picture on the
 * stage. The strip is at most `STRIP_FRACTION` of the long side; faces
 * that do not fit run on past the end of the room, which scrolls.
 */
export function splitStage(area: Rect, count: number, gap = TILE_GAP, aspect = TILE_ASPECT): { stage: Rect; strip: Rect[] } {
  if (count === 0) return { stage: area, strip: [] }
  const side = sideStrip(area, count, gap)
  const under = underStrip(area, count, gap)
  const size = (option: { stage: Rect }) => {
    const box = fitRect(option.stage, aspect)
    return box.width * box.height
  }
  return size(under) > size(side) ? under : side
}

/** How wide a strip tile is, from the stage's long side. */
export function stripTileWidth(area: Rect): number {
  return Math.min(
    Math.floor(Math.min(area.width * .48, area.height * .28 * STRIP_ASPECT)),
    Math.max(STRIP_MIN_WIDTH, Math.min(STRIP_MAX_WIDTH, Math.round(Math.max(area.width, area.height) * STRIP_FRACTION))),
  )
}

export function sideStrip(area: Rect, count: number, gap: number): { stage: Rect; strip: Rect[] } {
  const tileWidth = stripTileWidth(area)
  const tileHeight = Math.floor(tileWidth / STRIP_ASPECT)
  const stage: Rect = { x: area.x, y: area.y, width: Math.max(0, area.width - tileWidth - gap), height: area.height }
  const blockHeight = count * tileHeight + (count - 1) * gap
  // Centred while it fits; from the top once it scrolls.
  const top = area.y + Math.max(0, Math.floor((area.height - blockHeight) / 2))
  const left = area.x + area.width - tileWidth
  const strip: Rect[] = []
  for (let i = 0; i < count; i++) strip.push({ x: left, y: top + i * (tileHeight + gap), width: tileWidth, height: tileHeight })
  return { stage, strip }
}

export function underStrip(area: Rect, count: number, gap: number): { stage: Rect; strip: Rect[] } {
  const preferredWidth = stripTileWidth(area)
  const fittingWidth = Math.floor((area.width - (count - 1) * gap) / count)
  // Give a short strip room to shrink before it needs to scroll. Once it
  // reaches its floor, keep that width as the window gets narrower.
  let tileWidth = preferredWidth
  if (count <= 3) tileWidth = Math.min(preferredWidth, Math.max(MIN_SMALL_STRIP_WIDTH, fittingWidth))
  else if (count <= 5 && fittingWidth >= MIN_FITTED_STRIP_WIDTH) tileWidth = Math.min(preferredWidth, fittingWidth)
  const tileHeight = Math.floor(tileWidth / STRIP_ASPECT)
  const stage: Rect = { x: area.x, y: area.y, width: area.width, height: Math.max(0, area.height - tileHeight - gap) }
  const rowWidth = count * tileWidth + (count - 1) * gap
  const left = area.x + Math.max(0, Math.floor((area.width - rowWidth) / 2))
  const top = area.y + stage.height + gap
  const strip: Rect[] = []
  for (let i = 0; i < count; i++) strip.push({ x: left + i * (tileWidth + gap), y: top, width: tileWidth, height: tileHeight })
  return { stage, strip }
}

/** Fit the portrait cards inside the space reserved for the strip, so a
 * camera turning or decoding its first frame cannot resize the main picture. */
function frameStrip(
  area: Rect,
  split: { stage: Rect; strip: Rect[] },
  cameraAspects: readonly (number | undefined)[],
  gap: number,
): Rect[] {
  const { stage, strip } = split
  const cards = strip.map((tile, index) => {
    const aspect = cameraAspects[index]
    if (aspect === undefined || !Number.isFinite(aspect) || aspect <= 0 || aspect >= 1) return tile
    const preferredWidth = Math.min(tile.width, Math.round(tile.height * Math.max(UPRIGHT_TILE_ASPECT, aspect)))
    const picture = pictureRect({ ...tile, width: preferredWidth }, aspect, MAX_PORTRAIT_GALLERY_CROP)
    const width = Math.min(tile.width, Math.max(MIN_PORTRAIT_STRIP_WIDTH, picture.width))
    return { ...tile, x: tile.x + Math.floor((tile.width - width) / 2), width }
  })
  if (cards.length < 2 || strip[0].y <= stage.y + stage.height) return cards
  const rowWidth = cards.reduce((sum, card) => sum + card.width, (cards.length - 1) * gap)
  let left = area.x + Math.max(0, Math.floor((area.width - rowWidth) / 2))
  return cards.map(card => {
    const x = left
    left += card.width + gap
    return { ...card, x }
  })
}

/** A `width` by `height` box in one corner of `area`, `margin` in from its edges. */
export function cornerRect(area: Rect, corner: Corner, width: number, height: number, margin: number): Rect {
  const left = corner.endsWith('left')
  const top = corner.startsWith('top')
  return {
    x: left ? area.x + margin : area.x + area.width - width - margin,
    y: top ? area.y + margin : area.y + area.height - height - margin,
    width,
    height,
  }
}

/** The corner of `area` nearest to a point, for a dragged picture let go. */
export function nearestCorner(area: Rect, x: number, y: number): Corner {
  const vertical = y < area.y + area.height / 2 ? 'top' : 'bottom'
  const horizontal = x < area.x + area.width / 2 ? 'left' : 'right'
  return `${vertical}-${horizontal}`
}

export function nextCorner(corner: Corner): Corner {
  return CORNERS[(CORNERS.indexOf(corner) + 1) % CORNERS.length]
}

/**
 * Who has the big picture in Speaker view.
 *
 * The voice detector already has a hangover, so a tile's ring does not
 * strobe between words. The big picture needs more than that: it moves the
 * whole screen, so it holds for `holdMs` after each move, and while the
 * person on it is still talking nobody takes it from them.
 */
export class ActiveSpeaker {
  #current: string | undefined
  #changedAt = -Infinity
  readonly #holdMs: number
  readonly #since = new Map<string, number>()

  constructor(holdMs = SPEAKER_HOLD_MS) {
    this.#holdMs = holdMs
  }

  get current(): string | undefined {
    return this.#current
  }

  /**
   * Feed it who is speaking now and who could be featured. Returns who is
   * featured, and how long until it is worth asking again when a change is
   * waiting on the hold (undefined when nothing is waiting).
   */
  update(speaking: ReadonlySet<string>, candidates: readonly string[], now: number): { current: string | undefined; recheckIn?: number } {
    for (const id of [...this.#since.keys()]) if (!speaking.has(id)) this.#since.delete(id)
    for (const id of speaking) if (!this.#since.has(id)) this.#since.set(id, now)

    const talking = candidates
      .filter(id => speaking.has(id))
      .sort((a, b) => (this.#since.get(a) ?? now) - (this.#since.get(b) ?? now))

    if (this.#current === undefined || !candidates.includes(this.#current)) {
      this.#current = talking[0] ?? candidates[0]
      this.#changedAt = now
      return { current: this.#current }
    }
    const next = talking[0]
    if (speaking.has(this.#current) || next === undefined) return { current: this.#current }
    const wait = Math.max(this.#changedAt, this.#since.get(next) ?? now) + this.#holdMs - now
    if (wait > 0) return { current: this.#current, recheckIn: wait }
    this.#current = next
    this.#changedAt = now
    return { current: this.#current }
  }
}


/**
 * The shape of every gallery tile.
 *
 * Square tiles give both orientations room when each accounts for at
 * least a third of the gallery's cameras. Otherwise the majority decides.
 *
 * Moving every tile is the most disconcerting thing the gallery does, so a
 * change waits for `SHAPE_HOLD_MS` of the new shape, unless the grid is
 * reflowing anyway (a join, a leave, a resize, a view change) or inside a
 * settle window. A change that is undone inside the hold never happens.
 */
export class GalleryShape {
  #current: SlotShape = 'wide'
  #settleUntil = -Infinity
  #started = false
  #pending: { shape: SlotShape; since: number } | undefined
  readonly #holdMs: number
  readonly #settleMs: number

  constructor(holdMs = SHAPE_HOLD_MS, settleMs = SHAPE_SETTLE_MS) {
    this.#holdMs = holdMs
    this.#settleMs = settleMs
  }

  get current(): SlotShape { return this.#current }

  update(votes: Record<CameraOrientation, number>, now: number, change: { reflow: boolean; joined: boolean }): { shape: SlotShape; pending?: SlotShape; recheckIn?: number } {
    const voted = votes.upright + votes.wide > 0
    if (voted && !this.#started) { this.#started = true; this.#settleUntil = now + this.#settleMs }
    if (change.joined) this.#settleUntil = now + this.#settleMs
    const settling = now < this.#settleUntil
    const target: SlotShape = !voted ? this.#current
      : votes.upright > votes.wide * 2 ? 'upright'
      : votes.wide > votes.upright * 2 ? 'wide'
      : 'square'
    if (target === this.#current) {
      this.#pending = undefined
      return { shape: this.#current }
    }
    if (!change.reflow && !settling) {
      if (this.#pending?.shape !== target) this.#pending = { shape: target, since: now }
      const wait = this.#pending.since + this.#holdMs - now
      if (wait > 0) return { shape: this.#current, pending: target, recheckIn: wait }
    }
    this.#current = target
    this.#pending = undefined
    return { shape: target }
  }
}

/**
 * Who leads the strip. The pinned person comes first, followed by sustained
 * speakers and then recent voices. Each turn earns its place once.
 */
export class StripOrder {
  readonly #holdMs: number
  readonly #turns = new Map<string, { since: number; sustained: boolean }>()
  #recent: string[] = []

  constructor(holdMs = SPEAKER_HOLD_MS) {
    this.#holdMs = holdMs
  }

  update(speaking: ReadonlySet<string>, pinned: string | undefined, now: number, present: ReadonlySet<string>): { first: string[]; recheckIn?: number } {
    for (const id of this.#turns.keys()) if (!speaking.has(id)) this.#turns.delete(id)
    let recheckIn: number | undefined
    const promoted = new Set<string>()
    for (const id of speaking) {
      const turn = this.#turns.get(id) ?? { since: now, sustained: false }
      this.#turns.set(id, turn)
      if (turn.sustained) continue
      const remaining = turn.since + this.#holdMs - now
      if (remaining <= 0) {
        turn.sustained = true
        promoted.add(id)
      } else {
        recheckIn = Math.min(recheckIn ?? Infinity, remaining)
      }
    }
    this.#recent = [...promoted, ...this.#recent.filter(id => !promoted.has(id))].filter(id => present.has(id))
    const active = this.#recent.filter(id => id !== pinned && this.#turns.get(id)?.sustained)
    const recent = this.#recent.filter(id => id !== pinned && !this.#turns.get(id)?.sustained)
    const first = pinned === undefined ? [...active, ...recent] : [pinned, ...active, ...recent]
    return recheckIn === undefined ? { first } : { first, recheckIn }
  }
}

/** Initials for a tile with no picture: the first letter or digit of the first
 *  and last words that have one, or of the only one. A name with no letter or
 *  digit falls back to its first emoji, else `?`. */
export function initialsOf(name: string): string {
  const marks: string[] = []
  for (const word of name.trim().split(/\s+/)) {
    const mark = word.match(/[\p{L}\p{N}]/u)
    if (mark) marks.push(mark[0])
  }
  if (marks.length > 0) {
    const picked = marks.length === 1 ? [marks[0]] : [marks[0], marks[marks.length - 1]]
    return picked.join('').toUpperCase()
  }
  const first = firstGrapheme(name.trim())
  return first && /\p{Extended_Pictographic}/u.test(first) ? first : '?'
}

function firstGrapheme(text: string): string | undefined {
  if (!text) return undefined
  const Segmenter = (Intl as { Segmenter?: new (l?: string, o?: { granularity: 'grapheme' }) => { segment(s: string): Iterable<{ segment: string }> } }).Segmenter
  if (Segmenter) {
    for (const part of new Segmenter(undefined, { granularity: 'grapheme' }).segment(text)) return part.segment
  }
  return [...text][0]
}

// ---------------------------------------------------------------------------
// What this device remembers about how it likes its calls laid out.

export const VIEW_KEY = 'kithmoot.call-view'
export const CORNER_KEY = 'kithmoot.call-self-corner'
export const HIDE_SELF_KEY = 'kithmoot.call-hide-self'
export const HIDE_NO_VIDEO_KEY = 'kithmoot.call-hide-no-video'

export interface LayoutPrefs {
  /** Gallery or Speaker: Share is chosen for you when a share starts. */
  view: 'gallery' | 'speaker'
  corner: Corner
  hideSelf: boolean
  hideNoVideo: boolean
}

type Reader = Pick<Storage, 'getItem'>
type Writer = Pick<Storage, 'setItem'>

function read(storage: Reader, key: string): string | null {
  try { return storage.getItem(key) } catch { return null }
}

export function loadPrefs(storage: Reader): LayoutPrefs {
  const view = read(storage, VIEW_KEY)
  const corner = read(storage, CORNER_KEY) as Corner | null
  return {
    view: view === 'speaker' ? 'speaker' : 'gallery',
    corner: corner && CORNERS.includes(corner) ? corner : 'bottom-right',
    hideSelf: read(storage, HIDE_SELF_KEY) === 'true',
    hideNoVideo: read(storage, HIDE_NO_VIDEO_KEY) === 'true',
  }
}

export function savePref(storage: Writer, key: string, value: string | boolean): void {
  try { storage.setItem(key, String(value)) } catch { /* Remembered for this visit only. */ }
}
