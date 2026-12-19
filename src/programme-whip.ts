import type { BroadcastPermission } from './broadcast-live.js'

/** Experimental, same-host Chromium to Sapflow. Supply dedicated programme
 * tracks, never a caller's original tracks. Withdrawal stops both tracks.
 * The controller owns credentials, restricts offers to the authorised event
 * and must drain pending offers before deleting all sessions on withdrawal.
 * Bound both operations with timeouts. */
export interface LocalWhipProgramme {
  audio: MediaStreamTrack
  video: MediaStreamTrack
  permission: Pick<BroadcastPermission, 'signal' | 'assert' | 'stop'>
  ready?: Promise<void>
  low?: boolean
  saveDataFps?: 15
  /** Optional video budget for a 720p programme on constrained links. */
  fullKbps?: 1000
  offer(name: 'full' | 'low', sdp: string): Promise<string>
  withdraw(): Promise<void>
  onSending(): void
}

// The first 720p keyframe can consume Chromium's initial bandwidth
// estimate for half a second. Both ends of this rehearsal are on the
// same machine. Start at the rendition's existing cap and let congestion
// control take over. This Chromium encoder hint stays in the local answer.
export function localWhipAnswer(answer: string, maxBitrate: number): string {
  const h264 = /^a=rtpmap:(\d+) H264\/90000$/im.exec(answer)?.[1]
  if (!h264) return answer
  return answer.replace(/^a=fmtp:(\d+) [^\r\n]+/gm, (line, payload) =>
    payload === h264 && !/\bx-google-start-bitrate=/i.test(line)
      ? line + ';x-google-start-bitrate=' + maxBitrate / 1000 : line)
}

// The two renditions share input tracks. Apply the budgets separately
// to each video sender and leave both audio senders alone.
export function whipEncoding(name: 'full' | 'low', saveDataFps?: 15, fullKbps?: 1000) {
  return name === 'low'
    ? { maxBitrate: 500000, scaleResolutionDownBy: 2, ...(saveDataFps && { maxFramerate: saveDataFps }) }
    : { maxBitrate: (fullKbps ?? 3000) * 1000, scaleResolutionDownBy: 1 }
}

export async function sendLocalWhipProgramme({
  audio, video, permission, onSending, ready, low, saveDataFps, fullKbps, offer, withdraw,
}: LocalWhipProgramme): Promise<void> {
  const peers: RTCPeerConnection[] = []
  const { signal } = permission
  let stopped = false
  const stop = () => {
    if (stopped) return
    stopped = true
    // Stop the two programme tracks synchronously on withdrawal. Let
    // Sapflow confirm DELETE before a DTLS close removes the session.
    audio.stop()
    video.stop()
  }
  const fail = () => permission.stop(new Error('Local WHIP programme stopped'))
  const startup = setTimeout(fail, 10000)
  const finished = new Promise<void>(resolve => {
    if (signal.aborted) { stop(); resolve(); return }
    signal.addEventListener('abort', () => { stop(); resolve() }, { once: true })
  })
  const check = () => {
    signal.throwIfAborted()
    permission.assert()
  }
  const publish = async (name: 'full' | 'low') => {
    check()
    const peer = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle' })
    peers.push(peer)
    const stream = new MediaStream([video, audio])
    const encoding = whipEncoding(name, saveDataFps, fullKbps)
    const { sender } = peer.addTransceiver(video, { direction: 'sendonly', streams: [stream],
      sendEncodings: [encoding] })
    peer.addTransceiver(audio, { direction: 'sendonly', streams: [stream] })
    const connected = new Promise<void>(resolve => {
      peer.onconnectionstatechange = () => {
        if (peer.connectionState === 'connected') resolve()
        if (['disconnected', 'failed', 'closed'].includes(peer.connectionState) && !signal.aborted) fail()
      }
    })
    const parameters = sender.getParameters()
    parameters.degradationPreference = 'maintain-resolution'
    await sender.setParameters(parameters)
    await peer.setLocalDescription(await peer.createOffer())
    check()
    const answer = await offer(name, peer.localDescription!.sdp)
    check()
    await peer.setRemoteDescription({ type: 'answer', sdp: localWhipAnswer(answer, encoding.maxBitrate) })
    await connected
    // A connected peer may still have sent no audio or video. Check the
    // actual outbound codec and first payload before reporting a live mix.
    for (;;) {
      check()
      const stats = await peer.getStats()
      const sent = new Set<string>()
      stats.forEach(row => {
        if (row.type !== 'outbound-rtp' || !row.bytesSent) return
        const codec = stats.get(row.codecId)?.mimeType
        if (codec) sent.add(codec.toLowerCase())
      })
      if (sent.has('video/h264') && sent.has('audio/opus')) break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }
  const start = async () => {
    await ready
    check()
    for (const track of [audio, video]) {
      if (track.readyState !== 'live') throw new Error('Programme track unavailable')
      track.addEventListener('ended', fail, { once: true, signal })
    }
    await Promise.all([publish('full'), ...(low ? [publish('low')] : [])])
  }
  try {
    await Promise.race([start(), finished])
    check()
    clearTimeout(startup)
    onSending()
    await finished
  } catch (error) {
    // Cancel the other rendition even if its offer is still pending.
    permission.stop(error instanceof Error ? error : new Error('Local WHIP programme failed'))
    throw error
  } finally {
    clearTimeout(startup)
    stop()
    try { await withdraw() }
    finally { for (const peer of peers) peer.close() }
  }
}
