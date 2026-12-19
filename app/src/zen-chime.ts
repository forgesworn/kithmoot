/** An original, softly struck bowl tone. No downloaded sound or remote media. */
let audio: AudioContext | undefined
let lastBell = -Infinity
let callRing: ReturnType<typeof setInterval> | undefined
let callRingRequest: object | undefined
export async function unlockZenChime(): Promise<void> {
  try { audio ??= new AudioContext(); if (audio.state === 'suspended') await audio.resume() } catch { /* Device may have no audio output. */ }
}
export async function playZenChime(preview = false): Promise<void> {
  const now = performance.now()
  if (!preview && now - lastBell < 5000) return
  lastBell = now
  try {
    audio ??= new AudioContext()
    if (audio.state === 'suspended') await audio.resume()
    if (audio.state !== 'running') return
    const start = audio.currentTime
    for (const [frequency, level, decay] of [[523.25, 0.11, 2.2], [1049.6, 0.035, 1.5], [1467, 0.015, 0.8]]) {
      const oscillator = audio.createOscillator()
      const gain = audio.createGain()
      oscillator.type = 'sine'
      oscillator.frequency.value = frequency!
      gain.gain.setValueAtTime(0, start)
      gain.gain.linearRampToValueAtTime(level!, start + 0.012)
      gain.gain.exponentialRampToValueAtTime(0.0001, start + decay!)
      oscillator.connect(gain).connect(audio.destination)
      oscillator.start(start)
      oscillator.stop(start + decay! + 0.05)
      oscillator.onended = () => { oscillator.disconnect(); gain.disconnect() }
    }
  } catch { /* Audio availability must never interrupt messaging. */ }
}

/** Who wants the ring sound now: the open room ('open', the default) and
 *  each saved room ringing from the list. One sound, which stops when the
 *  last of them lets go, so a saved room's call ending does not silence the
 *  open room's ring, nor the other way round. */
const callRingOwners = new Set<string>()

/** A short repeating two-note call sound, made locally like the Zen bell. */
export async function startCallRing(owner = 'open'): Promise<void> {
  callRingOwners.add(owner)
  if (callRingRequest !== undefined) return
  const request = {}
  callRingRequest = request
  await unlockZenChime()
  // Answer, Decline or a room switch may stop this ring while the browser
  // is still unlocking audio. Only the current request may start its timer.
  if (callRingRequest !== request) return
  const pulse = (): void => {
    if (!audio || audio.state !== 'running') return
    const start = audio.currentTime
    for (const [offset, frequency] of [[0, 659.25], [0.32, 783.99]] as const) {
      const oscillator = audio.createOscillator()
      const gain = audio.createGain()
      oscillator.type = 'sine'
      oscillator.frequency.value = frequency
      gain.gain.setValueAtTime(0, start + offset)
      gain.gain.linearRampToValueAtTime(0.085, start + offset + 0.015)
      gain.gain.exponentialRampToValueAtTime(0.0001, start + offset + 0.7)
      oscillator.connect(gain).connect(audio.destination)
      oscillator.start(start + offset)
      oscillator.stop(start + offset + 0.75)
      oscillator.onended = () => { oscillator.disconnect(); gain.disconnect() }
    }
  }
  pulse()
  callRing = setInterval(pulse, 3_000)
}

/** Whether a call ring is sounding, for the open room or a saved one. */
export function callRinging(): boolean {
  return callRing !== undefined || callRingOwners.size > 0
}

export function stopCallRing(owner = 'open'): void {
  callRingOwners.delete(owner)
  if (callRingOwners.size) return
  callRingRequest = undefined
  if (callRing === undefined) return
  clearInterval(callRing)
  callRing = undefined
}
