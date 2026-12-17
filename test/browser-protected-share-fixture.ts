import type { Page } from '@playwright/test'

/** Synthetic private marker at the centre, allowed green at the edges. */
export async function syntheticSource(popup: Page, secondMarker = false, scene?: 0 | 1): Promise<void> {
  await popup.evaluate(({ second, scene }) => {
    const canvas = document.createElement('canvas')
    canvas.width = scene === undefined ? 640 : 1280
    canvas.height = scene === undefined ? 360 : 720
    const context = canvas.getContext('2d')!
    const paint = () => {
      context.fillStyle = scene === 1 ? '#00dddd' : '#00dd00'; context.fillRect(0, 0, canvas.width, canvas.height)
      // The generated audience measures fine strokes through both
      // encodes. Reverse the bands on the second protected share.
      if (scene !== undefined) {
        for (let i = 0; i < 16; i++) {
          context.fillStyle = i % 2 === scene ? '#ffffff' : '#000000'
          context.fillRect(240, 136 + 2 * i, 320, 2)
        }
      }
      context.fillStyle = '#ff0000'; context.fillRect(canvas.width * .4, canvas.height * .4, canvas.width * .2, canvas.height * .2)
      if (second) context.fillRect(canvas.width * .75, canvas.height * .45, canvas.width * .08, canvas.height * .1)
    }
    paint(); const timer = setInterval(paint, 25)
    const stream = canvas.captureStream(30)
    const source = stream.getVideoTracks()[0]!
    const settings = source.getSettings.bind(source)
    source.getSettings = () => ({ ...settings(), displaySurface: 'window' }) as MediaTrackSettings
    const audio = new AudioContext(); const osc = audio.createOscillator(); osc.frequency.value = scene === undefined ? 440 : scene === 0 ? 2050 : 2410
    const dest = audio.createMediaStreamDestination(); const level = audio.createGain()
    level.gain.value = scene === undefined ? 1 : .1
    osc.connect(level).connect(dest); osc.start()
    stream.addTrack(dest.stream.getAudioTracks()[0]!)
    const originalStop = stream.getVideoTracks()[0]!.stop.bind(stream.getVideoTracks()[0]!)
    stream.getVideoTracks()[0]!.stop = () => { clearInterval(timer); originalStop(); osc.stop(); void audio.close() }
    Object.assign(window, { raw: stream, sourceCanvas: canvas })
    navigator.mediaDevices.getDisplayMedia = async () => stream
  }, { second: secondMarker, scene })
}
