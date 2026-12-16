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
