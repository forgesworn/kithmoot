import { createVideoPlayout } from './video-playout.js'
import { REALTIME_PCM_WORKLET_NAME, REALTIME_PCM_WORKLET_SOURCE } from './codec-worklet.js'
import { createRealtimeProcessingAudioContext } from './audio-context.js'
import type { PcmRenderStats, RealtimePcmInput } from './pcm-playout.js'
import { MAX_LATE_AUDIO_MS, RealtimeAudioTiming } from './audio-timing.js'

/** Only compressed media crosses this boundary. The caller encrypts it. */
export interface RealtimeEncodedFrame {
  kind: 'video' | 'audio'
  type: 'key' | 'delta'
  timestampUs: number
  durationUs: number
  data: Uint8Array
}

export interface RealtimeCodecConfig {
  width: number
  height: number
  framerate: number
  videoBitrate: number
  audioBitrate: number
}

export const DEFAULT_REALTIME_CODEC_CONFIG: Readonly<RealtimeCodecConfig> = Object.freeze({
  width: 320, height: 180, framerate: 15, videoBitrate: 250_000, audioBitrate: 32_000,
})
export const MAX_REALTIME_FRAME_BYTES = 512 * 1024
export const REALTIME_CODEC_UNAVAILABLE = 'This browser does not support the realtime call codecs'
export const REALTIME_CODEC_FAILED = 'Realtime media processing stopped'
const AUDIO_RATE = 48_000
const AUDIO_BLOCK_FRAMES = 960
const MAX_CODEC_QUEUE = 3
const MAX_PENDING_AUDIO = 3
const MAX_AUDIO_DECODE_WAIT_MS = 60
const MAX_PUBLICATIONS = 4
const MAX_AUDIO_AHEAD_SECONDS = .15

interface Closable { close(): void }
interface CodecChunk {
  readonly type: 'key' | 'delta'
  readonly timestamp: number
  readonly duration?: number | null
  readonly byteLength: number
  copyTo(destination: Uint8Array): void
}
interface AudioBlock extends Closable {
  readonly timestamp: number
  readonly sampleRate: number
  readonly numberOfChannels: number
  readonly numberOfFrames: number
  copyTo(destination: Float32Array, options: { planeIndex: number; format: 'f32-planar' }): void
}
interface Encoder extends Closable {
  readonly state: string
  readonly encodeQueueSize: number
  configure(config: object): void
  encode(input: Closable, options?: { keyFrame: boolean }): void
}
interface Decoder extends Closable {
  readonly state: string
  readonly decodeQueueSize: number
  configure(config: object): void
  decode(chunk: CodecChunk): void
  reset(): void
}
interface AudioDecoder extends Decoder { ondequeue: (() => void) | null }
interface EncoderConstructor {
  new (callbacks: { output(chunk: CodecChunk): void; error(error: unknown): void }): Encoder
  isConfigSupported(config: object): Promise<{ supported?: boolean }>
}
interface DecoderConstructor<T, Instance extends Decoder = Decoder> {
  new (callbacks: { output(frame: T): void; error(error: unknown): void }): Instance
  isConfigSupported(config: object): Promise<{ supported?: boolean }>
}
interface CodecRuntime {
  VideoEncoder: EncoderConstructor
  AudioEncoder: EncoderConstructor
  VideoDecoder: DecoderConstructor<VideoFrame>
  AudioDecoder: DecoderConstructor<AudioBlock, AudioDecoder>
  VideoFrame: new (source: HTMLCanvasElement, init: { timestamp: number; duration: number }) => Closable
  AudioData: new (init: { format: 'f32-planar'; sampleRate: number; numberOfFrames: number; numberOfChannels: number; timestamp: number; data: Float32Array }) => AudioBlock
  EncodedVideoChunk: new (init: { type: 'key' | 'delta'; timestamp: number; duration: number; data: Uint8Array }) => CodecChunk
  EncodedAudioChunk: new (init: { type: 'key' | 'delta'; timestamp: number; duration: number; data: Uint8Array }) => CodecChunk
}

export interface RealtimeCodecStats {
  videoFrames: number
  audioFrames: number
  droppedVideo: number
  droppedAudio: number
}
export interface RealtimeAudioDecodeDrops {
  order: number
  decoderQueue: number
  late: number
  decoderError: number
  outputFormat: number
  playoutQueue: number
}
export interface RealtimeMediaEncoder {
  readonly config: Readonly<RealtimeCodecConfig>
  requestKeyFrame(): void
  stats(): Readonly<RealtimeCodecStats>
  close(): void
}
export interface RealtimeMediaDecoder {
  readonly stream: MediaStream
  push(frame: RealtimeEncodedFrame): boolean
  discontinuity(kind: 'video' | 'audio'): void
  suspendVideo(): void
  stats(): Readonly<RealtimeCodecStats & { videoDecoderActive?: boolean; videoOutput?: 'canvas' | 'frames'; audioDecodeDrops?: Readonly<RealtimeAudioDecodeDrops>; pcmRender?: Readonly<PcmRenderStats> }>
  close(): void
}

function configuration(value: RealtimeCodecConfig = DEFAULT_REALTIME_CODEC_CONFIG): RealtimeCodecConfig {
  const config = { ...value }
  for (const key of ['width', 'height', 'framerate', 'videoBitrate', 'audioBitrate'] as const) {
    if (!Number.isSafeInteger(config[key]) || config[key] <= 0) throw new Error(REALTIME_CODEC_UNAVAILABLE)
  }
  if (config.width > 1920 || config.height > 1080 || config.framerate > 60 ||
      config.videoBitrate > 8_000_000 || config.audioBitrate > 128_000) throw new Error(REALTIME_CODEC_UNAVAILABLE)
  return Object.freeze(config)
}
function videoConfig(config: RealtimeCodecConfig) {
  return { codec: 'vp8', width: config.width, height: config.height, framerate: config.framerate,
    bitrate: config.videoBitrate, latencyMode: 'realtime', bitrateMode: 'variable' }
}
function audioConfig(config: RealtimeCodecConfig) {
  return { codec: 'opus', sampleRate: AUDIO_RATE, numberOfChannels: 1, bitrate: config.audioBitrate }
}
function audioEncoderConfig(config: RealtimeCodecConfig) {
  // One ordered Opus packet per 960-sample worklet block, including silence.
  return { ...audioConfig(config), opus: { frameDuration: 20_000, usedtx: false } }
}
function runtime(): CodecRuntime { return globalThis as unknown as CodecRuntime }
function freshStats(): RealtimeCodecStats { return { videoFrames: 0, audioFrames: 0, droppedVideo: 0, droppedAudio: 0 } }
function closeCodec(codec: Encoder | Decoder | undefined) { if (codec && codec.state !== 'closed') codec.close() }

/** Probe encode and decode explicitly. Unsupported browsers fail closed. */
export async function probeRealtimeCodecs(config?: RealtimeCodecConfig): Promise<{ supported: boolean; reason?: string }> {
  try {
    const c = configuration(config), r = runtime()
    if (typeof document === 'undefined' || typeof AudioContext === 'undefined' || typeof AudioWorkletNode === 'undefined' ||
        !r.VideoFrame || !r.AudioData || !r.EncodedVideoChunk || !r.EncodedAudioChunk) throw new Error()
    const results = await Promise.all([
      r.VideoEncoder.isConfigSupported(videoConfig(c)), r.AudioEncoder.isConfigSupported(audioEncoderConfig(c)),
      r.VideoDecoder.isConfigSupported({ codec: 'vp8', codedWidth: c.width, codedHeight: c.height }),
      r.AudioDecoder.isConfigSupported(audioConfig(c)),
    ])
    if (!results.every(result => result.supported)) throw new Error()
    return { supported: true }
  } catch { return { supported: false, reason: REALTIME_CODEC_UNAVAILABLE } }
}

export interface RealtimeEncoderOptions {
  config?: RealtimeCodecConfig
  onError?(message: string): void
}

/** The input must already have the caller's privacy processing applied. */
export async function createRealtimeEncoder(
  stream: MediaStream,
  onFrame: (frame: RealtimeEncodedFrame) => void | Promise<void>,
  options: RealtimeEncoderOptions = {},
): Promise<RealtimeMediaEncoder> {
  const config = configuration(options.config)
  if (!(await probeRealtimeCodecs(config)).supported) throw new Error(REALTIME_CODEC_UNAVAILABLE)
  if (!stream.getAudioTracks().length && !stream.getVideoTracks().length) throw new Error(REALTIME_CODEC_UNAVAILABLE)
  const r = runtime(), stats = freshStats()
  let closed = false, pending = 0, needsInputKey = true, needsOutputKey = true
  let videoEncoder: Encoder | undefined, audioEncoder: Encoder | undefined
  let video: HTMLVideoElement | undefined, context: AudioContext | undefined
  let worklet: AudioWorkletNode | undefined, source: MediaStreamAudioSourceNode | undefined, mute: GainNode | undefined
  let timer: ReturnType<typeof setInterval> | undefined, lastKeyUs = -Infinity
  const captureTimes: number[] = []
  let lastCaptureUs = -1
  const close = () => {
    if (closed) return
    closed = true; clearInterval(timer)
    captureTimes.length = 0
    closeCodec(videoEncoder); closeCodec(audioEncoder)
    if (video) { video.pause(); video.srcObject = null }
    if (worklet) { worklet.port.onmessage = null; worklet.port.postMessage('stop'); worklet.port.close(); worklet.disconnect() }
    source?.disconnect(); mute?.disconnect()
    if (context) void context.close().catch(() => {})
    // Never stop the caller's camera, microphone or protected-share tracks.
  }
  const fail = () => { if (!closed) { close(); options.onError?.(REALTIME_CODEC_FAILED) } }
  const drop = (kind: 'video' | 'audio') => {
    if (kind === 'video') { stats.droppedVideo++; needsInputKey = true; needsOutputKey = true }
    else stats.droppedAudio++
  }
  const publish = (kind: 'video' | 'audio', chunk: CodecChunk) => {
    if (closed) return
    // Chromium can advance the Opus clock by sample count across a gap
    // in capture. Carry the corresponding input time through encoding so
    // fresh speech after a gap does not look stale to every listener.
    const timestampUs = kind === 'audio' ? captureTimes.shift() : chunk.timestamp
    if (timestampUs === undefined || !Number.isSafeInteger(timestampUs) || timestampUs < 0 ||
        (kind === 'audio' && performance.now() - timestampUs / 1000 > MAX_LATE_AUDIO_MS) ||
        pending >= MAX_PUBLICATIONS ||
        !Number.isSafeInteger(chunk.byteLength) || chunk.byteLength < 1 || chunk.byteLength > MAX_REALTIME_FRAME_BYTES ||
        (kind === 'video' && needsOutputKey && chunk.type !== 'key')) { drop(kind); return }
    const data = new Uint8Array(chunk.byteLength)
    try { chunk.copyTo(data) } catch { fail(); return }
    const duration = chunk.duration ?? (kind === 'audio' ? 20_000 : Math.round(1_000_000 / config.framerate))
    if (!Number.isSafeInteger(duration) || duration <= 0 || duration > 1_000_000) { drop(kind); return }
    if (kind === 'video') { stats.videoFrames++; needsOutputKey = false } else stats.audioFrames++
    pending++
    try {
      Promise.resolve(onFrame({ kind, type: chunk.type, timestampUs, durationUs: duration, data }))
        .catch(fail).finally(() => { pending-- })
    } catch { pending--; fail() }
  }
  try {
    if (stream.getVideoTracks().length) {
      const canvas = document.createElement('canvas'); canvas.width = config.width; canvas.height = config.height
      const drawing = canvas.getContext('2d', { alpha: false })
      if (!drawing) throw new Error()
      video = document.createElement('video'); video.muted = true; video.playsInline = true
      video.srcObject = new MediaStream(stream.getVideoTracks())
      videoEncoder = new r.VideoEncoder({ output: chunk => publish('video', chunk), error: fail })
      videoEncoder.configure(videoConfig(config))
      await video.play()
      timer = setInterval(() => {
        if (closed || !videoEncoder || !video || video.readyState < 2) return
        if (videoEncoder.encodeQueueSize >= MAX_CODEC_QUEUE || pending >= MAX_PUBLICATIONS) { drop('video'); return }
        try {
          const timestamp = Math.round(performance.now() * 1000)
          drawing.fillStyle = '#000'; drawing.fillRect(0, 0, config.width, config.height)
          if (stream.getVideoTracks()[0]?.enabled && video.videoWidth && video.videoHeight) {
            const scale = Math.min(config.width / video.videoWidth, config.height / video.videoHeight)
            const width = video.videoWidth * scale, height = video.videoHeight * scale
            drawing.drawImage(video, (config.width - width) / 2, (config.height - height) / 2, width, height)
          }
          const frame = new r.VideoFrame(canvas, { timestamp, duration: Math.round(1_000_000 / config.framerate) })
          try {
            const keyFrame = needsInputKey || timestamp - lastKeyUs >= 1_000_000
            videoEncoder.encode(frame, { keyFrame }); needsInputKey = false
            if (keyFrame) lastKeyUs = timestamp
          } finally { frame.close() }
        } catch { fail() }
      }, 1000 / config.framerate)
    }
    if (stream.getAudioTracks().length) {
      context = createRealtimeProcessingAudioContext()
      if (context.sampleRate !== AUDIO_RATE || !context.audioWorklet) throw new Error()
      audioEncoder = new r.AudioEncoder({ output: chunk => publish('audio', chunk), error: fail })
      audioEncoder.configure(audioEncoderConfig(config))
      const url = URL.createObjectURL(new Blob([REALTIME_PCM_WORKLET_SOURCE], { type: 'text/javascript' }))
      try { await context.audioWorklet.addModule(url) } finally { URL.revokeObjectURL(url) }
      const audioContext = context
      worklet = new AudioWorkletNode(context, REALTIME_PCM_WORKLET_NAME, { numberOfInputs: 1,
        numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: 'explicit' })
      worklet.port.onmessage = event => {
        if (closed || !audioEncoder || !worklet) return
        try {
          const message: unknown = event.data
          if (!message || typeof message !== 'object') return
          const { pcm, frame } = message as { pcm?: unknown; frame?: unknown }
          if (!(pcm instanceof ArrayBuffer) || pcm.byteLength !== AUDIO_BLOCK_FRAMES * 4 ||
              typeof frame !== 'number' || !Number.isSafeInteger(frame) || frame < 0) return
          // A stalled main thread can leave one old worklet message waiting.
          // Compare against the audio clock before sending it into encryption.
          const ageSeconds = audioContext.currentTime - frame / AUDIO_RATE
          if (ageSeconds > .15 || ageSeconds < -.02) { drop('audio'); return }
          if (audioEncoder.encodeQueueSize >= MAX_CODEC_QUEUE || captureTimes.length >= MAX_CODEC_QUEUE ||
              pending >= MAX_PUBLICATIONS) { drop('audio'); return }
          const timestamp = Math.max(lastCaptureUs + 1, Math.round(performance.now() * 1000 - ageSeconds * 1_000_000))
          const audio = new r.AudioData({ format: 'f32-planar', sampleRate: AUDIO_RATE,
            numberOfFrames: AUDIO_BLOCK_FRAMES, numberOfChannels: 1,
            timestamp, data: new Float32Array(pcm) })
          captureTimes.push(timestamp)
          lastCaptureUs = timestamp
          try { audioEncoder.encode(audio) } finally { audio.close() }
        } catch { fail() } finally { worklet?.port.postMessage('ack') }
      }
      source = context.createMediaStreamSource(new MediaStream(stream.getAudioTracks()))
      mute = context.createGain(); mute.gain.value = 0
      source.connect(worklet); worklet.connect(mute); mute.connect(context.destination)
      await context.resume()
      if (context.state !== 'running') throw new Error()
    }
    return { config, requestKeyFrame: () => { needsInputKey = true; needsOutputKey = true },
      stats: () => ({ ...stats }), close }
  } catch { close(); throw new Error(REALTIME_CODEC_FAILED) }
}

export interface RealtimeDecoderOptions {
  config?: RealtimeCodecConfig
  audio?: boolean
  video?: boolean
  deferVideo?: boolean
  /** The call owns this clock. Each decoder still owns its source track. */
  getAudioContext?(): AudioContext
  pcmPlayout?: RealtimePcmInput
  onKeyFrameRequired?(): void
  onError?(message: string): void
}

export async function createRealtimeDecoder(options: RealtimeDecoderOptions = {}): Promise<RealtimeMediaDecoder> {
  const config = configuration(options.config)
  if (!(await probeRealtimeCodecs(config)).supported) throw new Error(REALTIME_CODEC_UNAVAILABLE)
  const r = runtime(), stats = freshStats()
  const audioDecodeDrops: RealtimeAudioDecodeDrops = { order: 0, decoderQueue: 0, late: 0, decoderError: 0, outputFormat: 0, playoutQueue: 0 }
  const dropAudio = (reason: keyof RealtimeAudioDecodeDrops): false => {
    audioDecodeDrops[reason]++
    stats.droppedAudio++
    return false
  }
  let video: ReturnType<typeof createVideoPlayout> | undefined
  const outputTracks: MediaStreamTrack[] = []
  let context: AudioContext | undefined, videoDecoder: Decoder | undefined, audioDecoder: AudioDecoder | undefined
  let closed = false, needsVideoKey = true, nextAudioTime = 0, lastVideoUs = -1, lastAudioUs = -1
  let requestedKey = false
  const pendingAudio: { chunk: CodecChunk; expiresAt: number }[] = []
  const audioTiming = new RealtimeAudioTiming()
  let lastAudioSubmission: number | undefined
  const pcm = options.audio !== false ? options.pcmPlayout : undefined
  const playing = new Map<AudioBufferSourceNode, number>()
  const discardExpiredAudio = (now: number) => {
    while (pendingAudio.length) {
      const { chunk, expiresAt } = pendingAudio[0]
      if (audioTiming.isLate(chunk.timestamp, now)) dropAudio('late')
      else if (expiresAt <= now) dropAudio('decoderQueue')
      else break
      pendingAudio.shift()
    }
  }
  const submitAudio = (decoder: AudioDecoder, chunk: CodecChunk, now: number) => {
    decoder.decode(chunk)
    lastAudioSubmission = now
  }
  const resetAudioDecoder = (decoder: AudioDecoder) => {
    decoder.reset(); decoder.configure(audioConfig(config))
    lastAudioSubmission = undefined
  }
  const drainAudio = (decoder: AudioDecoder, now: number) => {
    discardExpiredAudio(now)
    while (pendingAudio.length && decoder.decodeQueueSize < MAX_CODEC_QUEUE) {
      const { chunk } = pendingAudio.shift()!
      try { submitAudio(decoder, chunk, now) } catch { dropAudio('decoderError') }
    }
  }
  const stopAudio = () => {
    pendingAudio.length = 0
    for (const node of playing.keys()) { node.onended = null; try { node.stop() } catch {} node.disconnect() }
    playing.clear(); nextAudioTime = 0
  }
  const close = () => {
    if (closed) return
    closed = true
    if (audioDecoder) audioDecoder.ondequeue = null
    closeCodec(videoDecoder); closeCodec(audioDecoder); stopAudio(); pcm?.close()
    video?.close()
    for (const track of outputTracks) if (track !== video?.track) track.stop()
    if (context && !options.getAudioContext) void context.close().catch(() => {})
  }
  const fail = () => { if (!closed) { close(); options.onError?.(REALTIME_CODEC_FAILED) } }
  const requestKey = () => {
    needsVideoKey = true
    if (!requestedKey) { requestedKey = true; options.onKeyFrameRequired?.() }
  }
  const startVideo = (output: ReturnType<typeof createVideoPlayout>) => {
    const decoder: Decoder = new r.VideoDecoder({ error: () => { if (decoder === videoDecoder) fail() }, output: frame => {
      try {
        if (closed || decoder !== videoDecoder || needsVideoKey) return
        if (!output.show(frame)) stats.droppedVideo++
      } catch { fail() } finally { frame.close() }
    } })
    videoDecoder = decoder
    decoder.configure({ codec: 'vp8', codedWidth: config.width, codedHeight: config.height })
    return decoder
  }
  const discontinuity = (kind: 'video' | 'audio') => {
    if (closed) return
    if (kind === 'video') {
      if (!videoDecoder || !video) return
      videoDecoder.reset(); videoDecoder.configure({ codec: 'vp8', codedWidth: config.width, codedHeight: config.height })
      lastVideoUs = -1; requestKey()
      video.clear()
    } else {
      stopAudio(); pcm?.reset(); audioTiming.reset(); lastAudioUs = -1
      if (audioDecoder) resetAudioDecoder(audioDecoder)
    }
  }
  try {
    if (options.video !== false) {
      const output = createVideoPlayout(config, () => { stats.videoFrames++ }, fail)
      video = output
      outputTracks.push(output.track)
      if (!options.deferVideo) startVideo(output)
    }
    if (options.audio !== false) {
      const audioContext = pcm ? undefined : (context = options.getAudioContext?.() ?? createRealtimeProcessingAudioContext())
      const destination = audioContext?.createMediaStreamDestination()
      if (destination) outputTracks.push(...destination.stream.getAudioTracks())
      audioDecoder = new r.AudioDecoder({ error: fail, output: frame => {
        try {
          if (closed) return
          if (frame.sampleRate !== AUDIO_RATE || frame.numberOfChannels !== 1 || frame.numberOfFrames < 1 ||
              frame.numberOfFrames > AUDIO_RATE / 5) { dropAudio('outputFormat'); return }
          if (lastAudioSubmission !== undefined && performance.now() - lastAudioSubmission > MAX_LATE_AUDIO_MS) {
            dropAudio('late'); return
          }
          if (pcm) {
            const queued = pcm.push(frame.numberOfFrames, samples => frame.copyTo(samples, { planeIndex: 0, format: 'f32-planar' }))
            if (queued) stats.audioFrames++
            else dropAudio('playoutQueue')
            return
          }
          if (!audioContext || !destination) return
          const now = audioContext.currentTime
          if (nextAudioTime - now > MAX_AUDIO_AHEAD_SECONDS) { dropAudio('playoutQueue'); return }
          if (playing.size >= 12) {
            // An ended event can lag behind the render clock under load.
            for (const [node, end] of playing) {
              if (end > now) break
              playing.delete(node); node.onended = null; node.disconnect()
            }
            if (playing.size >= 12) { dropAudio('playoutQueue'); return }
          }
          const buffer = audioContext.createBuffer(1, frame.numberOfFrames, AUDIO_RATE)
          frame.copyTo(buffer.getChannelData(0), { planeIndex: 0, format: 'f32-planar' })
          const source = audioContext.createBufferSource(); source.buffer = buffer; source.connect(destination)
          source.onended = () => { playing.delete(source); source.disconnect() }
          const start = Math.max(now + .01, nextAudioTime)
          nextAudioTime = start + frame.numberOfFrames / AUDIO_RATE
          playing.set(source, nextAudioTime)
          source.start(start); stats.audioFrames++
        } catch { fail() } finally { frame.close() }
      } })
      audioDecoder.configure(audioConfig(config))
      audioDecoder.ondequeue = () => { if (!closed && audioDecoder) drainAudio(audioDecoder, performance.now()) }
      if (audioContext && audioContext.state !== 'running') await audioContext.resume()
      if (audioContext && audioContext.state !== 'running') throw new Error()
    }
    if (!outputTracks.length && !pcm) throw new Error()
    return {
      stream: new MediaStream(outputTracks),
      push(frame) {
        if (closed || !frame || typeof frame !== 'object') return false
        if ((frame.kind !== 'video' && frame.kind !== 'audio') || (frame.type !== 'key' && frame.type !== 'delta') ||
            !Number.isSafeInteger(frame.timestampUs) || frame.timestampUs < 0 || !Number.isSafeInteger(frame.durationUs) ||
            frame.durationUs <= 0 || frame.durationUs > 1_000_000 || !(frame.data instanceof Uint8Array) ||
            frame.data.byteLength < 1 || frame.data.byteLength > MAX_REALTIME_FRAME_BYTES) return false
        const chunkOptions = { type: frame.type, timestamp: frame.timestampUs, duration: frame.durationUs, data: frame.data }
        if (frame.kind === 'audio') {
          const decoder = audioDecoder
          if (!decoder) return false
          if (frame.timestampUs <= lastAudioUs) return dropAudio('order')
          try {
            const now = performance.now()
            lastAudioUs = frame.timestampUs
            if (!audioTiming.observe(frame.timestampUs, now)) return dropAudio('late')
            // The decoder has been idle long enough for any in-flight audio to be stale.
            // Clear it before resuming with current speech.
            if (lastAudioSubmission !== undefined && now - lastAudioSubmission > MAX_LATE_AUDIO_MS) {
              discardExpiredAudio(now)
              resetAudioDecoder(decoder)
            }
            const chunk = new r.EncodedAudioChunk(chunkOptions)
            drainAudio(decoder, now)
            if (decoder.decodeQueueSize < MAX_CODEC_QUEUE) submitAudio(decoder, chunk, now)
            else {
              if (pendingAudio.length >= MAX_PENDING_AUDIO) { pendingAudio.shift(); dropAudio('decoderQueue') }
              pendingAudio.push({ chunk, expiresAt: now + MAX_AUDIO_DECODE_WAIT_MS })
            }
            return true
          } catch { return dropAudio('decoderError') }
        }
        if (!video) return false
        if (!videoDecoder) {
          if (frame.type !== 'key') { stats.droppedVideo++; requestKey(); return false }
          try { videoDecoder = startVideo(video) } catch { fail(); return false }
        }
        if (frame.timestampUs <= lastVideoUs) { stats.droppedVideo++; return false }
        if (videoDecoder.decodeQueueSize >= MAX_CODEC_QUEUE) {
          stats.droppedVideo++; discontinuity('video')
          return false
        }
        if (needsVideoKey && frame.type !== 'key') { stats.droppedVideo++; requestKey(); return false }
        try {
          const chunk = new r.EncodedVideoChunk(chunkOptions)
          needsVideoKey = false; requestedKey = false; lastVideoUs = frame.timestampUs
          videoDecoder.decode(chunk); return true
        } catch {
          stats.droppedVideo++; discontinuity('video'); return false
        }
      },
      suspendVideo() {
        if (closed || !videoDecoder) return
        const previous = videoDecoder
        videoDecoder = undefined
        closeCodec(previous)
        needsVideoKey = true
        requestedKey = false
        lastVideoUs = -1
        video?.clear()
      },
      discontinuity, stats: () => ({
        ...stats, ...(video ? { videoOutput: video.mode, videoDecoderActive: !!videoDecoder } : {}), ...(audioDecoder ? { audioDecodeDrops: { ...audioDecodeDrops } } : {}),
        ...(pcm?.renderStats ? { pcmRender: pcm.renderStats() } : {}),
      }), close,
    }
  } catch { close(); throw new Error(REALTIME_CODEC_FAILED) }
}
