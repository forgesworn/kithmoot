import type { SignedRtpCall } from './forwarded-rtp-call.js'

type Admission = Pick<ReturnType<SignedRtpCall['open']>, 'signal' | 'digest' | 'transform' | 'close'> & {
  readonly slots: readonly Pick<ReturnType<SignedRtpCall['open']>['slots'][number], 'id' | 'sender' | 'role' | 'local'>[] }
type Frame = RTCEncodedAudioFrame | RTCEncodedVideoFrame

/** Worker-local binding. A numerical transceiver position may be reused
 * in a later audience. It can never identify a sender by itself. */
export interface RtpTransformBinding {
  readonly digest: string
  readonly index: number
  readonly publication: string
  readonly sending: boolean
}

export interface RtpFrameTransformer {
  readonly readable: ReadableStream<Frame>
  readonly writable: WritableStream<Frame>
  readonly options: RtpTransformBinding
}

/** Own one set of encoded streams per verified approval. Only encrypted
 * output can reach a sender. A rejected incoming frame is discarded.
 * Errors never select an unprotected replacement pipeline. */
export class RtpFramePipes {
  readonly #installed = new Set<number>()

  constructor(private readonly group: Admission) {}

  installed(index: number) {
    return !this.group.signal.aborted && this.#installed.has(index)
  }

  async connect({ options, readable, writable }: RtpFrameTransformer,
      count?: (accepted: boolean, frame?: Frame) => void): Promise<void> {
    const { signal, digest, slots } = this.group
    try {
      signal.throwIfAborted()
      const { index, sending, publication } = options
      const slot = slots[index]
      if (!Number.isSafeInteger(index) || !slot || options.digest !== digest ||
          publication !== slot.id || sending !== slot.local || this.#installed.has(index))
        throw Error('Unexpected RTP transform binding')
      const convert = this.group.transform(slot.sender, slot.role)
      const stream = new TransformStream<Frame, Frame>({
        transform(frame, output) {
          if (signal.aborted || !frame.data.byteLength) return
          try { frame.data = convert(frame.data) } catch (error) {
            if (sending) throw error
            count?.(false)
            return
          }
          if (signal.aborted) return
          output.enqueue(frame)
          count?.(true, frame)
        },
      })
      const finished = readable.pipeThrough(stream).pipeTo(writable, { signal })
      this.#installed.add(index)
      await finished
      if (!signal.aborted) throw Error('Unexpected end of RTP transform')
    } catch (error) {
      if (signal.aborted) return
      this.group.close()
      throw error
    } finally {
      this.#installed.delete(options?.index)
    }
  }
}
