/** The receiver must be explicitly selected. Calls can still use the system output. */
export function explicitProgrammeOutput(deviceId: string): boolean {
  return deviceId !== '' && deviceId !== 'default' && deviceId !== 'communications'
}

export async function playProgrammeAudio({
  stream, deviceId, signal, onReady,
}: {
  stream: MediaStream
  deviceId: string
  signal: AbortSignal
  onReady(): void
}): Promise<void> {
  const player = new Audio()
  const devices = navigator.mediaDevices
  if (typeof player.setSinkId !== 'function' || !devices?.enumerateDevices) throw new Error('This browser cannot select a broadcast audio output.')
  if (!explicitProgrammeOutput(deviceId)) throw new Error('Select the audio interface connected to the X host.')
  signal.throwIfAborted()

  return new Promise<void>((_, reject) => {
    let finished = false
    function finish(error: unknown) {
      if (finished) return
      finished = true
      signal.removeEventListener('abort', aborted)
      devices.removeEventListener('devicechange', changed)
      window.removeEventListener('pagehide', hidden)
      player.removeEventListener('error', failed)
      player.removeEventListener('pause', failed)
      player.pause()
      player.srcObject = null
      reject(error)
    }
    function aborted() { finish(signal.reason) }
    function hidden() { finish(new DOMException('The broadcast page closed.', 'AbortError')) }
    function failed() { finish(new Error('The broadcast audio output stopped.')) }
    function changed() { void verifyDevice().catch(finish) }
    async function verifyDevice() {
      const available = await devices.enumerateDevices()
      if (player.sinkId !== deviceId || !available.some(device => device.kind === 'audiooutput' && device.deviceId === deviceId)) {
        throw new Error('The selected broadcast audio output is unavailable.')
      }
    }
    async function start() {
      await player.setSinkId(deviceId)
      if (finished) return
      if (player.sinkId !== deviceId) throw new Error('The browser did not select the broadcast audio output.')
      await verifyDevice()
      if (finished) return
      player.srcObject = stream
      await player.play()
      if (!finished) {
        player.addEventListener('pause', failed, { once: true })
        onReady()
      }
    }
    signal.addEventListener('abort', aborted, { once: true })
    devices.addEventListener('devicechange', changed)
    window.addEventListener('pagehide', hidden, { once: true })
    player.addEventListener('error', failed, { once: true })
    void start().catch(finish)
  })
}
