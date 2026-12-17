import { expect, it, vi } from 'vitest'
import { localWhipAnswer, whipEncoding, sendLocalWhipProgramme } from '../src/programme-whip.js'

it('limits only the optional Save data sender and keeps both bitrate budgets', () => {
  const full = { maxBitrate: 3000000, scaleResolutionDownBy: 1 }
  const low = { maxBitrate: 500000, scaleResolutionDownBy: 2 }
  expect(whipEncoding('full')).toStrictEqual(full)
  expect(whipEncoding('full', 15)).toStrictEqual(full)
  expect(whipEncoding('full', 15, 1000)).toStrictEqual({ ...full, maxBitrate: 1_000_000 })
  expect(whipEncoding('low', undefined, 1000)).toStrictEqual(low)
  expect(whipEncoding('low')).toStrictEqual(low)
  expect(whipEncoding('low', 15)).toStrictEqual({ ...low, maxFramerate: 15 })
})

const video = 'a=fmtp:107 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f'
const answer = [
  'v=0', 'm=video 9 UDP/TLS/RTP/SAVPF 107 108', 'a=rtpmap:107 H264/90000',
  video, 'a=rtpmap:108 rtx/90000', 'a=fmtp:108 apt=107',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'a=rtpmap:111 opus/48000/2', 'a=fmtp:111 minptime=10', '',
].join('\r\n')

it.each([500_000, 1_000_000, 3_000_000])('hints only the local H.264 encoder at its %i bit/s cap', cap => {
  const hinted = localWhipAnswer(answer, cap)
  expect(hinted).toBe(answer.replace(video, video + ';x-google-start-bitrate=' + cap / 1000))
  expect(localWhipAnswer(hinted, 1_000_000)).toBe(hinted)
})

it('leaves an answer without matching H.264 parameters alone', () => {
  for (const other of [answer.replace('H264', 'VP8'), answer.replace(video, '')]) {
    expect(localWhipAnswer(other, 500_000)).toBe(other)
  }
})

function programme() {
  const abort = new AbortController()
  const permission = {
    signal: abort.signal,
    assert() { abort.signal.throwIfAborted(); return Infinity },
    stop(reason?: Error) { abort.abort(reason) },
  }
  const track = () => Object.assign(new EventTarget(), { readyState: 'live', stop: vi.fn() }) as unknown as MediaStreamTrack
  return { permission, audio: track(), video: track(), onSending: vi.fn(), offer: vi.fn(async () => answer), withdraw: vi.fn(async () => {}) }
}

it('stops the mix immediately if permission ends before the audio graph resumes', async () => {
  const options = programme()
  let resume!: () => void
  const ready = new Promise<void>(resolve => { resume = resolve })
  const sending = sendLocalWhipProgramme({ ...options, ready })
  options.permission.stop(new Error('withdrawn'))
  expect(options.audio.stop).toHaveBeenCalledOnce()
  expect(options.video.stop).toHaveBeenCalledOnce()
  await expect(sending).rejects.toThrow('withdrawn')
  resume()
  await ready
  expect(options.offer).not.toHaveBeenCalled()
  expect(options.onSending).not.toHaveBeenCalled()
  expect(options.withdraw).toHaveBeenCalledOnce()
})

it('withdraws both renditions if the second offer fails and ignores a late answer', async () => {
  const options = programme()
  const close = vi.fn()
  const apply = vi.fn()
  let late!: (sdp: string) => void
  const pending = new Promise<string>(resolve => { late = resolve })
  vi.stubGlobal('MediaStream', class {})
  vi.stubGlobal('RTCPeerConnection', class {
    localDescription = { sdp: 'offer' }
    addTransceiver() { return { sender: { getParameters: () => ({}), setParameters: async () => {} } } }
    async createOffer() { return this.localDescription }
    async setLocalDescription() {}
    setRemoteDescription = apply
    close = close
  })
  try {
    const sending = sendLocalWhipProgramme({ ...options, low: true,
      async offer(name) {
        if (name === 'low') throw new Error('low unavailable')
        return pending
      },
      async withdraw() {
        expect(options.permission.signal.aborted).toBe(true)
        expect(options.audio.stop).toHaveBeenCalledOnce()
        expect(options.video.stop).toHaveBeenCalledOnce()
        expect(close).not.toHaveBeenCalled()
        late(answer)
        await pending
        await options.withdraw()
      },
    })
    await expect(sending).rejects.toThrow('low unavailable')
    expect(options.withdraw).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledTimes(2)
    expect(apply).not.toHaveBeenCalled()
    expect(options.onSending).not.toHaveBeenCalled()
  } finally { vi.unstubAllGlobals() }
})

it('keeps the ten second startup deadline while waiting for the audio graph', async () => {
  const options = programme()
  vi.useFakeTimers()
  try {
    const sending = sendLocalWhipProgramme({ ...options, ready: new Promise<void>(() => {}) })
    const result = expect(sending).rejects.toThrow('Local WHIP programme stopped')
    await vi.advanceTimersByTimeAsync(10_000)
    await result
    expect(options.offer).not.toHaveBeenCalled()
    expect(options.withdraw).toHaveBeenCalledOnce()
    expect(options.audio.stop).toHaveBeenCalledOnce()
    expect(options.video.stop).toHaveBeenCalledOnce()
  } finally { vi.useRealTimers() }
})
