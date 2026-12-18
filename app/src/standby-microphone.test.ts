import { describe, expect, it, vi } from 'vitest'
import { fakeTrack, trackState } from '../../test/fake-rtc.js'
import { StandbyMicrophone } from './standby-microphone.js'

function call() {
  const repair = new StandbyMicrophone()
  const mic = fakeTrack('audio')
  const transceiver = { currentDirection: 'sendrecv', sender: { track: mic } }
  const pc = {
    connectionState: 'connected', signalingState: 'stable', getTransceivers: () => [transceiver],
  } as unknown as RTCPeerConnection
  const rebuild = vi.fn()
  const source = { type: 'media-source', id: 'a', kind: 'audio', trackIdentifier: mic.id,
    totalSamplesDuration: 48.87, totalAudioEnergy: 4.389 }
  const stream = { type: 'outbound-rtp', id: 'out', kind: 'audio', mediaSourceId: 'a', packetsSent: 0, active: true }
  const update = (time: number) => repair.update(pc, mic, [source, stream], time)
  return { mic, repair, pc, transceiver, rebuild, source, stream, update }
}

describe('standby microphone', () => {
  it('replaces only a switched connection, once, when capture advances but the stream stays at zero', () => {
    const h = call()
    h.update(0)
    h.source.totalSamplesDuration += 2
    h.source.totalAudioEnergy += .18
    h.update(2000)
    h.repair.watch(h.pc, h.rebuild)
    h.update(4000)
    expect(h.rebuild).not.toHaveBeenCalled()
    for (const time of [6000, 8000, 10000]) {
      h.source.totalSamplesDuration += 2
      h.source.totalAudioEnergy += .18
      h.update(time)
    }
    expect(h.rebuild).toHaveBeenCalledTimes(1)
  })

  it('starts a fresh observation after unmute even when the startup check has passed', () => {
    const h = call()
    h.repair.watch(h.pc, h.rebuild)
    h.update(0)
    h.mic.enabled = false
    h.update(2000)
    h.mic.enabled = true
    h.source.totalAudioEnergy += .18
    h.source.totalSamplesDuration += 2
    h.update(4000)
    expect(h.rebuild).not.toHaveBeenCalled()
    h.source.totalAudioEnergy += .18
    h.source.totalSamplesDuration += 2
    h.update(6000)
    expect(h.rebuild).toHaveBeenCalledOnce()
  })

  for (const reason of ['silent', 'paused', 'muted', 'ended', 'no samples', 'bad energy', 'sending',
    'new stream', 'new source', 'different source', 'inactive', 'receive only', 'track swapped', 'disconnected', 'negotiating',
    'early', 'stale', 'ambiguous'] as const) {
    it('leaves the pair alone when the second reading is ' + reason, () => {
      const h = call()
      h.repair.watch(h.pc, h.rebuild)
      h.update(0)
      if (reason !== 'silent') h.source.totalAudioEnergy += .18
      if (reason !== 'no samples') h.source.totalSamplesDuration += 2
      if (reason === 'paused') h.mic.enabled = false
      if (reason === 'muted') trackState(h.mic).muted = true
      if (reason === 'ended') h.mic.stop()
      if (reason === 'bad energy') h.source.totalAudioEnergy = Infinity
      if (reason === 'sending') h.stream.packetsSent = 1
      if (reason === 'new stream') h.stream.id = 'second'
      if (reason === 'new source') h.source.id = h.stream.mediaSourceId = 'other'
      if (reason === 'different source') h.source.trackIdentifier = 'share'
      if (reason === 'inactive') h.stream.active = false
      if (reason === 'receive only') h.transceiver.currentDirection = 'recvonly'
      if (reason === 'track swapped') h.transceiver.sender.track = fakeTrack('audio')
      if (reason === 'disconnected') Object.assign(h.pc, { connectionState: 'disconnected' })
      if (reason === 'negotiating') Object.assign(h.pc, { signalingState: 'have-local-offer' })
      if (reason === 'ambiguous') h.repair.update(h.pc, h.mic, [h.source, h.stream, { ...h.stream, id: 'other' }], 2000)
      else h.update(reason === 'early' ? 200 : reason === 'stale' ? 60_000 : 2000)
      expect(h.rebuild).not.toHaveBeenCalled()
    })
  }
})

describe('muted microphone at a standby switch', () => {
  function mutedCall() {
    const h = call()
    h.mic.enabled = false
    const encoding = { active: true, maxBitrate: 48000 }
    const sender = {
      track: h.mic,
      getParameters: () => ({ encodings: [{ ...encoding }] }),
      setParameters: vi.fn(async (p: { encodings: typeof encoding[] }) => {
        Object.assign(encoding, p.encodings[0])
      }),
    }
    const share = { ...sender, track: fakeTrack('audio'), setParameters: vi.fn() }
    Object.assign(h.pc, { getSenders: () => [share, sender] })
    const watch = () => h.repair.watch(h.pc, h.rebuild, h.mic)
    const resume = () => h.repair.resume(h.pc, h.mic)
    return { ...h, sender, share, encoding, watch, resume }
  }

  it('pauses only this microphone and preserves other encoding settings on resume', async () => {
    const h = mutedCall()
    h.watch()
    h.resume()
    expect(h.mic.enabled).toBe(false)
    expect(h.encoding.active).toBe(false)
    h.encoding.maxBitrate = 32000
    h.mic.enabled = true
    h.resume()
    h.resume()
    await vi.waitFor(() => expect(h.encoding.active).toBe(true))
    expect(h.encoding.maxBitrate).toBe(32000)
    expect(h.sender.setParameters).toHaveBeenCalledTimes(2)
    expect(h.share.setParameters).not.toHaveBeenCalled()
  })

  it('serialises an immediate unmute behind the outstanding pause', async () => {
    const h = mutedCall()
    let finish!: () => void
    h.sender.setParameters.mockImplementationOnce(() => new Promise<void>(resolve => {
      finish = () => { h.encoding.active = false; resolve() }
    }))
    h.watch()
    h.mic.enabled = true
    h.resume()
    expect(h.sender.setParameters).toHaveBeenCalledOnce()
    finish()
    await vi.waitFor(() => expect(h.sender.setParameters).toHaveBeenCalledTimes(2))
    expect(h.encoding.active).toBe(true)
  })

  it('returns a reusable sender without unmuting the retired track', async () => {
    const h = mutedCall()
    h.watch()
    h.repair.resume(h.pc, fakeTrack('audio'))
    await vi.waitFor(() => expect(h.encoding.active).toBe(true))
    expect(h.mic.enabled).toBe(false)
  })

  for (const reason of ['live', 'ended', 'already paused', 'different track', 'unsupported', 'rejected', 'closed'] as const) {
    it('does not force an encoding on or rebuild when ' + reason, async () => {
      const h = mutedCall()
      if (reason === 'live') h.mic.enabled = true
      if (reason === 'ended') h.mic.stop()
      if (reason === 'already paused') h.encoding.active = false
      if (reason === 'different track') h.sender.track = fakeTrack('audio')
      if (reason === 'unsupported') h.sender.getParameters = () => { throw Error('unsupported') }
      if (reason === 'rejected') h.sender.setParameters.mockRejectedValueOnce(Error('negotiating'))
      h.watch()
      if (reason === 'closed') Object.assign(h.pc, { signalingState: 'closed' })
      h.mic.enabled = true
      h.resume()
      await new Promise(resolve => setImmediate(resolve))
      expect(h.sender.setParameters).toHaveBeenCalledTimes(reason === 'closed' || reason === 'rejected' ? 1 : 0)
      expect(h.rebuild).not.toHaveBeenCalled()
    })
  }

  it('recovers the pair once if the browser refuses to resume a paused sender', async () => {
    const h = mutedCall()
    h.watch()
    h.sender.setParameters.mockRejectedValueOnce(Error('cannot restart'))
    h.mic.enabled = true
    h.resume()
    await vi.waitFor(() => expect(h.rebuild).toHaveBeenCalledOnce())
    h.resume()
    expect(h.sender.setParameters).toHaveBeenCalledTimes(2)
  })
})
