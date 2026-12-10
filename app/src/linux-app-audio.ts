const rate = 48_000
const stereoFrameBytes = 4

export interface LinuxAppAudioBridge {
  open(lease: string): Promise<string | null>
  stop(lease: string): void
  subscribe(lease: string, receive: (pcm: Uint8Array | null) => void): () => void
}

/** Each audio buffer is short and disposable. After a stalled renderer, start
 * at the live edge rather than replaying delayed sound. */
export function prepareLinuxAppAudio(bridge: LinuxAppAudioBridge, onEnd: () => void) {
  const lease = crypto.randomUUID()
  const context = new AudioContext({ sampleRate: rate })
  const destination = context.createMediaStreamDestination()
  const track = destination.stream.getAudioTracks()[0]!
  track.contentHint = 'music'
  let nextFrame = 0
  let stopped = false
  const unsubscribe = bridge.subscribe(lease, pcm => {
    if (stopped) return
    if (!pcm) {
      stop()
      onEnd()
      return
    }
    if (pcm.byteLength > 19_200 || pcm.byteLength % stereoFrameBytes !== 0 || !pcm.byteLength) return
    const now = context.currentTime
    if (nextFrame > now + 0.14) return
    const audio = context.createBuffer(2, pcm.byteLength / stereoFrameBytes, rate)
    const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength)
    for (let channel = 0; channel < 2; channel++) {
      const samples = audio.getChannelData(channel)
      for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(i * stereoFrameBytes + channel * 2, true) / 32768
    }
    const source = context.createBufferSource()
    source.buffer = audio
    source.connect(destination)
    if (nextFrame < now) nextFrame = now + 0.055
    source.start(nextFrame)
    nextFrame += audio.duration
  })
  function stop() {
    if (stopped) return
    stopped = true
    bridge.stop(lease)
    unsubscribe()
    track.stop()
    void context.close().catch(() => {})
  }
  return {
    track,
    stop,
    async open() {
      const resume = context.resume().then(() => true, () => false)
      const name = await bridge.open(lease)
      if (!name || stopped) return null
      const ready = await resume
      return ready && !stopped ? name : null
    },
  }
}
