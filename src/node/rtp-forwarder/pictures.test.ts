import { expect, it, vi } from 'vitest'
import { MediaStreamTrack, PictureLossIndication, ReceiverEstimatedMaxBitrate, RTCPeerConnection, RtcpPayloadSpecificFeedback } from 'werift'
import { NO_STUN_PLACEHOLDER } from '../webrtc.js'
import { pictureRequests } from './pictures.js'

const connection = () => new RTCPeerConnection({ iceServers: [{ urls: NO_STUN_PLACEHOLDER }], bundlePolicy: 'max-bundle' })

/** Someone who sends a camera of their own and is sent two, as in a call. */
async function connected() {
  const theirs = connection(), here = connection()
  theirs.addTransceiver(new MediaStreamTrack({ kind: 'video' }), { direction: 'sendonly' })
  for (const kind of ['audio', 'video', 'video'] as const) theirs.addTransceiver(kind, { direction: 'recvonly' })
  // Neither end gathers an address: nothing here may send a packet.
  await here.setRemoteDescription(await theirs.createOffer())
  const media = here.getTransceivers()
  for (const [i, t] of media.entries()) {
    t.setDirection(i ? 'sendonly' : 'recvonly')
    if (i) await t.sender.replaceTrack(new MediaStreamTrack({ kind: t.kind }))
  }
  const own = theirs.getTransceivers()[0]!.sender.ssrc
  return {
    media, own,
    arrives: (feedback: RtcpPayloadSpecificFeedback['feedback']) => media[0]!.dtlsTransport.onRtcp.execute(new RtcpPayloadSpecificFeedback({ feedback })),
    close: () => Promise.all([theirs.close(), here.close()]),
  }
}

it('hears which picture somebody asks for, though they send a camera of their own', async () => {
  const { media, own, arrives, close } = await connected(), asked = vi.fn(), werift = vi.fn()
  try {
    for (const t of media) t.sender.onPictureLossIndication.subscribe(werift)
    const stop = pictureRequests(media, asked), about = (mediaSsrc: number, senderSsrc = own) => arrives(new PictureLossIndication({ senderSsrc, mediaSsrc }))
    about(media[3]!.sender.ssrc)
    about(media[2]!.sender.ssrc)
    expect(asked.mock.calls).toEqual([[3], [2]])
    // Why this is here. Should this fail, werift has been corrected.
    expect(werift).not.toHaveBeenCalled()
    // Somebody who sends nothing asks in the same way, and is counted once.
    about(media[3]!.sender.ssrc, 1)
    expect(asked).toHaveBeenCalledTimes(3)
    // Not a picture sent to them, or not a request for one.
    about(media[1]!.sender.ssrc); about(own); about(12345)
    arrives(new ReceiverEstimatedMaxBitrate({ ssrcFeedbacks: [media[3]!.sender.ssrc] }))
    expect(asked).toHaveBeenCalledTimes(3)
    stop()
    about(media[3]!.sender.ssrc)
    expect(asked).toHaveBeenCalledTimes(3)
  } finally { await close() }
})
