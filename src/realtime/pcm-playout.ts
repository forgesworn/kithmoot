import { SpeechPacer } from './speech-pace.js'

// PCM remains inside the listener's audio graph. WebCodecs produces 48 kHz mono.
const SAMPLE_RATE = 48_000
const HANDOFF_MS = 8
const START_LEAD = SAMPLE_RATE / 50
const HANDOFF_SAMPLES = SAMPLE_RATE * HANDOFF_MS / 1_000
// Leave two 128-sample render quanta for the worklet handoff.
const RENDER_MARGIN = 2 * 128
const URGENT_LEAD = HANDOFF_SAMPLES + RENDER_MARGIN
const MAX_AHEAD = SAMPLE_RATE * .15
const MAX_BLOCK_FRAMES = SAMPLE_RATE / 5
const MAX_PENDING = 8
const RELEASE_FIELDS = 9
const PROCESSOR = 'kithmoot-pcm-playout'

type PcmBlock = { slot: number; epoch: number; start: number; samples: Float32Array<ArrayBuffer> }

// Counts only samples copied to an output of the worklet, before gain
// and the physical sink. A gap is counted when the next span arrives.
export interface PcmRenderStats {
  renderedSamples: number
  missedSamples: number
  gapSamples: number
  gaps: number
  gapsOver20ms: number
  gapsOver150ms: number
}

export interface RealtimePcmInput {
  /** Milliseconds already scheduled ahead of the local audio clock. */
  leadMs?(): number
  renderStats?(): Readonly<PcmRenderStats>
  push(frames: number, copy: (samples: Float32Array<ArrayBuffer>) => void): boolean
  reset(): void
  close(): void
}

function emptyStats(): PcmRenderStats {
  return { renderedSamples: 0, missedSamples: 0, gapSamples: 0, gaps: 0, gapsOver20ms: 0, gapsOver150ms: 0 }
}

export const PCM_PLAYOUT_SOURCE = `
class PcmPlayout extends AudioWorkletProcessor {
  constructor({ processorOptions: { capacity } }) {
    super();
    this.slots = Array.from({ length: capacity }, () => ({ epoch: 0, blocks: [], released: 0,
      tail: { start: 0, length: 0, copied: 0, samples: new Float32Array(${RENDER_MARGIN}) },
      end: -1, rendered: 0, missed: 0, missing: 0, gaps: 0, long: 0, severe: 0 }));
    this.port.onmessage = ({ data }) => {
      for (const message of data) {
        const slot = this.slots[message.slot];
        if (!slot) continue;
        if (message.clear) {
          slot.released += slot.blocks.length;
          slot.blocks.length = 0;
          slot.tail.samples.fill(0);
          slot.epoch = message.epoch;
          slot.end = -1;
          slot.rendered = slot.missed = slot.missing = slot.gaps = slot.long = slot.severe = 0;
        } else if (message.epoch === slot.epoch && slot.blocks.length < ${MAX_PENDING}) {
          message.copied = 0;
          message.length = message.samples.length;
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
          const head = slot.blocks[0];
          const block = head.prefix || head;
          if (block.start >= endFrame || slot.end >= endFrame) break;
          // Only move a live onset, once. A prefix is already on its final timeline.
          if (block === head && !block.copied && block.start + block.length > currentFrame) {
            if (slot.blocks.length >= ${MAX_PENDING - 1}) block.deadline = block.start + block.length;
            block.start = Math.min(block.start + ${RENDER_MARGIN}, Math.max(block.start, currentFrame, slot.end));
          }
          const end = block.start + block.length;
          // Even under pressure a new block cannot overwrite a recovered tail.
          const first = Math.max(block.start, currentFrame, slot.end);
          const last = Math.min(end, endFrame);
          if (first < last) {
            if (slot.end >= 0 && first > slot.end) {
              const gap = first - slot.end;
              slot.missing += gap;
              slot.gaps++;
              if (gap > 960) slot.long++;
              if (gap > 7200) slot.severe++;
            }
            slot.end = last;
            block.copied += last - first;
            slot.rendered += last - first;
            samples.set(block.samples.subarray(first - block.start, last - block.start), first - currentFrame);
          }
          const next = slot.blocks[1];
          if (end > endFrame) {
            if (!next || !block.deadline || block.deadline > endFrame) break;
            // The successor owns the unplayed tail until its own onset.
            // The shift limit bounds this copy to two quanta per input.
            const tail = slot.tail;
            tail.start = endFrame;
            tail.length = end - endFrame;
            tail.copied = 0;
            tail.samples.set(block.samples.subarray(endFrame - block.start));
            next.prefix = tail;
            slot.missed += block.length - block.copied - tail.length;
          } else {
            slot.missed += block.length - block.copied;
          }
          if (block !== head) {
            head.prefix = null;
            continue;
          }
          // Keep the original credit schedule until a gap absorbs the shift.
          if (block.deadline && next && end > next.start) next.deadline = next.start + next.length;
          slot.blocks.shift();
          slot.released++;
        }
      }
      if (slot.released) {
        // Piggyback deltas on the existing credit message.
        released.push(index, slot.released, slot.epoch, slot.rendered, slot.missed, slot.missing, slot.gaps, slot.long, slot.severe);
        slot.rendered = slot.missed = slot.missing = slot.gaps = slot.long = slot.severe = 0;
        slot.released = 0;
      }
    }
    if (released.length) this.port.postMessage(released);
    return true;
  }
}
registerProcessor('${PROCESSOR}', PcmPlayout);
`

export async function createPcmPlayout(context: AudioContext, capacity: number, playout: 'interactive' | 'programme' = 'interactive') {
  const reserve = playout === 'programme' ? 3 * START_LEAD : 0
  if (context.sampleRate !== SAMPLE_RATE) throw new Error('Unexpected conference audio sample rate')
  const module = URL.createObjectURL(new Blob([PCM_PLAYOUT_SOURCE], { type: 'text/javascript' }))
  try { await context.audioWorklet.addModule(module) } finally { URL.revokeObjectURL(module) }
  const node = new AudioWorkletNode(context, PROCESSOR, {
    numberOfInputs: 0, numberOfOutputs: capacity,
    outputChannelCount: Array<number>(capacity).fill(1), processorOptions: { capacity },
  })
  const slots = Array.from({ length: capacity }, () => ({ active: false, pending: 0, epoch: 0, stats: emptyStats() }))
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
    for (let i = 0; i < data.length; i += RELEASE_FIELDS) {
      const slot = slots[data[i]]
      slot.pending -= data[i + 1]
      // Credits survive a reset, but stale counts must not follow a
      // reassigned output to another participant.
      if (!slot.active || data[i + 2] !== slot.epoch) continue
      const stats = slot.stats
      stats.renderedSamples += data[i + 3]
      stats.missedSamples += data[i + 4]
      stats.gapSamples += data[i + 5]
      stats.gaps += data[i + 6]
      stats.gapsOver20ms += data[i + 7]
      stats.gapsOver150ms += data[i + 8]
    }
  }

  const attach = (destination: AudioNode, mode: 'speech' | 'unchanged' = 'unchanged'): RealtimePcmInput => {
    const index = slots.findIndex(slot => !slot.active)
    if (closed || failed || index < 0) throw new Error('No available conference audio input')
    const slot = slots[index]
    node.connect(destination, index)
    const stats = slot.stats = emptyStats()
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
      leadMs: () => closed || detached || failed || !slot.pending ? 0 :
        Math.max(0, (nextFrame - Math.ceil(context.currentTime * SAMPLE_RATE)) / (SAMPLE_RATE / 1000)),
      renderStats: () => ({ ...stats }),
      push(frames, copy) {
        if (closed || failed || detached) throw new Error('Conference audio input stopped')
        if (!Number.isInteger(frames) || frames < 1 || frames > MAX_BLOCK_FRAMES || slot.pending >= MAX_PENDING) return false
        const now = Math.ceil(context.currentTime * SAMPLE_RATE)
        const background = globalThis.document?.hidden
        // Reserve time only at startup or after an explicit reset. A late
        // block must not add another reserve to an interruption in progress.
        const lead = START_LEAD + (background ? 0 : HANDOFF_SAMPLES)
        let start = nextFrame || now + lead + reserve
        if (start <= now) {
          const late = now - start
          // Keep the next boundary if we can still give the worklet
          // 8 ms. Otherwise restart within one period. After four
          // missing periods, hand off immediately with 12 ms of lead.
          // After six, 8 ms fits a full burst (8 + 7 × 20 = 148 ms).
          if (late <= START_LEAD - HANDOFF_SAMPLES) start += START_LEAD
          else if (late >= 6 * START_LEAD) start = now + HANDOFF_SAMPLES
          else if (late >= 4 * START_LEAD) start = now + START_LEAD - HANDOFF_SAMPLES
          else start = now + START_LEAD
        }
        if (start - now > MAX_AHEAD) return false
        const decoded = new Float32Array(frames), epoch = slot.epoch
        copy(decoded)
        if (closed || failed || detached || epoch !== slot.epoch || slot.pending >= MAX_PENDING) return false
        const samples = pacer?.process(decoded, start - now) ?? decoded
        staged.push({ slot: index, epoch, start, samples })
        nextFrame = start + samples.length
        slot.pending++
        // Timers may be throttled in the background. In the foreground
        // avoid spending the last of a source's lead waiting for a batch.
        // Keep the scheduled start and let the other slots travel with it.
        if (background || start - now <= URGENT_LEAD) flush()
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
