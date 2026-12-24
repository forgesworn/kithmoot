import { afterEach, expect, it, vi } from 'vitest'
import { RtpRelayHandoff, type RtpEndpointBinding } from '../app/src/forwarded-rtp-handoff.js'

afterEach(() => vi.useRealTimers())

const previous: RtpEndpointBinding = {
  nodeId: 'node', call: 'call', device: 'device', join: 'join', epoch: 7,
  operator: 'operator', digest: '38'.repeat(32), label: 'e3'.repeat(32), serial: 1,
}
const next = { ...previous, digest: '56'.repeat(32), label: 'ea'.repeat(32), serial: 2 }
const section = (mid: number, role: string) =>
  'm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:' + mid + '\r\na=' + role + '\r\n'
const header = (id: string, mids: string) => 'v=0\r\na=group:BUNDLE ' + mids +
  '\r\na=fingerprint:sha-256 ' + id + ':AA\r\na=ice-ufrag:ice' + id + '\r\na=ice-pwd:secret' + id +
  '\r\na=candidate:1 1 udp 10 192.0.2.1 10000 typ relay\r\n'
const retired = section(0, 'inactive')
const offer = header('AA', '0 1') + retired + section(1, 'sendonly')
const answer = header('BB', '0 1') + retired + section(1, 'recvonly')

function fixture() {
  vi.useFakeTimers()
  const abort = new AbortController()
  const expire = vi.fn(() => abort.abort())
  const track = () => ({
    kind: 'audio', readyState: 'live',
    stop: vi.fn(function (this: { readyState: string }) { this.readyState = 'ended' }),
  })
  const sending = track(), receiving = track()
  const sender = {
    track: sending as typeof sending | null,
    replaceTrack: vi.fn(async () => { sender.track = null }),
  }
  const old = { mid: '0', sender, receiver: { track: receiving }, direction: 'sendonly' }
  const fresh = { ...old, mid: '1', receiver: { track: track() }, sender: { track: null } } as unknown as RTCRtpTransceiver
  const config = { iceTransportPolicy: 'relay', bundlePolicy: 'max-bundle' }
  const peer = {
    signalingState: 'stable', connectionState: 'connected', ontrack: vi.fn(),
    localDescription: { sdp: header('AA', '0') + section(0, 'sendonly') },
    remoteDescription: { sdp: header('BB', '0') + section(0, 'recvonly') },
    getConfiguration: () => config, getTransceivers: () => [old],
  } as unknown as RTCPeerConnection
  const guard = new RtpRelayHandoff(peer, previous, abort.signal, expire)
  return { guard, peer, old, fresh, config, sending, receiving, expire, abort }
}

it('silences both halves before accepting only fresh slots on the same approved transport', async () => {
  const f = fixture()
  await f.guard.detach()
  expect(f.sending.stop).toHaveBeenCalledOnce()
  expect(f.receiving.stop).toHaveBeenCalledOnce()
  expect(f.old.sender.replaceTrack).toHaveBeenCalledWith(null)
  expect(f.old.direction).toBe('inactive')
  expect(f.peer.ontrack).toBeNull()
  expect(f.guard.state).toBe('empty')
  f.guard.begin(f.peer, next)
  f.guard.check(offer, answer, [f.fresh])
  f.guard.finish()
  expect(vi.getTimerCount()).toBe(0)
  expect(f.expire).not.toHaveBeenCalled()
  expect(() => f.guard.begin(f.peer, next)).toThrow()
})

it.each(['nodeId', 'call', 'join', 'epoch', 'device', 'operator', 'serial', 'digest', 'label'] as const)(
  'closes if the next approved binding has incompatible %s', async field => {
    const f = fixture()
    await f.guard.detach()
    const change = ['serial', 'digest', 'label'].includes(field) ? previous[field] : field === 'epoch' ? 9 : 'other'
    expect(() => f.guard.begin(f.peer, { ...next, [field]: change })).toThrow()
    expect(f.expire).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  },
)

it.each([
  ['direct route', answer.replace('typ relay', 'typ host')],
  ['changed certificate', answer.replace('BB:AA', 'CC:AA')],
  ['changed ICE username', answer.replace('iceBB', 'iceCC')],
  ['changed ICE password', answer.replace('secretBB', 'secretCC')],
  ['different transport', answer + 'a=ice-ufrag:more\r\n'],
  ['missing old slot', answer.replace(retired, '')],
  ['duplicate old slot', answer + retired],
  ['reopened old slot', answer.replace('inactive', 'sendonly')],
  ['changed BUNDLE tag', answer.replace('BUNDLE 0 1', 'BUNDLE 1 0')],
  ['unbundled track', answer.replace('BUNDLE 0 1', 'BUNDLE 0')],
  ['wrong kind', answer.replace('audio', 'video')],
  ['unknown slot', answer + section(2, 'inactive')],
  ['two identifiers', answer + 'a=mid:0\r\n'],
  ['two directions', answer + 'a=inactive\r\n'],
  ['missing new slot', answer.replace(section(1, 'recvonly'), '')],
  ['rejected new slot', answer.replace(section(1, 'recvonly'), section(1, 'recvonly').replace('9 ', '0 '))],
  ['no direction', answer.replace('a=recvonly', '')],
  ['opposite direction', answer.replace('recvonly', 'sendonly')],
  ['bidirectional', answer.replace('recvonly', 'sendrecv')],
])('retires before applying an answer with %s', async (_, response) => {
  const f = fixture()
  await f.guard.detach()
  f.guard.begin(f.peer, next)
  expect(() => f.guard.check(offer, response, [f.fresh])).toThrow()
  expect(f.expire).toHaveBeenCalledOnce()
})

it.each(['detach', 'begin', 'check', 'finish'])('expires with no extension while waiting for %s', async stage => {
  const f = fixture()
  if (stage === 'detach') {
    f.old.sender.replaceTrack.mockImplementationOnce(async () => { await vi.advanceTimersByTimeAsync(2501) })
    await expect(f.guard.detach()).rejects.toThrow()
  } else {
    await f.guard.detach()
    if (stage !== 'begin') f.guard.begin(f.peer, next)
    if (stage === 'finish') f.guard.check(offer, answer, [f.fresh])
    await vi.advanceTimersByTimeAsync(2501)
    expect(() => f.guard.finish()).toThrow()
  }
  expect(f.expire).toHaveBeenCalledOnce()
  expect(f.guard.state).toBe('closed')
  expect(vi.getTimerCount()).toBe(0)
})

it('cancels the deadline on loss of permission and refuses a delayed offer', async () => {
  const f = fixture()
  await f.guard.detach()
  f.abort.abort()
  expect(() => f.guard.begin(f.peer, next)).toThrow()
  expect(vi.getTimerCount()).toBe(0)
})

it('retires if the sender is still attached', async () => {
  const f = fixture()
  f.old.sender.replaceTrack.mockImplementationOnce(async () => {})
  await expect(f.guard.detach()).rejects.toThrow()
  expect(f.expire).toHaveBeenCalledOnce()
})

it('rejects a change to the relay policy mid-exchange', async () => {
  const f = fixture()
  await f.guard.detach()
  f.config.iceTransportPolicy = 'all'
  expect(() => f.guard.begin(f.peer, next)).toThrow()
  expect(f.expire).toHaveBeenCalledOnce()
})
