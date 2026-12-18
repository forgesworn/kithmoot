// Compare adjacent observations only. Decreasing counters or a replacement
// create a fresh baseline. Neither can restart a tile's silence timer.
export interface Picture {
  role: string
  stream: string
  hash: number
  presented: number
  received: number
  decoded: number
  freezes: number
  frozenMs: number
}

export interface Feed {
  generation: string
  audio: number
  picture?: Picture
}

export class PictureWindow {
  private previous: Feed[] = []
  private lastPicture = 0
  private lastAudio = 0
  private lastSample = 0
  maxPictureGapMs = 0
  maxAudioGapMs = 0
  movingSamples = 0

  observe(ms: number, feeds: Feed[]) {
    let audio = false, moving = false, decoded = false, received = false, reset = false
    for (const feed of feeds) {
      const before = this.previous.filter(old => old.generation === feed.generation)
      audio ||= before.some(old => old.audio < feed.audio)
      const picture = feed.picture
      if (!picture) continue
      const old = before.find(f => f.picture?.stream === picture.stream)?.picture
      if (!old) continue
      received ||= picture.received > old.received
      decoded ||= picture.decoded > old.decoded
      reset ||= picture.decoded < old.decoded || picture.presented < old.presented
      moving ||= picture.decoded > old.decoded && picture.presented > old.presented && picture.hash !== old.hash
    }
    const sampleGapMs = ms - this.lastSample
    this.lastSample = ms
    this.previous = feeds
    this.maxPictureGapMs = Math.max(this.maxPictureGapMs, ms - this.lastPicture)
    this.maxAudioGapMs = Math.max(this.maxAudioGapMs, ms - this.lastAudio)
    if (moving) { this.lastPicture = ms; this.movingSamples++ }
    if (audio) this.lastAudio = ms
    return { sampleGapMs, audio, received, decoded, moving, reset, pictureGapMs: ms - this.lastPicture }
  }
}
