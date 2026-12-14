/**
 * How big the words are, on top of whatever the browser's own text size is.
 *
 * The same three choices the Android app offers, remembered on this device
 * and applied as a scale on the root font size. Every size in style.css is in
 * rem, so one number moves the whole page, and the browser's own setting still
 * counts because the scale is a percentage of it.
 *
 * Loaded as its own module from index.html rather than from main.ts, so the
 * choice is applied before the first paint of the room and reading it does
 * not wait for the rest of the app to load.
 */

/** A percentage on the root is of the browser's own default size; px is
 *  absolute. So the product of the browser's setting and ours is held at
 *  32 px (twice the standard 16) unless the browser alone is already past it. */
export const TEXT_SIZES = { standard: '', large: 'max(100%, min(125%, 32px))', huge: 'max(100%, min(150%, 32px))' } as const
export type TextSize = keyof typeof TEXT_SIZES

const KEY = 'kithmoot.textSize'

function isTextSize(value: unknown): value is TextSize {
  return typeof value === 'string' && Object.hasOwn(TEXT_SIZES, value)
}

function saved(): TextSize {
  try {
    const value = localStorage.getItem(KEY)
    return isTextSize(value) ? value : 'standard'
  } catch {
    return 'standard'
  }
}

/**
 * Two measured states, in rem, so the layout answers to the space there is
 * and not to which setting made the text big: a browser at 200% with the
 * in-app size on Standard is as tight as Huge on a normal browser.
 *
 * - `data-tight-width`: less than 18 rem across.
 * - `data-tight-height`: less than 34 rem tall on anything narrower than a
 *   laptop, so a desktop window at Huge keeps its layout.
 *
 * Not `data-narrow`, which the call stage already puts on tiles.
 */
function measure(): void {
  const root = document.documentElement
  const rootPx = Number.parseFloat(getComputedStyle(root).fontSize) || 16
  const width = window.innerWidth, height = window.innerHeight
  const tightWidth = width / rootPx < 18
  const tightHeight = height / rootPx < 34 && width < 1024
  if (root.hasAttribute('data-tight-width') !== tightWidth) root.toggleAttribute('data-tight-width', tightWidth)
  if (root.hasAttribute('data-tight-height') !== tightHeight) root.toggleAttribute('data-tight-height', tightHeight)
}

function apply(size: TextSize): void {
  document.documentElement.style.fontSize = TEXT_SIZES[size]
  document.documentElement.dataset.textSize = size
  measure()
  for (const input of document.querySelectorAll<HTMLInputElement>('fieldset[data-text-size] input[type=radio]')) {
    input.checked = input.value === size
  }
}

apply(saved())

window.addEventListener('resize', measure)
window.addEventListener('orientationchange', measure)
window.visualViewport?.addEventListener('resize', measure)

document.addEventListener('change', (event) => {
  const input = event.target
  if (!(input instanceof HTMLInputElement) || !input.closest('fieldset[data-text-size]') || !isTextSize(input.value)) return
  try { localStorage.setItem(KEY, input.value) } catch { /* private mode: the choice lasts this visit */ }
  apply(input.value)
})

// The markup may arrive after this module in a slow parse; tick the saved
// choice again once the document is complete.
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => apply(saved()), { once: true })
