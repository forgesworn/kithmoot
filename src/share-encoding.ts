interface ShareSender {
  readonly track?: MediaStreamTrack | null
  getStats?(): Promise<RTCStatsReport>
  getParameters?(): RTCRtpSendParameters
  setParameters?(parameters: RTCRtpSendParameters): Promise<void>
}

type Encoding = RTCRtpEncodingParameters & { codec?: RTCRtpCodecParameters }

const managed = new WeakMap<ShareSender, RTCRtpCodecParameters>()
const pending = new WeakMap<ShareSender, Promise<void>>()
const probes = new WeakMap<MediaStreamTrack, Map<string, Promise<boolean>>>()

export function shareBitrate(pixels: number): number {
  if (pixels > 3_686_400) return 8_000_000
  if (pixels > 2_073_600) return 6_500_000
  if (pixels > 921_600) return 4_500_000
  return 2_500_000
}

function sameCodec(a: RTCRtpCodecParameters | undefined, b: RTCRtpCodecParameters | undefined): boolean {
  return !!a && !!b && a.mimeType.toLowerCase() === b.mimeType.toLowerCase() &&
    a.clockRate === b.clockRate && a.sdpFmtpLine === b.sdpFmtpLine
}

async function isEfficient(track: MediaStreamTrack, codec: RTCRtpCodecParameters, encoding: Encoding): Promise<boolean> {
  const capabilities = globalThis.navigator?.mediaCapabilities
  if (!capabilities?.encodingInfo || track.readyState === 'ended') return false
  const { width = 0, height = 0, frameRate = 0 } = track.getSettings()
  if (![width, height, frameRate].every(value => Number.isFinite(value) && value > 0)) return false
  const video = {
    contentType: codec.sdpFmtpLine ? `${codec.mimeType}; ${codec.sdpFmtpLine}` : codec.mimeType,
    width, height,
    bitrate: encoding.maxBitrate ?? shareBitrate(width * height),
    framerate: Math.min(frameRate, encoding.maxFramerate ?? frameRate),
  }
  const key = JSON.stringify(video)
  let cached = probes.get(track)
  if (!cached) {
    cached = new Map()
    probes.set(track, cached)
  }
  const existing = cached.get(key)
  if (existing) return existing
  const result = capabilities.encodingInfo({ type: 'webrtc', video })
    .then(info => info.supported && info.smooth && info.powerEfficient, () => false)
  cached.set(key, result)
  return result
}

// A newly negotiated screen can send one H.264 picture and then stall
// for seconds while the camera and microphone on that connection continue.
// Let the browser's initial encoder send a moving picture before changing
// codec. A slow or static source can keep the negotiated default.
async function shareHasStarted(sender: ShareSender, current: () => boolean): Promise<boolean> {
  if (!sender.getStats) return false
  for (const delay of [250, 500, 1_000]) {
    await new Promise(resolve => setTimeout(resolve, delay))
    if (!current()) return false
    const report = await sender.getStats()
    if (!current()) return false
    for (const row of report.values()) {
      if (row.type === 'outbound-rtp' && row.kind === 'video' && row.framesSent >= 2) return true
    }
  }
  return false
}

/**
 * Select an efficient encoder already negotiated with this recipient. Keep
 * the browser's default on older engines and for software-only encoding.
 * When the connection itself is starting, wait for video before switching.
 * Fixed slots can outlive a capture, so only undo settings we applied.
 */
export function preferEfficientShareEncoding(source: { readonly track?: MediaStreamTrack | null }, isCurrent: () => boolean, waitForFrames = false): Promise<void> {
  const sender = source as ShareSender
  const { getParameters, setParameters } = sender
  if (typeof getParameters !== 'function' || typeof setParameters !== 'function') return Promise.resolve()
  const track = sender.track
  const previous = pending.get(sender)
  if (!track && !previous && !managed.has(sender)) return Promise.resolve()

  const work = (previous ?? Promise.resolve()).then(async () => {
    const current = () => pending.get(sender) === work && sender.track === track && isCurrent()
    if (!current()) return
    const initial = getParameters.call(sender)
    if (initial.encodings?.length !== 1) return
    const encoding: Encoding = initial.encodings[0]!
    const owned = managed.get(sender)
    if (encoding.codec && !sameCodec(encoding.codec, owned)) return
    let efficientCodec: RTCRtpCodecParameters | undefined
    if (track?.kind === 'video') {
      for (const codec of initial.codecs ?? []) {
        if (codec.mimeType.toLowerCase() !== 'video/h264') continue
        const efficient = await isEfficient(track, codec, encoding).catch(() => false)
        if (!current()) return
        if (efficient) {
          efficientCodec = codec
          break
        }
      }
    }
    if (!efficientCodec && !owned) return
    if (waitForFrames && efficientCodec && !encoding.codec && !(await shareHasStarted(sender, current))) return
    if (!current()) return

    // getParameters issues a new transaction. Read it after the async probe
    // so a completed negotiation or a bitrate update is preserved.
    const parameters = getParameters.call(sender)
    if (parameters.encodings?.length !== 1) return
    const next: Encoding = parameters.encodings[0]!
    if (next.codec && !sameCodec(next.codec, owned)) return
    const preferred = efficientCodec && track?.readyState !== 'ended'
      ? parameters.codecs?.find(codec => sameCodec(codec, efficientCodec))
      : undefined
    if (preferred) {
      if (sameCodec(next.codec, preferred)) return
      next.codec = preferred
    } else if (next.codec) {
      delete next.codec
    } else return
    await setParameters.call(sender, parameters)
    if (preferred) managed.set(sender, preferred)
    else managed.delete(sender)
  }).catch(() => {
    // An engine can decline a negotiated codec or refuse to change parameters
    // while its sender is starting. Let the connection keep its encoder.
  }).finally(() => {
    if (pending.get(sender) === work) pending.delete(sender)
  })
  pending.set(sender, work)
  return work
}
