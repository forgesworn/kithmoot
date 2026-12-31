/**
 * A clock for capture and analysis. Neither graph plays to the speakers.
 * In a three-way call Chromium could open a playback context as running,
 * suspend it at sample zero and never settle resume(). The mic then looked
 * live but sent no packets. Keep actual playout on the chosen audio device.
 */
export function processingAudioContext(): AudioContext {
  if ('sinkId' in AudioContext.prototype) {
    // The DOM types shipped here predate the silent sink option.
    const options: AudioContextOptions & { sinkId: { type: 'none' } } = { sinkId: { type: 'none' } }
    try { return new AudioContext(options) }
    catch (err) {
      // Some engines accept a device id but do not support a silent sink.
      if (!(err instanceof TypeError || (err instanceof DOMException && err.name === 'NotSupportedError'))) throw err
    }
  }
  return new AudioContext()
}
