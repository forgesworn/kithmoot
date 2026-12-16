// Only for generated sources in the loopback stage rehearsal. Sapflow's
// signalling listener and credentials stay in the Node controller.
import type { BroadcastPermission } from '../src/broadcast-live.js'
import { ProgrammeAudio } from '../src/programme-audio.js'
import { studioWorkletUrl } from '../app/src/studio-audio.js'

declare global {
  interface Window {
    offerProgramme(name: 'full' | 'low', sdp: string): Promise<string>
    endProgramme(): Promise<void>
  }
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

export class WhipProgramme extends ProgrammeAudio {
  constructor(fail: (reason: string) => void) {
    super({ processing: { workletUrl: studioWorkletUrl, onFailure: fail } })
  }

  async send({ video, permission, onSending, low }: {
    video: MediaStreamTrack; permission: BroadcastPermission; onSending(): void; low?: boolean
  }) {
    const peers: RTCPeerConnection[] = []
    const { signal } = permission
    const stop = () => {
      // Stop the two programme tracks synchronously on withdrawal. Let
      // Sapflow confirm DELETE before a DTLS close removes the session.
      for (const track of this.stream.getTracks()) track.stop()
      video.stop()
    }
    const fail = () => permission.stop(new Error('Local WHIP programme stopped'))
    const startup = setTimeout(fail, 10000)
    const finished = new Promise<void>(resolve => {
      signal.addEventListener('abort', () => { stop(); resolve() }, { once: true })
    })
    const publish = async (name: 'full' | 'low') => {
      permission.assert()
      const peer = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle' })
      peers.push(peer)
      const audio = this.stream.getAudioTracks()[0]!
      const stream = new MediaStream([video, audio])
      for (const track of [audio, video]) track.addEventListener('ended', fail, { once: true, signal })
      const small = name === 'low'
      const maxBitrate = small ? 500000 : 3000000
      const { sender } = peer.addTransceiver(video, { direction: 'sendonly', streams: [stream],
        sendEncodings: [{ maxBitrate, scaleResolutionDownBy: small ? 2 : 1 }] })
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
      permission.assert()
      const answer = await window.offerProgramme(name, peer.localDescription!.sdp)
      permission.assert()
      await peer.setRemoteDescription({ type: 'answer', sdp: localWhipAnswer(answer, maxBitrate) })
      await connected
      // A connected peer may still have sent no audio or video. Check the
      // actual outbound codec and first payload before reporting a live mix.
      for (;;) {
        permission.assert()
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
      await this.resume()
      permission.assert()
      await Promise.all([publish('full'), ...(low ? [publish('low')] : [])])
    }
    try {
      await Promise.race([start(), finished])
      permission.assert()
      clearTimeout(startup)
      onSending()
      await finished
    } finally {
      clearTimeout(startup)
      stop()
      try { await window.endProgramme() }
      finally { for (const peer of peers) peer.close() }
    }
  }
}
