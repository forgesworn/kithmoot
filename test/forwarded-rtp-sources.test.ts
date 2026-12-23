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
function track(video = false) {
  const t = Object.assign(new EventTarget(), { kind: video ? 'video' : 'audio', readyState: 'live',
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
