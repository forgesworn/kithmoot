import type { DatagramSender } from '../src/realtime/forwarder.js'
import { FrameSealer, inspectDatagram, type Publication } from '../src/realtime/wire.js'

const SAMPLE_RATE = 48_000
const FRAME_MS = 20
const PCM_FRAMES = SAMPLE_RATE * FRAME_MS / 1000

async function prepareTone(index: number): Promise<Uint8Array[]> {
  const packets: Uint8Array[] = []
  let failure: DOMException | undefined
  const encoder = new AudioEncoder({
    output(chunk) {
      if (chunk.duration !== FRAME_MS * 1000) return
      const data = new Uint8Array(chunk.byteLength)
      chunk.copyTo(data)
      packets.push(data)
    },
    error(error) { failure = error },
  })
  try {
    encoder.configure({ codec: 'opus', sampleRate: SAMPLE_RATE, numberOfChannels: 1, bitrate: 24_000 })
    const frequency = 500 + index * 50
    const pcm = Float32Array.from({ length: PCM_FRAMES }, (_, sample) => .1 * Math.sin(2 * Math.PI * frequency * sample / SAMPLE_RATE))
    for (let i = 0; i < 25; i++) {
      const frame = new AudioData({ format: 'f32-planar', sampleRate: SAMPLE_RATE, numberOfFrames: PCM_FRAMES,
        numberOfChannels: 1, timestamp: i * FRAME_MS * 1000, data: pcm })
      try { encoder.encode(frame) } finally { frame.close() }
    }
    await encoder.flush()
    if (failure || packets.length < 20) throw new Error('Could not generate a train of 20 ms Opus packets')
    return packets
  } finally {
    if (encoder.state !== 'closed') encoder.close()
  }
}

/** An encrypted Opus publication replayed at its original cadence.
 * The receiver counts fresh routed packets for its subscribed opaque IDs. */
export async function createOpusLoad(index: number, local: Publication, remote: Publication[], key: Uint8Array) {
  const packets = await prepareTone(index)
  const sealer = new FrameSealer(local, key)
  const subscriptions = new Map(remote.map(publication => [publication.id, { sequence: -1, frames: 0 }]))
  let timer: ReturnType<typeof setTimeout> | undefined
  const pause = () => { clearTimeout(timer); timer = undefined }
  let slot = -1
  return {
    start(link: DatagramSender) {
      pause()
      const base = performance.now() - (slot + 1) * FRAME_MS
      const send = () => {
        const now = performance.now()
        const nextSlot = Math.floor((now - base) / FRAME_MS)
        if (nextSlot > slot) {
          slot = nextSlot
          // Send the current packet only if the timer wakes up late.
          const { packet } = sealer.seal({ kind: 'audio', type: 'key', timestampUs: slot * FRAME_MS * 1000,
            durationUs: FRAME_MS * 1000, data: packets[slot % packets.length]! })
          // These compressed Opus packets fit in a single canonical datagram.
          link.send(packet, { deadlineMs: now + FRAME_MS })
        }
        timer = setTimeout(send, Math.max(1, base + (slot + 1) * FRAME_MS - performance.now()))
      }
      send()
    },
    receive(bytes: Uint8Array) {
      const header = inspectDatagram(bytes)
      if (!header || header.kind !== 'audio' || header.count !== 1) return
      const source = subscriptions.get(header.publication)
      if (source && header.sequence > source.sequence) {
        source.sequence = header.sequence
        source.frames++
      }
    },
    frames: () => Array.from(subscriptions.values(), source => source.frames),
    pause,
    close() { pause(); sealer.close() },
  }
}
