import { icon, type IconName } from '../icons.js'

type Child = Node | string | false | null | undefined
type Attrs = Record<string, string | boolean | number | undefined | ((event: Event) => void)>

/** A small element builder. Attribute names starting with `on` are listeners. */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag)
  for (const [name, value] of Object.entries(attrs)) {
    if (value === undefined || value === false) continue
    if (name.startsWith('on') && typeof value === 'function') element.addEventListener(name.slice(2).toLowerCase(), value)
    else if (name === 'class') element.className = String(value)
    else if (value === true) element.setAttribute(name, '')
    else element.setAttribute(name, String(value))
  }
  for (const child of children) if (child !== false && child !== null && child !== undefined) element.append(child)
  return element
}

export function svg(name: IconName): SVGSVGElement { return icon(name) }

/** An icon button whose name is in `aria-label` and tooltip. */
export function iconButton(name: IconName, label: string, onClick: () => void, extra: Attrs = {}): HTMLButtonElement {
  return h('button', { type: 'button', class: 'barBtn', 'aria-label': label, 'data-tip': label, onClick, ...extra }, svg(name))
}

export function button(label: string, onClick: () => void, className = '', extra: Attrs = {}): HTMLButtonElement {
  return h('button', { type: 'button', class: className || undefined, onClick, ...extra }, label)
}

/** Everything below `parent` that can take focus, in order. */
export function focusable(parent: ParentNode): HTMLElement[] {
  return Array.from(parent.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, [tabindex]'))
    .filter(el => !el.hidden && !(el as HTMLButtonElement).disabled && el.tabIndex >= 0 && el.getClientRects().length > 0)
}

/** One polite status line per screen. Present and empty first, so a change is announced. */
export function liveRegion(className = 'sr-only'): HTMLElement {
  return h('p', { class: className, role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' })
}

export function formatClock(seconds: number): string {
  return new Date(seconds * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

export function formatListTime(seconds: number, now = Date.now()): string {
  const date = new Date(seconds * 1000), today = new Date(now)
  if (date.toDateString() === today.toDateString()) return formatClock(seconds)
  const days = Math.floor((today.getTime() - date.getTime()) / 86400000)
  if (days < 7) return date.toLocaleDateString([], { weekday: 'short' })
  return date.toLocaleDateString([], { day: 'numeric', month: 'short' })
}

export function formatDate(seconds: number): string {
  return new Date(seconds * 1000).toLocaleDateString([], { day: 'numeric', month: 'long', year: 'numeric' })
}

/** One of the eight avatar colours, fixed by a key or session id. */
export function avatarSlot(id: string): number {
  let hash = 0
  for (const ch of id) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0
  return hash % 8
}

export function initial(name: string): string {
  const match = name.match(/[\p{L}\p{N}]/u)
  return match ? match[0].toLocaleUpperCase() : '#'
}

export function avatar(id: string, name: string, className = ''): HTMLElement {
  return h('span', { class: `roomAvatar ${className}`.trim(), 'aria-hidden': 'true', 'data-slot': avatarSlot(id) }, initial(name))
}
