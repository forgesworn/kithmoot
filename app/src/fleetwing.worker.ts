import { initSync } from './vendor/fleetwing/forgesworn_sframe.js'
import { slotCipher, type Direction } from './fleetwing-frames.js'
import type { TrackRole } from '../../src/types.js'

interface Transformer {
  readable: ReadableStream<RTCEncodedAudioFrame | RTCEncodedVideoFrame>
  writable: WritableStream<RTCEncodedAudioFrame | RTCEncodedVideoFrame>
  options: { role: TrackRole; sending: boolean }
}

type State = { module: WebAssembly.Module; local: Direction; seeds: Record<TrackRole, Uint8Array> }
let initialise: (value: State) => void
let accept: (value: Direction) => void
const ready = new Promise<State>(resolve => { initialise = resolve })
const incoming = new Promise<Direction>(resolve => { accept = resolve })

self.onmessage = ({ data }: MessageEvent<State | Direction>) => {
  if ('module' in data) {
    initSync({ module: data.module })
    initialise(data)
    self.postMessage('ready')
  } else accept(data)
}

async function protect({ options, readable, writable }: Transformer): Promise<void> {
  const { role, sending } = options
  const state = await ready
  const cipher = slotCipher(role, sending ? state.local : await incoming, sending ? state.seeds[role] : undefined)
  let first = true
  let accepted = 0, rejected = 0, nextReport = 0
  function countIncoming(ok: boolean) {
    if (ok) accepted++
    else rejected++
    const now = performance.now()
    if (now < nextReport && (ok || rejected !== 1)) return
    nextReport = now + 2000
    self.postMessage({ role, accepted, rejected })
  }
  try {
    await readable.pipeThrough(new TransformStream<RTCEncodedAudioFrame | RTCEncodedVideoFrame, RTCEncodedAudioFrame | RTCEncodedVideoFrame>({
      transform(frame, controller) {
        if (!frame.data.byteLength) return
        try { frame.data = cipher.transform(frame.data) }
        catch (error) {
          if (sending) throw error
          countIncoming(false)
          // A corrupt or duplicate frame never reaches playout.
          return
        }
        if (!sending) countIncoming(true)
        controller.enqueue(frame)
        if (first) {
          first = false
          self.postMessage(sending ? 'sent' : 'received')
        }
      },
    })).pipeTo(writable)
  } finally { cipher.free() }
}

self.addEventListener('rtctransform', event => {
  const { transformer } = event as Event & { transformer: Transformer }
  void protect(transformer).catch(() => self.postMessage('failed'))
})
