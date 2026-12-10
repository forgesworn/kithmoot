import { describe, expect, it } from 'vitest'
import { broadcastPreparation, xBroadcastSpace, youtubeBroadcastChannel, type BroadcastMessage } from './broadcast-consent.js'

const scope = { call: 'a'.repeat(32), epoch: 5 }
const host = { participant: '1'.repeat(64), device: '2'.repeat(64), join: '3'.repeat(32) }
const guest = { participant: '4'.repeat(64), device: '5'.repeat(64), join: '6'.repeat(32) }
const guestPhone = { ...guest, device: '7'.repeat(64), join: '8'.repeat(32) }
const channel = 'UC' + 'x'.repeat(22)
const offerId = 'c'.repeat(32)
const offer = { ...scope, op: 'offer', join: host.join, roleRevision: 10, meetingVersion: 20, youtubeChannel: channel } as const
const response = { ...scope, op: 'allow', join: guest.join, offer: offerId } as const

function send(from: typeof host, payload: BroadcastMessage, id: string, sentAt = 100) {
  return { ...from, text: JSON.stringify(payload), id, sentAt }
}

const request = send(host, offer, offerId)
const allow = send(guest, response, 'a'.repeat(32), 99)
const input = {
  messages: [request, allow],
  endpoints: [host, guest, guestPhone],
  scope,
  now: 101,
  roleRevision: 10,
  meetingVersion: 20,
  role: (participant: string) => participant === host.participant ? 'host' as const : undefined,
}

describe('broadcast preparation', () => {
  it('accepts a canonical YouTube channel ID or URL and rejects other addresses', () => {
    expect(youtubeBroadcastChannel(channel)).toBe(channel)
    expect(youtubeBroadcastChannel(` https://www.youtube.com/channel/${channel}/ `)).toBe(channel)
    expect(youtubeBroadcastChannel(`https://www.youtube.com.example/channel/${channel}`)).toBeUndefined()
    expect(youtubeBroadcastChannel(`https://youtube.com/channel/${channel}?key=secret`)).toBeUndefined()
    expect(youtubeBroadcastChannel('https://youtube.com/@channel')).toBeUndefined()
  })

  it('requires an answer on every device and attendance, even from the same participant', () => {
    const current = broadcastPreparation(input)
    expect(current?.youtubeChannel).toBe(channel)
    expect(current?.decision(guest)).toBe('allow')
    expect(current?.decision(guestPhone)).toBeUndefined()
    expect(current?.decision(host)).toBeUndefined()
    const rejoined = { ...guest, join: '9'.repeat(32) }
    const next = broadcastPreparation({ ...input, endpoints: [host, rejoined, guestPhone] })
    expect(next?.decision(guest)).toBeUndefined()
    expect(next?.decision(rejoined)).toBeUndefined()
  })

  it('normalises pasted X Space links and rejects other routes, authority lookalikes and ambiguous offers', () => {
    const space = 'https://x.com/i/spaces/1abcdABCD'
    expect(xBroadcastSpace(' https://twitter.com/i/spaces/1abcdABCD?s=20#tag ')).toBe(space)
    for (const invalid of ['https://x.com.example/i/spaces/1abcdABCD', 'https://x.com@other.example/i/spaces/1a',
      'https://x.com:443/i/spaces/1a', 'https://x.com/i/spaces/../a', 'https://x.com/name/status/1a',
      'https://x.com/i/spaces/1a\nb', 'https://x.com/i/spaces/%31a']) expect(xBroadcastSpace(invalid)).toBeUndefined()
    const xOffer = { ...scope, op: 'offer', join: host.join, roleRevision: 10, meetingVersion: 20, xSpace: space } as const
    const request = send(host, xOffer, offerId)
    const current = broadcastPreparation({ ...input, messages: [request, allow] })
    expect(current?.xSpace).toBe(space)
    expect(current?.decision(guest)).toBe('allow')
    for (const malformed of [{ ...xOffer, youtubeChannel: channel }, { ...xOffer, xSpace: `${space}?s=20` }]) {
      expect(broadcastPreparation({ ...input, messages: [{ ...request, text: JSON.stringify(malformed) }] })).toBeUndefined()
    }
  })

  it('ends a request on expiry, change of room permissions or departure of the producer', () => {
    for (const change of [
      { now: 400 }, { roleRevision: 11 }, { meetingVersion: 21 }, { role: () => 'moderator' as const },
      { endpoints: [guest] }, { scope: { ...scope, epoch: 6 } },
    ]) expect(broadcastPreparation({ ...input, ...change })).toBeUndefined()
  })

  it('keeps a withdrawal through a delayed allow and resets decisions for a new offer', () => {
    const withdraw = send(guest, { ...response, op: 'private' }, 'b'.repeat(32), 98)
    expect(broadcastPreparation({ ...input, messages: [allow, request, withdraw] })?.decision(guest)).toBe('private')
    const cancel = send(host, { ...response, op: 'cancel', join: host.join }, 'd'.repeat(32))
    const next = send(host, offer, 'e'.repeat(32), 101)
    const replacement = broadcastPreparation({ ...input, messages: [next, allow, cancel, request, withdraw] })
    expect(replacement?.id).toBe(next.id)
    expect(replacement?.decision(guest)).toBeUndefined()
  })

  it('rejects a forged cancellation, forged device approval and extra destination data', () => {
    const cancel = send(guest, { ...response, op: 'cancel' }, 'd'.repeat(32))
    const impersonation = send(guestPhone, response, 'e'.repeat(32))
    expect(broadcastPreparation({ ...input, messages: [request, cancel, impersonation] })?.decision(guest)).toBeUndefined()
    const overclaimed = { ...request, text: JSON.stringify({ ...offer, secret: 'example' }) }
    expect(broadcastPreparation({ ...input, messages: [overclaimed] })).toBeUndefined()
  })
})
