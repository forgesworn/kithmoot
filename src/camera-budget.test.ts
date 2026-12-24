import { describe, it, expect, vi } from 'vitest'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { type CameraControl, capCameraSender, cameraRungFor, CAMERA_RUNG_MEDIUM, CAMERA_RUNG_SMALL } from './camera-budget.js'
import { Mesh } from './mesh.js'
import { validSignalExtensions } from './signal.js'
import type { MeshSession } from './mesh.js'
import { Peer } from './peer.js'
import type { ParticipantView } from './session.js'
import { createFakeFactory, fakeTrack, type FakeRTCPeerConnection, type FakeRtpSender } from '../test/fake-rtc.js'
import { SimRelay, SimTransport } from '../test/sim-relay.js'
import { SlotPair, slotTrack, settle as settleSlots } from '../test/slot-pair.js'

const LOW = 'a'.repeat(64)
const HIGH = 'b'.repeat(64)

const share = (): MediaStreamTrack => Object.assign(fakeTrack('video'), { contentHint: 'detail' }) as MediaStreamTrack

function sender(track: MediaStreamTrack | null, encodings: Record<string, unknown>[] = [{}]) {
  let parameters = { encodings }
  const calls: { encodings: Record<string, unknown>[] }[] = []
  return {
    track,
    calls,
    getParameters: () => ({ encodings: parameters.encodings.map((e) => ({ ...e })) }),
    setParameters: (next: { encodings: Record<string, unknown>[] }) => { parameters = next; calls.push(next); return Promise.resolve() },
  }
}

describe('cameraRungFor', () => {
  it('leaves a one-to-one call, and a call with nobody to send to, on the browser defaults', () => {
    for (const recipients of [0, 1, -1, Number.NaN, Number.POSITIVE_INFINITY]) expect(cameraRungFor(recipients)).toBeUndefined()
  })

  it('steps down on the Android rungs: keep the aggregate camera ceiling below 4 Mbit/s for a 32-person call', () => {
    expect(cameraRungFor(2)).toBe(CAMERA_RUNG_MEDIUM)
    expect(cameraRungFor(3)).toBe(CAMERA_RUNG_MEDIUM)
    expect(cameraRungFor(4)).toBe(CAMERA_RUNG_SMALL)
    expect(cameraRungFor(7)).toBe(CAMERA_RUNG_SMALL)
    expect(cameraRungFor(8)).toEqual({ maxBitrate: 240_000, maxFramerate: 12, maxHeight: 270 })
    expect(cameraRungFor(16)).toEqual({ maxBitrate: 120_000, maxFramerate: 10, maxHeight: 180 })
    for (let n = 2; n <= 31; n++) expect(cameraRungFor(n)!.maxBitrate * n).toBeLessThan(4_000_000)
    expect(CAMERA_RUNG_MEDIUM).toEqual({ maxBitrate: 800_000, maxFramerate: 24, maxHeight: 540 })
    expect(CAMERA_RUNG_SMALL).toEqual({ maxBitrate: 500_000, maxFramerate: 15, maxHeight: 360 })
  })
})

describe('capCameraSender', () => {
  const sized = (width: number, height: number) => Object.assign(fakeTrack('video'), { getSettings: () => ({ width, height }) }) as MediaStreamTrack

  it('applies the rung to a camera sender, keeping its other encoding fields', () => {
    const s = sender(sized(640, 480), [{ active: true, scaleResolutionDownBy: 1 }])
    expect(capCameraSender(s, CAMERA_RUNG_SMALL)).toBe(true)
    expect(s.calls).toEqual([{ encodings: [{ active: true, maxBitrate: 500_000, maxFramerate: 15, scaleResolutionDownBy: 480 / 360 }] }])
  })

  it('scales down to the rung height and never up, judging a portrait camera by its short side', () => {
    const scale = (track: MediaStreamTrack) => { const s = sender(track); capCameraSender(s, CAMERA_RUNG_MEDIUM); return s.calls[0]!.encodings[0]!.scaleResolutionDownBy }
    expect(scale(sized(1280, 720))).toBe(720 / 540)
    expect(scale(sized(720, 1280))).toBe(720 / 540)
    expect(scale(sized(640, 480))).toBe(1)
    expect(scale(fakeTrack('video'))).toBe(1)
  })

  describe('camera dimensions arrive after the sender starts', () => {
    const starting = () => {
      const settings: MediaTrackSettings = {}
      const getSettings = vi.fn(() => settings)
      const track = Object.assign(fakeTrack('video'), { getSettings })
      return { settings, getSettings, track, s: sender(track) }
    }

    it('caps rate immediately then scales the first usable picture, preserving later sender settings', async () => {
      vi.useFakeTimers()
      try {
        const { s, settings } = starting()
        capCameraSender(s, CAMERA_RUNG_SMALL)
        expect(s.calls[0]!.encodings[0]).toMatchObject({ maxBitrate: 500_000, maxFramerate: 15, scaleResolutionDownBy: 1 })
        await vi.advanceTimersToNextTimerAsync()
        expect(s.calls).toHaveLength(1)
        await s.setParameters({ encodings: [{ ...s.getParameters().encodings[0], active: false }] })
        Object.assign(settings, { width: 480, height: 640 })
        await vi.runAllTimersAsync()
        expect(s.calls).toHaveLength(3)
        expect(s.getParameters().encodings[0]).toMatchObject({ active: false, scaleResolutionDownBy: 480 / 360 })
      } finally { vi.useRealTimers() }
    })

    it.each(['lift', 'replace', 'share', 'stop', 'close'])('abandons the delayed cap on %s', async change => {
      vi.useFakeTimers()
      try {
        const { s, settings, track } = starting()
        let current = true
        capCameraSender(s, CAMERA_RUNG_SMALL, () => current)
        if (change === 'lift') capCameraSender(s, undefined)
        if (change === 'replace') s.track = sized(1280, 720)
        if (change === 'share') track.contentHint = 'detail'
        if (change === 'stop') track.stop()
        if (change === 'close') current = false
        const count = s.calls.length
        Object.assign(settings, { width: 640, height: 480 })
        await vi.runAllTimersAsync()
        expect(s.calls).toHaveLength(count)
      } finally { vi.useRealTimers() }
    })

    it('keeps one bounded wait per sender when dimensions stay private', async () => {
      vi.useFakeTimers()
      try {
        const { s, getSettings } = starting()
        capCameraSender(s, CAMERA_RUNG_MEDIUM)
        capCameraSender(s, CAMERA_RUNG_SMALL)
        expect(vi.getTimerCount()).toBe(1)
        await vi.advanceTimersByTimeAsync(5_000)
        expect(vi.getTimerCount()).toBe(0)
        expect(getSettings.mock.calls.length).toBeLessThanOrEqual(6)
        expect(s.calls).toHaveLength(2)
      } finally { vi.useRealTimers() }
    })
  })

  it('lifts the rung again, and asks nothing when there is nothing to change', () => {
    const s = sender(sized(640, 480))
    expect(capCameraSender(s, undefined)).toBe(false)
    capCameraSender(s, CAMERA_RUNG_SMALL)
    expect(capCameraSender(s, CAMERA_RUNG_SMALL)).toBe(false)
    expect(capCameraSender(s, undefined)).toBe(true)
    expect(s.calls.at(-1)).toEqual({ encodings: [{ scaleResolutionDownBy: 1 }] })
    expect(s.calls).toHaveLength(2)
  })

  it('pauses and resumes the encoding without touching its other fields', () => {
    const s = sender(sized(640, 480), [{ active: true, scaleResolutionDownBy: 1 }])
    expect(capCameraSender(s, CAMERA_RUNG_SMALL, () => true, true)).toBe(true)
    expect(s.calls.at(-1)!.encodings[0]).toMatchObject({ active: false, maxBitrate: 500_000 })
    expect(capCameraSender(s, CAMERA_RUNG_SMALL, () => true, true)).toBe(false)
    expect(capCameraSender(s, CAMERA_RUNG_SMALL, () => true, false)).toBe(true)
    expect(s.calls.at(-1)!.encodings[0]).toMatchObject({ active: true, maxBitrate: 500_000 })
  })

  it('restores active with the bitrate even when the engine refuses frame limits', async () => {
    const s = sender(fakeTrack('video'), [{ active: true }])
    const set = s.setParameters
    s.setParameters = next => 'maxFramerate' in next.encodings[0]! ? Promise.reject(new Error('unsupported')) : set(next)
    capCameraSender(s, undefined, () => true, true)
    await Promise.resolve()
    capCameraSender(s, CAMERA_RUNG_SMALL)
    await Promise.resolve()
    expect(s.calls.at(-1)!.encodings[0]).toEqual({ active: true, maxBitrate: 500_000 })
  })

  it('never touches a screen share, audio, an empty sender or one with no encodings yet', () => {
    for (const s of [sender(share()), sender(fakeTrack('audio')), sender(null), sender(fakeTrack('video'), [])]) {
      expect(capCameraSender(s, CAMERA_RUNG_SMALL)).toBe(false)
      expect(s.calls).toEqual([])
    }
  })

  it('falls back to the bitrate ceiling alone when an engine refuses the frame-rate or size ceiling', async () => {
    const s = sender(fakeTrack('video'))
    const set = s.setParameters
    s.setParameters = (next) => ('maxFramerate' in next.encodings[0]! ? Promise.reject(new Error('unsupported')) : set(next))
    expect(capCameraSender(s, CAMERA_RUNG_SMALL)).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(s.calls).toEqual([{ encodings: [{ maxBitrate: CAMERA_RUNG_SMALL.maxBitrate }] }])
  })

  it('never lets a late refusal put back a rung the caller has moved off', async () => {
    let refuse!: (e: Error) => void
    const s = sender(fakeTrack('video'))
    const set = s.setParameters
    let first = true
    s.setParameters = (next) => { if (first) { first = false; return new Promise((_, reject) => { refuse = reject }) } return set(next) }
    let current: unknown = CAMERA_RUNG_SMALL
    capCameraSender(s, CAMERA_RUNG_SMALL, () => current === CAMERA_RUNG_SMALL)
    current = undefined   // people left: the caller lifts the rung before the refusal settles
    refuse(new Error('unsupported'))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(s.calls).toEqual([])
    expect(s.getParameters().encodings[0]!.maxBitrate).toBeUndefined()
  })

  it('skips an engine without setParameters, and survives one that throws', () => {
    expect(capCameraSender({ track: fakeTrack('video') }, CAMERA_RUNG_SMALL)).toBe(false)
    const throwing = { track: fakeTrack('video'), getParameters: () => { throw new Error('closed') }, setParameters: () => Promise.resolve() }
    expect(capCameraSender(throwing, CAMERA_RUNG_SMALL)).toBe(false)
  })
})

describe('Peer.setCameraRung', () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
  const sendersOf = (pc: FakeRTCPeerConnection) => pc.getSenders() as unknown as FakeRtpSender[]

  it('caps the camera already being sent, without renegotiating, and lifts the cap again', async () => {
    const factory = createFakeFactory()
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, onSignal: () => {}, onTrack: () => {} })
    const camera = fakeTrack('video'), mic = fakeTrack('audio')
    await peer.start([camera, mic]); await settle()
    const pc = factory.instances[0]!
    const callsBefore = pc.calls.length
    peer.setCameraRung(CAMERA_RUNG_SMALL)
    const [cam, audio] = [sendersOf(pc).find((s) => s.track === camera)!, sendersOf(pc).find((s) => s.track === mic)!]
    expect(cam.parameters.encodings[0]!.maxBitrate).toBe(CAMERA_RUNG_SMALL.maxBitrate)
    expect(audio.parameterCalls).toEqual([])
    peer.setCameraRung(undefined)
    expect(cam.parameters.encodings[0]!.maxBitrate).toBeUndefined()
    // setParameters is not a negotiation: no offer, no new m-line.
    expect(pc.calls.slice(callsBefore).filter((c) => c.method !== 'getStats')).toEqual([])
    peer.close()
  })

  it('stops the camera encoding for speech without renegotiating, and resumes at the latest group ceiling', async () => {
    let limit!: CameraControl
    const factory = Object.assign(createFakeFactory(), {
      onCameraBudgetReady: (_pc: unknown, reduce: typeof limit) => { limit = reduce },
    })
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, onSignal: () => {}, onTrack: () => {} })
    const camera = fakeTrack('video'), mic = fakeTrack('audio')
    await peer.start([camera, mic]); await settle()
    const pc = factory.instances[0]!
    const callsBefore = pc.calls.length
    const sender = sendersOf(pc).find(s => s.track === camera)!
    const audio = sendersOf(pc).find(s => s.track === mic)!
    limit(true)
    expect(sender.parameters.encodings[0]!.active).toBe(false)
    peer.setCameraRung(CAMERA_RUNG_SMALL)
    expect(sender.parameters.encodings[0]!.active).toBe(false)
    expect(sender.parameters.encodings[0]!.maxBitrate).toBe(CAMERA_RUNG_SMALL.maxBitrate)
    limit(false, 'low')
    expect(sender.parameters.encodings[0]).toMatchObject({ active: true, maxBitrate: 120_000, maxFramerate: 10 })
    peer.setCameraRung(CAMERA_RUNG_MEDIUM)
    expect(sender.parameters.encodings[0]!.maxBitrate).toBe(120_000)
    limit(false, 'medium')
    expect(sender.parameters.encodings[0]).toMatchObject({ active: true, maxBitrate: 300_000, maxFramerate: 15 })
    peer.setCameraRung(CAMERA_RUNG_SMALL)
    limit(false)
    expect(sender.parameters.encodings[0]!.active).toBe(true)
    expect(sender.parameters.encodings[0]!.maxBitrate).toBe(CAMERA_RUNG_SMALL.maxBitrate)
    expect(audio.parameterCalls).toEqual([])
    expect(pc.calls.slice(callsBefore).filter((c) => c.method !== 'getStats')).toEqual([])
    peer.close()
    limit(true)
    expect(sender.parameters.encodings[0]!.active).toBe(true)
  })

  it('leaves a screen share sending while the camera is stopped, and stops a camera added later', async () => {
    let limit!: CameraControl
    const factory = Object.assign(createFakeFactory(), {
      onCameraBudgetReady: (_pc: unknown, reduce: typeof limit) => { limit = reduce },
    })
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, onSignal: () => {}, onTrack: () => {} })
    const screen = share()
    await peer.start([screen]); await settle()
    limit(true)
    const pc = factory.instances[0]!
    expect(sendersOf(pc).find(s => s.track === screen)!.parameters.encodings[0]!.active).not.toBe(false)
    peer.close()
  })

  it('caps a camera added after the cap was set, and leaves a share alone', async () => {
    const factory = createFakeFactory()
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, onSignal: () => {}, onTrack: () => {} })
    peer.setCameraRung(CAMERA_RUNG_MEDIUM)
    const camera = fakeTrack('video'), screen = share()
    await peer.start([camera, screen]); await settle()
    const pc = factory.instances[0]!
    expect(sendersOf(pc).find((s) => s.track === camera)!.parameters.encodings[0]!.maxBitrate).toBe(CAMERA_RUNG_MEDIUM.maxBitrate)
    // The share keeps its own budget from tuneShareSender, never the camera's.
    expect(sendersOf(pc).find((s) => s.track === screen)!.parameters.encodings[0]!.maxBitrate).not.toBe(CAMERA_RUNG_MEDIUM.maxBitrate)
    peer.close()
  })

  it('keeps the newer rung when a refusal of the older one settles late', async () => {
    const factory = createFakeFactory()
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, onSignal: () => {}, onTrack: () => {} })
    const camera = fakeTrack('video')
    await peer.start([camera]); await settle()
    const cam = sendersOf(factory.instances[0]!).find((s) => s.track === camera)!
    const accept = cam.setParameters.bind(cam)
    let refuse!: (e: Error) => void
    let first = true
    cam.setParameters = (next) => { if (first) { first = false; return new Promise((_, reject) => { refuse = reject }) } return accept(next) }
    peer.setCameraRung(CAMERA_RUNG_SMALL)   // refused, but not yet
    peer.setCameraRung(CAMERA_RUNG_MEDIUM)  // two people left
    refuse(new Error('unsupported'))
    await settle()
    expect(cam.parameters.encodings[0]!.maxBitrate).toBe(CAMERA_RUNG_MEDIUM.maxBitrate)
    expect(cam.parameterCalls.map((c) => c.encodings[0]!.maxBitrate)).toEqual([CAMERA_RUNG_MEDIUM.maxBitrate])
    peer.close()
  })

  it('reapplies the cap once the connection is up, for engines with no encodings before negotiation', async () => {
    const factory = createFakeFactory()
    const peer = new Peer({ factory, localDevice: LOW, remoteDevice: HIGH, onSignal: () => {}, onTrack: () => {} })
    const camera = fakeTrack('video')
    await peer.start([camera]); await settle()
    const pc = factory.instances[0]!
    const cam = sendersOf(pc).find((s) => s.track === camera)!
    cam.parameters = { encodings: [] }
    peer.setCameraRung(CAMERA_RUNG_MEDIUM)
    expect(cam.parameterCalls).toEqual([])
    cam.parameters = { encodings: [{}] }
    pc.setConnectionState('connected')
    expect(cam.parameters.encodings[0]!.maxBitrate).toBe(CAMERA_RUNG_MEDIUM.maxBitrate)
    peer.close()
  })
})

describe('SlotPeer.setCameraRung (call profile 2)', () => {
  it('retains microphone, share and speech priority across page loss, retry and resume', async () => {
    const pair = new SlotPair()
    let speech!: CameraControl
    Object.assign(pair.politeFactory, { onCameraBudgetReady: (_: unknown, control: CameraControl) => { speech = control } })
    const mic = slotTrack('mic'), camera = slotTrack('camera'), screen = slotTrack('screen')
    await pair.polite.start([mic, camera, screen])
    await pair.impolite.start([slotTrack('mic', '2')])
    await settleSlots()
    await pair.connect()
    const sender = (track: MediaStreamTrack) => pair.live('polite').getTransceivers()
      .map(t => t.sender as unknown as FakeRtpSender).find(s => s.track === track)!
    const encoding = (track: MediaStreamTrack) => sender(track).parameters.encodings[0]!
    pair.clock.advance(250) // Deliver the original answer and ICE acknowledgements first.
    await settleSlots()
    pair.clock.advance(250)
    await settleSlots()
    const mark = pair.sent.length
    pair.polite.setCameraRung(cameraRungFor(31))
    pair.cut = ({ body }) => body.type === 'camera-view'
    pair.impolite.setCameraVisible(false)
    pair.impolite.setCameraVisible(false)
    await settleSlots()
    expect(pair.since(mark, 'camera-view')).toHaveLength(1)
    const request = pair.since(mark, 'camera-view')[0]!.body
    expect(validSignalExtensions(request)).toBe(true)
    for (const wrong of [{ seq: 0 }, { first: 1 }, { peerConn: undefined }, { cameraVisible: undefined }, { type: 'ice' as const }]) {
      expect(validSignalExtensions({ ...request, ...wrong })).toBe(false)
    }
    expect(encoding(camera).active).not.toBe(false)
    pair.cut = () => false
    pair.impolite.retransmitNow()
    await settleSlots()
    expect(encoding(camera)).toMatchObject({ active: false, maxBitrate: 120_000 })
    expect(pair.impolite.receivingCamera).toBe(false)
    speech(true)
    pair.impolite.setCameraVisible(true)
    await settleSlots()
    expect(encoding(camera).active).toBe(false)
    speech(false, 'medium')
    expect(encoding(camera)).toMatchObject({ active: true, maxBitrate: 120_000 })
    await pair.polite.handleSignal(request)
    await settleSlots()
    expect(encoding(camera).active).toBe(true)
    expect(encoding(mic).active).not.toBe(false)
    expect(encoding(screen).active).not.toBe(false)
    expect(pair.since(mark, 'offer', 'answer')).toEqual([])
    pair.close()
  })

  it('restores a camera republished after a page change with no camera attached', async () => {
    const pair = new SlotPair()
    const mic = slotTrack('mic'), camera = slotTrack('camera')
    try {
      await pair.polite.start([mic, camera])
      await pair.impolite.start([slotTrack('mic', '2')])
      await settleSlots()
      await pair.connect()
      const sender = pair.live('polite').getTransceivers().map(t => t.sender as unknown as FakeRtpSender)
        .find(s => s.track === camera)!
      pair.impolite.setCameraVisible(false)
      await settleSlots()
      expect(sender.parameters.encodings[0]!.active).toBe(false)
      await pair.polite.start([mic])
      pair.impolite.setCameraVisible(true)
      await settleSlots()
      await pair.polite.start([mic, camera])
      await settleSlots()
      expect(sender.parameters.encodings[0]!.active).toBe(true)
    } finally { pair.close() }
  })

  it('never queues a page update to an older fixed-slot peer', async () => {
    const pair = new SlotPair()
    pair.cut = ({ body }) => { delete body.cameraVisible; return false }
    await pair.impolite.start([slotTrack('camera')])
    await settleSlots()
    pair.polite.setCameraVisible(false)
    expect(pair.polite.receivingCamera).toBe(true)
    expect(pair.since(0, 'camera-view')).toEqual([])
    pair.close()
  })

  it('supports every direction of 32 simulated cameras and microphones through all four pages', async () => {
    const tracks = Array.from({ length: 32 }, (_, i) => [slotTrack('mic', String(i)), slotTrack('camera', String(i))])
    const pairs: { a: number; b: number; link: SlotPair }[] = []
    try {
      for (let a = 0; a < 32; a++) for (let b = a + 1; b < 32; b++) {
        const link = new SlotPair()
        pairs.push({ a, b, link })
        link.polite.setCameraRung(cameraRungFor(31))
        link.impolite.setCameraRung(cameraRungFor(31))
        link.polite.setCameraVisible(b < 9)
        link.impolite.setCameraVisible(a < 9)
      }
      await Promise.all(pairs.flatMap(({ a, b, link }) => [link.polite.start(tracks[a]!), link.impolite.start(tracks[b]!)]))
      await settleSlots()
      await Promise.all(pairs.map(({ link }) => link.connect()))
      const seen = new Set<string>()
      for (let page = 0; page < 4; page++) {
        for (const { a, b, link } of pairs) {
          link.polite.setCameraVisible(Math.floor(b / 9) === page)
          link.impolite.setCameraVisible(Math.floor(a / 9) === page)
        }
        await settleSlots()
        for (const { a, b, link } of pairs) {
          for (const [side, from, to] of [['polite', a, b], ['impolite', b, a]] as const) {
            const senders = link.live(side).getTransceivers().map(t => t.sender as unknown as FakeRtpSender)
            const [mic, camera] = tracks[from]!.map(t => senders.find(s => s.track === t)!.parameters.encodings[0]!)
            expect(mic!.active).not.toBe(false)
            expect(camera!.maxBitrate).toBe(120_000)
            expect(camera!.active !== false).toBe(Math.floor(from / 9) === page)
            if (camera!.active !== false) seen.add(from + ':' + to)
          }
        }
      }
      expect(seen.size).toBe(32 * 31)
    } finally { for (const { link } of pairs) link.close() }
  }, 30_000)

  it('steps the camera slot down with no signalling, leaves a share alone, and lifts it again', async () => {
    const pair = new SlotPair()
    const mic = slotTrack('mic'), camera = slotTrack('camera'), screen = Object.assign(slotTrack('screen'), { contentHint: 'detail' }) as MediaStreamTrack
    await pair.polite.start([mic, camera, screen]); await settleSlots()
    await pair.impolite.start([slotTrack('mic', '2')]); await settleSlots()
    await pair.connect()
    const pc = pair.live('polite')
    const senderOf = (track: MediaStreamTrack) => pc.getTransceivers().map((t) => t.sender as unknown as FakeRtpSender).find((s) => s.track === track)!
    const mark = pair.sent.length
    const micCallsBefore = senderOf(mic).parameterCalls.length
    pair.polite.setCameraRung(CAMERA_RUNG_SMALL)
    expect(senderOf(camera).parameters.encodings[0]!.maxBitrate).toBe(CAMERA_RUNG_SMALL.maxBitrate)
    expect(senderOf(screen).parameterCalls).toEqual([])
    expect(senderOf(mic).parameterCalls.slice(micCallsBefore)).toEqual([])
    expect(senderOf(mic).parameters.encodings[0]).toMatchObject({ priority: 'high', networkPriority: 'high' })
    pair.polite.setCameraRung(undefined)
    expect(senderOf(camera).parameters.encodings[0]!.maxBitrate).toBeUndefined()
    await settleSlots()
    expect(pair.since(mark)).toEqual([])
    pair.close()
  })
})

class FakeSession implements MeshSession {
  #views: ParticipantView[] = []
  #listeners = new Set<(views: ParticipantView[]) => void>()
  participants(): ParticipantView[] { return this.#views }
  onChange(cb: (views: ParticipantView[]) => void): () => void { this.#listeners.add(cb); return () => this.#listeners.delete(cb) }
  setViews(views: ParticipantView[]): void { this.#views = views; for (const listener of this.#listeners) listener(views) }
}

describe('Mesh camera rungs', () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
  const device = () => { const sk = generateSecretKey(); return { sk, pub: getPublicKey(sk) } }
  const cameraCap = (pc: FakeRTCPeerConnection, camera: MediaStreamTrack) =>
    (pc.getSenders() as unknown as FakeRtpSender[]).find((s) => s.track === camera)?.parameters.encodings[0]?.maxBitrate

  function room(count: number) {
    const session = new FakeSession()
    const factory = createFakeFactory()
    const local = device()
    const mesh = new Mesh({ session, factory, localDevice: local.pub, localParticipant: device().pub, deviceSk: local.sk, transport: new SimTransport(new SimRelay()), roomId: 'room-1' })
    const others = Array.from({ length: count }, () => ({ participant: device().pub, device: device().pub }))
    const views = (n: number) => others.slice(0, n).map((o) => ({ participant: o.participant, devices: [o.device], tracks: [] }))
    return { session, factory, mesh, views }
  }

  it('leaves a one-to-one call uncapped', async () => {
    const { session, factory, mesh, views } = room(1)
    const camera = fakeTrack('video')
    mesh.publish([camera])
    session.setViews(views(1)); await settle()
    expect(cameraCap(factory.instances[0]!, camera)).toBeUndefined()
    expect((factory.instances[0]!.getSenders() as unknown as FakeRtpSender[])[0]!.parameterCalls).toEqual([])
    mesh.close()
  })

  it('steps the camera down for a big call, and back up as people leave', async () => {
    const { session, factory, mesh, views } = room(5)
    const camera = fakeTrack('video')
    mesh.publish([camera, fakeTrack('audio')])
    session.setViews(views(5)); await settle()
    expect(factory.instances).toHaveLength(5)
    for (const pc of factory.instances) expect(cameraCap(pc, camera)).toBe(CAMERA_RUNG_SMALL.maxBitrate)

    // Two leave: the three left step back up.
    session.setViews(views(3)); await settle()
    const open = factory.instances.filter((pc) => !pc.closed)
    expect(open).toHaveLength(3)
    for (const pc of open) expect(cameraCap(pc, camera)).toBe(CAMERA_RUNG_MEDIUM.maxBitrate)

    // Down to one other person: back to the browser's own ceiling.
    session.setViews(views(1)); await settle()
    const last = factory.instances.filter((pc) => !pc.closed)
    expect(last).toHaveLength(1)
    expect(cameraCap(last[0]!, camera)).toBeUndefined()
    mesh.close()
  })

  it('counts only connections that carry the camera', async () => {
    const { session, factory, mesh, views } = room(3)
    const camera = fakeTrack('video')
    session.setViews(views(3)); await settle()
    // Microphone only: nothing to cap.
    mesh.publish([fakeTrack('audio')]); await settle()
    // A screen share alone is not the camera either.
    const screen = share()
    mesh.publish([screen]); await settle()
    for (const pc of factory.instances) expect(cameraCap(pc, screen)).not.toBe(CAMERA_RUNG_MEDIUM.maxBitrate)
    mesh.publish([camera]); await settle()
    for (const pc of factory.instances) expect(cameraCap(pc, camera)).toBe(CAMERA_RUNG_MEDIUM.maxBitrate)
    mesh.close()
  })
})
