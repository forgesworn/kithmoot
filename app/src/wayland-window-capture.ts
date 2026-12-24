import type { SharePointer } from './share-pointer.js'

type WindowFrame = { width: number; height: number; rgba: Uint8Array<ArrayBuffer> }

export interface WaylandWindowBridge {
  arm(lease: string, pointer: SharePointer): Promise<boolean>
  disarmIfUnused(lease: string): void
  stop(lease: string): void
  subscribe(lease: string, receive: (message: WindowFrame | { error: string | null }) => void): () => void
}

/** Convert the frames of one portal-approved window to a track for
 * WindowShares, with the pointer as the person chose (Settings › Calls). */
export function selectWaylandWindow(bridge: WaylandWindowBridge, signal: AbortSignal, pointer: SharePointer): Promise<{ id: string; track: MediaStreamTrack } | undefined> {
  if (signal.aborted) return Promise.resolve(undefined)
  const id = crypto.randomUUID()
  const canvas = document.createElement('canvas')
  const context = canvas.getContext('2d')
  if (!context) return Promise.reject(new Error('Could not create the window share.'))
  return new Promise((resolve, reject) => {
    let track: CanvasCaptureMediaStreamTrack | undefined
    let endTrack: (() => void) | undefined
    let stopped = false
    let started = false
    const finish = (error?: string, ended = true) => {
      if (stopped) return
      stopped = true
      unsubscribe()
      signal.removeEventListener('abort', cancel)
      bridge.stop(id)
      endTrack?.()
      if (started) {
        if (ended) track?.dispatchEvent(new Event('ended'))
      } else if (error) {
        reject(new Error(error))
      } else {
        resolve(undefined)
      }
    }
    const cancel = () => finish()
    const unsubscribe = bridge.subscribe(id, message => {
      if ('error' in message) { finish(message.error ?? undefined); return }
      try {
        const { width, height, rgba } = message
        const pixels = new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.byteLength)
        const picture = new ImageData(pixels, width, height)
        if (canvas.width !== width) canvas.width = width
        if (canvas.height !== height) canvas.height = height
        if (!track) {
          track = canvas.captureStream(0).getVideoTracks()[0] as CanvasCaptureMediaStreamTrack
          endTrack = track.stop.bind(track)
          track.stop = () => finish(undefined, false)
        }
        track.requestFrame()
        context.putImageData(picture, 0, 0)
        if (!started) {
          started = true
          resolve({ id, track })
        }
      } catch {
        finish('Could not display the selected window.')
      }
    })
    signal.addEventListener('abort', cancel, { once: true })
    void (async () => {
      if (!await bridge.arm(id, pointer)) { finish('The system window picker is unavailable.'); return }
      if (stopped) { bridge.stop(id); return }
      try {
        // Electron sees the activation and starts the portal. Refusing this
        // browser request prevents Chromium from opening its own source.
        const stream = await navigator.mediaDevices.getDisplayMedia({ video: { displaySurface: 'window' }, audio: false })
        for (const other of stream.getTracks()) other.stop()
        finish('Could not open the system window picker.')
      } catch {
        if (!stopped) bridge.disarmIfUnused(id)
      }
    })().catch(() => finish('Could not open the system window picker.'))
  })
}
