// Generated media only. Playwright bridges to a private loopback controller.
import { sendLocalWhipProgramme } from '../src/programme-whip.js'
import type { BroadcastPermission } from '../src/broadcast-live.js'
import { ProgrammeAudio } from '../src/programme-audio.js'
import { studioWorkletUrl } from '../app/src/studio-audio.js'

declare global {
  interface Window {
    offerProgramme(name: 'full' | 'low', sdp: string): Promise<string>
    endProgramme(): Promise<void>
  }
}

export class WhipProgramme extends ProgrammeAudio {
  constructor(fail: (reason: string) => void) {
    super({ processing: { workletUrl: studioWorkletUrl, onFailure: fail } })
  }

  async send({ video, permission, onSending, low, saveDataFps, fullKbps }: {
    video: MediaStreamTrack; permission: BroadcastPermission; onSending(): void; low?: boolean; saveDataFps?: 15; fullKbps?: 1000
  }) {
    await sendLocalWhipProgramme({
      ready: this.resume(), audio: this.stream.getAudioTracks()[0]!, video, permission, onSending, low, saveDataFps, fullKbps,
      offer: (name, sdp) => window.offerProgramme(name, sdp),
      withdraw: () => window.endProgramme(),
    })
  }
}
