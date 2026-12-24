import { expect, it } from 'vitest'
import type { RtpEndpoint } from '../src/realtime/rtp-admission.js'
import { matchesRtpLayout, rtpEndpointSlots } from '../app/src/forwarded-rtp-layout.js'
import { repairSound, sameRtpOffer } from '../src/realtime/rtp-layout.js'

function roster(n: number): RtpEndpoint[] {
  return Array.from({ length: n }, (_, i) => ({ device: 'd' + i, participant: 'p' + (i < 2 ? 0 : i),
    join: 'j' + i, profile: 'signed-rtp-v1' as const, sid: 's' + i,
    tracks: { camera: 'c' + i, mic: 'm' + i, ...(i < 2 && { screen: 'v' + i, 'screen-audio': 'a' + i }) },
  })).reverse()
}
function fixture(n: number, old = 0) {
  const members = roster(n)
  const slots = rtpEndpointSlots(members, 'd1')
  function describe(answer: boolean) {
    const mids = Array.from({ length: slots.length + old }, (_, i) => String(i))
    const lines = ['v=0', 'a=group:BUNDLE ' + mids.join(' ')]
    for (const [i, mid] of mids.entries()) {
      const slot = slots[i - old]
      lines.push('m=' + (slot?.video ? 'video' : 'audio') + ' 9 UDP/TLS/RTP/SAVPF 96', 'a=mid:' + mid,
        'a=' + (!slot ? 'inactive' : slot.local !== answer ? 'sendonly' : 'recvonly'))
    }
    return lines.join('\r\n') + '\r\n'
  }
  return { slots, members, offer: describe(false), answer: describe(true) }
}

it('has lost sound sent again, and changes nothing else', () => {
  const sound = 'm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:0\r\na=rtpmap:111 opus/48000/2\r\na=rtcp-fb:111 transport-cc\r\n'
  const picture = 'm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:1\r\na=rtpmap:96 VP8/90000\r\n', other = sound.replaceAll('111', '109').replace('mid:0', 'mid:2')
  const offer = 'v=0\r\n' + sound + picture + other, changed = repairSound(offer)
  expect(changed.split('\r\n').filter(line => !offer.split('\r\n').includes(line))).toEqual(['a=rtcp-fb:111 nack', 'a=rtcp-fb:109 nack'])
  expect(changed.split('\r\n').filter(line => !/^a=rtcp-fb:\d+ nack$/.test(line)).join('\r\n')).toBe(offer)
  expect(repairSound(changed)).toBe(changed)
  expect(repairSound('v=0\r\n' + picture)).toBe('v=0\r\n' + picture)
})

it('keeps the approved order for two presentations and 32 publishers including a sibling device', () => {
  const { slots, members, offer, answer } = fixture(32)
  members[0].tracks.mic = 'changed'
  expect(slots.length).toBe(68)
  expect(slots[0]).toMatchObject({ sender: 'd31', id: 'm31', local: false, video: false, screen: false })
  expect(slots.filter(s => s.local).map(s => s.id)).toEqual(['m1', 'c1', 'a1', 'v1'])
  expect(slots.at(-2)).toMatchObject({ role: 'screen-audio', local: false, sibling: true, video: false, screen: true })
  expect(Object.isFrozen(slots) && slots.every(Object.isFrozen)).toBe(true)
  expect(matchesRtpLayout(slots, offer, answer)).toBe(true)
  expect(() => rtpEndpointSlots(members, 'unknown')).toThrow()
  expect(() => rtpEndpointSlots(roster(33), 'd1')).toThrow()
})

it('requires exactly one complete ordered bundle in both directions', () => {
  const { slots, offer, answer } = fixture(3)
  expect(matchesRtpLayout(slots, offer, answer)).toBe(true)
  expect(matchesRtpLayout(slots, offer, offer)).toBe(false)
  for (const [from, to] of [
    ['BUNDLE 0 1', 'BUNDLE 1 0'], ['BUNDLE 0 1', 'BUNDLE 0 0'], ['BUNDLE 0 1', 'BUNDLE 0'],
    ['a=group:', 'a=group:BUNDLE 0\r\na=group:'], ['a=group:', 'a=sendonly\r\na=group:'],
    ['a=mid:0', 'a=mid:1'], ['a=mid:0', 'a=mid:0\r\na=mid:0'], ['a=mid:0', ''],
    ['m=audio', 'm=video'], ['m=video', 'm=application'], ['9 UDP', '0 UDP'], ['9 UDP', '65536 UDP'],
    ['UDP/TLS', 'TCP/TLS'], ['a=sendonly', 'a=recvonly'], ['a=recvonly', 'a=inactive'],
    ['a=sendonly', 'a=sendrecv'], ['a=recvonly', 'a=recvonly\r\na=sendonly'], ['a=recvonly', ''],
  ]) {
    expect(matchesRtpLayout(slots, offer, answer.replace(from, to))).toBe(false)
    expect(matchesRtpLayout(slots, offer.replace(from, to), answer)).toBe(false)
  }
  expect(matchesRtpLayout(slots, offer, answer.replace('BUNDLE 0', 'BUNDLE x').replace('mid:0', 'mid:x'))).toBe(false)
  expect(matchesRtpLayout(slots, offer, answer + 'm=audio 9 UDP/TLS/RTP/SAVPF 96\r\n')).toBe(false)
})

it('only allows matching inert prefixes from a bounded handoff', () => {
  const { slots, offer, answer } = fixture(3, 18)
  expect(matchesRtpLayout(slots, offer, answer, 18)).toBe(true)
  for (const count of [undefined, 0, 17, 19, 137, -1, NaN, 18.1]) {
    expect(matchesRtpLayout(slots, offer, answer, count)).toBe(false)
  }
  expect(matchesRtpLayout(slots, offer, answer.replace('m=audio', 'm=video'), 18)).toBe(false)
  expect(matchesRtpLayout(slots, offer, answer.replace('inactive', 'recvonly'), 18)).toBe(false)
  expect(matchesRtpLayout(slots, offer.replace('inactive', 'sendonly'), answer, 18)).toBe(false)
})

it('lets a released offer gain relay candidates and nothing else', () => {
  const line = 'a=candidate:1 1 udp 10 192.0.2.1 10000 typ relay\r\n'
  const released = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nc=IN IP4 0.0.0.0\r\na=rtcp:9 IN IP4 0.0.0.0\r\n' + line + 'a=ice-ufrag:one\r\na=mid:0\r\na=sendonly\r\n'
  expect(sameRtpOffer(released, released)).toBe(true)
  expect(sameRtpOffer(released, released.replace(line, line + line.replace('10000', '10001') + 'a=end-of-candidates\r\n')
    .replace('audio 9', 'audio 10000').replace('IP4 0.0.0.0', 'IP4 192.0.2.1').replace('rtcp:9 IN IP4 0.0.0.0', 'rtcp:10000 IN IP4 192.0.2.1'))).toBe(true)
  expect(sameRtpOffer(released, undefined)).toBe(false)
  for (const [from, to] of [['ufrag:one', 'ufrag:two'], ['sendonly', 'sendrecv'], ['mid:0', 'mid:1'], ['audio 9', 'audio 0'], ['111', '96'],
    [line, line + line.replace('typ relay', 'typ host')], [line, ''], ['a=mid', 'a=extra\r\na=mid']])
    expect(sameRtpOffer(released, released.replace(from!, to!)), to).toBe(false)
})
