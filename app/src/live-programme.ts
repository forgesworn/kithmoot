import type { BroadcastPermission } from '../../src/broadcast-live.js'
import { ProgrammeAudio, type StudioAudioSettings } from '../../src/programme-audio.js'
import { ProgrammeCapture } from '../../src/programme-capture.js'
import { sendProgramme } from '../../src/programme-output.js'
import { studioWorkletUrl } from './studio-audio.js'

/** Owns the outgoing mix and encoder. Tracks supplied by the call keep their
 * existing lifetime, including when publishing aborts. */
export class LiveProgramme {
  readonly #audio: ProgrammeAudio
  readonly #resume: Promise<void>
  #capture?: ProgrammeCapture

  constructor(onFailure: (reason: string) => void) {
    this.#audio = new ProgrammeAudio({ processing: { workletUrl: studioWorkletUrl, onFailure } })
    this.#resume = this.#audio.resume()
    void this.#resume.catch(() => {})
  }

  setTracks(tracks: ReadonlyMap<MediaStreamTrack, StudioAudioSettings | undefined>, master?: StudioAudioSettings): void {
    this.#audio.setTracks(tracks, master)
  }

  async send(options: { url: string; ticket: string; destination: string; permission: BroadcastPermission;
    video: MediaStreamTrack; signal: AbortSignal; onReady(): void }): Promise<void> {
    await this.#resume
    options.signal.throwIfAborted()
    options.permission.assert()
    const signal = AbortSignal.any([options.signal, options.permission.signal])
    const capture = this.#capture = new ProgrammeCapture({ audio: this.#audio.stream.getAudioTracks()[0]!, video: options.video, signal })
    try {
      await sendProgramme({ ...options, signal, mimeType: capture.mimeType, stream: capture.stream,
        checkPermission: () => options.permission.assert(),
      })
    } catch (error) {
      options.permission.stop(error instanceof Error ? error : new Error('Broadcast disconnected.'))
      throw error
    }
  }

  stop(): void { this.#capture?.stop() }

  close(): void {
    this.stop()
    this.#audio.close()
  }
}
