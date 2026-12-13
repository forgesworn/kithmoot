import { slotAspect, slotFloor, TILE_GAP, type SlotShape } from './call-layout.js'

/** A gallery keeps its order across roster updates. Sustained speakers can
 * take a spot on page one while it is open. Page changes are deliberate. */
export class GalleryPages {
  #order: string[] = []
  #size = 9
  #page = 0
  #selected?: string

  get size(): number { return this.#size }
  get page(): number { return this.#page }
  get count(): number { return this.#order.length }
  get pages(): number { return Math.max(1, Math.ceil(this.count / this.#size)) }
  get visible(): string[] { return this.#order.slice(this.#page * this.#size, (this.#page + 1) * this.#size) }
  has(id: string): boolean { return this.#order.includes(id) }

  update(ids: readonly string[], size: number, priority: readonly string[] = [], focused?: string): void {
    const present = new Set(ids)
    const visible = this.visible
    // The first tile in a compact layout can belong to the preceding
    // full-size page. Keep the original selection through every reflow.
    const selected = this.#selected !== undefined && present.has(this.#selected) ? this.#selected : undefined
    const anchor = selected ?? visible.find(id => present.has(id))
    const order = this.#order.filter(id => present.has(id))
    const retained = new Set(order)
    for (const id of present) if (!retained.has(id)) order.push(id)
    this.#order = order
    this.#size = Math.max(1, Math.floor(size))
    // Preserve a surviving tile from the selected page through resize and
    // departure, instead of letting a roster reorder send the user elsewhere.
    if (anchor !== undefined) this.#page = Math.floor(order.indexOf(anchor) / this.#size)
    this.#page = Math.min(this.pages - 1, this.#page)
    this.#selected = this.#page === 0 ? selected : anchor ?? this.visible[0]
    if (this.#page !== 0 || this.pages === 1) return

    const preferred = new Set<string>()
    if (focused !== undefined && present.has(focused) && visible.includes(focused)) preferred.add(focused)
    for (const id of priority) if (present.has(id)) preferred.add(id)
    const first = new Set([...preferred].slice(0, this.#size))
    // Keep priority talkers already on the page in their own slots. Swap
    // newcomers with the lowest-priority slots, leaving other pages intact.
    let slot = this.#size - 1
    for (const id of first) {
      const from = order.indexOf(id)
      if (from < this.#size) continue
      while (first.has(order[slot]!)) slot--
      order[from] = order[slot]!
      order[slot] = id
      slot--
    }
    // Never follow a first-page speaker swap onto a different page.
    if (selected !== undefined && !this.visible.includes(selected)) this.#selected = undefined
  }

  go(page: number): void {
    this.#page = Math.max(0, Math.min(this.pages - 1, Math.floor(page)))
    this.#selected = this.#page === 0 ? undefined : this.visible[0]
  }
  clear(): void { this.#order = []; this.#page = 0; this.#selected = undefined }
}

/** A bounded page fits readable tiles rather than extending below the
 *  stage. Physical room-capacity qualification is a separate measurement.
 *  A cell is the shape's floor plus a gap wide, and as tall as a tile of
 *  that width in the chosen shape. */
export function galleryPageSize(width: number, height: number, shape: SlotShape = 'wide', count = Infinity): number {
  const floor = slotFloor(shape, count)
  const aspect = slotAspect(shape)
  const columns = Math.max(1, Math.floor((width - TILE_GAP) / (floor + TILE_GAP)))
  const rows = Math.max(1, Math.floor((height - TILE_GAP) / (Math.floor(floor / aspect) + TILE_GAP)))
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
export function galleryPaging(width: number, roomHeight: number, count: number, shape: SlotShape, pager: { showing: boolean; height: number }): number {
  const fullHeight = roomHeight + (pager.showing ? pager.height : 0)
  const whole = galleryPageSize(width, fullHeight, shape, count)
  if (count <= whole) return whole
  return galleryPageSize(width, fullHeight - pager.height, shape, count)
}
