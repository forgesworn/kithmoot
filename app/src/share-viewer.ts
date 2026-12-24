import type { AnnotationPoint, ScreenAnnotation } from '../../src/signal.js'
import { clampToPicture, mayBeginStroke } from './share-draw-input.js'
import { markLegendEntries } from './share-mark-legend.js'
import { ShareMarks, type LiveMark, type MarkAuthor } from './share-marks.js'

/** A stroke still being drawn on this device: not yet a `LiveMark` - it has
 *  no stroke id and has gone nowhere - but shown exactly like one, at full
 *  strength, while a finger or a pointer is still down. Its colour is
 *  resolved the same clash-aware way as everybody else's, via
 *  `ShareMarks.colourFor`. */
interface PendingMark { points: AnnotationPoint[]; author: MarkAuthor; color: string }

/** Paint live strokes and one fading colour legend entry per author. */
function paintMarks(canvas: HTMLCanvasElement, marks: LiveMark[], pending?: PendingMark): void {
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.clearRect(0, 0, canvas.width, canvas.height)
  const paintStroke = (points: AnnotationPoint[], alpha: number, color: string) => {
    if (points.length < 2 || alpha <= 0) return
    ctx.globalAlpha = alpha
    ctx.beginPath(); ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.lineWidth = Math.max(3, canvas.width / 260)
    ctx.strokeStyle = color; ctx.shadowColor = 'rgb(0 0 0 / 75%)'; ctx.shadowBlur = ctx.lineWidth
    ctx.moveTo(points[0]!.x * canvas.width, points[0]!.y * canvas.height)
    for (const point of points.slice(1)) ctx.lineTo(point.x * canvas.width, point.y * canvas.height)
    ctx.stroke(); ctx.shadowBlur = 0
  }
  for (const mark of marks) paintStroke(mark.annotation.points ?? [], mark.alpha, mark.color)
  if (pending) paintStroke(pending.points, 1, pending.color)
  const legend = markLegendEntries(marks, pending)
  canvas.dataset.legend = JSON.stringify(legend)
  const fontSize = Math.max(11, Math.min(16, Math.round(canvas.width / 70)))
  ctx.font = `${fontSize}px sans-serif`
  ctx.textBaseline = 'middle'
  const rowHeight = fontSize + 14
  let x = 8, y = canvas.height - rowHeight - 8
  for (const entry of legend) {
    let label = entry.label || 'Guest'
    const maxWidth = Math.max(20, Math.min(260, canvas.width - 40))
    if (ctx.measureText(label).width > maxWidth) {
      while (label.length > 1 && ctx.measureText(label + '…').width > maxWidth) label = label.slice(0, -1)
      label += '…'
    }
    const width = ctx.measureText(label).width + 32
    if (x > 8 && x + width > canvas.width - 8) { x = 8; y -= rowHeight + 4 }
    ctx.globalAlpha = entry.alpha
    ctx.fillStyle = 'rgb(0 0 0 / 75%)'
    ctx.fillRect(x, y, width, rowHeight)
    ctx.fillStyle = entry.color
    ctx.fillRect(x + 8, y + rowHeight / 2 - 4, 8, 8)
    ctx.fillStyle = '#fff'
    ctx.fillText(label, x + 24, y + rowHeight / 2)
    x += width + 6
  }
  ctx.globalAlpha = 1
}

/** Who is currently showing on a marks canvas, as a data attribute: the same
 *  introspection `data-strokes` and `data-zoom` already give a test, for the
 *  one thing a screenshot cannot answer reliably - whose stroke is which
 *  colour, and what its chip says. Nothing here a person ever reads. */
function authorsData(marks: LiveMark[]): string {
  return JSON.stringify(marks.map(mark => ({ strokeId: mark.annotation.strokeId, label: mark.author.label, color: mark.color })))
}

/** A second, muted view of a live track. Closing it never stops the call's track. */
export interface ShareSource {
  id: string
  track?: MediaStreamTrack
  title: string
  /** `direct`: a private chat, whose call is with the person rather than in a room. */
  origin?: { roomId: string; callId?: string; roomName: string; direct?: boolean; projectName?: string }
  owner?: { participant: string; device: string; name: string }
  camera?: MediaStreamTrack
  speaking?: boolean
  status?: 'live' | 'reconnecting' | 'ended' | 'left'
}

interface Viewer {
  source: () => ShareSource | undefined
  returnFocus?: HTMLElement
  dialog?: HTMLDialogElement
  popup?: Window
  cameraDevice?: string
  dispose?: () => void
}

/** Credited to nobody in particular - only reached if a caller never
 *  supplies `author`, which every real caller in main.ts does. */
const UNKNOWN_AUTHOR: MarkAuthor = { key: '', label: '' }

export interface ShareViewerOptions {
  onAnnotation?: (annotation: ScreenAnnotation, source?: ShareSource) => void
  /** Drawings reach the others. Without this, Draw is not offered. */
  canDraw?: () => boolean
  /** Who to credit this device's own strokes to: the same identity shown
   *  for this person everywhere else, resolved fresh for every stroke in
   *  case a name arrives or changes mid-room. */
  author?: () => MarkAuthor
}

export class ShareViewer {
  readonly #opts: ShareViewerOptions
  readonly #viewers = new Set<Viewer>()
  /** Every mark on every share this page knows of, fading as they age.
   *  Shared by the expanded viewer and by every preview overlay. */
  readonly #marks = new ShareMarks()

  constructor(opts: ShareViewerOptions = {}) { this.#opts = opts }

  /** This device's own strokes and clears are credited to whoever
   *  `ShareViewerOptions.author` says this device is. */
  #myAuthor(): MarkAuthor {
    return this.#opts.author?.() ?? UNKNOWN_AUTHOR
  }

  /** Apply a stroke received from another room device, crediting it to
   *  whoever the caller says drew it. */
  receive(annotation: ScreenAnnotation, author: MarkAuthor): void {
    this.#marks.remember(annotation, author)
  }

  draw(annotation: ScreenAnnotation): void {
    this.#marks.remember(annotation, this.#myAuthor())
    this.#opts.onAnnotation?.(annotation)
  }

  /** Painting data for an OS compositor overlay. It receives no room or author identity. */
  watchMarks(shareId: () => string | undefined, paint: (marks: { points: AnnotationPoint[]; color: string; alpha: number }[]) => void): () => void {
    const refresh = () => {
      const id = shareId()
      paint(id ? this.#marks.alive(id).slice(-100).map(mark => ({ points: mark.annotation.points ?? [], color: mark.color, alpha: mark.alpha })) : [])
    }
    const stop = this.#marks.subscribe(refresh)
    refresh()
    return stop
  }

  areaOverlay(canvas: HTMLCanvasElement, shareId: () => string | undefined): () => void {
    const paint = () => {
      const id = shareId()
      const rect = canvas.getBoundingClientRect()
      canvas.width = Math.max(1, Math.round(rect.width))
      canvas.height = Math.max(1, Math.round(rect.height))
      paintMarks(canvas, id ? this.#marks.alive(id) : [])
    }
    const observer = new ResizeObserver(paint)
    observer.observe(canvas)
    const unsubscribe = this.#marks.subscribe(paint)
    paint()
    return () => { observer.disconnect(); unsubscribe() }
  }

  /**
   * Paint the marks for a share over a preview of it, wherever that preview
   * is: the sharer's own tile above all, because a mark is drawn for the
   * person sharing and they never open a viewer on their own screen. The
   * canvas sits over the video's picture, letterboxing and all, and is
   * hidden while there is nothing to show. Returns a function that takes
   * the overlay away again.
   */
  overlay(video: HTMLVideoElement, shareId: () => string | undefined): () => void {
    const doc = video.ownerDocument
    const canvas = doc.createElement('canvas')
    canvas.className = 'shareMarks'
    canvas.setAttribute('aria-hidden', 'true')
    canvas.hidden = true
    video.after(canvas)
    const paint = () => {
      const parent = video.parentElement
      if (!parent || !video.isConnected) { canvas.hidden = true; return }
      const id = shareId()
      const marks = id ? this.#marks.alive(id) : []
      canvas.dataset.strokes = String(marks.length)
      canvas.dataset.authors = authorsData(marks)
      if (marks.length === 0) { canvas.dataset.legend = '[]'; canvas.hidden = true; return }
      if (doc.defaultView?.getComputedStyle(parent).position === 'static') parent.style.position = 'relative'
      // The picture inside the element, under object-fit: contain.
      const box = video.getBoundingClientRect(), outer = parent.getBoundingClientRect()
      const frameWidth = video.videoWidth || 16, frameHeight = video.videoHeight || 9
      const scale = Math.min(box.width / frameWidth, box.height / frameHeight)
      const width = Math.max(1, Math.round(frameWidth * scale)), height = Math.max(1, Math.round(frameHeight * scale))
      canvas.style.left = `${box.left - outer.left + (box.width - width) / 2}px`
      canvas.style.top = `${box.top - outer.top + (box.height - height) / 2}px`
      canvas.style.width = `${width}px`; canvas.style.height = `${height}px`
      if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height }
      canvas.hidden = false
      paintMarks(canvas, marks)
    }
    const unsubscribe = this.#marks.subscribe(paint)
    const size = new ResizeObserver(paint); size.observe(video)
    video.addEventListener('loadedmetadata', paint)
    paint()
    return () => { unsubscribe(); size.disconnect(); video.removeEventListener('loadedmetadata', paint); canvas.remove() }
  }

  open(source: () => ShareSource | undefined, returnFocus?: HTMLElement): void {
    // An inline viewer is modal; independent popouts keep their own source,
    // zoom and drawing state when another share is opened.
    this.closeInline()
    const view: Viewer = { source, returnFocus }
    this.#viewers.add(view)
    const dialog = document.createElement('dialog')
    dialog.className = 'shareViewer'
    dialog.setAttribute('aria-label', 'Screen-share viewer')
    document.body.append(dialog)
    view.dialog = dialog
    dialog.addEventListener('close', () => { if (view.dialog === dialog) this.#closeView(view) })
    const content = document.createElement('div'); content.className = 'shareViewerContent'; dialog.append(content)
    view.dispose = this.#mount(content, false, view)
    dialog.showModal()
  }

  /** The sharer's camera can be visible independently of the gallery. */
  showsCamera(device: string): boolean {
    for (const view of this.#viewers) if (view.cameraDevice === device) return true
    return false
  }

  close(): void {
    for (const view of [...this.#viewers]) this.#closeView(view)
  }

  /** Room navigation dismisses a modal; separate call-owned windows remain. */
  closeInline(): void {
    for (const view of [...this.#viewers]) if (view.dialog) this.#closeView(view)
  }

  /** Call teardown also forgets live marks before another call can own them. */
  endCall(): void {
    this.close()
    this.#marks.clear()
  }

  #closeView(view: Viewer): void {
    if (!this.#viewers.has(view)) return
    this.#viewers.delete(view)
    view.dispose?.()
    view.dispose = undefined
    const dialog = view.dialog
    view.dialog = undefined
    dialog?.remove()
    const popup = view.popup
    view.popup = undefined
    if (popup && !popup.closed) popup.close()
    if (view.returnFocus?.isConnected) view.returnFocus.focus({ preventScroll: true })
  }

  #popOut(notice: HTMLElement, view: Viewer): void {
    const popup = window.open('', '', 'popup,width=1100,height=760,resizable=yes,scrollbars=no')
    if (!popup) { notice.textContent = 'The pop-out was blocked. Allow pop-ups for this site, or use fullscreen here.'; return }
    view.dispose?.()
    const dialog = view.dialog
    view.dialog = undefined
    dialog?.remove()
    view.popup = popup
    const doc = popup.document
    doc.title = 'KithMoot screen share'
    doc.documentElement.lang = document.documentElement.lang || 'en'
    for (const sheet of document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')) {
      const link = doc.createElement('link'); link.rel = 'stylesheet'; link.href = sheet.href; doc.head.append(link)
    }
    // Vite injects development CSS as style nodes; production uses the links above.
    for (const style of document.querySelectorAll('style[data-vite-dev-id]')) doc.head.append(style.cloneNode(true))
    doc.body.className = 'sharePopup'
    const host = doc.createElement('main'); host.className = 'shareViewer'; doc.body.append(host)
    view.dispose = this.#mount(host, true, view)
  }

  #mount(host: HTMLElement, popped: boolean, view: Viewer): () => void {
    const doc = host.ownerDocument
    const win = doc.defaultView!
    const bar = doc.createElement('div'); bar.className = 'shareViewerBar'
    const title = doc.createElement('h2'); title.textContent = 'Screen share'; bar.append(title)
    const controls = doc.createElement('div'); controls.className = 'shareViewerControls'; bar.append(controls)
    const viewport = doc.createElement('div'); viewport.className = 'shareViewport'; viewport.tabIndex = 0
    viewport.setAttribute('aria-label', 'Shared screen. Use plus and minus to zoom, arrow keys to pan, and zero to fit.')
    const stage = doc.createElement('div'); stage.className = 'shareStage'
    const video = doc.createElement('video'); video.autoplay = true; video.muted = true; video.playsInline = true
    const lastFrame = doc.createElement('canvas'); lastFrame.className = 'shareLastFrame'
    lastFrame.hidden = true; lastFrame.setAttribute('aria-hidden', 'true')
    const canvas = doc.createElement('canvas'); canvas.className = 'shareAnnotations'; canvas.setAttribute('aria-hidden', 'true')
    stage.append(video, lastFrame, canvas); viewport.append(stage)
    const ownerCamera = doc.createElement('aside'); ownerCamera.className = 'shareOwnerCamera'
    const cameraVideo = doc.createElement('video'); cameraVideo.autoplay = true; cameraVideo.muted = true; cameraVideo.playsInline = true
    const ownerName = doc.createElement('span'); ownerName.className = 'shareOwnerName'
    const cameraFallback = doc.createElement('span'); cameraFallback.className = 'shareCameraFallback'; cameraFallback.textContent = 'Camera off'
    ownerCamera.append(cameraVideo, cameraFallback, ownerName); viewport.append(ownerCamera)
    const notice = doc.createElement('p'); notice.className = 'shareViewerNotice'; notice.setAttribute('role', 'status')
    host.append(bar, viewport, notice)
    let track: MediaStreamTrack | undefined
    let shareId: string | undefined
    let camera: MediaStreamTrack | undefined
    let showCamera = true
    let zoom = 1, x = 0, y = 0, width = 0, height = 0
    let dragging: { id: number; x: number; y: number } | undefined
    let drawing = false
    let stroke: AnnotationPoint[] | undefined
    let lastStrokeSent = 0
    const flushStroke = () => {
      const current = view.source()
      const shareId = current?.id
      if (!shareId || !stroke || stroke.length < 2) return
      const annotation: ScreenAnnotation = { op: 'stroke', shareId, strokeId: crypto.randomUUID(), points: [...stroke] }
      this.#marks.remember(annotation, this.#myAuthor())
      this.#opts.onAnnotation?.(annotation, current)
      stroke = [stroke.at(-1)!]
      lastStrokeSent = performance.now()
    }
    const fingers = new Map<number, { x: number; y: number }>()
    let pinchDistance = 0
    const makeButton = (label: string, action: () => void) => {
      const button = doc.createElement('button'); button.type = 'button'; button.textContent = label
      button.addEventListener('click', action); controls.append(button); return button
    }
    // On a touch screen a drag with Draw off pans or does nothing, which reads
    // as "I can't draw", so the hint says where drawing starts.
    const touchScreen = win.matchMedia?.('(pointer: coarse)').matches ?? false
    const mayDraw = this.#opts.canDraw?.() ?? true
    const idleHint = () => touchScreen && mayDraw
      ? 'Tap Draw to draw on the screen. Pinch or use + and − to zoom. Drag to move around.'
      : 'Scroll or use + and − to zoom. Drag to move around.'
    const out = makeButton('−', () => setZoom(zoom / 1.25)); out.setAttribute('aria-label', 'Zoom out')
    const amount = doc.createElement('output'); amount.setAttribute('aria-label', 'Zoom level'); controls.append(amount)
    const into = makeButton('+', () => setZoom(zoom * 1.25)); into.setAttribute('aria-label', 'Zoom in')
    const fit = makeButton('Fit to screen', () => { x = 0; y = 0; setZoom(1) })
    const draw = makeButton('Draw', () => {
      drawing = !drawing
      draw.setAttribute('aria-pressed', String(drawing))
      viewport.classList.toggle('drawing', drawing)
      notice.textContent = drawing ? 'Draw on the shared screen. Everyone sees your drawing as you move. Marks fade after a couple of seconds.' : idleHint()
    })
    draw.setAttribute('aria-pressed', 'false'); draw.classList.add('shareDrawButton')
    draw.hidden = !mayDraw
    const clear = makeButton('Clear marks', () => {
      const current = view.source()
      const shareId = current?.id
      if (!shareId) return
      const annotation: ScreenAnnotation = { op: 'clear', shareId, strokeId: '' }
      this.#marks.remember(annotation, this.#myAuthor()); this.#opts.onAnnotation?.(annotation, current)
    })
    clear.hidden = !mayDraw
    const cameraToggle = makeButton('Hide camera', () => { showCamera = !showCamera; refresh() })
    cameraToggle.setAttribute('aria-pressed', 'true')
    const cameraSize = doc.createElement('input'); cameraSize.type = 'range'; cameraSize.min = '120'; cameraSize.max = '320'; cameraSize.value = '200'
    cameraSize.setAttribute('aria-label', 'Sharer camera size')
    cameraSize.addEventListener('input', () => ownerCamera.style.setProperty('--share-camera-width', `${cameraSize.value}px`))
    controls.append(cameraSize)
    const fullscreen = makeButton('Fullscreen', () => {
      const request = doc.fullscreenElement ? doc.exitFullscreen() : host.requestFullscreen?.()
      if (!request) { notice.textContent = 'Fullscreen is unavailable in this browser. The viewer still fills this window.'; return }
      void request.catch(() => { notice.textContent = 'Fullscreen could not open. You can still zoom or pop out the share.' })
    })
    if (!doc.fullscreenEnabled) fullscreen.hidden = true
    if (!popped) makeButton('Pop out', () => this.#popOut(notice, view))
    const close = makeButton('Close', () => this.#closeView(view)); close.setAttribute('aria-label', 'Close screen-share viewer')
    host.addEventListener('keydown', event => {
      if (event.key === 'Escape' && popped && !doc.fullscreenElement) { event.preventDefault(); this.#closeView(view) }
    })
    const renderAnnotations = () => {
      const current = view.source()
      const picture = pictureSize()
      const ratio = picture.width && picture.height ? picture.width / picture.height : 16 / 9
      const pixelWidth = Math.max(640, Math.min(1920, picture.width || 1280))
      const pixelHeight = Math.round(pixelWidth / ratio)
      if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) { canvas.width = pixelWidth; canvas.height = pixelHeight }
      const marks = current ? this.#marks.alive(current.id) : []
      const author = this.#myAuthor()
      const pending = stroke && current ? { points: stroke, author, color: this.#marks.colourFor(current.id, author.key) } : undefined
      paintMarks(canvas, marks, pending)
      canvas.dataset.strokes = String(marks.length)
      canvas.dataset.authors = authorsData(marks)
      clear.disabled = !current
    }
    const paint = () => {
      const vw = viewport.clientWidth, vh = viewport.clientHeight
      const picture = pictureSize()
      const ratio = picture.width && picture.height ? picture.width / picture.height : 16 / 9
      width = Math.min(vw, vh * ratio); height = width / ratio
      const limitX = Math.max(0, (width * zoom - vw) / 2), limitY = Math.max(0, (height * zoom - vh) / 2)
      x = Math.max(-limitX, Math.min(limitX, x)); y = Math.max(-limitY, Math.min(limitY, y))
      stage.style.width = `${width}px`; stage.style.height = `${height}px`
      stage.style.transform = `translate(${x}px, ${y}px) scale(${zoom})`
      viewport.dataset.zoom = String(zoom)
      viewport.classList.toggle('zoomed', zoom > 1)
      amount.textContent = `${Math.round(zoom * 100)}%`
      fullscreen.textContent = doc.fullscreenElement ? 'Exit fullscreen' : 'Fullscreen'
      out.disabled = zoom <= 1 || !track; into.disabled = zoom >= 8 || !track; fit.disabled = !track
      draw.disabled = !track
      renderAnnotations()
    }
    const setZoom = (value: number) => { zoom = Math.max(1, Math.min(8, value)); paint() }
    viewport.addEventListener('pointerdown', event => {
      if (event.button !== 0) return
      if (drawing && track) {
        const rect = stage.getBoundingClientRect()
        // One pointer owns a stroke at a time, and a press must land on the
        // picture itself: in portrait it is a band inside a tall viewport.
        if (!mayBeginStroke(rect, event.clientX, event.clientY, event.pointerId, stroke ? dragging?.id : undefined)) {
          if (stroke) event.preventDefault()
          return
        }
        stroke = [clampToPicture(rect, event.clientX, event.clientY)]
        lastStrokeSent = 0
        dragging = { id: event.pointerId, x: 0, y: 0 }
        viewport.setPointerCapture(event.pointerId); event.preventDefault(); viewport.focus(); renderAnnotations(); return
      }
      fingers.set(event.pointerId, { x: event.clientX, y: event.clientY })
      if (fingers.size === 2) {
        const [a, b] = [...fingers.values()]
        pinchDistance = Math.hypot(a!.x - b!.x, a!.y - b!.y); dragging = undefined
      } else if (zoom > 1) dragging = { id: event.pointerId, x: event.clientX - x, y: event.clientY - y }
      viewport.setPointerCapture(event.pointerId); event.preventDefault(); viewport.focus()
    })
    viewport.addEventListener('pointermove', event => {
      if (drawing && stroke && dragging?.id === event.pointerId) {
        const rect = stage.getBoundingClientRect()
        const point = clampToPicture(rect, event.clientX, event.clientY)
        const last = stroke.at(-1)!
        if (stroke.length < 128 && Math.hypot(point.x - last.x, point.y - last.y) > 0.002) stroke.push(point)
        if (performance.now() - lastStrokeSent >= 50 || stroke.length >= 128) flushStroke()
        renderAnnotations(); return
      }
      if (fingers.has(event.pointerId)) fingers.set(event.pointerId, { x: event.clientX, y: event.clientY })
      if (fingers.size === 2) {
        const [a, b] = [...fingers.values()]
        const distance = Math.hypot(a!.x - b!.x, a!.y - b!.y)
        if (pinchDistance > 0 && distance > 0) setZoom(zoom * distance / pinchDistance)
        pinchDistance = distance; return
      }
      if (!dragging || event.pointerId !== dragging.id) return
      x = event.clientX - dragging.x; y = event.clientY - dragging.y; paint()
    })
    const finishStroke = () => {
      if (drawing && stroke) {
        flushStroke()
        stroke = undefined
        renderAnnotations()
      }
      fingers.clear(); dragging = undefined; pinchDistance = 0
    }
    const stopDragging = (event: PointerEvent) => {
      if (dragging?.id !== event.pointerId && !fingers.has(event.pointerId)) return
      finishStroke()
    }
    viewport.addEventListener('pointerup', stopDragging); viewport.addEventListener('pointercancel', stopDragging)
    // iOS WebKit has shipped pointer-capture cases where the final event is
    // retargeted outside the capturing element. Listening at the window as
    // well means lifting a finger still publishes the completed line; the
    // viewport listener runs first in ordinary browsers and makes this a
    // harmless no-op there.
    win.addEventListener('pointerup', stopDragging); win.addEventListener('pointercancel', stopDragging)
    const stopTouch = (event: TouchEvent) => { if (event.touches.length === 0 && stroke) finishStroke() }
    win.addEventListener('touchend', stopTouch); win.addEventListener('touchcancel', stopTouch)
    viewport.addEventListener('wheel', event => { event.preventDefault(); setZoom(zoom * (event.deltaY < 0 ? 1.1 : 1 / 1.1)) }, { passive: false })
    viewport.addEventListener('keydown', event => {
      if (event.key === '+' || event.key === '=') setZoom(zoom * 1.25)
      else if (event.key === '-') setZoom(zoom / 1.25)
      else if (event.key === '0') { x = 0; y = 0; setZoom(1) }
      else if (event.key === 'ArrowLeft') { x += 50; paint() }
      else if (event.key === 'ArrowRight') { x -= 50; paint() }
      else if (event.key === 'ArrowUp') { y += 50; paint() }
      else if (event.key === 'ArrowDown') { y -= 50; paint() }
      else return
      event.preventDefault()
    })
    const pictureSize = () => lastFrame.hidden
      ? { width: video.videoWidth, height: video.videoHeight } : lastFrame
    const hasFrame = () => video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.videoWidth > 0 && video.videoHeight > 0
    const reconnectingPicture = 'Screen sharing is reconnecting. Showing the last received frame.'
    const setNotice = (text: string) => { if (notice.textContent !== text) notice.textContent = text }
    const liveNotice = () => `${idleHint()} Fit to screen resets the view.`
    const clearLastFrame = () => {
      if (lastFrame.hidden) return
      lastFrame.hidden = true
      lastFrame.width = lastFrame.height = 0
    }
    const holdLastFrame = () => {
      if (!hasFrame()) return
      const context = lastFrame.getContext('2d')
      if (!context) return
      const scale = Math.min(1, 1920 / Math.max(video.videoWidth, video.videoHeight))
      lastFrame.width = Math.max(1, Math.round(video.videoWidth * scale))
      lastFrame.height = Math.max(1, Math.round(video.videoHeight * scale))
      try { context.drawImage(video, 0, 0, lastFrame.width, lastFrame.height) }
      catch { clearLastFrame(); return }
      lastFrame.hidden = false
    }
    const revealLiveFrame = () => {
      if (!hasFrame()) return
      clearLastFrame()
      if (notice.textContent === reconnectingPicture) setNotice(liveNotice())
    }
    const refresh = () => {
      if (popped && win.closed) { this.#closeView(view); return }
      const current = view.source()
      const ended = current?.status === 'ended' || current?.status === 'left'
      const next = !ended && current?.track?.readyState === 'live' ? current.track : undefined
      const canHold = current?.id === shareId && (next || current?.status === 'reconnecting')
      if (!canHold) clearLastFrame()
      if (next !== track || current?.id !== shareId) {
        // Keep the last picture of this share until the new track decodes.
        // The share ending or changing identity clears it immediately.
        if (canHold && track) holdLastFrame()
        shareId = current?.id
        track = next
        video.srcObject = next ? new MediaStream([next]) : null
        if (next) {
          if (lastFrame.hidden) setNotice(liveNotice())
          void video.play().catch(() => {
            if (track === next && lastFrame.hidden) setNotice('Press the shared screen to start its video.')
          })
        }
      }
      if (track) revealLiveFrame()
      if (!lastFrame.hidden) setNotice(reconnectingPicture)
      else if (!next) setNotice(endedNotice(current))
      if (current) {
        title.textContent = current.title
        if (popped) doc.title = `${current.title} — KithMoot`
        host.dataset.originRoom = current.origin?.roomId ?? ''
        host.dataset.shareOwner = current.owner?.participant ?? ''
        host.dataset.shareDevice = current.owner?.device ?? ''
      }
      view.cameraDevice = next && showCamera ? current?.owner?.device : undefined
      const nextCamera = next && showCamera && current?.camera?.readyState === 'live' ? current.camera : undefined
      if (nextCamera !== camera) {
        camera = nextCamera
        cameraVideo.srcObject = camera ? new MediaStream([camera]) : null
        if (camera) void cameraVideo.play().catch(() => {})
      }
      ownerCamera.hidden = !showCamera || !current?.owner
      cameraVideo.hidden = !camera
      cameraFallback.hidden = !!camera
      cameraFallback.textContent = next ? 'Camera off' : 'Share ended'
      ownerName.textContent = current?.owner?.name ?? ''
      ownerCamera.classList.toggle('speaking', !!current?.speaking)
      cameraToggle.hidden = cameraSize.hidden = !current?.owner
      cameraToggle.textContent = showCamera ? 'Hide camera' : 'Show camera'
      cameraToggle.setAttribute('aria-pressed', String(showCamera))
      cameraSize.disabled = !showCamera
      paint()
    }
    video.addEventListener('loadedmetadata', paint)
    video.addEventListener('loadeddata', () => { revealLiveFrame(); paint() })
    doc.addEventListener('fullscreenchange', paint)
    viewport.addEventListener('click', () => { if (track) void video.play().catch(() => {}) })
    const size = new ResizeObserver(paint); size.observe(viewport)
    const pageGone = () => { if (popped && view.popup === win) this.#closeView(view) }
    if (popped) win.addEventListener('pagehide', pageGone)
    const timer = window.setInterval(refresh, 250)
    const unsubscribe = this.#marks.subscribe(renderAnnotations)
    refresh()
    return () => {
      unsubscribe(); win.removeEventListener('pagehide', pageGone)
      win.removeEventListener('pointerup', stopDragging); win.removeEventListener('pointercancel', stopDragging)
      win.removeEventListener('touchend', stopTouch); win.removeEventListener('touchcancel', stopTouch)
      window.clearInterval(timer); size.disconnect(); doc.removeEventListener('fullscreenchange', paint); video.pause(); video.srcObject = null
      clearLastFrame()
      cameraVideo.pause(); cameraVideo.srcObject = null
    }
  }
}

function endedNotice(source: ShareSource | undefined): string {
  if (source?.status === 'left') return 'The sharer has left the call.'
  if (source?.status === 'ended') return 'Screen sharing has ended.'
  return 'Screen sharing has stopped or is reconnecting.'
}
