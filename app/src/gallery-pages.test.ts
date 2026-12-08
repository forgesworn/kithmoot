import { expect, test } from 'vitest'
import { layoutCall, slotAspect } from './call-layout.js'
import { GalleryPages, galleryPageSize, galleryPaging } from './gallery-pages.js'

test('roster reorder and a newcomer cannot reorder existing pages or follow a speaker', () => {
  const pages = new GalleryPages()
  pages.update(['a', 'b', 'c', 'd', 'e'], 2)
  pages.go(1)
  pages.update(['e', 'c', 'a', 'f', 'd', 'b'], 2)
  expect(pages.visible).toEqual(['c', 'd'])
  expect(pages.pages).toBe(3)
  pages.go(2)
  expect(pages.visible).toEqual(['e', 'f'])
})

test('first-page priority swaps in sustained speakers and preserves their slots', () => {
  const people = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
  const pages = new GalleryPages()
  pages.update(people, 3, ['a', 'g'])
  expect(pages.visible).toEqual(['a', 'b', 'g'])
  pages.update(people, 3, ['g', 'a'])
  expect(pages.visible).toEqual(['a', 'b', 'g'])
  pages.go(2)
  expect(pages.visible).toEqual(['c'])
})

test('a speaker from a later page moves up when the viewer returns to page one', () => {
  const people = ['a', 'b', 'c', 'd', 'e', 'f']
  const pages = new GalleryPages()
  pages.update(people, 3)
  pages.go(1)
  pages.update(people, 3, ['d', 'f'])
  expect(pages.page).toBe(1)
  expect(pages.visible).toEqual(['d', 'e', 'f'])
  pages.go(0)
  pages.update(people, 3, ['d', 'f'])
  expect(pages.visible).toEqual(['a', 'f', 'd'])
})

test('departure before a selected page keeps a surviving selected person visible', () => {
  const pages = new GalleryPages()
  pages.update(['a', 'b', 'c', 'd', 'e', 'f'], 2)
  pages.go(2)
  pages.update(['b', 'c', 'd', 'e', 'f'], 2)
  expect(pages.visible).toContain('e')
  expect(pages.page).toBe(1)
})

test('a responsive page resize retains the selected person and clamps empty pages', () => {
  const pages = new GalleryPages()
  pages.update(['a', 'b', 'c', 'd', 'e', 'f'], 2)
  pages.go(2)
  pages.update(['a', 'b', 'c', 'd', 'e', 'f'], 3)
  expect(pages.visible).toContain('e')
  pages.update(['a'], 3)
  expect(pages.page).toBe(0)
  expect(pages.pages).toBe(1)
  expect(pages.visible).toEqual(['a'])
})

test('duplicate identities cannot consume extra slots and a new call clears selection', () => {
  const pages = new GalleryPages()
  pages.update(['a', 'a', 'b', 'c'], 1)
  expect(pages.count).toBe(3)
  pages.go(99)
  expect(pages.visible).toEqual(['c'])
  pages.clear()
  pages.update(['new-a', 'new-b'], 2)
  expect(pages.page).toBe(0)
  expect(pages.visible).toEqual(['new-a', 'new-b'])
})

test('page capacity is bounded and responds to the actual stage dimensions', () => {
  expect(galleryPageSize(1000, 700)).toBe(9)
  expect(galleryPageSize(540, 220)).toBe(6)
  expect(galleryPageSize(330, 220)).toBe(2)
  expect(galleryPageSize(0, 0)).toBe(1)
})

test('the default shape pages exactly as the 170 by 100 wide cell always did', () => {
  for (let width = 0; width <= 1900; width += 37) {
    for (let height = 0; height <= 1100; height += 29) {
      const old = Math.min(9, Math.max(1, Math.floor((width - 10) / 170)) * Math.max(1, Math.floor((height - 10) / 100)))
      expect(galleryPageSize(width, height), `${width}x${height}`).toBe(old)
    }
  }
})

test('an upright page cell is 98 by 127', () => {
  expect(galleryPageSize(98 + 10, 127 + 10, 3 / 4)).toBe(1)
  expect(galleryPageSize(2 * 98 + 10, 127 + 10, 3 / 4)).toBe(2)
  expect(galleryPageSize(2 * 98 + 10, 2 * 127 + 10, 3 / 4)).toBe(4)
  expect(galleryPageSize(2 * 98 + 9, 2 * 127 + 10, 3 / 4)).toBe(2)
})

test('the pager leaves when everyone fits, and its height cannot feed back into the size', () => {
  const pager = { showing: false, height: 76 }
  // 232 wide, 399 tall with no pager: six upright tiles fit, so five need none.
  expect(galleryPaging(232, 399, 5, 3 / 4, pager)).toBe(6)
  // Eight do not fit; the pager takes its height once, leaving four a page.
  expect(galleryPaging(232, 399, 8, 3 / 4, pager)).toBe(4)
  // With the pager showing the room is 76 shorter, and the answer is the same.
  expect(galleryPaging(232, 323, 8, 3 / 4, { ...pager, showing: true })).toBe(4)
  // Three people leave: the pager hides and all five fit.
  expect(galleryPaging(232, 323, 5, 3 / 4, { ...pager, showing: true })).toBe(6)
})

test('four cameras can share a narrow stage without paging', () => {
  const pager = { showing: false, height: 76 }
  expect(galleryPageSize(420, 190)).toBe(2)
  expect(galleryPaging(420, 190, 4, slotAspect('wide'), pager)).toBe(4)
})

test('each gallery size from one to 32 keeps the visible page within the stage', () => {
  const pager = { showing: false, height: 76 }
  for (const [width, height] of [[420, 190], [730, 390], [1000, 700]]) {
    for (const shape of ['wide', 'upright'] as const) {
      for (let count = 1; count <= 32; count++) {
        const people = Array.from({ length: count }, (_, index) => `p${index}`)
        const pages = new GalleryPages()
        pages.update(people, galleryPaging(width, height, count, slotAspect(shape), pager))
        const stageHeight = height - (pages.pages > 1 ? pager.height : 0)
        const seen: string[] = []
        for (let page = 0; page < pages.pages; page++) {
          pages.go(page)
          const layout = layoutCall({
            view: 'gallery', width, height: stageHeight, people, shares: [],
            galleryShape: shape, gallery: { people: [...pages.visible], shares: [] },
          })
          expect(layout.contentWidth, `${count} ${shape} tiles at ${width}×${stageHeight}`).toBe(width)
          expect(layout.contentHeight, `${count} ${shape} tiles at ${width}×${stageHeight}`).toBe(stageHeight)
          seen.push(...layout.people.keys())
        }
        expect(seen).toEqual(people)
      }
    }
  }
})
