export const markerPeriodMs = 1_500
export const markerDurationMs = 300
// Two distinct bins per source on the worklet's 20 ms grid. Preserve the
// original pair and reserve 1350/2550 for the independent output check.
export const markerBands = [
  [950, 1_750], [1_150, 2_150], [1_450, 3_050], [1_550, 3_150],
  [1_650, 3_250], [1_850, 3_350], [1_950, 3_450], [2_050, 3_550],
  [2_250, 3_650], [2_350, 3_750], [2_450, 3_850], [2_650, 3_950],
  [2_750, 4_050], [2_850, 4_150], [2_950, 4_250], [1_050, 4_350],
]
// Keep adjacent syllables overlapping without wrapping source 16 onto 1.
export const markerOffsetMs = (speakers: number) => Math.min(100, markerPeriodMs / speakers)
export const duplicateDelayMs = 620

/** The test's own recorder or microphone lost its clock, so the run measured nothing:
 *  it is no evidence for the call or against it. The report names it by this class. */
export class RecorderFault extends Error {
  override name = 'RecorderFault'
}

type ListeningMic = { context: AudioContext; gain: GainNode; clockOriginMs: number }
type Marker = { source: number; onsetMs: number; durationMs: number }
type Heartbeat = { throughMs: number; signalWindows: number; peakRms: number }
type ClockAnchor = { renderMs: number; wallMs: number; ageMs: number }
type ListeningOutput = {
  context: AudioContext
  stream: MediaStream
  anchors: ClockAnchor[]
  markers: Marker[]
  markerLimit: number
  firstFrameMs: number | null
  processedThroughMs: number | null
  signalWindows: number
  peakRms: number
  referenceMarkerMs: number | null
}
declare global {
  interface Window {
    __performanceListeningMic?: ListeningMic
    __performanceMicRequests?: number
    __performanceListeningOutput?: ListeningOutput
    __performanceListeningDuplicate?: AudioContext
    __performanceListeningCaptureTab?: () => Promise<MediaStream>
  }
}

/** In-page capture keeps Chromium's native tab-audio capture device available. */
export function installListeningMedia({ device, origin, bands, periodMs, durationMs, offsetMs }: {
  device: number; origin: string; bands: number[][]; periodMs: number; durationMs: number; offsetMs: number
}) {
  if (window.origin !== origin || !['localhost', '127.0.0.1', '[::1]'].includes(new URL(origin).hostname) ||
    window.__performanceListeningCaptureTab) return
  const nativeDisplayMedia = MediaDevices.prototype.getDisplayMedia.bind(navigator.mediaDevices)
  MediaDevices.prototype.getDisplayMedia = async () => { throw new Error('Use the synthetic presentation fixture') }
  window.__performanceListeningCaptureTab = async () => {
    type CaptureTrack = MediaStreamTrack & { getCaptureHandle?(): { handle: string } | null }
    const media = navigator.mediaDevices as MediaDevices & {
      setCaptureHandleConfig(config: { handle: string; permittedOrigins: string[] }): void
    }
    const handle = crypto.randomUUID()
    media.setCaptureHandleConfig({ handle, permittedOrigins: [origin] })
    const options = {
      video: { frameRate: { max: 1 }, width: { max: 160 }, height: { max: 90 } },
      audio: { suppressLocalAudioPlayback: true, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      preferCurrentTab: true,
      selfBrowserSurface: 'include',
      systemAudio: 'exclude',
      surfaceSwitching: 'exclude',
      monitorTypeSurfaces: 'exclude',
    }
    const capture = nativeDisplayMedia(options)
    let timedOut = false
    let timer: ReturnType<typeof setTimeout> | undefined
    void capture.then(stream => { if (timedOut) stream.getTracks().forEach(track => track.stop()) }, () => {})
    let stream: MediaStream
    try {
      stream = await Promise.race([capture, new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true
          reject(new Error('The Chromium test-tab audio capture did not start'))
        }, 5_000)
      })])
    } finally {
      clearTimeout(timer)
    }
    const video = stream.getVideoTracks()[0] as CaptureTrack | undefined
    const audio = stream.getAudioTracks()[0]
    const settings = audio?.getSettings() as (MediaTrackSettings & { suppressLocalAudioPlayback?: boolean }) | undefined
    if (video?.getSettings().displaySurface !== 'browser' || video.getCaptureHandle?.()?.handle !== handle ||
      !audio || settings?.suppressLocalAudioPlayback !== true) {
      stream.getTracks().forEach(track => track.stop())
      throw new Error('Chromium did not capture the dedicated test tab with local output suppressed')
    }
    video.enabled = false
    return stream
  }
  window.__performanceMicRequests = 0
  async function microphone() {
    window.__performanceMicRequests!++
    const context = new AudioContext()
    await context.resume()
    const rate = context.sampleRate
    const buffer = context.createBuffer(1, Math.round(rate * periodMs / 1000), rate)
    const samples = buffer.getChannelData(0)
    const frequencies = bands[device - 1] ?? []
    // Cycle the voice pitch independently of its two identifying tones.
    const pitch = 175 + (device - 1) % 4 * 35
    let phase = 0
    for (let frame = 0; frame < Math.round(rate * durationMs / 1000); frame++) {
      const seconds = frame / rate
      const envelope = Math.min(1, seconds / 0.025, (durationMs / 1000 - seconds) / 0.025)
      const syllable = 0.65 + 0.35 * Math.sin(2 * Math.PI * 5 * seconds)
      phase += 2 * Math.PI * (pitch + 22 * Math.sin(2 * Math.PI * 4 * seconds)) / rate
      let voiced = 0
      for (let harmonic = 1; harmonic <= 7; harmonic++) voiced += Math.sin(harmonic * phase) / harmonic ** 1.4
      const marker = frequencies.reduce((sum, frequency) => sum + 0.085 * Math.sin(2 * Math.PI * frequency * seconds), 0)
      samples[frame] = envelope * (voiced * syllable * 0.16 + marker)
    }
    const source = context.createBufferSource()
    const destination = context.createMediaStreamDestination()
    const gain = context.createGain()
    source.buffer = buffer
    source.loop = true
    source.connect(gain).connect(destination)
    const now = context.currentTime
    const clockOriginMs = performance.timeOrigin + performance.now() - now * 1000
    const offsetSeconds = ((clockOriginMs + now * 1000 - (device - 1) * offsetMs) % periodMs) / 1000
    source.start(now, offsetSeconds)
    const microphone = { context, gain, clockOriginMs }
    window.__performanceListeningMic = microphone
    const track = destination.stream.getAudioTracks()[0]!
    const stop = track.stop.bind(track)
    track.stop = () => {
      stop()
      if (window.__performanceListeningMic === microphone) delete window.__performanceListeningMic
      if (context.state !== 'closed') void context.close().catch(() => {})
    }
    return track
  }
  function camera() {
    const canvas = document.createElement('canvas')
    canvas.width = 640
    canvas.height = 480
    const context = canvas.getContext('2d')!
    let frame = 0
    const draw = () => {
      context.fillStyle = '#26765b'
      context.fillRect(0, 0, canvas.width, canvas.height)
      context.fillStyle = '#fce189'
      context.fillRect((frame++ * 9) % 560, 80, 80, 320)
    }
    draw()
    const timer = setInterval(draw, 80)
    const track = canvas.captureStream(12).getVideoTracks()[0]!
    const stop = track.stop.bind(track)
    track.stop = () => { clearInterval(timer); stop() }
    return track
  }
  const syntheticMedia: MediaDevices['getUserMedia'] = async constraints => {
    if (!constraints?.audio && !constraints?.video) throw new TypeError('Synthetic media needs audio or video')
    const stream = new MediaStream()
    try {
      if (constraints.audio) stream.addTrack(await microphone())
      if (constraints.video) stream.addTrack(camera())
      return stream
    } catch (error) {
      stream.getTracks().forEach(track => track.stop())
      throw error
    }
  }
  MediaDevices.prototype.getUserMedia = syntheticMedia
  navigator.mediaDevices.getUserMedia = syntheticMedia
  if ('webkitGetUserMedia' in navigator) Object.defineProperty(navigator, 'webkitGetUserMedia', {
    value: () => { throw new Error('Use the synthetic capture fixture') },
  })
}

/** The worklet emits timing and presence only. PCM never leaves the browser audio graph. */
export const listeningWorklet = `
class ListeningMarkerProcessor extends AudioWorkletProcessor {
  constructor({ processorOptions }) {
    super()
    this.bands = processorOptions.bands.map(pair => pair.map(frequency => ({
      coefficient: 2 * Math.cos(2 * Math.PI * frequency / sampleRate), previous: 0, earlier: 0
    })))
    this.reportWindows = processorOptions.reportWindows
    this.bursts = this.bands.map(() => ({ start: null, end: 0 }))
    this.windowFrames = Math.round(sampleRate * 0.020)
    this.frames = 0
    this.energy = 0
    this.nextReport = 0
    this.signalWindows = 0
    this.peakRms = 0
  }

  process([channels], [output]) {
    const signal = channels?.[0]
    for (let index = 0; index < output[0].length; index++) {
      const value = signal?.[index] || 0
      this.energy += value * value
      for (const pair of this.bands) {
        for (const band of pair) {
          const power = value + band.coefficient * band.previous - band.earlier
          band.earlier = band.previous
          band.previous = power
        }
      }
      if (++this.frames < this.windowFrames) continue
      const end = (currentFrame + index + 1) * 1000 / sampleRate
      const meanSquare = this.energy / this.frames
      if (meanSquare >= 0.0001) this.signalWindows++
      this.peakRms = Math.max(this.peakRms, Math.sqrt(meanSquare))
      let mask = 0
      for (let index = 0; index < this.bands.length; index++) {
        const pair = this.bands[index]
        const detected = pair.every(band => {
          const power = band.previous ** 2 + band.earlier ** 2 - band.coefficient * band.previous * band.earlier
          return power * 4 / this.frames ** 2 >= Math.max(0.00016, meanSquare * 0.055)
        })
        // every() short-circuits, so clear all filter state before the next window.
        for (const band of pair) band.previous = band.earlier = 0
        const burst = this.bursts[index]
        if (detected) {
          mask |= 1 << index
          burst.start ??= end - 20
          burst.end = end
        } else if (burst.start !== null && end - burst.end >= 60) {
          const durationMs = burst.end - burst.start
          if (durationMs >= 100) this.port.postMessage({ source: index + 1, onsetMs: burst.start, durationMs })
          burst.start = null
        }
      }
      // Mute checks must see even a single window, including uninterrupted tones.
      if (this.reportWindows) this.port.postMessage({ end, mask, signal: meanSquare >= 0.0001 })
      this.frames = 0
      this.energy = 0
      if (end >= this.nextReport) {
        this.port.postMessage({ throughMs: end, signalWindows: this.signalWindows, peakRms: this.peakRms })
        this.nextReport = end + 200
      }
    }
    // The worklet renders silence to keep the analyser running without feeding the capture back into itself.
    return true
  }
}
registerProcessor('performance-listening', ListeningMarkerProcessor)
`

/** Capture exactly the dedicated test tab, including native media element and Web Audio output. */
export async function startListening({ bands, worklet }: { bands: number[][]; worklet: string }) {
  if (!window.__performanceListeningCaptureTab) {
    throw new Error('The listening collector requires a loopback test page')
  }
  const permissions = await Promise.all((['camera', 'microphone'] as const).map(name => navigator.permissions.query({ name })))
  if (permissions.some(permission => permission.state !== 'denied')) {
    throw new Error('Real camera and microphone permissions must be denied in the listening fixture')
  }
  const stream = await window.__performanceListeningCaptureTab()
  const audio = stream.getAudioTracks()[0]!
  const context = new AudioContext({ sinkId: { type: 'none' } } as AudioContextOptions)
  const url = URL.createObjectURL(new Blob([worklet], { type: 'text/javascript' }))
  const referenceBand = [1_350, 2_550]
  const referenceSource = bands.length + 1
  try {
    await context.audioWorklet.addModule(url)
    await context.resume()
    const output: ListeningOutput = {
      context, stream, anchors: [], markers: [], firstFrameMs: null, processedThroughMs: null,
      // 45 minutes at one marker every 1.5 s, plus join time and repeats.
      markerLimit: Math.max(12_000, bands.length * 4_000),
      signalWindows: 0, peakRms: 0, referenceMarkerMs: null,
    }
    let referenceReceived: (() => void) | undefined
    const analyser = new AudioWorkletNode(context, 'performance-listening', {
      channelCount: 1, channelCountMode: 'explicit', outputChannelCount: [1],
      processorOptions: { bands: [...bands, referenceBand] },
    })
    analyser.port.onmessage = ({ data }: MessageEvent<Marker | Heartbeat>) => {
      if ('throughMs' in data) {
        output.firstFrameMs ??= data.throughMs
        output.processedThroughMs = data.throughMs
        output.signalWindows = data.signalWindows
        output.peakRms = data.peakRms
        const { contextTime, performanceTime } = context.getOutputTimestamp()
        if (contextTime !== undefined && contextTime > 0 && performanceTime !== undefined && performanceTime > 0) {
          const renderMs = contextTime * 1000
          const wallMs = performance.timeOrigin + performanceTime
          const previous = output.anchors.at(-1)
          if (output.anchors.length < 16_000 && (!previous || renderMs > previous.renderMs && wallMs > previous.wallMs)) {
            output.anchors.push({ renderMs, wallMs, ageMs: Math.abs(performance.now() - performanceTime) })
          }
        }
      } else if (data.source === referenceSource) {
        output.referenceMarkerMs = data.durationMs
        referenceReceived?.()
      } else if (output.markers.length < output.markerLimit) {
        output.markers.push(data)
      }
    }
    context.createMediaStreamSource(new MediaStream([audio])).connect(analyser).connect(context.destination)
    window.__performanceListeningOutput = output
    // Prove that the dedicated tab's ordinary media-element path reaches
    // the detector, even on a target where the workload expects silence.
    const referenceContext = new AudioContext()
    const referenceElement = document.createElement('audio')
    let referenceTimer: ReturnType<typeof setTimeout> | undefined
    try {
      await referenceContext.resume()
      const destination = referenceContext.createMediaStreamDestination()
      const gain = referenceContext.createGain()
      gain.gain.value = 0.18
      gain.connect(destination)
      referenceElement.srcObject = destination.stream
      document.body.append(referenceElement)
      await referenceElement.play()
      await new Promise<void>((resolve, reject) => {
        referenceReceived = resolve
        referenceTimer = setTimeout(() => reject(new Error(
          `Known synthetic output did not reach the tab detector (rendered ${output.processedThroughMs ?? 0} ms, ${output.signalWindows} signal windows, peak RMS ${output.peakRms.toFixed(3)})`,
        )), 1_500)
        const start = referenceContext.currentTime + 0.1
        for (const frequency of referenceBand) {
          const tone = referenceContext.createOscillator()
          tone.frequency.value = frequency
          tone.connect(gain)
          tone.start(start)
          tone.stop(start + 0.3)
        }
      })
    } finally {
      clearTimeout(referenceTimer)
      referenceReceived = undefined
      referenceElement.pause()
      referenceElement.remove()
      await referenceContext.close()
    }
  } catch (error) {
    delete window.__performanceListeningOutput
    stream.getTracks().forEach(track => track.stop())
    await context.close()
    throw error
  } finally {
    URL.revokeObjectURL(url)
  }
}

/** Only score complete slots inside the recorded interval. Report timing relative to
 * the synthetic schedule, which includes the Chromium tab-capture observation delay. */
export function readListening({ startMs, endMs, devices, sourceCount, periodMs, offsetMs, maxAnchorIntervalLimitMs = 500, settling }: {
  startMs: number; endMs: number; devices: number[]; sourceCount: number; periodMs: number; offsetMs: number
  /** Anchors are posted from the page's main thread. A run that slows that thread on
   *  purpose may space them further apart; the clock step limit still applies. */
  maxAnchorIntervalLimitMs?: number
  /** Sources whose uplink the run cuts at `startMs`. What they lose before `untilMs`
   *  is counted apart from the rest; every other source is scored from `startMs`. */
  settling?: { sources: number[]; untilMs: number }
}) {
  const output = window.__performanceListeningOutput
  if (!output) throw new Error('The tab-output analyser is missing')
  const anchors = output.anchors.filter(anchor => anchor.wallMs >= startMs - 600 && anchor.wallMs <= endMs + 600)
  const anchorStart = anchors[0]
  const anchorEnd = anchors.at(-1)
  let maxClockStepMs = 0
  let maxAnchorIntervalMs = 0
  for (const [index, anchor] of anchors.entries()) {
    const previous = anchors[index - 1]
    if (!previous) continue
    const elapsedMs = anchor.wallMs - previous.wallMs
    maxAnchorIntervalMs = Math.max(maxAnchorIntervalMs, elapsedMs)
    maxClockStepMs = Math.max(maxClockStepMs, Math.abs(elapsedMs - (anchor.renderMs - previous.renderMs)))
  }
  const maxAnchorAgeMs = Math.max(0, ...anchors.map(anchor => anchor.ageMs))
  const clockDriftMs = anchorStart && anchorEnd
    ? anchorEnd.wallMs - anchorStart.wallMs - (anchorEnd.renderMs - anchorStart.renderMs) : null
  function align(renderMs: number | null) {
    if (renderMs === null || !anchorStart || !anchorEnd || anchors.length < 2 ||
      renderMs < anchorStart.renderMs - 100 || renderMs > anchorEnd.renderMs + 100) return null
    let low = 0
    let high = anchors.length - 1
    while (high - low > 1) {
      const mid = Math.floor((low + high) / 2)
      if (anchors[mid]!.renderMs <= renderMs) low = mid
      else high = mid
    }
    const previous = anchors[low]!
    const next = anchors[high]!
    const fraction = (renderMs - previous.renderMs) / (next.renderMs - previous.renderMs)
    return previous.wallMs + fraction * (next.wallMs - previous.wallMs)
  }
  const started = Math.max(anchorStart?.wallMs ?? Infinity, align(output.firstFrameMs) ?? 0)
  const through = Math.min(anchorEnd?.wallMs ?? -Infinity, align(output.processedThroughMs) ?? Infinity)
  const inputState = output.stream.getAudioTracks()[0]?.readyState ?? null
  const earlyMs = Math.round(periodMs / 10)
  const firstMs = Math.max(startMs, started)
  const lastMs = Math.min(endMs, through)
  const captureValid = through >= endMs - 500 && started <= startMs + 300 && anchors.length >= 2 &&
    maxClockStepMs <= 100 && maxAnchorAgeMs <= 100 && maxAnchorIntervalMs <= maxAnchorIntervalLimitMs && inputState === 'live' &&
    output.context.state === 'running' && output.anchors.length < 16_000 && output.markers.length < output.markerLimit
  const sources = Array.from({ length: sourceCount }, (_, index) => {
    const source = index + 1
    const expected = devices.includes(source)
    const markers = output.markers.filter(marker => marker.source === source)
    const startOffsetMs = index * offsetMs
    const slotFrom = (ms: number) => Math.ceil((ms + earlyMs - startOffsetMs) / periodMs) * periodMs + startOffsetMs
    const slotsFrom = (slotMs: number) => Math.max(0, Math.floor((lastMs + earlyMs - slotMs) / periodMs))
    const firstSlotMs = slotFrom(firstMs)
    const settledSlotMs = settling?.sources.includes(source) ? Math.max(firstSlotMs, slotFrom(settling.untilMs)) : firstSlotMs
    const slots = new Map<number, Marker[]>()
    let detected = 0
    for (const marker of markers) {
      const onsetMs = align(marker.onsetMs)
      if (onsetMs === null) continue
      const slotMs = Math.floor((onsetMs - startOffsetMs + earlyMs) / periodMs) * periodMs + startOffsetMs
      if (onsetMs >= firstMs && onsetMs < lastMs) detected++
      if (slotMs < firstSlotMs || slotMs + periodMs - earlyMs > lastMs) continue
      const matches = slots.get(slotMs) ?? []
      matches.push({ ...marker, onsetMs })
      slots.set(slotMs, matches)
    }
    const scored = slotsFrom(settledSlotMs)
    const lost = Array.from({ length: slotsFrom(firstSlotMs) }, (_, slot) => firstSlotMs + slot * periodMs).filter(slotMs => !slots.has(slotMs))
    const lostSettling = lost.filter(slotMs => slotMs < settledSlotMs).length
    const firstOnsets = Array.from(slots, ([slotMs, matches]) => matches[0]!.onsetMs - slotMs).sort((a, b) => a - b)
    const detectedOnsets = Array.from(slots.values(), matches => matches[0]!.onsetMs).sort((a, b) => a - b)
    const shortestMarker = Math.min(Infinity, ...Array.from(slots.values(), matches => matches[0]!.durationMs))
    const gaps = detectedOnsets.slice(1).map((onset, index) => onset - detectedOnsets[index]!)
    const duplicatedSlots = Array.from(slots).filter(([, matches]) => matches.length > 1)
    const maxRepeatDelayMs = Math.max(0, ...duplicatedSlots.map(([, matches]) => matches.at(-1)!.onsetMs - matches[0]!.onsetMs))
    return {
      source, expected, detected, scored: expected && captureValid ? scored : null,
      missing: expected && captureValid ? lost.length - lostSettling : null,
      settlingScored: expected && captureValid ? slotsFrom(firstSlotMs) - scored : null,
      settlingMissing: expected && captureValid ? lostSettling : null,
      // When each lost marker was due, from the start of the window.
      missedAtMs: expected && captureValid ? lost.map(slotMs => Math.round(slotMs - startMs)) : null,
      duplicated: expected && captureValid ? duplicatedSlots.length : null,
      // When each marker heard twice was due, from the start of the window.
      repeatedAtMs: expected && captureValid ? duplicatedSlots.map(([slotMs]) => Math.round(slotMs - startMs)) : null,
      unexpected: !expected && captureValid ? detected : null,
      onsetP50Ms: captureValid && firstOnsets.length ? Math.round(firstOnsets[Math.ceil(firstOnsets.length * 0.5) - 1]!) : null,
      onsetP95Ms: captureValid && firstOnsets.length ? Math.round(firstOnsets[Math.ceil(firstOnsets.length * 0.95) - 1]!) : null,
      onsetMaxMs: captureValid && firstOnsets.length ? Math.round(firstOnsets.at(-1)!) : null,
      shortestMarkerMs: captureValid && Number.isFinite(shortestMarker) ? Math.round(shortestMarker) : null,
      maxMarkerIntervalMs: captureValid && gaps.length ? Math.round(Math.max(...gaps)) : null,
      maxRepeatDelayMs: captureValid && duplicatedSlots.length ? Math.round(maxRepeatDelayMs) : null,
    }
  })
  return {
    captureValid, inputState, observedMs: Math.max(0, Math.round(lastMs - firstMs)), sources,
    referenceMarkerMs: output.referenceMarkerMs,
    clock: {
      anchors: anchors.length,
      driftMs: clockDriftMs === null ? null : Math.round(clockDriftMs),
      maxStepMs: Math.round(maxClockStepMs), maxAnchorIntervalMs: Math.round(maxAnchorIntervalMs), maxAnchorAgeMs: Math.round(maxAnchorAgeMs),
    },
    captureSignal: { activeWindows: output.signalWindows, windowMs: 20, peakRms: Math.round(output.peakRms * 1000) / 1000 },
  }
}

export function listeningSourceState() {
  const source = window.__performanceListeningMic
  if (!source) return null
  return {
    state: source.context.state,
    driftMs: Math.round(performance.timeOrigin + performance.now() - (source.clockOriginMs + source.context.currentTime * 1000)),
  }
}

export function scheduleListeningGap({ markerAtMs, durationMs }: { markerAtMs: number; durationMs: number }) {
  const source = window.__performanceListeningMic
  if (!source || source.context.state !== 'running') throw new Error('No running synthetic microphone for the gap control')
  const start = (markerAtMs - source.clockOriginMs - 100) / 1000
  if (start <= source.context.currentTime) throw new Error('The listening gap control was scheduled too late')
  source.gain.gain.setValueAtTime(0, start)
  source.gain.gain.setValueAtTime(1, start + (durationMs + 200) / 1000)
}

/** Add a second, delayed destination route using the actual received microphone. */
export async function scheduleListeningDuplicate({ markerAtMs, delayMs, periodMs }: {
  markerAtMs: number; delayMs: number; periodMs: number
}) {
  const paths = Array.from(document.querySelectorAll('audio')).filter(audio =>
    !audio.paused && !audio.muted && audio.volume > 0 && audio.srcObject instanceof MediaStream &&
    audio.srcObject.getAudioTracks().length === 1,
  )
  const track = (paths[0]?.srcObject as MediaStream | undefined)?.getAudioTracks()[0]
  if (paths.length !== 1 || !track) throw new Error('The duplicate control requires one active remote audio element')
  const context = new AudioContext()
  try {
    await context.resume()
    const gate = context.createGain()
    const delay = context.createDelay()
    delay.delayTime.value = delayMs / 1000
    gate.gain.value = 0
    context.createMediaStreamSource(new MediaStream([track])).connect(delay).connect(gate).connect(context.destination)
    const start = context.currentTime + (markerAtMs + delayMs - 150 - performance.timeOrigin - performance.now()) / 1000
    if (start <= context.currentTime) throw new Error('The duplicate output control was scheduled too late')
    gate.gain.setValueAtTime(1, start)
    gate.gain.setValueAtTime(0, start + (periodMs - delayMs + 150) / 1000)
    window.__performanceListeningDuplicate = context
  } catch (error) {
    await context.close()
    throw error
  }
}
