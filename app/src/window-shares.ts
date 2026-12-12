import type { DesktopRedaction } from './redaction.js'

const WIDTH = 1920
const HEIGHT = 1080
const LIMIT = 4
/** The old clock's rate, kept for the floor and for repeating a still picture. */
const INTERVAL = 1000 / 24
/**
 * New pictures go out at most this often on average: a little more than 24
 * a second, so a window sending 24 a second (the Wayland helper's rate) never
 * falls behind and waits.
 */
const GAP = 41
/**
 * Up to half a turn may be saved, so a frame that comes a little early,
 * after one that came late, still goes at once.
 */
const BURST = 1.5
/** A still picture is repeated at the old rate; timers run a little early or late. */
const REPEAT = INTERVAL * 0.75

type FrameCallbackVideo = HTMLVideoElement & {
  requestVideoFrameCallback?: (callback: () => void) => number
  cancelVideoFrameCallback?: (handle: number) => void
}
type Picture = {
  track: MediaStreamTrack
  video: FrameCallbackVideo
  listening: AbortController
  frameCallback?: number
  number: number
  hidden: boolean
  available: boolean
}

/**
 * Combine independently selected windows into the call's single screen track.
 *
 * A window's new frame is painted as soon as the pace allows (about 24 new
 * pictures a second, as before), rather than at the next tick of a fixed
 * clock, so it no longer waits up to a twenty-fourth of a second to go out. `requestVideoFrameCallback` says
 * when a frame has arrived; where it is missing or silent (a browser page
 * that is not rendering), a 24 a second tick does what the old clock did, so
 * nothing paints less often than before. Every picture sent, a repeat of a
 * still one included, is painted by `#paint`, which checks hiding, boxes and
 * each window again.
 */
export class WindowShares {
  readonly #canvas = document.createElement('canvas')
  readonly #pictures = new Map<string, Picture>()
  readonly track: MediaStreamTrack
  readonly #context: CanvasRenderingContext2D
  readonly #timer: ReturnType<typeof setInterval>
  #stopped = false
  #nextNumber = 1
  #changeQueued = false
  /** Turns to send a new picture; one is earned every GAP, up to BURST. */
  #turns = BURST
  #turnsAt = 0
  #pending: ReturnType<typeof setTimeout> | undefined
  #lastPaint = -Infinity
  #lastFrame = -Infinity
  /** Frames the windows had delivered at the last paint, where the browser counts them. */
  #paintedFrames = 0
  /** Whether the last paint blanked the whole share. */
  #blank = false

  constructor(
    private readonly redaction: Pick<DesktopRedaction, 'hidden' | 'anyOn' | 'onPaint' | 'onChange'>,
    private readonly changed: () => void,
    private readonly verifyWindowSurface: boolean,
  ) {
    this.#canvas.width = WIDTH
    this.#canvas.height = HEIGHT
    this.#context = this.#canvas.getContext('2d')!
    this.#paint()
    this.track = this.#canvas.captureStream(24).getVideoTracks()[0]!
    // Hiding the share, and a box being switched on or off, paint at once,
    // unpaced. A box only moving changes nothing here: any box that is on
    // blanks the whole share.
    const removePaintListener = this.redaction.onPaint(() => this.#paint())
    const removeChangeListener = this.redaction.onChange(() => { if (this.#covered() !== this.#blank) this.#paint() })
    const stop = this.track.stop.bind(this.track)
    this.track.stop = () => {
      if (this.#stopped) return
      this.#stopped = true
      clearInterval(this.#timer)
      clearTimeout(this.#pending)
      this.#pending = undefined
      removePaintListener()
      removeChangeListener()
      if (this.size > 0) this.#notifyChanged()
      for (const picture of this.#pictures.values()) this.#release(picture)
      this.#pictures.clear()
      stop()
    }
    this.#timer = setInterval(() => this.#tick(), INTERVAL)
  }

  get ids(): string[] { return [...this.#pictures.keys()] }
  get windows(): readonly { id: string; number: number; hidden: boolean; available: boolean }[] {
    return [...this.#pictures].map(([id, picture]) => ({
      id,
      number: picture.number,
      hidden: picture.hidden,
      available: this.#isAvailable(picture),
    }))
  }
  get size(): number { return this.#pictures.size }
  get canAdd(): boolean { return !this.#stopped && this.size < LIMIT }

  add({ id, track }: { id: string; track: MediaStreamTrack }): boolean {
    if (!this.canAdd || this.#pictures.has(id) || track.readyState !== 'live') return false
    const video: FrameCallbackVideo = document.createElement('video')
    video.muted = true
    video.playsInline = true
    video.srcObject = new MediaStream([track])
    const picture: Picture = {
      track, video, listening: new AbortController(),
      number: this.#nextNumber++, hidden: false, available: false,
    }
    this.#pictures.set(id, picture)
    const signal = picture.listening.signal
    track.addEventListener('ended', () => this.remove(id), { once: true, signal })
    // A window that stops sending leaves its last picture in the element:
    // stop drawing it now rather than at the next repeat.
    track.addEventListener('mute', () => this.#paint(), { signal })
    track.addEventListener('unmute', () => this.#request(), { signal })
    void video.play().catch(() => { if (this.#pictures.get(id) === picture) this.remove(id) })
    this.#watch(picture)
    this.#paint(true)
    return true
  }

  setHidden(id: string, hidden: boolean): void {
    const picture = this.#pictures.get(id)
    if (!picture || picture.hidden === hidden) return
    picture.hidden = hidden
    this.#paint(true)
  }

  moveEarlier(id: string): void {
    const entries = [...this.#pictures]
    const index = entries.findIndex(([key]) => key === id)
    if (index < 1) return
    const earlier = entries[index - 1]!
    entries[index - 1] = entries[index]!
    entries[index] = earlier
    this.#pictures.clear()
    for (const [key, picture] of entries) this.#pictures.set(key, picture)
    this.#paint(true)
  }

  removeLast(): void {
    const id = this.ids.at(-1)
    if (id !== undefined) this.remove(id)
  }

  remove(id: string): void {
    const picture = this.#pictures.get(id)
    if (!picture) return
    this.#pictures.delete(id)
    this.#release(picture)
    this.#paint(true)
    if (this.size === 0) {
      this.track.stop()
      this.track.dispatchEvent(new Event('ended'))
    }
  }

  #notifyChanged(): void {
    if (this.#changeQueued) return
    this.#changeQueued = true
    // Let controls read the completed state after the paint and its caller finish.
    queueMicrotask(() => {
      this.#changeQueued = false
      this.changed()
    })
  }

  #release(picture: Picture): void {
    picture.listening.abort()
    if (picture.frameCallback !== undefined) picture.video.cancelVideoFrameCallback?.(picture.frameCallback)
    picture.track.stop()
    picture.video.srcObject = null
  }

  /** Ask to paint each time this window's element presents a new frame. */
  #watch(picture: Picture): void {
    const { video } = picture
    if (typeof video.requestVideoFrameCallback !== 'function') return
    picture.frameCallback = video.requestVideoFrameCallback(() => {
      if (this.#stopped || picture.listening.signal.aborted) return
      this.#watch(picture)
      this.#lastFrame = performance.now()
      this.#request()
    })
  }

  /** The old 24 a second clock, now the floor under the frame callbacks. */
  #tick(): void {
    if (this.#stopped) return
    const now = performance.now()
    // While callbacks keep coming, they drive the paints.
    if (now - this.#lastFrame < INTERVAL) return
    const frames = this.#frames()
    if (frames !== 0 && frames !== this.#paintedFrames) {
      // A frame no callback has reported, in a browser that counts them
      // (Chromium; Firefox and WebKit report 0 for a live stream). Painted
      // here, as the old clock would have, without spending a turn: the
      // counter can move a little before the frame's own callback, which
      // would then find no turn left and wait.
      this.#paint()
    } else if (now - this.#lastPaint >= REPEAT) {
      // Nothing new, or nothing says so: repeat the picture, as the old
      // clock did, without taking the next new frame's turn.
      this.#paint()
    }
  }

  #covered(): boolean { return this.redaction.hidden || this.redaction.anyOn() }

  /**
   * Paint now if a turn is free, otherwise as soon as one is. There is no
   * fixed grid to fall out of step with: a frame coming at least one gap
   * after the last new picture always goes at once.
   */
  #request(): void {
    if (this.#stopped || this.#pending !== undefined) return
    this.#earn(performance.now())
    if (this.#turns >= 1) this.#send()
    else this.#pending = setTimeout(() => { this.#pending = undefined; this.#earn(performance.now()); this.#send() }, (1 - this.#turns) * GAP)
  }

  #earn(now: number): void {
    this.#turns = Math.min(BURST, this.#turns + (now - this.#turnsAt) / GAP)
    this.#turnsAt = now
  }

  #send(): void {
    if (this.#stopped) return
    this.#turns -= 1
    this.#paint()
  }

  #frames(): number {
    let frames = 0
    for (const { video } of this.#pictures.values()) frames += video.getVideoPlaybackQuality?.().totalVideoFrames ?? 0
    return frames
  }

  #isAvailable({ track, video }: Picture): boolean {
    return track.readyState === 'live' && !track.muted &&
      (!this.verifyWindowSurface || track.getSettings().displaySurface === 'window') &&
      video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.videoWidth > 0 && video.videoHeight > 0
  }

  #paint(selectionChanged = false): void {
    if (this.#stopped) return
    this.#lastPaint = performance.now()
    this.#paintedFrames = this.#frames()
    this.#blank = this.#covered()
    const ctx = this.#context
    ctx.fillStyle = '#16181d'
    ctx.fillRect(0, 0, WIDTH, HEIGHT)
    const cols = this.size > 1 ? 2 : 1
    const rows = this.size > 2 ? 2 : 1
    const cellWidth = WIDTH / cols, cellHeight = HEIGHT / rows
    let index = 0
    for (const picture of this.#pictures.values()) {
      const available = this.#isAvailable(picture)
      if (available !== picture.available) {
        picture.available = available
        selectionChanged = true
      }
      if (!this.#blank && !picture.hidden && available) {
        const { video } = picture
        const scale = Math.min(cellWidth / video.videoWidth, cellHeight / video.videoHeight)
        const width = video.videoWidth * scale, height = video.videoHeight * scale
        ctx.drawImage(video, (index % cols) * cellWidth + (cellWidth - width) / 2,
          Math.floor(index / cols) * cellHeight + (cellHeight - height) / 2, width, height)
      }
      index++
    }
    // Send this picture now, not at the capture's own next turn. Absent
    // before the track exists (the first paint) and in some engines.
    const output = this.track as CanvasCaptureMediaStreamTrack | undefined
    output?.requestFrame?.()
    if (selectionChanged) this.#notifyChanged()
  }
}
