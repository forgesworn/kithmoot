import { expect, it, vi } from 'vitest'
import { openRtpSources, rtpSenderEncoding, rtpSourceAdverts } from '../app/src/forwarded-rtp-sources.js'
import type { TrackRole } from '../src/types.js'

const slots = [
  { local: true, screen: false, video: false },
  { local: true, screen: false, video: true },
  { local: true, screen: true, video: false },
  { local: true, screen: true, video: true },
  { local: false, screen: false, video: false },
]
let sequence = 0
function track(video = false) {
  const t = Object.assign(new EventTarget(), { id: String(++sequence), kind: video ? 'video' : 'audio', readyState: 'live',
    enabled: true, stop() { this.readyState = 'ended' } })
  return t as unknown as MediaStreamTrack
}
function fixture() {
  const life = new AbortController()
  const consent = new Set<TrackRole>(['mic', 'camera', 'screen'])
  const authority = { current: () => !life.signal.aborted, signal: life.signal,
    presence: vi.fn(async (_live: readonly TrackRole[]) => {}),
    allows: (role: TrackRole) => consent.has(role), retire: vi.fn(() => life.abort()) }
  const links = slots.map((s, i) => {
    let params = { encodings: [rtpSenderEncoding(s)] }
    const direction = s.local ? 'sendonly' : 'recvonly'
    return { direction, currentDirection: direction, mid: String(i), receiver: { track: track(s.video) },
      sender: { track: null as MediaStreamTrack | null, transform: {}, getParameters: () => structuredClone(params),
        async setParameters(value: typeof params) { params = value },
        async replaceTrack(value: MediaStreamTrack | null) { this.track = value } } }
  })
  const candidates = [{ type: 'local-candidate', candidateType: 'relay' }, { type: 'remote-candidate', candidateType: 'relay' }]
  const stats = new Map<string, object>([['transport', { type: 'transport', selectedCandidatePairId: 'pair' }],
    ['pair', { type: 'candidate-pair', state: 'succeeded', localCandidateId: 'l', remoteCandidateId: 'r' }],
    ['l', candidates[0]], ['r', candidates[1]]])
  const peer = { connectionState: 'connected', signalingState: 'stable',
    getTransceivers: () => links, getConfiguration: () => ({ iceTransportPolicy: 'relay', bundlePolicy: 'max-bundle' }),
    async getStats() { return stats } }
  const open = () => openRtpSources(peer as unknown as RTCPeerConnection, slots, links as unknown as RTCRtpTransceiver[], authority)
  return { authority, open, links, life, consent, stats, candidates, peer }
}

it('keeps route failures redacted and does not select another transport', async () => {
  for (const reason of ['transport count', 'missing pair', 'pair state', 'missing candidates', 'candidate type']) {
    const { open, stats, life, links } = fixture()
    if (reason === 'transport count') stats.set('second', { type: 'transport', selectedCandidatePairId: 'pair' })
    if (reason === 'missing pair') stats.delete('pair')
    if (reason === 'pair state') Object.assign(stats.get('pair')!, { state: 'pending' })
    if (reason === 'missing candidates') stats.delete('r')
    if (reason === 'candidate type') Object.assign(stats.get('l')!, { candidateType: 'host', address: 'private' })
    await expect(open()).rejects.toThrow(new Error('Unverified selected RTP route (' + reason + ')'))
    expect(life.signal.aborted).toBe(true)
    expect(links.every(link => !link.sender.track)).toBe(true)
  }
})

it('waits for confirmation of the same two relays with every source still off', async () => {
  const { open, stats, links, peer, life } = fixture()
  const pair = stats.get('pair')!
  Object.assign(pair, { state: 'in-progress' })
  const read = vi.spyOn(peer, 'getStats').mockImplementationOnce(async () => stats).mockImplementationOnce(async () => {
    expect(links.every(link => !link.sender.track && !link.sender.getParameters().encodings[0].active)).toBe(true)
    Object.assign(pair, { state: 'succeeded' })
    return stats
  })
  const sources = await open()
  expect(read).toHaveBeenCalledTimes(2)
  expect(life.signal.aborted).toBe(false)
  await sources.start('mic', track())
  expect(links[0].sender.track).toBeTruthy()
  life.abort()
})

it('retires an unconfirmed capture on a changed route, sender, owner, timeout or cancellation', async () => {
  vi.useFakeTimers()
  try {
    for (const mode of ['pair', 'host', 'mid', 'transform', 'direction', 'link', 'owner', 'abort', 'hung']) {
      const { open, stats, links, peer, life, authority, candidates } = fixture()
      const pair = stats.get('pair')!
      Object.assign(pair, { state: 'in-progress' })
      if (mode === 'hung') vi.spyOn(peer, 'getStats').mockImplementation(() => new Promise(() => {}))
      const failed = expect(open()).rejects.toThrow()
      await vi.advanceTimersByTimeAsync(10)
      Object.assign(pair, { state: 'succeeded' })
      if (mode === 'pair') {
        stats.set('new', { ...pair })
        Object.assign(stats.get('transport')!, { selectedCandidatePairId: 'new' })
      }
      if (mode === 'host') candidates[1].candidateType = 'host'
      if (mode === 'mid') links[1].mid = 'changed'
      if (mode === 'transform') links[0].sender.transform = {}
      if (mode === 'direction') links[0].currentDirection = links[0].direction = 'recvonly'
      if (mode === 'link') links[1] = { ...links[1] }
      if (mode === 'owner') authority.current = () => false
      if (mode === 'abort') life.abort()
      await vi.advanceTimersByTimeAsync(1001)
      await failed
      expect(life.signal.aborted).toBe(true)
      expect(authority.retire).toHaveBeenCalledTimes(1)
      expect(links.every(link => !link.sender.track)).toBe(true)
    }
  } finally { vi.useRealTimers() }
})

it('keeps senders off during a prolonged consent check and refuses a late change of relay', async () => {
  vi.useFakeTimers()
  try {
    for (const changed of [false, true]) {
      const { open, stats, peer, life, links } = fixture()
      const pair = stats.get('pair')!
      Object.assign(pair, { state: 'in-progress' })
      const read = vi.spyOn(peer, 'getStats')
      const start = open()
      await vi.advanceTimersByTimeAsync(600)
      expect(read).toHaveBeenCalledTimes(7)
      expect(links.every(link => !link.sender.track && !link.sender.getParameters().encodings[0].active)).toBe(true)
      Object.assign(pair, { state: 'succeeded' })
      if (changed) {
        stats.set('new', { ...pair })
        Object.assign(stats.get('transport')!, { selectedCandidatePairId: 'new' })
      }
      const result = changed ? expect(start).rejects.toThrow('Changed selected RTP route') : expect(start).resolves.toBeTruthy()
      await vi.advanceTimersByTimeAsync(250)
      await result
      expect(read).toHaveBeenCalledTimes(8)
      expect(life.signal.aborted).toBe(changed)
      life.abort()
    }
  } finally { vi.useRealTimers() }
})

it('requires success again at capture even if the selected relay was still checking at setup', async () => {
  const { open, stats, life, links } = fixture()
  Object.assign(stats.get('pair')!, { state: 'in-progress' })
  await expect(open()).rejects.toThrow('Unverified selected RTP route (pair state)')
  expect(life.signal.aborted).toBe(true)
  expect(links.every(link => !link.sender.track)).toBe(true)
})

it('reserves only disabled encoders and refuses to attach without proof of both relays and live transforms', async () => {
  for (const change of ['local', 'remote', 'missing', 'worker', 'duplicate', 'aborted', 'state']) {
    const { open, candidates, links, stats, life, peer } = fixture()
    expect(links.every(l => !l.sender.getParameters().encodings[0].active)).toBe(true)
    if (change === 'local') candidates[0].candidateType = 'host'
    if (change === 'remote') candidates[1].candidateType = 'srflx'
    if (change === 'missing') stats.delete('pair')
    if (change === 'worker') Object.assign(links[0].sender, { transform: null })
    if (change === 'duplicate') links.push(links[0])
    if (change === 'aborted') life.abort()
    if (change === 'state') peer.connectionState = 'failed'
    await expect(open()).rejects.toThrow()
    expect(life.signal.aborted).toBe(true)
    expect(links.every(l => !l.sender.track)).toBe(true)
  }
})

it('requires separate sound consent and stops both share tracks on system stop, leaving the microphone running', async () => {
  const { open, links, life, consent } = fixture()
  const sources = await open(), mic = track(), screen = track(true), sound = track(), unapproved = track()
  await sources.start('mic', mic)
  await sources.start('screen', screen)
  await expect(sources.start('screen-audio', unapproved)).rejects.toThrow()
  expect(unapproved.readyState).toBe('ended')
  consent.add('screen-audio')
  await sources.start('screen-audio', sound)
  expect(links[2].sender.getParameters().encodings[0]).toMatchObject({ active: true, priority: 'high' })
  screen.dispatchEvent(new Event('ended'))
  expect([sound.readyState, screen.readyState]).toEqual(['ended', 'ended'])
  await vi.waitFor(() => expect([2, 3].every(i => !links[i].sender.track &&
    !links[i].sender.getParameters().encodings[0].active)).toBe(true))
  expect(mic.readyState).toBe('live')
  await expect(sources.start('screen-audio', track())).rejects.toThrow()
  await sources.start('screen', track(true))
  expect(links[2].sender.track).toBeNull()
  life.abort()
  expect(mic.readyState).toBe('ended')
  expect(links[3].sender.track?.readyState).toBe('ended')
  await expect(sources.start('mic', track())).rejects.toThrow()
})

it('withdraws mic ownership and share sound independently and never restarts either on a grant alone', async () => {
  const { open, links, consent } = fixture()
  const sources = await open(), mic = track(), camera = track(true), screen = track(true)
  await sources.start('mic', mic)
  await sources.start('camera', camera)
  await sources.start('screen', screen)
  consent.add('screen-audio')
  await sources.start('screen-audio', track())
  consent.delete('mic')
  consent.delete('screen-audio')
  await sources.recheck()
  consent.add('mic')
  consent.add('screen-audio')
  await sources.recheck()
  expect(links.map(l => l.sender.track)).toEqual([null, camera, null, screen, null])
  expect(mic.readyState).toBe('ended')
  expect(screen.readyState).toBe('live')
  await sources.stop('screen')
  expect(camera.readyState).toBe('live')
})

it('stops capture synchronously while native attachment is pending and rejects the stale result', async () => {
  const { open, links, life } = fixture()
  const sources = await open(), mic = track()
  const entered = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>()
  const sender = links[0].sender
  const replace = sender.replaceTrack.bind(sender)
  sender.replaceTrack = async value => { entered.resolve(); await proceed.promise; await replace(value) }
  const start = sources.start('mic', mic)
  await entered.promise
  const stop = sources.stop('mic')
  expect(mic.readyState).toBe('ended')
  proceed.resolve()
  await expect(start).rejects.toThrow('stopped')
  await stop
  expect(sender.track).toBeNull()
  expect(sender.getParameters().encodings[0].active).toBe(false)
  expect(life.signal.aborted).toBe(false)
})

it('retires all sources if a native sender cannot honour a stop', async () => {
  const { open, links, life } = fixture()
  const sources = await open(), mic = track()
  await sources.start('mic', mic)
  await sources.start('camera', track(true))
  links[1].sender.replaceTrack = async () => { throw Error('native sender failure') }
  await expect(sources.stop('camera')).rejects.toThrow()
  expect(life.signal.aborted).toBe(true)
  expect(mic.readyState).toBe('ended')
})

it('projects only the currently attached roles onto independent presence references', async () => {
  const { open, authority, consent } = fixture()
  const sources = await open()
  const references = (['mic', 'camera', 'screen-audio', 'screen'] as const).map(role => ({ role, trackId: 'ref-' + role }))
  const declared = () => rtpSourceAdverts(references, authority.presence.mock.calls.at(-1)?.[0] ?? [])
  const muted = { ...references[0], muted: true }
  expect(declared()).toEqual([muted])
  await sources.start('mic', track())
  const screen = track(true)
  await sources.start('screen', screen)
  consent.add('screen-audio')
  await sources.start('screen-audio', track())
  expect(declared()).toEqual([references[0], references[2], references[3]])
  await sources.stop('screen-audio')
  expect(declared()).toEqual([references[0], references[3]])
  await sources.start('screen-audio', track())
  screen.dispatchEvent(new Event('ended'))
  await vi.waitFor(() => expect(declared()).toEqual([references[0]]))
  consent.delete('mic')
  await sources.recheck()
  expect(declared()).toEqual([muted])
  expect(() => rtpSourceAdverts(references, ['screen-audio'])).toThrow()
  expect(() => rtpSourceAdverts(references.slice(0, 1), ['camera'])).toThrow()
  expect(() => rtpSourceAdverts(references, ['mic', 'mic'])).toThrow()
})

it('detaches while a previous advert is in flight and discards a pending camera start after withdrawal', async () => {
  const { authority, open, life, links } = fixture()
  const sources = await open()
  const entered = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>()
  authority.presence.mockImplementationOnce(async () => { entered.resolve(); await proceed.promise })
  const mic = track()
  const starting = sources.start('mic', mic)
  await entered.promise
  const stopping = sources.stop('mic')
  const camera = sources.start('camera', track(true))
  expect(mic.readyState).toBe('ended')
  await vi.waitFor(() => expect(links[0].sender.track).toBeNull())
  life.abort()
  proceed.resolve()
  await Promise.all([stopping, expect(starting).rejects.toThrow('stopped'), expect(camera).rejects.toThrow('stopped')])
  expect(authority.presence.mock.calls).toEqual([[['mic']]])
})

it('retires all capture when room presence cannot be updated', async () => {
  const { authority, open, life } = fixture()
  const sources = await open(), mic = track(), camera = track(true)
  await sources.start('camera', camera)
  authority.presence.mockRejectedValueOnce(Error('Unavailable'))
  await expect(sources.start('mic', mic)).rejects.toThrow('Unavailable')
  expect(life.signal.aborted).toBe(true)
  expect([mic.readyState, camera.readyState]).toEqual(['ended', 'ended'])
})

async function publishing(sdp?: string) {
  const setup = fixture()
  const { open, links, consent, stats } = setup
  if (sdp) Object.assign(setup.peer, { currentRemoteDescription: { type: 'answer', sdp } })
  const sources = await open(), mic = track(), sound = track()
  consent.add('screen-audio')
  await sources.start('mic', mic)
  await sources.start('camera', track(true))
  await sources.start('screen', track(true))
  await sources.start('screen-audio', sound)
  const encoding = (i: number) => links[i].sender.getParameters().encodings[0]
  let n = 0
  let packetsSent = 0
  async function tick(lost: number, source = mic, packets = 100) {
    packetsSent += packets
    const timestamp = n++ * 2000
    stats.set('input', { type: 'media-source', id: 'input', kind: 'audio', trackIdentifier: source.id })
    stats.set('audio', { type: 'outbound-rtp', kind: 'audio', id: 'audio', mediaSourceId: 'input', timestamp, packetsSent })
    stats.set('report', { type: 'remote-inbound-rtp', kind: 'audio', id: 'report', localId: 'audio', timestamp, packetsLost: lost })
    await vi.advanceTimersByTimeAsync(2000)
  }
  return { ...setup, sources, mic, sound, tick, encoding }
}

it.each([[40, 50], [60, 33]])('uses the approved %i ms mic duration and still pauses below the rate', async (ms, packets) => {
  vi.useFakeTimers()
  try {
    const { life, tick, encoding } = await publishing('m=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:0\r\na=recvonly\r\na=ptime:' + ms + '\r\n')
    for (let i = 0; i < 5; i++) await tick(0, undefined, packets)
    expect(encoding(1).active).toBe(true)
    expect(encoding(3).maxFramerate).toBe(12)
    for (let i = 0; i < 3; i++) await tick(0, undefined, 10)
    expect(encoding(1).active).toBe(false)
    expect(encoding(3).maxFramerate).toBe(2)
    life.abort()
  } finally { vi.useRealTimers() }
})

it.each([
  'a=mid:2\na=recvonly\na=ptime:40',
  'a=mid:0\na=inactive\na=ptime:40',
  'a=mid:0\na=recvonly\na=fmtp:111 minptime=40',
  'a=mid:0\na=recvonly\na=ptime:40\na=ptime:20',
])('ignores unrelated and ambiguous packet durations in %s', async section => {
  vi.useFakeTimers()
  try {
    const { life, tick, encoding } = await publishing('m=audio 9 UDP/TLS/RTP/SAVPF 111\n' + section)
    for (let i = 0; i < 4; i++) await tick(0, undefined, 50)
    expect(encoding(1).active).toBe(false)
    life.abort()
  } finally { vi.useRealTimers() }
})

it('protects only the publishing microphone, slowing presentation motion and recovering on fresh reports', async () => {
  vi.useFakeTimers()
  try {
    const { life, tick, sound, encoding, authority, links, stats } = await publishing()
    const original = links.map((_, i) => encoding(i))
    await tick(0, sound)
    await tick(6, sound)
    await tick(12, sound)
    expect(encoding(1)).toEqual(original[1])
    await tick(0)
    await tick(6)
    expect(encoding(1)).toMatchObject({ active: true, maxBitrate: 120_000 })
    expect(encoding(3)).toMatchObject({ active: true, maxFramerate: 4, scaleResolutionDownBy: 1 })
    await tick(12)
    expect(encoding(1).active).toBe(false)
    expect(authority.presence.mock.calls.at(-1)?.[0]).toEqual(['mic', 'screen', 'screen-audio'])
    expect(encoding(3)).toMatchObject({ active: true, maxFramerate: 2, scaleResolutionDownBy: 1 })
    expect(links[3].sender.getParameters()).toMatchObject({ degradationPreference: 'maintain-resolution' })
    for (const i of [0, 2]) expect(encoding(i)).toEqual(original[i])
    // Repeated or absent reports cannot earn recovery.
    await vi.advanceTimersByTimeAsync(12_000)
    expect(encoding(1).active).toBe(false)
    stats.delete('report')
    await vi.advanceTimersByTimeAsync(2000)
    await tick(12)
    for (const [camera, fps] of [[120_000, 4], [160_000, 8], [200_000, 12]]) {
      for (let i = 0; i < 5; i++) await tick(12)
      expect(encoding(1)).toMatchObject({ active: true, maxBitrate: camera })
      expect(encoding(3).maxFramerate).toBe(fps)
    }
    expect(links.map((_, i) => encoding(i))).toEqual(original)
    expect(authority.presence.mock.calls.at(-1)?.[0]).toContain('camera')
    life.abort()
    expect(vi.getTimerCount()).toBe(0)
  } finally { vi.useRealTimers() }
})

it('cannot restart a withdrawn camera or share from a delayed pressure update', async () => {
  vi.useFakeTimers()
  try {
    const { life, tick, consent, sources, links, mic, sound, authority } = await publishing()
    await tick(0)
    await tick(6)
    await tick(12)
    const proceed = Promise.withResolvers<void>()
    const camera = links[1].sender
    const apply = camera.setParameters.bind(camera)
    camera.setParameters = async p => { await proceed.promise; await apply(p) }
    for (let i = 0; i < 5; i++) await tick(12)
    const old = camera.track!
    consent.delete('camera')
    consent.delete('screen')
    const stopped = sources.recheck()
    expect([old.readyState, sound.readyState]).toEqual(['ended', 'ended'])
    proceed.resolve()
    await stopped
    await tick(12)
    expect(links.slice(0, 4).map(l => l.sender.track)).toEqual([mic, null, null, null])
    expect(authority.presence.mock.calls.at(-1)?.[0]).toEqual(['mic'])
    expect(authority.retire).not.toHaveBeenCalled()
    life.abort()
  } finally { vi.useRealTimers() }
})

it('keeps a replacement camera paused and never reopens capture after the generation ends', async () => {
  vi.useFakeTimers()
  try {
    const { life, tick, sources, encoding, authority, links } = await publishing()
    await tick(0)
    await tick(6)
    await tick(12)
    const camera = track(true)
    await sources.stop('camera')
    await sources.start('camera', camera)
    expect(encoding(1).active).toBe(false)
    expect(authority.presence.mock.calls.at(-1)?.[0]).not.toContain('camera')
    const apply = vi.spyOn(links[1].sender, 'setParameters')
    life.abort()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(apply).not.toHaveBeenCalled()
    expect(camera.readyState).toBe('ended')
    expect(vi.getTimerCount()).toBe(0)
  } finally { vi.useRealTimers() }
})

it('discards microphone statistics collected while the device gives up its mic', async () => {
  vi.useFakeTimers()
  try {
    const { life, tick, peer, stats, sources, encoding, authority } = await publishing()
    await tick(0)
    const pending = Promise.withResolvers<typeof stats>()
    const read = vi.spyOn(peer, 'getStats').mockReturnValueOnce(pending.promise)
    await tick(6)
    await vi.advanceTimersByTimeAsync(4000)
    expect(read).toHaveBeenCalledTimes(1)
    await sources.stop('mic')
    const replacement = track()
    await sources.start('mic', replacement)
    pending.resolve(stats)
    await vi.advanceTimersByTimeAsync(0)
    expect(encoding(1).maxBitrate).toBe(200_000)
    await tick(12, replacement)
    expect(encoding(1).maxBitrate).toBe(200_000)
    expect(authority.retire).not.toHaveBeenCalled()
    await tick(18, replacement)
    expect(encoding(1).maxBitrate).toBe(120_000)
    life.abort()
  } finally { vi.useRealTimers() }
})

it('keeps every source through a login renewal and accepts changes while its answer is outstanding', async () => {
  vi.useFakeTimers()
  try {
    const { open, links, peer, authority } = fixture()
    const media = await open()
    const mic = track(), camera = track(true)
    await media.start('mic', mic)
    // Two microphone samples land while the member waits for the answer.
    Object.assign(peer, { signalingState: 'have-local-offer', currentLocalDescription: {}, currentRemoteDescription: {} })
    await vi.advanceTimersByTimeAsync(4000)
    await media.start('camera', camera)
    await media.recheck()
    await media.stop('camera')
    Object.assign(peer, { signalingState: 'stable' })
    await vi.advanceTimersByTimeAsync(4000)
    expect(authority.retire).not.toHaveBeenCalled()
    expect(links[0].sender.track).toBe(mic)
    expect(mic.readyState).toBe('live')
    expect(camera.readyState).toBe('ended')
  } finally { vi.useRealTimers() }
})

it('still refuses a source without a negotiated transport or on a changed direction', async () => {
  for (const mode of ['remote-offer', 'unnegotiated', 'direction', 'closed']) {
    const { open, links, peer, authority } = fixture()
    const media = await open()
    if (mode === 'remote-offer') Object.assign(peer, { signalingState: 'have-remote-offer', currentLocalDescription: {}, currentRemoteDescription: {} })
    if (mode === 'unnegotiated') Object.assign(peer, { signalingState: 'have-local-offer', currentLocalDescription: null, currentRemoteDescription: null })
    if (mode === 'direction') {
      Object.assign(peer, { signalingState: 'have-local-offer', currentLocalDescription: {}, currentRemoteDescription: {} })
      links[0].currentDirection = 'inactive'
    }
    if (mode === 'closed') Object.assign(peer, { signalingState: 'closed' })
    const mic = track()
    await expect(media.start('mic', mic)).rejects.toThrow()
    expect(mic.readyState).toBe('ended')
    if (mode === 'direction') expect(authority.retire).toHaveBeenCalled()
  }
  const { open, peer } = fixture()
  Object.assign(peer, { signalingState: 'have-local-offer', currentLocalDescription: {}, currentRemoteDescription: {} })
  await expect(open()).rejects.toThrow()
})

it('keeps its sources while the connection is mended, stops them on request and starts nothing new', async () => {
  vi.useFakeTimers()
  try {
    const { open, links, peer, life, consent, authority } = fixture()
    const sources = await open()
    await sources.start('mic', track())
    await sources.start('camera', track(true))
    for (const state of ['disconnected', 'failed', 'connecting']) {
      peer.connectionState = state
      await vi.advanceTimersByTimeAsync(4500)
      expect(life.signal.aborted, state).toBe(false)
      expect(links[0].sender.track).toBeTruthy()
      await expect(sources.start('screen', track(true))).rejects.toThrow('Inactive RTP transport')
    }
    consent.delete('camera')
    await sources.recheck()
    expect(links[1].sender.track).toBeNull()
    expect(life.signal.aborted).toBe(false)
    peer.connectionState = 'connected'
    await sources.start('screen', track(true))
    expect(links[3].sender.track).toBeTruthy()
    peer.connectionState = 'closed'
    await vi.advanceTimersByTimeAsync(2500)
    expect(authority.retire).toHaveBeenCalledTimes(1)
  } finally { vi.useRealTimers() }
})
