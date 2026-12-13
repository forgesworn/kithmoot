import { SpeechPacer } from './speech-pace.js'

// PCM remains inside the listener's audio graph. WebCodecs produces 48 kHz mono.
const SAMPLE_RATE = 48_000
const HANDOFF_MS = 8
const START_LEAD = SAMPLE_RATE / 50
const HANDOFF_SAMPLES = SAMPLE_RATE * HANDOFF_MS / 1_000
const MAX_AHEAD = SAMPLE_RATE * .15
const MAX_BLOCK_FRAMES = SAMPLE_RATE / 5
const MAX_PENDING = 8
const PROCESSOR = 'kithmoot-pcm-playout'

type PcmBlock = { slot: number; epoch: number; start: number; samples: Float32Array<ArrayBuffer> }

export interface RealtimePcmInput {
  push(frames: number, copy: (samples: Float32Array<ArrayBuffer>) => void): boolean
  reset(): void
  close(): void
}

export const PCM_PLAYOUT_SOURCE = `
class PcmPlayout extends AudioWorkletProcessor {
  constructor({ processorOptions: { capacity } }) {
    super();
    this.slots = Array.from({ length: capacity }, () => ({ epoch: 0, blocks: [], released: 0 }));
    this.port.onmessage = ({ data }) => {
      for (const message of data) {
        const slot = this.slots[message.slot];
        if (!slot) continue;
        if (message.clear) {
          slot.released += slot.blocks.length;
          slot.blocks.length = 0;
          slot.epoch = message.epoch;
        } else if (message.epoch === slot.epoch && slot.blocks.length < ${MAX_PENDING}) {
          slot.blocks.push(message);
        } else {
          slot.released++;
        }
      }
    };
  }

  process(_inputs, outputs) {
    const released = [];
    for (let index = 0; index < this.slots.length; index++) {
      const slot = this.slots[index];
      const samples = outputs[index]?.[0];
      if (samples) {
        const endFrame = currentFrame + samples.length;
        while (slot.blocks.length) {
          const block = slot.blocks[0];
          if (block.start >= endFrame) break;
          const end = block.start + block.samples.length;
          const first = Math.max(block.start, currentFrame);
          const last = Math.min(end, endFrame);
          if (first < last) {
            samples.set(block.samples.subarray(first - block.start, last - block.start), first - currentFrame);
          }
          if (end > endFrame) break;
          slot.blocks.shift();
          slot.released++;
        }
      }
      if (slot.released) {
        released.push(index, slot.released);
        slot.released = 0;
      }
    }
    if (released.length) this.port.postMessage(released);
    return true;
  }
}
registerProcessor('${PROCESSOR}', PcmPlayout);
`

export async function createPcmPlayout(context: AudioContext, capacity: number) {
  if (context.sampleRate !== SAMPLE_RATE) throw new Error('Unexpected conference audio sample rate')
  const module = URL.createObjectURL(new Blob([PCM_PLAYOUT_SOURCE], { type: 'text/javascript' }))
  try { await context.audioWorklet.addModule(module) } finally { URL.revokeObjectURL(module) }
  const node = new AudioWorkletNode(context, PROCESSOR, {
    numberOfInputs: 0, numberOfOutputs: capacity,
    outputChannelCount: Array<number>(capacity).fill(1), processorOptions: { capacity },
  })
  const slots = Array.from({ length: capacity }, () => ({ active: false, pending: 0, epoch: 0 }))
  let closed = false, failed = false
  let handoff: ReturnType<typeof setTimeout> | undefined
  let staged: PcmBlock[] = []
  const stopHandoff = () => {
    clearTimeout(handoff)
    handoff = undefined
  }
  const fail = () => {
    failed = true
    stopHandoff()
    staged = []
  }
  const flush = () => {
    stopHandoff()
    if (!staged.length) return
    const blocks = staged
    staged = []
    try { node.port.postMessage(blocks, blocks.map(block => block.samples.buffer)) }
    catch { fail() }
  }
  node.onprocessorerror = fail
  node.port.onmessage = ({ data }: MessageEvent<number[]>) => {
    for (let i = 0; i < data.length; i += 2) {
      const slot = slots[data[i]]
      slot.pending -= data[i + 1]
    }
  }

  const attach = (destination: AudioNode, mode: 'speech' | 'unchanged' = 'unchanged'): RealtimePcmInput => {
    const index = slots.findIndex(slot => !slot.active)
    if (closed || failed || index < 0) throw new Error('No available conference audio input')
    const slot = slots[index]
    node.connect(destination, index)
    slot.active = true
    const pacer = mode === 'speech' ? new SpeechPacer() : undefined
    let nextFrame = 0, detached = false
    const reset = () => {
      if (closed || failed || detached) return
      nextFrame = 0
      pacer?.reset()
      // Retain credits across generations until the processor discards the old audio.
      flush()
      if (!failed) node.port.postMessage([{ slot: index, epoch: ++slot.epoch, clear: true }])
    }
    return {
      push(frames, copy) {
        if (closed || failed || detached) throw new Error('Conference audio input stopped')
        if (!Number.isInteger(frames) || frames < 1 || frames > MAX_BLOCK_FRAMES || slot.pending >= MAX_PENDING) return false
        const now = Math.ceil(context.currentTime * SAMPLE_RATE)
        const background = globalThis.document?.hidden
        const start = nextFrame > now ? nextFrame : now + START_LEAD + (background ? 0 : HANDOFF_SAMPLES)
        if (start - now > MAX_AHEAD) return false
        const decoded = new Float32Array(frames), epoch = slot.epoch
        copy(decoded)
        if (closed || failed || detached || epoch !== slot.epoch || slot.pending >= MAX_PENDING) return false
        const samples = pacer?.process(decoded, start - now) ?? decoded
        staged.push({ slot: index, epoch, start, samples })
        nextFrame = start + samples.length
        slot.pending++
        // Background pages can have their timers throttled.
        if (background) flush()
        else handoff ??= setTimeout(flush, HANDOFF_MS)
        return !failed
      },
      reset,
      close() {
        if (closed || detached) return
        reset()
        detached = true
        slot.active = false
        node.disconnect(destination, index)
      },
    }
  }

  return {
    attach,
    close() {
      if (closed) return
      closed = true
      stopHandoff()
      staged = []
      node.onprocessorerror = null
      node.port.onmessage = null
      node.port.close()
      node.disconnect()
    },
  }
}
