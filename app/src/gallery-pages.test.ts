import { expect, test } from 'vitest'
import { layoutCall } from './call-layout.js'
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

test('a focused tile keeps its slot while other slots give priority to speakers', () => {
  const people = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
  const pages = new GalleryPages()
  pages.update(people, 3)
  pages.update(people, 3, ['g', 'f', 'e'], 'c')
  expect(pages.visible).toEqual(['f', 'g', 'c'])
  pages.update(people, 3, ['g', 'f', 'e'])
  expect(pages.visible).toEqual(['f', 'g', 'e'])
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
  expect(galleryPageSize(568, 264)).toBe(6)
  expect(galleryPageSize(330, 264)).toBe(2)
  expect(galleryPageSize(0, 0)).toBe(1)
})

test('the landscape floor fits three 176 by 117 tiles across at 568px', () => {
  expect(galleryPageSize(568, 264)).toBe(6)
  expect(galleryPageSize(567, 264)).toBe(4)
  expect(galleryPageSize(568, 263)).toBe(3)
})

test('the upright floor fits two 108 by 144 tiles across at 246px', () => {
  expect(galleryPageSize(246, 318, 'upright')).toBe(4)
  expect(galleryPageSize(245, 318, 'upright')).toBe(2)
  expect(galleryPageSize(246, 317, 'upright')).toBe(2)
})

test('the square floor fits two 132px cards across at 294px', () => {
  expect(galleryPageSize(294, 294, 'square')).toBe(4)
  expect(galleryPageSize(293, 294, 'square')).toBe(2)
  expect(galleryPageSize(294, 293, 'square')).toBe(2)
})

test('the pager leaves when everyone fits, and its height cannot feed back into the size', () => {
  const pager = { showing: false, height: 76 }
  // At 252 by 490 six upright tiles fit, so five need no pager.
  expect(galleryPaging(252, 490, 5, 'upright', pager)).toBe(6)
  // Eight do not fit; the pager takes its height once, leaving four a page.
  expect(galleryPaging(252, 490, 8, 'upright', pager)).toBe(4)
  // With the pager showing the room is 76 shorter, and the answer is the same.
  expect(galleryPaging(252, 414, 8, 'upright', { ...pager, showing: true })).toBe(4)
  // Three people leave: the pager hides and all five fit.
  expect(galleryPaging(252, 414, 5, 'upright', { ...pager, showing: true })).toBe(6)
})

test('four cameras can share a narrow stage without paging', () => {
  const pager = { showing: false, height: 76 }
  expect(galleryPageSize(420, 190)).toBe(2)
  expect(galleryPaging(420, 190, 4, 'wide', pager)).toBeGreaterThanOrEqual(4)
})

test('each gallery size from one to 32 keeps the visible page within the stage', () => {
  const pager = { showing: false, height: 76 }
  for (const [width, height] of [[390, 610], [420, 190], [730, 390], [1000, 700]]) {
    for (const shape of ['wide', 'upright', 'square'] as const) {
      for (let count = 1; count <= 32; count++) {
        const people = Array.from({ length: count }, (_, index) => `p${index}`)
        const pages = new GalleryPages()
        pages.update(people, galleryPaging(width, height, count, shape, pager))
        const stageHeight = height - (pages.pages > 1 ? pager.height : 0)
        const seen: string[] = []
        let firstSize: { width: number; height: number } | undefined
        for (let page = 0; page < pages.pages; page++) {
          pages.go(page)
          const layout = layoutCall({
            view: 'gallery', width, height: stageHeight, people, shares: [],
            galleryShape: shape, gallery: { people: [...pages.visible], shares: [], capacity: Math.min(count, pages.size) },
          })
          expect(layout.contentWidth, `${count} ${shape} tiles at ${width}×${stageHeight}`).toBe(width)
          expect(layout.contentHeight, `${count} ${shape} tiles at ${width}×${stageHeight}`).toBe(stageHeight)
          for (const { width, height } of layout.people.values()) {
            firstSize ??= { width, height }
            expect({ width, height }).toEqual(firstSize)
          }
          seen.push(...layout.people.keys())
        }
        expect(seen).toEqual(people)
      }
    }
  }
})

test('docking and reopening keep the chosen page through intermediate gallery sizes', () => {
  const people = Array.from({ length: 12 }, (_, i) => String(i))
  const pages = new GalleryPages()
  pages.update(people, 9)
  pages.go(1)
  for (const size of [4, 4, 6, 9]) {
    pages.update(people, size)
    expect(pages.visible).toContain('9')
  }
  expect(pages.page).toBe(1)
  pages.go(0)
  pages.update(people, 4)
  expect(pages.page).toBe(0)
})

test('a compact selection survives temporarily fitting on page one without following speaker swaps', () => {
  const people = ['a', 'b', 'c', 'd', 'e', 'f']
  const pages = new GalleryPages()
  pages.update(people, 2)
  pages.go(1)
  pages.update(people, 6)
  pages.update(people, 2)
  expect(pages.visible).toEqual(['c', 'd'])
  pages.update(people, 3, ['f'])
  expect(pages.visible).toEqual(['a', 'b', 'f'])
  pages.update(people, 3)
  expect(pages.page).toBe(0)
})
