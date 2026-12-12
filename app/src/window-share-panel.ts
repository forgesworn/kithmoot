import type { WindowShares } from './window-shares.js'
import './window-share-panel.css'

type Selection = WindowShares['windows'][number]

/** The layout mirrors the sender's canvas. No source titles, native IDs or
 * extra video sinks. A second moving preview would repeat the pointer. */
export class WindowSharePanel {
  readonly #layout: HTMLElement
  readonly #rows: HTMLElement
  readonly #note: HTMLElement
  readonly #add: HTMLButtonElement
  #owner?: WindowShares
  #previous = ''
  #order = ''

  constructor(private readonly panel: HTMLElement, add: () => void) {
    this.#layout = panel.querySelector('[data-window-layout]')!
    this.#rows = panel.querySelector('[data-window-rows]')!
    this.#note = panel.querySelector('[data-window-note]')!
    this.#add = panel.querySelector('[data-window-add]')!
    this.#add.addEventListener('click', () => {
      if (this.#add.getAttribute('aria-disabled') !== 'true' && this.#owner?.canAdd) add()
    })
    // Holding Enter on Hide must not activate Show when focus follows the
    // window. The same applies to Add after a window has been stopped.
    // The panel shrinks upwards or downwards after Stop. A second press
    // on the resulting gap should not discard the restored focus.
    panel.addEventListener('mousedown', event => {
      if (event.detail > 1) event.preventDefault()
    })
    panel.addEventListener('keydown', event => {
      if (event.key === 'Enter' && event.repeat) event.preventDefault()
    })
  }

  update(shares: WindowShares | undefined, covered: boolean, picking: boolean): void {
    if (!shares?.size) {
      if (!this.#owner) return
      const focused = this.panel.contains(document.activeElement)
      this.panel.hidden = true
      this.#owner = undefined
      this.#previous = ''
      this.#order = ''
      this.#rows.replaceChildren()
      this.#layout.replaceChildren()
      if (focused) document.getElementById('callExtras')?.focus({ preventScroll: true })
      return
    }
    const windows = shares.windows
    if (this.panel.hidden) this.panel.hidden = false
    // Native disabled drops keyboard focus, so Escape cannot close the
    // panel when the system picker returns or all four slots are full.
    this.#add.setAttribute('aria-disabled', String(picking || !shares.canAdd))
    const addText = picking ? 'Choosing…' : shares.canAdd ? 'Add window' : '4 of 4 windows'
    if (this.#add.textContent !== addText) this.#add.textContent = addText
    const state = windows.map(w => w.hidden ? 'Hidden' : covered ? 'Covered' : w.available ? 'Live' : 'Waiting')
    const key = windows.map((w, i) => w.number + state[i]).join('/') + covered
    if (this.#owner === shares && this.#previous === key) return
    const order = windows.map(w => w.number + (w.hidden ? 'h' : '')).join('/')
    const sameRows = this.#owner === shares && order === this.#order
    this.#order = order
    this.#owner = shares
    this.#previous = key
    this.#note.textContent = covered ? 'The whole share is covered. Individual choices are kept.'
      : 'Windows are numbered in the order you added them. No sound is shared.'
    this.#layout.dataset.count = String(windows.length)
    const focus = document.activeElement
    const prior = focus instanceof HTMLButtonElement && this.#rows.contains(focus) ? focus : undefined
    const layout: HTMLElement[] = [], rows: HTMLElement[] = []
    for (const [index, source] of windows.entries()) {
      const cell = document.createElement('div')
      const badge = document.createElement('b')
      badge.textContent = String(source.number)
      cell.append(badge, state[index])
      cell.dataset.live = String(state[index] === 'Live')
      layout.push(cell)
      const position = windows.length === 1 ? 'Full width' : windows.length === 2 ? ['Left', 'Right'][index]
        : ['Top left', 'Top right', 'Bottom left', 'Bottom right'][index]
      const status = position + ' · ' + state[index]
      // A picture can arrive between pointer down and up. Preserve the
      // buttons when only a window's availability or the global cover changed.
      if (sameRows) {
        this.#rows.children[index]!.querySelector('span')!.textContent = status
        continue
      }
      const row = document.createElement('div')
      row.className = 'sharedWindowRow'
      const name = 'Window ' + source.number
      const caption = document.createElement('div')
      const title = document.createElement('strong')
      title.textContent = name
      const detail = document.createElement('span')
      detail.textContent = status
      caption.append(title, detail)
      row.append(caption)
      const move = this.#action(shares, source, 'move', 'Move ' + name + (index ? ' earlier' : ' later'), () => {
        if (index) shares.moveEarlier(source.id)
        else if (windows[1] && shares.windows[1]?.number === windows[1].number) shares.moveEarlier(windows[1].id)
      })
      move.hidden = windows.length === 1
      // This control is only a change of position. It never changes which
      // source is hidden, even while the entire outgoing picture is covered.
      move.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20V4m-7 7 7-7 7 7"/></svg>'
      const toggle = source.hidden ? 'Show' : 'Hide'
      const visibility = this.#action(shares, source, 'visibility', toggle + ' ' + name,
        () => shares.setHidden(source.id, !source.hidden))
      visibility.textContent = toggle
      const stop = this.#action(shares, source, 'stop', 'Stop sharing ' + name, () => shares.remove(source.id))
      stop.textContent = 'Stop'
      row.append(move, visibility, stop)
      rows.push(row)
    }
    this.#layout.replaceChildren(...layout)
    if (sameRows) return
    this.#rows.replaceChildren(...rows)
    if (prior) {
      // Maintain keyboard position across a swap or a visibility change.
      // After Stop, avoid putting another destructive action under Enter.
      const buttons = [...this.#rows.querySelectorAll('button')]
      const same = buttons.filter(b => b.dataset.number === prior.dataset.number)
      const next = same.find(b => b.dataset.action === prior.dataset.action && !b.disabled && !b.hidden)
        ?? same.find(b => b.dataset.action === 'visibility') ?? this.#add
      next.focus({ preventScroll: true })
    }
  }

  #action(owner: WindowShares, source: Selection, action: string, label: string, run: () => void): HTMLButtonElement {
    const button = document.createElement('button')
    button.type = 'button'
    button.dataset.number = String(source.number)
    button.dataset.action = action
    button.title = label
    button.setAttribute('aria-label', label)
    button.addEventListener('click', event => {
      // A double-click can hit Show immediately after Hide, or the next
      // window's Stop button as the list contracts.
      if (event.detail > 1 && action !== 'move') return
      // Native pickers can reuse an ID after a stop and re-selection.
      if (owner !== this.#owner || !button.isConnected) return
      if (owner.windows.some(w => w.id === source.id && w.number === source.number)) run()
    })
    return button
  }
}
