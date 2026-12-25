import { PictureLossIndication, RtcpPayloadSpecificFeedback, type RTCRtpTransceiver } from 'werift'

/** Call `run` with the place in `media` of the picture that this person asks
 * to begin again. Werift 0.24.4 hands such a request to whoever sent it: it
 * looks for a stream of the asker's before the one that is asked about, and
 * everybody in a call has one. So `onPictureLossIndication` stays silent, and
 * a person whose first picture was lost would never get another. */
export function pictureRequests(media: readonly RTCRtpTransceiver[], run: (index: number) => void): () => void {
  const sent = new Map(media.flatMap((t, i) => t.kind === 'video' && t.direction === 'sendonly' ? [[t.sender.ssrc, i] as const] : []))
  // One bundled transport carries every section.
  const transport = media[0]?.dtlsTransport
  if (!transport) return () => {}
  return transport.onRtcp.subscribe(packet => {
    if (!(packet instanceof RtcpPayloadSpecificFeedback) || packet.feedback?.count !== PictureLossIndication.count) return
    const index = sent.get((packet.feedback as PictureLossIndication).mediaSsrc)
    if (index !== undefined) run(index)
  }).unSubscribe
}
