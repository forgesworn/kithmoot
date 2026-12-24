import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { prepareRtpOffer } from '../app/src/forwarded-rtp-offer.js'

class Sender {
  static getCapabilities = () => ({ codecs: [{ mimeType: 'audio/opus' }, { mimeType: 'video/VP8' }] })
  get transform() { return this.value }
  set transform(input: unknown) { this.value = input }
  private value: unknown
}
class Receiver extends Sender {}
class Installed {
  constructor(readonly worker: unknown, readonly target: unknown) {}
}
beforeEach(() => {
  vi.stubGlobal('RTCRtpSender', Sender)
  vi.stubGlobal('RTCRtpReceiver', Receiver)
  vi.stubGlobal('RTCRtpScriptTransform', Installed)
})
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

function fixture() {
  const slots = [
    { local: true, screen: false, video: false, sibling: false, id: '01'.repeat(16) },
    { local: false, screen: false, video: true, sibling: false, id: '02'.repeat(16) },
  ]
  const sdp = (answer: boolean) => ['v=0', 'a=group:BUNDLE 0 1',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'a=mid:0', answer ? 'a=recvonly' : 'a=sendonly',
    'a=candidate:1 1 udp 10 192.0.2.1 10000 typ relay',
    'm=video 9 UDP/TLS/RTP/SAVPF 96', 'a=mid:1', answer ? 'a=sendonly' : 'a=recvonly', ''].join('\r\n')
  const links: RTCRtpTransceiver[] = []
  const stats = new Map<string, Record<string, string | boolean>>([
    ['transport', { type: 'transport', selectedCandidatePairId: 'chosen' }],
    ['chosen', { type: 'candidate-pair', state: 'succeeded', localCandidateId: 'mine', remoteCandidateId: 'theirs' }],
    ['mine', { type: 'local-candidate', candidateType: 'relay' }],
    ['theirs', { type: 'remote-candidate', candidateType: 'relay' }],
  ])
  const pc = Object.assign(new EventTarget(), {
    getStats: vi.fn(async () => stats),
    getConfiguration: () => ({ bundlePolicy: 'max-bundle', iceTransportPolicy: 'relay' }),
    iceGatheringState: 'complete', signalingState: 'stable', connectionState: 'new', close: vi.fn(),
    getTransceivers: () => links,
    addTransceiver: vi.fn((kind: string, options: RTCRtpTransceiverInit) => {
      const link = { sender: new Sender(), receiver: new Receiver(), setCodecPreferences: vi.fn(),
        direction: options.direction, currentDirection: options.direction } as unknown as RTCRtpTransceiver
      links.push(link)
      return link
    }),
    createOffer: vi.fn(async () => ({ sdp: sdp(false) })),
    localDescription: undefined as RTCSessionDescriptionInit | undefined,
    setLocalDescription: async (d: RTCSessionDescriptionInit) => {
      pc.localDescription = d
      pc.signalingState = 'have-local-offer'
    },
    setRemoteDescription: vi.fn(async (_d: RTCSessionDescriptionInit) => {
      pc.signalingState = 'stable'
      pc.connectionState = 'connected'
    }),
  })
  const lifetime = new AbortController()
  const digest = '34'.repeat(32)
  const setup = {
    grantedDigest: vi.fn(async (): Promise<string | undefined> => digest),
    worker: {} as Worker, signal: lifetime.signal, installed: vi.fn(async () => [true, true]),
    binding: { nodeId: 'test', epoch: 0, serial: 1, device: 'd', join: 'j', call: 'c', label: 'l', digest, operator: 'o' },
    current: () => true, retire: vi.fn(), authenticate: vi.fn(async () => true),
  }
  const prepare = () => prepareRtpOffer(pc as unknown as RTCPeerConnection, slots, setup)
  return { pc, stats, setup, slots, lifetime, prepare, sdp, answer: { type: 'answer' as const, sdp: sdp(true) } }
}

it('reserves inactive local encoders, checks the worker and applies only the signed answer bytes', async () => {
  const { pc, setup, slots, prepare, sdp, answer } = fixture()
  const trial = await prepare()
  expect(pc.addTransceiver.mock.calls[0][1].sendEncodings?.[0].active).toBe(false)
  expect(trial.links[1].receiver.transform).toMatchObject({ target: {
    index: 1, publication: slots[1].id, sending: false, digest: setup.binding.digest,
  } })
  setup.authenticate.mockImplementation(async () => { answer.sdp = 'changed'; return true })
  await trial.apply(answer, 'proof')
  expect(setup.authenticate).toHaveBeenCalledWith({ offer: sdp(false), answer: sdp(true), proof: 'proof', retired: 0 })
  expect(pc.setRemoteDescription).toHaveBeenCalledWith({ type: 'answer', sdp: sdp(true) })
  await expect(trial.apply(answer, 'proof')).rejects.toThrow()
  expect(pc.setRemoteDescription).toHaveBeenCalledOnce()
  expect(pc.close).toHaveBeenCalledOnce()
})

it('refuses missing, stale or withdrawn grants before allocating any media section', async () => {
  for (const state of ['missing', 'stale', 'withdrawn']) {
    const { pc, setup, prepare } = fixture()
    setup.grantedDigest.mockImplementation(async () => {
      if (state === 'withdrawn') setup.current = () => false
      return state === 'missing' ? undefined : state === 'stale' ? '12'.repeat(32) : setup.binding.digest
    })
    await expect(prepare()).rejects.toThrow()
    expect(pc.addTransceiver).not.toHaveBeenCalled()
    expect(pc.createOffer).not.toHaveBeenCalled()
    expect(pc.close).toHaveBeenCalledOnce()
    expect(setup.retire).toHaveBeenCalledOnce()
  }
})

it('requires every transform and stops pending setup on withdrawal or timeout', async () => {
  vi.useFakeTimers()
  for (const mode of ['partial', 'timeout', 'withdraw']) {
    const { pc, setup, prepare, lifetime } = fixture()
    setup.installed.mockImplementation(async () => mode === 'partial' ? [true] : new Promise<boolean[]>(() => {}))
    const done = expect(prepare()).rejects.toThrow()
    if (mode === 'withdraw') lifetime.abort()
    if (mode === 'timeout') await vi.advanceTimersByTimeAsync(5001)
    await done
    expect(pc.createOffer).not.toHaveBeenCalled()
    expect(setup.retire).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  }
})

it('waits for relay evidence when a prepared browser still reports the previous round complete', async () => {
  vi.useFakeTimers()
  for (const event of ['icegatheringstatechange', 'icecandidate']) {
    const { pc, prepare, sdp } = fixture()
    pc.createOffer.mockResolvedValue({ sdp: sdp(false).replace(/^a=candidate:.*\r\n/m, '') })
    const ready = vi.fn()
    const result = prepare().then(ready)
    await vi.advanceTimersByTimeAsync(0)
    expect(pc.localDescription?.sdp).not.toContain('a=candidate:')
    expect(ready).not.toHaveBeenCalled()
    pc.localDescription = { type: 'offer', sdp: sdp(false) }
    pc.dispatchEvent(new Event(event))
    await result
    expect(ready).toHaveBeenCalledWith(expect.objectContaining({ offer: pc.localDescription }))
    expect(vi.getTimerCount()).toBe(0)
  }
})

it('goes on once the relay has answered, though another interface still waits for it', async () => {
  vi.useFakeTimers()
  const { pc, prepare, setup, sdp, answer } = fixture()
  pc.iceGatheringState = 'gathering'
  pc.createOffer.mockResolvedValue({ sdp: sdp(false).replace(/^a=candidate:.*\r\n/m, '') })
  const ready = vi.fn(), result = prepare(), waiting = result.then(ready)
  await vi.advanceTimersByTimeAsync(1000)
  expect(ready).not.toHaveBeenCalled()
  pc.localDescription = { type: 'offer', sdp: sdp(false) }
  pc.dispatchEvent(new Event('icecandidate'))
  await vi.advanceTimersByTimeAsync(299)
  expect(ready).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  await waiting
  const released = pc.localDescription.sdp
  expect(ready).toHaveBeenCalledWith(expect.objectContaining({ offer: { type: 'offer', sdp: released } }))
  // The slow interface answers after all. Nobody is told, and nothing breaks.
  pc.localDescription = { type: 'offer', sdp: released + 'a=candidate:2 1 udp 9 192.0.2.9 10009 typ relay\r\n' }
  pc.dispatchEvent(new Event('icecandidate'))
  await (await result).apply(answer, 'proof')
  expect(setup.authenticate).toHaveBeenCalledWith(expect.objectContaining({ offer: released }))
  expect(vi.getTimerCount()).toBe(0)
})

it('never publishes a missing or mixed route and stops pending gathering on withdrawal', async () => {
  vi.useFakeTimers()
  for (const mode of ['timeout', 'withdraw', 'failed', 'mixed']) {
    const { pc, prepare, setup, lifetime, sdp } = fixture()
    const offer = mode === 'mixed' ? sdp(false) + 'a=candidate:2 1 udp 20 192.0.2.2 10001 typ host\r\n'
      : sdp(false).replace(/^a=candidate:.*\r\n/m, '')
    pc.createOffer.mockResolvedValue({ sdp: offer })
    const refused = expect(prepare()).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(0)
    if (mode !== 'mixed') expect(pc.close).not.toHaveBeenCalled()
    if (mode === 'withdraw') lifetime.abort()
    if (mode === 'failed') {
      pc.connectionState = 'failed'
      pc.dispatchEvent(new Event('connectionstatechange'))
    }
    if (mode === 'timeout') await vi.advanceTimersByTimeAsync(8000)
    await refused
    expect(pc.close).toHaveBeenCalledOnce()
    expect(setup.retire).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  }
})

it('rejects a changed route, layout, transform or current owner even as a proof arrives', async () => {
  for (const mode of ['direct', 'port', 'withdraw', 'refuse', 'transform', 'local']) {
    const { pc, setup, prepare, lifetime, answer } = fixture()
    const trial = await prepare()
    if (mode === 'direct') answer.sdp = answer.sdp.replace('typ relay', 'typ host')
    if (mode === 'port') answer.sdp = answer.sdp.replace('recvonly', 'sendrecv')
    setup.authenticate.mockImplementation(async () => {
      if (mode === 'withdraw') lifetime.abort()
      if (mode === 'transform') trial.links[0].sender.transform = null
      if (mode === 'local') pc.localDescription = undefined
      return mode !== 'refuse'
    })
    await expect(trial.apply(answer, 'proof')).rejects.toThrow()
    expect(pc.setRemoteDescription).not.toHaveBeenCalled()
    expect(pc.close).toHaveBeenCalledOnce()
  }
})

it('waits for the connection event and a selected relay pair before admitting the answer', async () => {
  vi.useFakeTimers()
  const { pc, prepare, answer } = fixture()
  const trial = await prepare()
  pc.setRemoteDescription.mockImplementation(async () => {
    pc.signalingState = 'stable'
    pc.connectionState = 'connecting'
  })
  const admitted = vi.fn()
  const applying = trial.apply(answer, 'proof').then(admitted)
  await vi.advanceTimersByTimeAsync(0)
  expect(admitted).not.toHaveBeenCalled()
  expect(pc.getStats).not.toHaveBeenCalled()
  pc.connectionState = 'connected'
  pc.dispatchEvent(new Event('connectionstatechange'))
  await applying
  expect(pc.getStats).toHaveBeenCalledOnce()
  expect(admitted).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it('keeps media inactive until the same two relays report a successful check', async () => {
  vi.useFakeTimers()
  const { pc, stats, prepare, answer } = fixture()
  const trial = await prepare()
  stats.get('chosen')!.state = 'in-progress'
  const admitted = vi.fn()
  const applying = trial.apply(answer, 'proof').then(admitted)
  await vi.advanceTimersByTimeAsync(59)
  expect(admitted).not.toHaveBeenCalled()
  expect(pc.getStats).toHaveBeenCalledTimes(2)
  expect(trial.links[0].sender.track).toBeFalsy()
  stats.get('chosen')!.state = 'succeeded'
  await vi.advanceTimersByTimeAsync(1)
  await applying
  expect(pc.getStats).toHaveBeenCalledTimes(3)
  expect(admitted).toHaveBeenCalledWith(2)
  expect(vi.getTimerCount()).toBe(0)
})

it('waits for the same relay pair through a slow keepalive round trip', async () => {
  vi.useFakeTimers()
  const { pc, stats, prepare, answer } = fixture()
  const trial = await prepare()
  stats.get('chosen')!.state = 'in-progress'
  const admitted = vi.fn()
  const applying = trial.apply(answer, 'proof').then(admitted)
  await vi.advanceTimersByTimeAsync(800)
  expect(admitted).not.toHaveBeenCalled()
  expect(trial.links[0].sender.track).toBeFalsy()
  stats.get('chosen')!.state = 'succeeded'
  await vi.advanceTimersByTimeAsync(100)
  await applying
  expect(admitted).toHaveBeenCalledOnce()
  expect(pc.close).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

it('refuses changed, missing, failed or withdrawn routes while awaiting relay confirmation', async () => {
  vi.useFakeTimers()
  for (const mode of ['id', 'candidate', 'host', 'failed', 'unknown', 'missing', 'withdraw', 'owner', 'timeout']) {
    const { pc, stats, setup, lifetime, prepare, answer } = fixture()
    const trial = await prepare()
    const pair = stats.get('chosen')!
    pair.state = 'in-progress'
    if (mode === 'host') stats.get('theirs')!.candidateType = 'host'
    if (mode === 'failed') pair.state = 'failed'
    if (mode === 'unknown') pair.state = 'unknown'
    if (mode === 'missing') stats.delete('mine')
    const result = expect(trial.apply(answer, 'proof')).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(0)
    if (mode === 'withdraw') lifetime.abort()
    if (mode === 'owner') setup.current = () => false
    if (mode === 'id') {
      stats.get('transport')!.selectedCandidatePairId = 'next'
      stats.set('next', { ...pair, state: 'succeeded' })
    }
    if (mode === 'candidate') {
      stats.set('next', stats.get('theirs')!)
      Object.assign(pair, { remoteCandidateId: 'next', state: 'succeeded' })
    }
    await vi.advanceTimersByTimeAsync(2440)
    await result
    expect(pc.getStats).toHaveBeenCalledTimes(mode === 'timeout' ? 27 : ['id', 'candidate'].includes(mode) ? 2 : 1)
    expect(pc.close).toHaveBeenCalledOnce()
    expect(setup.retire).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  }
})

it('rejects a signed answer when the selected route is unverified', async () => {
  for (const mode of ['missing', 'unsettled', 'local', 'remote', 'extra', 'conflict']) {
    const { pc, stats, setup, prepare, answer } = fixture()
    const trial = await prepare()
    if (mode === 'missing') stats.delete('chosen')
    if (mode === 'unsettled') stats.get('chosen')!.state = 'in-progress'
    if (mode === 'local') stats.get('mine')!.candidateType = 'host'
    if (mode === 'remote') stats.get('theirs')!.candidateType = 'prflx'
    if (mode === 'extra') stats.set('second', stats.get('transport')!)
    if (mode === 'conflict') stats.set('other', { type: 'candidate-pair', selected: true })
    await expect(trial.apply(answer, 'proof')).rejects.toThrow('Unverified selected RTP route')
    expect(pc.close).toHaveBeenCalledOnce()
    expect(setup.retire).toHaveBeenCalledOnce()
  }
})

it('retires an interrupted connection or stats read and rejects evidence from a replaced owner', async () => {
  vi.useFakeTimers()
  for (const mode of ['withdraw', 'failed', 'timeout', 'owner', 'transform', 'disconnected', 'hung', 'applying', 'late']) {
    const { pc, stats, setup, lifetime, prepare, answer } = fixture()
    const trial = await prepare()
    if (mode === 'applying') pc.setRemoteDescription.mockImplementation(() => new Promise<void>(() => {}))
    else if (['withdraw', 'failed', 'timeout'].includes(mode)) {
      pc.setRemoteDescription.mockImplementation(async () => {
        pc.signalingState = 'stable'
        pc.connectionState = 'connecting'
      })
    } else pc.getStats.mockImplementation(async () => {
      if (mode === 'owner') setup.current = () => false
      if (mode === 'late') lifetime.abort()
      if (mode === 'transform') trial.links[0].sender.transform = null
      if (mode === 'disconnected') pc.connectionState = 'disconnected'
      if (mode === 'hung') return new Promise<typeof stats>(() => {})
      return stats
    })
    const result = expect(trial.apply(answer, 'proof')).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(0)
    if (mode === 'withdraw') lifetime.abort()
    if (mode === 'failed') {
      pc.connectionState = 'failed'
      pc.dispatchEvent(new Event('connectionstatechange'))
    }
    if (['timeout', 'hung', 'applying'].includes(mode)) await vi.advanceTimersByTimeAsync(10_001)
    await result
    expect(pc.close).toHaveBeenCalledOnce()
    expect(setup.retire).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  }
})
