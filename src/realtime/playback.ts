import { createRealtimeProcessingAudioContext } from './audio-context.js'
import { MAX_REMOTE_SOURCES } from './capacity.js'
import { createPcmPlayout, type RealtimePcmInput } from './pcm-playout.js'

export const REALTIME_AUDIO_MIXER_UNAVAILABLE = 'Conference audio playback is unavailable'
export const REALTIME_AUDIO_SOURCE_INVALID = 'Invalid conference audio source'

export interface RealtimeAudioMixerOptions {
  /** Defaults to 32. Use 33 for 31 remote microphones and two shared audio tracks. */
  maxSources?: number
  /** Reserve three more 20 ms frames at PCM startup on a programme producer.
   * Also delays its local monitor. Does not authorise any output. */
  playout?: 'interactive' | 'programme'
}
export interface RealtimeAudioMixer {
  /** Play this stream in one audio element using the listener's chosen sink. */
  readonly stream: MediaStream
  attach(id: string, stream: MediaStream, gain?: number): void
  detach(id: string): void
  setGain(id: string, gain: number): void
  /** PCM level after this participant's gain, before mixing and limiting. */
  sampleRms(id: string): number
  stats(): { sources: number; maxSources: number; masterGain: number; closed: boolean }
  close(): void
}

export interface RealtimePcmAudioMixer extends RealtimeAudioMixer {
  /** Register decoded PCM on the same sink, gain control and meter as a track.
   * Speech mode can shorten or extend matching cycles to follow the render
   * clock. Leave this unset for music or shared audio. */
  attachPcm(id: string, gain?: number, mode?: 'speech' | 'unchanged'): Promise<RealtimePcmInput>
}

/** A producer must authorise individual sources. Never send the listener's
 * full mix, which can include a private screen or a backstage microphone. */
export interface RealtimeProgrammeMixer extends RealtimePcmAudioMixer {
  /** One post-gain stem per input. Detaching or revoking ends the track.
   * Reusing the publication ID cannot restore an earlier route. */
  programmeTrack(id: string, permission: AbortSignal): MediaStreamTrack
}

interface Input {
  revoke?: () => void
  disconnect(): void
  gain: GainNode
  analyser: AnalyserNode
  pcm: Float32Array<ArrayBuffer>
  level: number
}

function validGain(gain: number): boolean { return Number.isFinite(gain) && gain >= 0 && gain <= 1 }
function validId(id: string): boolean {
  return typeof id === 'string' && id.length > 0 && id.length <= 128 && id.trim().length > 0 && !/[\u0000-\u001f]/.test(id)
}

/** One speaker sink per listener, with bounded participant gain/level graphs.
 * The mixer neither captures media nor stops caller-owned input tracks. */
export async function createRealtimeAudioMixer(options: RealtimeAudioMixerOptions = {}): Promise<RealtimeProgrammeMixer> {
  const maxSources = options.maxSources ?? 32
  if (!Number.isSafeInteger(maxSources) || maxSources < 1 || maxSources > MAX_REMOTE_SOURCES) throw new Error(REALTIME_AUDIO_SOURCE_INVALID)
  if (typeof AudioContext === 'undefined' || typeof MediaStream === 'undefined') throw new Error(REALTIME_AUDIO_MIXER_UNAVAILABLE)
  const inputs = new Map<string, Input>()
  let context: AudioContext | undefined, destination: MediaStreamAudioDestinationNode | undefined
  let master: GainNode | undefined, limiter: DynamicsCompressorNode | undefined
  let pcmPlayout: Awaited<ReturnType<typeof createPcmPlayout>> | undefined
  let pcmReady: ReturnType<typeof createPcmPlayout> | undefined
  let closed = false, normalisation = 1
  const close = () => {
    if (closed) return
    closed = true
    pcmPlayout?.close()
    for (const input of inputs.values()) {
      input.revoke?.()
      input.disconnect()
    }
    inputs.clear(); master?.disconnect(); limiter?.disconnect()
    for (const track of destination?.stream.getTracks() ?? []) track.stop()
    if (context) void context.close().catch(() => {})
    normalisation = 1
  }
  const normalise = () => {
    const power = [...inputs.values()].reduce((sum, input) => sum + input.level * input.level, 0)
    normalisation = 1 / Math.max(1, Math.sqrt(power))
    master!.gain.setTargetAtTime(normalisation, context!.currentTime, .02)
  }
  try {
    context = createRealtimeProcessingAudioContext()
    destination = context.createMediaStreamDestination()
    master = context.createGain(); limiter = context.createDynamicsCompressor()
    // Equal-power headroom avoids reducing one voice by 1/N. The compressor
    // handles simultaneous peaks; this is soft limiting, not a hard clipper.
    limiter.threshold.value = -3; limiter.knee.value = 0; limiter.ratio.value = 20
    limiter.attack.value = .003; limiter.release.value = .1
    master.connect(limiter); limiter.connect(destination)
    await context.resume()
    if (context.state !== 'running') throw new Error()
    const clock = context, output = master
    const validateInput = (id: string, gain: number) => {
      if (closed || !validId(id) || !validGain(gain) || inputs.has(id) || inputs.size >= maxSources) throw new Error(REALTIME_AUDIO_SOURCE_INVALID)
    }
    const addInput = <T extends { close(): void }>(id: string, gain: number, connect: (level: GainNode) => T) => {
      let level: GainNode | undefined, analyser: AnalyserNode | undefined, source: T | undefined
      const disconnect = () => {
        try { source?.close() } finally { level?.disconnect(); analyser?.disconnect() }
      }
      try {
        level = clock.createGain(); level.gain.value = gain
        analyser = clock.createAnalyser(); analyser.fftSize = 512
        level.connect(analyser); analyser.connect(output)
        source = connect(level)
        const binding = { disconnect, gain: level, analyser, pcm: new Float32Array(512), level: gain }
        inputs.set(id, binding)
        normalise()
        return { source, binding }
      } catch {
        disconnect(); inputs.delete(id)
        throw new Error(REALTIME_AUDIO_SOURCE_INVALID)
      }
    }
    const detach = (id: string) => {
      const input = inputs.get(id)
      if (!input || closed) return
      inputs.delete(id); input.revoke?.(); input.disconnect(); normalise()
    }
    return {
      stream: destination.stream,
      attach(id, stream, gain = 1) {
        validateInput(id, gain)
        const track = stream.getAudioTracks().find(track => track.readyState === 'live')
        if (!track) throw new Error(REALTIME_AUDIO_SOURCE_INVALID)
        // Bind one explicit track to avoid MediaStream selecting by ID order.
        addInput(id, gain, level => {
          const source = clock.createMediaStreamSource(new MediaStream([track]))
          try { source.connect(level) } catch (error) { source.disconnect(); throw error }
          return { close: () => source.disconnect() }
        })
      },
      async attachPcm(id, gain = 1, mode = 'unchanged') {
        validateInput(id, gain)
        const playout = await (pcmReady ??= createPcmPlayout(clock, maxSources, options.playout).then(created => {
          if (closed) {
            created.close()
            throw new Error(REALTIME_AUDIO_MIXER_UNAVAILABLE)
          }
          return pcmPlayout = created
        }).catch(() => { throw new Error(REALTIME_AUDIO_MIXER_UNAVAILABLE) }))
        validateInput(id, gain)
        const { source, binding } = addInput(id, gain, level => playout.attach(level, mode))
        return { push: source.push, reset: source.reset, leadMs: source.leadMs, renderStats: source.renderStats, close() {
          if (inputs.get(id) === binding) detach(id)
        } }
      },
      detach,
      programmeTrack(id, permission) {
        permission.throwIfAborted()
        const input = inputs.get(id)
        if (closed || !input || input.revoke) throw new Error(REALTIME_AUDIO_SOURCE_INVALID)
        const route = clock.createMediaStreamDestination()
        const track = route.stream.getAudioTracks()[0]
        if (!track) throw new Error(REALTIME_AUDIO_MIXER_UNAVAILABLE)
        try { input.gain.connect(route) } catch {
          track.stop()
          throw new Error(REALTIME_AUDIO_MIXER_UNAVAILABLE)
        }
        const revoke = () => {
          if (input.revoke !== revoke) return
          permission.removeEventListener('abort', revoke)
          input.revoke = undefined
          track.stop()
          input.gain.disconnect(route)
        }
        input.revoke = revoke
        permission.addEventListener('abort', revoke, { once: true })
        return track
      },
      setGain(id, gain) {
        const input = inputs.get(id)
        if (closed || !input || !validGain(gain)) throw new Error(REALTIME_AUDIO_SOURCE_INVALID)
        input.level = gain; input.gain.gain.setTargetAtTime(gain, context!.currentTime, .02); normalise()
      },
      sampleRms(id) {
        const input = inputs.get(id)
        if (closed || !input) return 0
        input.analyser.getFloatTimeDomainData(input.pcm)
        let energy = 0
        for (const sample of input.pcm) energy += sample * sample
        return Math.sqrt(energy / input.pcm.length)
      },
      stats: () => ({ sources: inputs.size, maxSources, masterGain: normalisation, closed }),
      close,
    }
  } catch { close(); throw new Error(REALTIME_AUDIO_MIXER_UNAVAILABLE) }
}
