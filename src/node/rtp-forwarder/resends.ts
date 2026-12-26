import type { RTCRtpSender } from 'werift'

/** Forget what was sent, so that none of it can be sent again. Numbering goes
 * on as it was. Werift 0.24.4 sends any of a stream's last 128 packets again
 * whenever it is asked, and a browser goes on asking for seconds after a
 * camera has left the page. On a slow connection those old pictures take the
 * room that voices need. */
export function forgetSent(sender: RTCRtpSender): void {
  const kept = sender as unknown as { rtpCache?: unknown }
  if (!Array.isArray(kept.rtpCache)) throw Error('Unexpected werift sender')
  kept.rtpCache = []
}
