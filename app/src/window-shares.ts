import type { DesktopRedaction } from './redaction.js'

const WIDTH = 1920
const HEIGHT = 1080
const LIMIT = 4

/** Combine independently selected windows into the call's single screen track. */
export class WindowShares {
  readonly #canvas = document.createElement('canvas')
  readonly #pictures = new Map<string, { track: MediaStreamTrack; video: HTMLVideoElement }>()
  readonly track: MediaStreamTrack
  readonly #context: CanvasRenderingContext2D
  readonly #timer: ReturnType<typeof setInterval>
  #stopped = false

  constructor(
    private readonly redaction: Pick<DesktopRedaction, 'hidden' | 'anyOn' | 'onPaint'>,
    private readonly changed: () => void,
    private readonly verifyWindowSurface: boolean,
  ) {
    this.#canvas.width = WIDTH
    this.#canvas.height = HEIGHT
    this.#context = this.#canvas.getContext('2d')!
    this.#paint()
    this.track = this.#canvas.captureStream(24).getVideoTracks()[0]!
    const removePaintListener = this.redaction.onPaint(() => this.#paint())
    const stop = this.track.stop.bind(this.track)
    this.track.stop = () => {
      if (this.#stopped) return
      this.#stopped = true
      clearInterval(this.#timer)
      removePaintListener()
      for (const { track, video } of this.#pictures.values()) {
        track.stop()
        video.srcObject = null
      }
      this.#pictures.clear()
      stop()
    }
    this.#timer = setInterval(() => this.#paint(), 1000 / 24)
  }

  get ids(): string[] { return [...this.#pictures.keys()] }
  get size(): number { return this.#pictures.size }
  get canAdd(): boolean { return !this.#stopped && this.size < LIMIT }

  add({ id, track }: { id: string; track: MediaStreamTrack }): boolean {
    if (!this.canAdd || this.#pictures.has(id) || track.readyState !== 'live') return false
    const video = document.createElement('video')
    video.muted = true
    video.playsInline = true
    video.srcObject = new MediaStream([track])
    this.#pictures.set(id, { track, video })
    track.addEventListener('ended', () => this.#remove(id), { once: true })
    void video.play().catch(() => this.#remove(id))
    this.#paint()
    return true
  }

  removeLast(): void {
    const id = this.ids.at(-1)
    if (id) this.#remove(id)
  }

  #remove(id: string): void {
    const picture = this.#pictures.get(id)
    if (!picture) return
    this.#pictures.delete(id)
    picture.track.stop()
    picture.video.srcObject = null
    this.#paint()
    if (this.size === 0) {
      this.track.stop()
      this.track.dispatchEvent(new Event('ended'))
    }
    this.changed()
  }

  #paint(): void {
    const ctx = this.#context
    ctx.fillStyle = '#16181d'
    ctx.fillRect(0, 0, WIDTH, HEIGHT)
    if (this.redaction.hidden || this.redaction.anyOn()) return
    const cols = this.size > 1 ? 2 : 1
    const rows = this.size > 2 ? 2 : 1
    const cellWidth = WIDTH / cols, cellHeight = HEIGHT / rows
    let index = 0
    for (const { track, video } of this.#pictures.values()) {
      if (track.readyState === 'live' && !track.muted && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
          (!this.verifyWindowSurface || track.getSettings().displaySurface === 'window') &&
          video.videoWidth > 0 && video.videoHeight > 0) {
        const scale = Math.min(cellWidth / video.videoWidth, cellHeight / video.videoHeight)
        const width = video.videoWidth * scale, height = video.videoHeight * scale
        ctx.drawImage(video, (index % cols) * cellWidth + (cellWidth - width) / 2,
          Math.floor(index / cols) * cellHeight + (cellHeight - height) / 2, width, height)
      }
      index++
    }
  }
}
