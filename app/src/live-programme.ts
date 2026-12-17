import type { BroadcastPermission } from '../../src/broadcast-live.js'
import { ProgrammeAudio, type StudioAudioSettings } from '../../src/programme-audio.js'
import { playProgrammeAudio } from '../../src/programme-audio-output.js'
import { programmeMode } from '../../src/programme-wire.js'
import { ProgrammeSamples } from '../../src/programme-samples.js'
import { ProgrammeCapture } from '../../src/programme-capture.js'
import { sendProgramme } from '../../src/programme-output.js'
import { studioWorkletUrl } from './studio-audio.js'

/** Owns the outgoing mix and encoder. Tracks supplied by the call keep their
 * existing lifetime, including when publishing aborts. */
export class LiveProgramme {
  readonly #audio: ProgrammeAudio
  readonly #resume: Promise<void>
  #capture?: ProgrammeCapture | ProgrammeSamples

  constructor(onFailure: (reason: string) => void, audioOutput = false) {
    const worklet = { workletUrl: studioWorkletUrl, onFailure }
    this.#audio = new ProgrammeAudio({ processing: worklet, permission: audioOutput ? worklet : undefined })
    this.#resume = this.#audio.resume()
    void this.#resume.catch(() => {})
  }

  setTracks(tracks: ReadonlyMap<MediaStreamTrack, StudioAudioSettings | undefined>, master?: StudioAudioSettings): void {
    this.#audio.setTracks(tracks, master)
  }

  permitAudioOutput(until: number): void {
    // Leave time for audio already buffered between Chromium and the interface.
    this.#audio.permitOutputUntil(until - 150)
  }

  async playAudioOutput(deviceId: string, signal: AbortSignal, onReady: () => void): Promise<void> {
    await Promise.all([
      this.#resume,
      playProgrammeAudio({
        stream: this.#audio.stream, deviceId, signal,
        onReady: () => void this.#resume.then(() => { if (!signal.aborted) onReady() }, () => {}),
      }),
    ])
  }

  async send(options: { url: string; ticket: string; destination: string; permission: BroadcastPermission;
    video: MediaStreamTrack; signal: AbortSignal; onSending(): void }): Promise<void> {
    await this.#resume
    options.signal.throwIfAborted()
    options.permission.assert()
    const signal = AbortSignal.any([options.signal, options.permission.signal])
    try {
      const tracks = { audio: this.#audio.stream.getAudioTracks()[0]!, video: options.video, signal }
      const mode = programmeMode(options.ticket)
      const capture = this.#capture = mode === 'container'
        ? new ProgrammeCapture(tracks)
        : new ProgrammeSamples({ ...tracks, low: mode === 'dual' })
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
