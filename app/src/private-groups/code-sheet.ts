import { start, type Camera } from '@forgesworn/qr/camera'
import { renderQr } from '../qr.js'
import type { ExchangeCodec, FrameScanner, PasteCheck, Payload } from './contract.js'
import { COPY, copy, fill } from './copy.js'
import { button, h, liveRegion } from './dom.js'

/**
 * P9, the code exchange component, shared by every leg of P7 and P8 and by the
 * home pass in P2. It draws into a container the caller owns, so no dialog
 * opens over another.
 *
 * Rules kept here (spec section 7):
 *  - The QR canvas and the camera stop and clear whenever the page is hidden.
 *  - Pasted text is held in memory only: never in storage, a URL or saved
 *    state. It is wiped on completion, on `destroy`, and 30 minutes after the
 *    page was hidden (S2).
 *  - Under reduced motion the code does not advance by itself.
 *  - The QR is never rendered outside this component and never copied as an image.
 */
export type CodeSheetOptions = {
  codec: ExchangeCodec
  kind: Payload['kind']
  /** The other person's first name, for titles and labels. */
  name: string
  /** Show: the payload to display. Receive: omit. */
  payload?: Payload
  /** Together: screens are shown. Not together: text only. */
  together: boolean
  /** Receive: the label for the paste field, for example "Sam's reply". */
  pasteLabel?: string
  check?: (text: string) => PasteCheck
  /** Receive: called once with the whole payload text. */
  onPayload?: (text: string) => void
  /** Show: called when the person says the other side has it. */
  onShown?: () => void
  announce?: (text: string) => void
}

const WIPE_AFTER_HIDDEN_MS = 30 * 60 * 1000
const FRAME_MS = 400

export class CodeSheet {
  readonly el: HTMLElement
  readonly #options: CodeSheetOptions
  readonly #status = liveRegion('note')
  readonly #body = h('div', { class: 'pgSheetBody' })
  readonly #field = h('textarea', { rows: 3, autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', inputmode: 'text', 'data-pg-paste': '' })
  #view: 'primary' | 'text'
  #frames: string[] = []
  #index = 0
  #playing = true
  #timer: ReturnType<typeof setInterval> | undefined
  #wipe: ReturnType<typeof setTimeout> | undefined
  #camera: Camera | undefined
  #scanner: FrameScanner | undefined
  #canvas: HTMLCanvasElement | undefined
  #generation = 0
  #destroyed = false
  #announced = 0
  readonly #onVisibility = (): void => { if (document.visibilityState === 'visible') this.#resume(); else this.#hide() }

  constructor(options: CodeSheetOptions) {
    this.#options = options
    this.#view = options.together ? 'primary' : 'text'
    this.el = h('div', { class: 'pgSheet', 'data-pg-sheet': options.payload ? 'show' : 'receive' }, this.#body, this.#status)
    this.#field.addEventListener('input', () => this.#pasted())
    document.addEventListener('visibilitychange', this.#onVisibility)
    this.#render()
  }

  get #showing(): boolean { return !!this.#options.payload }
  get reducedMotion(): boolean { return window.matchMedia('(prefers-reduced-motion: reduce)').matches }

  #say(text: string): void { this.#status.textContent = text; this.#options.announce?.(text) }

  #render(): void {
    this.#stopMedia()
    const o = this.#options
    const generation = ++this.#generation
    this.#body.replaceChildren()
    if (this.#showing) {
      if (this.#view === 'primary') this.#renderShow(generation)
      else this.#renderCopy()
    } else if (this.#view === 'primary') this.#renderScan(generation)
    else this.#renderPaste()
    void o
  }

  // Show ---------------------------------------------------------------

  #renderShow(generation: number): void {
    const o = this.#options
    this.#frames = o.codec.frames(o.payload!)
    this.#index = 0
    const canvas = h('canvas', { 'data-pg-qr': '', role: 'img', 'aria-label': copy('C-P9-1', { name: o.name }), class: 'pgQr' })
    this.#canvas = canvas
    const progress = h('p', { class: 'note pgProgress', 'data-pg-progress': '' })
    const controls = h('div', { class: 'pgRow' })
    const draw = (): void => {
      if (generation !== this.#generation || !this.#canvas) return
      progress.textContent = this.#frames.length > 1 ? copy('C-P9-3', { i: this.#index + 1, n: this.#frames.length }) : ''
      void renderQr(canvas, this.#frames[this.#index], 512).catch(() => this.#say(COPY['C-P9-18']))
    }
    if (this.#frames.length > 1) {
      const play = button(COPY['C-P9-5a'], () => {
        this.#playing = !this.#playing
        play.textContent = this.#playing ? COPY['C-P9-5a'] : COPY['C-P9-5b']
      })
      const next = button(COPY['C-P9-5c'], () => { this.#playing = false; play.textContent = COPY['C-P9-5b']; this.#index = (this.#index + 1) % this.#frames.length; draw() })
      this.#playing = !this.reducedMotion
      if (!this.#playing) play.textContent = COPY['C-P9-5b']
      controls.append(play, next)
      if (this.#playing) this.#timer = setInterval(() => { if (this.#playing) { this.#index = (this.#index + 1) % this.#frames.length; draw() } }, FRAME_MS)
    }
    const instead = button(COPY['C-P9-6'], () => { this.#view = 'text'; this.#render(); this.#focusFirst() }, 'quiet', { 'data-pg-copy-instead': '' })
    const done = o.onShown ? button(COPY['C-P7-18'], () => o.onShown!(), 'primary', { 'data-pg-next': '' }) : undefined
    this.#body.append(
      h('h3', { class: 'pgSheetTitle' }, copy('C-P9-1', { name: o.name })),
      canvas, progress, controls,
      h('p', { class: 'note' }, COPY['C-P9-9']),
      h('div', { class: 'pgRow pgActions' }, instead, done),
    )
    draw()
  }

  #renderCopy(): void {
    const o = this.#options
    const copied = button(COPY['C-P7-13'], () => void this.#copyText(), 'primary', { 'data-pg-copy': '' })
    const back = o.together ? button(COPY['C-P9-16'], () => { this.#view = 'primary'; this.#render() }, 'quiet') : undefined
    const done = o.onShown ? button(COPY['C-P7-18'], () => o.onShown!(), '', { 'data-pg-next': '' }) : undefined
    this.#body.append(
      h('h3', { class: 'pgSheetTitle' }, copy('C-P9-1', { name: o.name })),
      h('p', { class: 'note' }, COPY['C-P7-1d']),
      h('div', { class: 'pgRow pgActions' }, copied, back, done),
    )
  }

  async #copyText(): Promise<void> {
    const text = `${COPY['C-P9-13']}\n\n${this.#options.payload!.text}`
    try { await navigator.clipboard.writeText(text); this.#say(COPY['C-P7-14']) } catch { this.#say(COPY['C-P9-18']) }
  }

  // Receive ------------------------------------------------------------

  #renderScan(generation: number): void {
    const o = this.#options
    const video = h('video', { playsinline: '', muted: '', class: 'pgVideo', 'aria-label': copy('C-P9-2', { name: o.name }) })
    const progress = h('p', { class: 'note pgProgress', role: 'status' }, COPY['C-P9-20'])
    this.#scanner = o.codec.scanner(o.kind)
    const paste = button(COPY['C-P9-7'], () => { this.#view = 'text'; this.#render(); this.#focusFirst() }, 'quiet')
    this.#body.append(h('h3', { class: 'pgSheetTitle' }, copy('C-P9-2', { name: o.name })), video, progress, h('div', { class: 'pgRow pgActions' }, paste))
    if (!navigator.mediaDevices?.getUserMedia) { this.#cameraDenied(); return }
    this.#camera = start(video, text => {
      if (generation !== this.#generation || !this.#scanner) return
      try {
        const whole = this.#scanner.read(text)
        const total = this.#scanner.total
        if (whole === undefined) {
          progress.textContent = copy('C-P9-4', { i: this.#scanner.received, n: total })
          this.#progressAnnounce(this.#scanner.received, total)
          return
        }
        this.#stopMedia()
        this.#say(copy('C-P9-17', { n: total }))
        this.#complete(whole)
      } catch {
        this.#stopMedia(); this.#say(COPY['C-P9-11'])
        progress.textContent = COPY['C-P9-11']
      }
    }, { interval: 180, maxSide: 1280, onError: () => { if (generation === this.#generation) this.#cameraDenied() } })
  }

  /** Polite announcements at 25, 50 and 75 per cent, not on every frame. */
  #progressAnnounce(received: number, total: number): void {
    const step = Math.floor((received / total) * 4)
    if (step > this.#announced && received < total) { this.#announced = step; this.#options.announce?.(copy('C-P9-4', { i: received, n: total })) }
  }

  #cameraDenied(): void {
    this.#view = 'text'
    this.#render()
    this.#say(COPY['C-P9-10'])
    this.#body.prepend(h('p', { class: 'note pgWarn', 'data-pg-camera-denied': '' }, COPY['C-P9-10']))
  }

  #renderPaste(): void {
    const o = this.#options
    const id = `pgPaste${Math.random().toString(36).slice(2, 8)}`
    this.#field.id = id
    const label = h('label', { for: id }, o.pasteLabel ?? COPY['C-P9-19'])
    const use = button(COPY['C-P9-8'], () => this.#pasted(true), 'primary', { 'data-pg-use': '' })
    const scan = o.together && typeof navigator.mediaDevices?.getUserMedia === 'function' ? button(COPY['C-P9-15'], () => { this.#view = 'primary'; this.#render() }, 'quiet') : undefined
    this.#body.append(
      h('h3', { class: 'pgSheetTitle' }, o.pasteLabel ?? COPY['C-P9-19']),
      h('div', { class: 'pgField' }, label, this.#field),
      h('p', { class: 'note' }, COPY['C-P7-1d']),
      h('div', { class: 'pgRow pgActions' }, use, scan),
    )
  }

  #pasted(explicit = false): void {
    const text = this.#field.value.trim()
    if (!text || !this.#options.check) { if (explicit && !text) this.#say(COPY['C-P9-18']); return }
    const result = this.#options.check(text)
    if (result.ok) { this.#complete(result.text); return }
    if (explicit || result.why !== 'incomplete') this.#say(COPY['C-P9-18'])
  }

  #complete(text: string): void {
    this.#field.value = ''
    clearTimeout(this.#wipe)
    this.#options.onPayload?.(text)
  }

  // Lifecycle -----------------------------------------------------------

  #stopMedia(): void {
    clearInterval(this.#timer); this.#timer = undefined
    this.#camera?.stop(); this.#camera = undefined
    this.#scanner?.close(); this.#scanner = undefined
    if (this.#canvas) { this.#canvas.width = this.#canvas.height = 0; this.#canvas = undefined }
  }

  #hide(): void {
    this.#generation++
    this.#stopMedia()
    // Only the pasted text may outlive a hide, and only for 30 minutes.
    clearTimeout(this.#wipe)
    this.#wipe = setTimeout(() => { this.#field.value = '' }, WIPE_AFTER_HIDDEN_MS)
  }

  #resume(): void {
    if (this.#destroyed) return
    clearTimeout(this.#wipe)
    if (this.#showing && this.#view === 'primary') this.#render()
    else if (!this.#showing && this.#view === 'primary') this.#renderIdleScan()
  }

  /** After a hide the partial scan is gone. The person starts it again on purpose. */
  #renderIdleScan(): void {
    this.#body.replaceChildren(
      h('h3', { class: 'pgSheetTitle' }, copy('C-P9-2', { name: this.#options.name })),
      h('div', { class: 'pgRow pgActions' }, button(COPY['C-P9-15'], () => this.#render(), 'primary'), button(COPY['C-P9-7'], () => { this.#view = 'text'; this.#render() }, 'quiet')),
    )
  }

  #focusFirst(): void {
    const target = this.#body.querySelector<HTMLElement>('textarea, [data-pg-copy], [data-pg-copy-instead]')
    target?.focus({ preventScroll: false })
  }

  /** Focus for a freshly opened leg: Copy instead in Show mode, the field in Paste mode. */
  focus(): void {
    const target = this.#body.querySelector<HTMLElement>(this.#showing ? '[data-pg-copy-instead], [data-pg-copy]' : 'textarea, button')
    target?.focus()
  }

  destroy(): void {
    this.#destroyed = true
    document.removeEventListener('visibilitychange', this.#onVisibility)
    this.#stopMedia(); clearTimeout(this.#wipe)
    this.#field.value = ''
    this.el.remove()
  }

  /** The text of the paste field, for tests of the memory-only rule. */
  get hasPastedText(): boolean { return this.#field.value.length > 0 }
}

export { fill }
