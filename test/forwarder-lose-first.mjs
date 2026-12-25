/** Loaded into a disposable forwarder process before anything else. Each time
 * a camera returns to a viewer, its first packets are lost on the way: `ms` in
 * this module's address says for how long. So its first picture is lost, as on
 * a poor connection, and the viewer has to ask for another. */
import { RTCRtpSender } from 'werift'

const AWAY_MS = 2000, ms = Number(new URL(import.meta.url).searchParams.get('ms'))
const { replaceTrack } = RTCRtpSender.prototype
RTCRtpSender.prototype.replaceTrack = function (track) {
  if (track?.kind === 'video') {
    const { writeRtp } = track
    let last, since = -Infinity
    track.writeRtp = packet => {
      const now = performance.now()
      if (last !== undefined && now - last > AWAY_MS) since = now
      last = now
      if (now - since >= ms) writeRtp.call(track, packet)
    }
  }
  return replaceTrack.call(this, track)
}
