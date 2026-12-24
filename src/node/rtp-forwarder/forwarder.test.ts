import { afterEach, expect, it } from 'vitest'
import { MediaStreamTrack, RTCPeerConnection, type RTCRtpTransceiver } from 'werift'
import { NO_STUN_PLACEHOLDER } from '../webrtc.js'
import { RtpForwarder, type AudienceRoute } from './forwarder.js'

const hex = (n: number, size = 64) => n.toString(16).padStart(size, '0')
const login = { url: 'turn:127.0.0.1:9?transport=udp', username: '9999999999:' + 'a'.repeat(24), credential: 'secret' }
const sources = [31, 32].map((n, i) => [{ sender: hex(n), role: 'camera' as const, video: { sender: hex(n), id: hex(200 + i, 32) }, audio: { sender: hex(n), id: hex(100 + i, 32) } }])
const route = (digest = hex(41)): AudienceRoute => ({ digest, operator: hex(50), expires: Math.floor(Date.now() / 1000) + 60, sources })
const forwarders: RtpForwarder[] = []
afterEach(() => { for (const forwarder of forwarders.splice(0)) forwarder.close() })
const open = (value = route()) => { const forwarder = new RtpForwarder(); forwarders.push(forwarder); forwarder.start(value, [-1, -1]); return forwarder }

it('refuses every request that names another audience, including the one before', async () => {
  const forwarder = open(), earlier = hex(41), current = hex(42)
  forwarder.start(route(current), [0, 1])
  for (const digest of [earlier, hex(43), '']) {
    await expect(forwarder.answer(digest, 0, 'v=0', login)).rejects.toThrow('No such audience')
    expect(forwarder.select(digest, 0, 1, [])).toBe('refused')
    expect(forwarder.renew(digest, Math.floor(Date.now() / 1000) + 120)).toBe(false)
  }
  expect(forwarder.select(current, 0, 1, [])).toBe('connecting')
  expect(forwarder.renew(current, Math.floor(Date.now() / 1000) + 120)).toBe(true)
  forwarder.stop()
  expect(forwarder.select(current, 0, 1, [])).toBe('refused')
  await expect(forwarder.answer(current, 0, 'v=0', login)).rejects.toThrow('No such audience')
})

it('will not open a connection without a usable private relay login', async () => {
  // A description that passes every other check.
  const pc = new RTCPeerConnection({ iceServers: [{ urls: NO_STUN_PLACEHOLDER }], bundlePolicy: 'max-bundle' })
  const add = (kind: 'audio' | 'video', own: boolean): RTCRtpTransceiver => pc.addTransceiver(own ? new MediaStreamTrack({ kind }) : kind, { direction: own ? 'sendonly' : 'recvonly' })
  for (const own of [true, false]) for (const kind of ['audio', 'video'] as const) add(kind, own)
  // Not gathered: nothing here may send a packet.
  const offer = (await pc.createOffer()).sdp.split(/\r?\n/).filter(line => line && !line.startsWith('a=candidate') && !line.startsWith('a=end-of')).join('\r\n')
    + '\r\na=candidate:1 1 udp 1 192.0.2.1 5000 typ relay raddr 0.0.0.0 rport 0\r\n'
  await pc.close()
  for (const [i, change] of [{ url: 'stun:127.0.0.1:9' }, { url: 'turn:relay.example:9?transport=udp' }, { url: '' }, { username: '' }, { credential: '' }].entries()) {
    const digest = hex(60 + i)
    await expect(open(route(digest)).answer(digest, 0, offer, { ...login, ...change })).rejects.toThrow('Missing relay login')
  }
})
