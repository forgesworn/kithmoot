import { MIN_TILE_WIDTH, MIN_UPRIGHT_TILE_WIDTH, TILE_ASPECT } from './call-layout.js'

/** Stable gallery order belongs to a call, not to roster arrival order or
 *  the person currently speaking. A page change is always deliberate. */
export class GalleryPages {
  #order: string[] = []
  #size = 9
  #page = 0

  get size(): number { return this.#size }
  get page(): number { return this.#page }
  get count(): number { return this.#order.length }
  get pages(): number { return Math.max(1, Math.ceil(this.count / this.#size)) }
  get visible(): string[] { return this.#order.slice(this.#page * this.#size, (this.#page + 1) * this.#size) }

  update(ids: readonly string[], size: number): void {
    const present = new Set(ids)
    const anchor = this.visible.find(id => present.has(id))
    const order = this.#order.filter(id => present.has(id))
    const retained = new Set(order)
    for (const id of present) if (!retained.has(id)) order.push(id)
    this.#order = order
    this.#size = Math.max(1, Math.floor(size))
    // Preserve a surviving tile from the selected page through resize and
    // departure, instead of letting a roster reorder send the user elsewhere.
    if (anchor !== undefined) this.#page = Math.floor(order.indexOf(anchor) / this.#size)
    this.go(this.#page)
  }

  go(page: number): void { this.#page = Math.max(0, Math.min(this.pages - 1, Math.floor(page))) }
  clear(): void { this.#order = []; this.#page = 0 }
}

/** A bounded page fits readable tiles rather than extending below the
 *  stage. Physical room-capacity qualification is a separate measurement.
 *  A cell is the shape's floor plus a gap wide, and as tall as a tile of
 *  that width in `aspect`: 170 by 100 wide, 98 by 127 upright. */
export function galleryPageSize(width: number, height: number, aspect = TILE_ASPECT): number {
  const floor = aspect < 1 ? MIN_UPRIGHT_TILE_WIDTH : MIN_TILE_WIDTH
  const columns = Math.max(1, Math.floor((width - 10) / (floor + 10)))
  const rows = Math.max(1, Math.floor((height - 10) / (Math.floor(floor / aspect) + 10)))
  return Math.min(9, columns * rows)
}

/**
 * How many tiles a gallery page holds, given the pager.
 *
 * The pager takes height from the room when it shows, which would change the
 * page size that decides whether it shows. So the size is worked out from
 * the room's height with the pager added back (`fullHeight`): when everyone
 * fits that, there is no pager and that is the size; otherwise the pager
 * takes its height out once.
 */
export function galleryPaging(width: number, roomHeight: number, count: number, aspect: number, pager: { showing: boolean; height: number }): number {
  const fullHeight = roomHeight + (pager.showing ? pager.height : 0)
  const whole = galleryPageSize(width, fullHeight, aspect)
  if (count <= whole) return whole
  return galleryPageSize(width, fullHeight - pager.height, aspect)
}
