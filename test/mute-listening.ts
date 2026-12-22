import type { Page } from '@playwright/test'
import { listeningWorklet } from './performance-listening.js'

type Reading = { end: number; mask: number; signal: boolean }
type Receiver = Window & {
  __pcs: RTCPeerConnection[]
  __observePeer: (pc: RTCPeerConnection) => void
  __muteProbe: { context: AudioContext; readings: Reading[] }
}

// Isolate the primary microphone audio transceiver (slot 0) from any
// screen-audio transceiver on every remote peer, including replacements.
export async function listenForMute(page: Page) {
  await page.evaluate(async worklet => {
    const receiver = window as unknown as Receiver
    const context = new AudioContext()
    const url = URL.createObjectURL(new Blob([worklet], { type: 'text/javascript' }))
    try { await context.audioWorklet.addModule(url) } finally { URL.revokeObjectURL(url) }
    const detector = new AudioWorkletNode(context, 'performance-listening', {
      processorOptions: { bands: [[440], [1250], [2150], [3250]], reportWindows: true },
      outputChannelCount: [1],
    })
    const readings: Reading[] = []
    detector.port.onmessage = ({ data }) => { if ('mask' in data) readings.push(data) }
    detector.connect(context.destination)
    const seen = new Set<MediaStreamTrack>()
    const watch = (track: MediaStreamTrack) => {
      if (track.kind !== 'audio' || seen.has(track) || track.readyState !== 'live') return
      seen.add(track)
      context.createMediaStreamSource(new MediaStream([track])).connect(detector)
    }
    receiver.__observePeer = pc => {
      const primary = () => pc.getTransceivers().find(t => t.receiver.track.kind === 'audio')?.receiver
      pc.addEventListener('track', event => { if (!primary() || event.receiver === primary()) watch(event.track) })
      const mic = primary()
      if (mic) watch(mic.track)
    }
    receiver.__pcs.forEach(receiver.__observePeer)
    receiver.__muteProbe = { context, readings }
    await context.resume()
  }, listeningWorklet)
}

export function receiverTime(page: Page) {
  return page.evaluate(() => (window as unknown as Receiver).__muteProbe.context.currentTime * 1000)
}

// Change the synthetic source at the real UI click. Do not stop or reset
// the source between presses. Losing the first 300 ms after unmute must
// not pass just because the next sound eventually arrives.
export async function pressMic(page: Page, mute: boolean) {
  await page.locator('#toggleMic').evaluate((button: HTMLButtonElement, mute) => {
    const { ctx, osc } = (window as unknown as { __syntheticMic: { ctx: AudioContext; osc: OscillatorNode } }).__syntheticMic
    if (ctx.state !== 'running') throw new Error('Synthetic microphone stopped')
    if (!mute) {
      osc.frequency.setValueAtTime(2150, ctx.currentTime)
      osc.frequency.setValueAtTime(3250, ctx.currentTime + 0.3)
    }
    button.click()
    if (mute) osc.frequency.setValueAtTime(1250, ctx.currentTime)
  }, mute)
}

export function muteReadings(page: Page) {
  return page.evaluate(() => (window as unknown as Receiver).__muteProbe.readings)
}

export function muteReport(readings: Reading[], mute: number, unmute: number) {
  const muted = readings.filter(r => r.end > mute && r.end <= unmute)
  const fresh = readings.filter(r => r.end > unmute && (r.mask & 4))
  const silence = muted.find((_, i) => i >= 4 && muted.slice(i - 4, i + 1).every(r => !r.signal))
  const afterSilence = readings.filter(r => silence && r.end > silence.end)
  return {
    before: readings.filter(r => r.end <= mute && (r.mask & 1)).length,
    lastOldMs: Math.round((readings.filter(r => r.mask & 1).at(-1)?.end ?? Infinity) - mute),
    silenceMs: silence && Math.round(silence.end - mute),
    mutedWindows: readings.filter(r => r.mask & 2).length,
    mutedAfterUnmuteMs: readings.filter(r => r.mask & 2).slice(0, 5).map(r => Math.round(r.end - unmute)),
    replayedWindows: afterSilence.filter(r => r.mask & 1).length,
    unexpectedSound: afterSilence.filter(r => r.end <= unmute && r.signal).length,
    firstFreshMs: fresh.length ? Math.round(fresh[0]!.end - unmute) : null,
    firstWordWindows: fresh.length,
    followingWindows: readings.filter(r => r.end > unmute && (r.mask & 8)).length,
    heardThroughMs: Math.round((readings.at(-1)?.end ?? 0) - unmute),
    gaps: readings.filter((r, i) => i && Math.abs(r.end - readings[i - 1]!.end - 20) > 0.01).length,
  }
}
