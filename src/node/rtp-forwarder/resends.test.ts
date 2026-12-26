import { expect, it, vi } from 'vitest'
import { GenericNack, MediaStreamTrack, RTCPeerConnection, RtcpTransportLayerFeedback, RtpHeader, RtpPacket } from 'werift'
import { NO_STUN_PLACEHOLDER } from '../webrtc.js'
import { forgetSent } from './resends.js'

it('sends nothing again of a stream that is forgotten, and its numbering goes on', async () => {
  const pc = () => new RTCPeerConnection({ iceServers: [{ urls: NO_STUN_PLACEHOLDER }], bundlePolicy: 'max-bundle' })
  const theirs = pc(), here = pc()
  try {
    for (let i = 0; i < 2; i++) theirs.addTransceiver('video', { direction: 'recvonly' })
    // Neither end gathers an address: nothing here may send a packet.
    await here.setRemoteDescription(await theirs.createOffer())
    const senders = here.getTransceivers().map(t => { t.setDirection('sendonly'); return t.sender })
    for (const sender of senders) await sender.replaceTrack(new MediaStreamTrack({ kind: 'video' }))
    const transport = senders[0]!.dtlsTransport, out: [number, number][] = []
    transport.state = 'connected'
    vi.spyOn(transport, 'sendRtp').mockImplementation(async (_payload, header) => { out.push([header.ssrc, header.sequenceNumber]); return 0 })
    const send = (sender: typeof senders[number], sequenceNumber: number) =>
      sender.track!.writeRtp(new RtpPacket(new RtpHeader({ sequenceNumber, timestamp: sequenceNumber * 3000, payloadType: 96, ssrc: 1 }), Buffer.from([1])))
    const ask = (sender: typeof senders[number], ...lost: number[]) => {
      out.length = 0
      transport.onRtcp.execute(new RtcpTransportLayerFeedback({ feedback: new GenericNack({ senderSsrc: 1, mediaSourceSsrc: sender.ssrc, lost }) }))
      return out.length
    }
    const [closed, open] = senders as [typeof senders[number], typeof senders[number]]
    for (const sender of senders) for (let n = 100; n < 104; n++) send(sender, n)
    const numbers = out.filter(([ssrc]) => ssrc === closed.ssrc).map(([, n]) => n), others = out.filter(([ssrc]) => ssrc === open.ssrc).map(([, n]) => n)
    expect([numbers.length, others.length]).toEqual([4, 4])
    expect(ask(closed, numbers[1]!, numbers[2]!)).toBe(2)
    // Again, however often: this is why it has to be forgotten.
    expect(ask(closed, numbers[1]!, numbers[2]!)).toBe(2)

    forgetSent(closed)
    expect(ask(closed, ...numbers)).toBe(0)
    expect(ask(open, ...others)).toBe(4)

    out.length = 0
    send(closed, 104)
    expect(out).toEqual([[closed.ssrc, (numbers[3]! + 1) & 0xffff]])
    expect(ask(closed, ...numbers, (numbers[3]! + 1) & 0xffff)).toBe(1)
  } finally { await Promise.all([theirs.close(), here.close()]) }
})

it('refuses a sender that keeps its packets in some other way', () => {
  expect(() => forgetSent({} as Parameters<typeof forgetSent>[0])).toThrow()
})
