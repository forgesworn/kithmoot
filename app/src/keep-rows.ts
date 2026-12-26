const made = new WeakMap<Element, { key: string; about: readonly unknown[]; markup: string }>()

/**
 * Show `next` in `list`, leaving a row alone when nothing about it has changed.
 *
 * People are redrawn whenever anybody's presence is restated. A row replaced
 * between pointer-down and pointer-up loses the press, and one replaced under
 * the keyboard loses its place.
 *
 * `about` is what a row's buttons act on that its markup does not show: a row
 * is never kept once any of it is different.
 */
export function keepRows(list: HTMLElement, next: readonly { key: string; about: readonly unknown[]; row: HTMLElement }[]): void {
  const held = new Map<string, Element>()
  for (const child of Array.from(list.children)) {
    const was = made.get(child)
    if (was) held.set(was.key, child)
  }
  const rows = next.map(({ key, about, row }) => {
    // As it was made: a picture that failed to load has since taken itself out.
    const markup = row.outerHTML
    const old = held.get(key)
    const was = old && made.get(old)
    if (old && was && was.markup === markup && was.about.length === about.length && was.about.every((value, i) => Object.is(value, about[i]))) return old
    made.set(row, { key, about, markup })
    return row
  })
  const wanted = new Set<Element>(rows)
  for (const child of Array.from(list.children)) if (!wanted.has(child)) child.remove()
  // Moved only when it is out of place: moving a row takes the focus off it.
  rows.forEach((row, index) => { if (list.children[index] !== row) list.insertBefore(row, list.children[index] ?? null) })
}
