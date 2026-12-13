// Keep decoded pictures in the browser's video pipeline where possible.
// A generated track still exposes an ordinary MediaStreamTrack to callers.
type VideoTrack = MediaStreamTrack & { readonly writable: WritableStream<VideoFrame> }
type Generator = new (init: { kind: 'video' }) => VideoTrack

function generatedTrack() {
  const { MediaStreamTrackGenerator } = globalThis as typeof globalThis & { MediaStreamTrackGenerator?: Generator }
  if (typeof MediaStreamTrackGenerator !== 'function') return
  let track: VideoTrack | undefined
  try {
    track = new MediaStreamTrackGenerator({ kind: 'video' })
    return { track, writer: track.writable.getWriter() }
  } catch {
    track?.stop()
  }
}

export function createVideoPlayout(
  { width, height, framerate }: { width: number; height: number; framerate: number },
  onFrame: () => void, onFailure: () => void,
) {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const drawing = canvas.getContext('2d', { alpha: false })
  if (!drawing) throw new Error('Video surface unavailable')
  const blank = () => {
    drawing.fillStyle = '#000'
    drawing.fillRect(0, 0, width, height)
  }
  const generated = generatedTrack()
  if (!generated) {
    blank()
    const [track] = canvas.captureStream(framerate).getVideoTracks()
    if (!track) throw new Error('Video track unavailable')
    // A single replacement keyframe may arrive before captureStream's
    // next tick. Request both transitions even if the picture then stops.
    const request = () => (track as CanvasCaptureMediaStreamTrack).requestFrame?.()
    let recovering = false
    return {
      track, mode: 'canvas' as const,
      show(frame: VideoFrame) {
        if (recovering) request()
        recovering = false
        drawing.drawImage(frame, 0, 0, width, height)
        onFrame()
        return true
      },
      clear() {
        recovering = true
        request()
        blank()
      },
      close() { track.stop() },
    }
  }

  const { track, writer } = generated
  let closed = false, writing = false, clearing = false, timestamp = -1
  let recovery: VideoFrame | undefined
  function snapshot(source: VideoFrame | HTMLCanvasElement) {
    // Receiver-local timestamps survive sender clock changes and resets.
    timestamp = Math.max(timestamp + 1, Math.round(performance.now() * 1000))
    return new VideoFrame(source, { timestamp })
  }
  async function write(picture: VideoFrame, clear: boolean) {
    try {
      await writer.write(picture)
      if (!closed && !clear) onFrame()
    } finally {
      picture.close()
      if (clear) clearing = false
      else writing = false
    }
    if (clear && recovery) {
      const next = recovery
      recovery = undefined
      writing = true
      await write(next, false)
    }
  }
  const fail = () => { if (!closed) onFailure() }
  return {
    track, mode: 'frames' as const,
    show(frame: VideoFrame) {
      // Never build a backlog of decoded frames. A slow sink can skip a
      // picture without interrupting the codec's prediction chain.
      if (closed || (clearing ? !!recovery : writing)) return false
      let source: VideoFrame | HTMLCanvasElement = frame
      if (frame.displayWidth !== width || frame.displayHeight !== height) {
        drawing.drawImage(frame, 0, 0, width, height)
        source = canvas
      }
      // A keyframe can be the only picture sent after a reset. Keep it
      // until the black frame has reached the sink.
      if (clearing) recovery = snapshot(source)
      else {
        writing = true
        void write(snapshot(source), false).catch(fail)
      }
      return true
    },
    clear() {
      // The writer orders this black frame after any outstanding picture.
      recovery?.close()
      recovery = undefined
      if (closed || clearing) return
      clearing = true
      blank()
      void write(snapshot(canvas), true).catch(fail)
    },
    close() {
      if (closed) return
      closed = true
      recovery?.close()
      recovery = undefined
      track.stop()
      void writer.abort().catch(() => {})
    },
  }
}
