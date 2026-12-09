import { afterEach, describe, expect, it, vi } from 'vitest'
import { fakeTrack } from '../test/fake-rtc.js'
import { preferEfficientShareEncoding } from './share-encoding.js'

const vp8 = { mimeType: 'video/VP8', clockRate: 90_000, payloadType: 96 }
const h264 = {
  mimeType: 'video/H264', clockRate: 90_000, payloadType: 102,
  sdpFmtpLine: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f',
}
const efficient = { supported: true, smooth: true, powerEfficient: true }
type Encoding = RTCRtpEncodingParameters & { codec?: RTCRtpCodecParameters }

function capture(width = 1600, height = 900) {
  return Object.assign(fakeTrack(), { getSettings: () => ({ width, height, frameRate: 15 }) })
}

function makeSender(track: MediaStreamTrack | null = capture()) {
  let transaction = 0
  const base = {
    codecs: [vp8, h264], encodings: [{ maxBitrate: 4_500_000, scaleResolutionDownBy: 1 }] as Encoding[],
    headerExtensions: [], rtcp: {},
  }
  const sender = {
    track,
    getParameters: () => structuredClone({ ...base, transactionId: String(++transaction) }),
    setParameters: vi.fn(async (parameters: RTCRtpSendParameters) => {
      expect(parameters.transactionId).toBe(String(transaction))
      base.encodings = structuredClone(parameters.encodings)
    }),
  }
  return { sender, base }
}

function mediaCapabilities(probe = vi.fn(async (_configuration: MediaEncodingConfiguration) => efficient)) {
  vi.stubGlobal('navigator', { mediaCapabilities: { encodingInfo: probe } })
  return probe
}

afterEach(() => vi.unstubAllGlobals())

describe('screen-share encoder preference', () => {
  it('uses only the negotiated H.264 profile, preserving bitrate and reusing the local capture probe across recipients', async () => {
    const probe = mediaCapabilities()
    const track = capture()
    const first = makeSender(track)
    const second = makeSender(track)
    second.base.codecs = [vp8, { ...h264, payloadType: 104 }]
    await Promise.all([first, second].map(({ sender }) => preferEfficientShareEncoding(sender, () => true)))
    expect(probe).toHaveBeenCalledExactlyOnceWith({
      type: 'webrtc', video: {
        contentType: `video/H264; ${h264.sdpFmtpLine}`, width: 1600, height: 900, framerate: 15, bitrate: 4_500_000,
      },
    })
    expect(first.base.encodings).toEqual([{ maxBitrate: 4_500_000, scaleResolutionDownBy: 1, codec: h264 }])
    expect(second.base.encodings[0]?.codec).toEqual(second.base.codecs[1])
  })

  it('leaves the negotiated default when the recipient only accepts VP8 or hardware encoding is unavailable', async () => {
    const probe = mediaCapabilities(vi.fn(async () => ({ ...efficient, powerEfficient: false })))
    const vp8Only = makeSender()
    vp8Only.base.codecs = [vp8]
    await preferEfficientShareEncoding(vp8Only.sender, () => true)
    expect(probe).not.toHaveBeenCalled()

    const software = makeSender()
    await preferEfficientShareEncoding(software.sender, () => true)
    expect(probe).toHaveBeenCalledOnce()
    expect(software.sender.setParameters).not.toHaveBeenCalled()
    expect(vp8Only.sender.setParameters).not.toHaveBeenCalled()
  })

  it('uses a later negotiated H.264 profile when the first cannot be encoded efficiently', async () => {
    const mainProfile = { ...h264, payloadType: 104, sdpFmtpLine: h264.sdpFmtpLine.replace('42001f', '4d001f') }
    const probe = mediaCapabilities(vi.fn(async ({ video }) => ({
      ...efficient, powerEfficient: video?.contentType.endsWith('4d001f') ?? false,
    })))
    const track = capture()
    const first = makeSender(track)
    const second = makeSender(track)
    first.base.codecs = [vp8, h264, mainProfile]
    second.base.codecs = [vp8, h264, { ...mainProfile, payloadType: 106 }]

    await Promise.all([first, second].map(({ sender }) => preferEfficientShareEncoding(sender, () => true)))

    expect(first.base.encodings[0]?.codec).toEqual(mainProfile)
    expect(second.base.encodings[0]?.codec).toEqual(second.base.codecs[2])
    expect(probe).toHaveBeenCalledTimes(2)
  })

  it('clears its preference when a fixed slot empties and reprobes for a new capture', async () => {
    mediaCapabilities(vi.fn(async ({ video }) => ({ ...efficient, powerEfficient: video?.width === 1600 })))
    const { sender, base } = makeSender()
    await preferEfficientShareEncoding(sender, () => true)
    expect(base.encodings[0]?.codec).toEqual(h264)

    sender.track = null
    await preferEfficientShareEncoding(sender, () => true)
    expect(base.encodings[0]?.codec).toBeUndefined()

    sender.track = capture(3840, 2160)
    await preferEfficientShareEncoding(sender, () => true)
    expect(sender.setParameters).toHaveBeenCalledTimes(2)
  })

  it('restores the default if settings for a replacement capture are inaccessible', async () => {
    mediaCapabilities()
    const { sender, base } = makeSender()
    await preferEfficientShareEncoding(sender, () => true)
    expect(base.encodings[0]?.codec).toEqual(h264)

    sender.track = Object.assign(capture(), { getSettings() { throw new Error('Capture settings unavailable') } })
    await preferEfficientShareEncoding(sender, () => true)
    expect(base.encodings[0]?.codec).toBeUndefined()
  })

  it('leaves a codec already set by the caller alone', async () => {
    const probe = mediaCapabilities()
    const { sender, base } = makeSender()
    base.encodings[0]!.codec = vp8
    await preferEfficientShareEncoding(sender, () => true)
    expect(probe).not.toHaveBeenCalled()
    expect(sender.setParameters).not.toHaveBeenCalled()
  })

  it.each(['track replaced', 'profile no longer negotiated', 'connection retired'])(
    'discards a capability result when the %s during the probe', async (change) => {
      let resolve!: (value: typeof efficient) => void
      const promise = new Promise<typeof efficient>(done => { resolve = done })
      const probe = mediaCapabilities(vi.fn(() => promise))
      const { sender, base } = makeSender()
      let active = true
      const pending = preferEfficientShareEncoding(sender, () => active)
      await Promise.resolve()
      expect(probe).toHaveBeenCalledOnce()

      if (change === 'track replaced') sender.track = capture(1024, 768)
      if (change === 'profile no longer negotiated') base.codecs = [vp8]
      if (change === 'connection retired') active = false
      resolve(efficient)

      await pending
      expect(sender.setParameters).not.toHaveBeenCalled()
    },
  )

  it('allows the browser to reject codec selection without interrupting publication', async () => {
    mediaCapabilities()
    const { sender, base } = makeSender()
    sender.setParameters.mockRejectedValueOnce(new DOMException('Unsupported codec', 'InvalidModificationError'))
    await expect(preferEfficientShareEncoding(sender, () => true)).resolves.toBeUndefined()
    expect(base.encodings[0]?.codec).toBeUndefined()
  })
})
