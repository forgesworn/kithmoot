import { test, expect, type Page } from '@playwright/test'
import { createRoom, join, newDeviceContext, open, openCall, turnOnMicrophone, SYNTHETIC_MIC } from './browser.js'

/**
 * A microphone that joins a call already carrying a picture must be heard
 * from the moment it arrives.
 *
 * The browser hands over the new track while it applies the offer, but its
 * transceiver reads `null`, `inactive` or `sendonly` until the answer is in
 * place, a few milliseconds later. The page checks its remote tracks every
 * two seconds. A check that landed in between took the new voice for a stale
 * receiver and removed its player, and the person was silent until the next
 * one. Waiting for that by chance takes hundreds of joins, so this runs the
 * page's own two-second checks at exactly that moment.
 */
interface Sample { at: number; players: number; energy: number }
interface Watch { trackAt?: number; checksInGap: number; answeredAt?: number; samples: Sample[] }

const WATCH = () => {
  const watch: Watch = { checksInGap: 0, samples: [] }
  ;(window as unknown as { __watch: Watch }).__watch = watch
  const checks: (() => void)[] = []
  const every = window.setInterval.bind(window)
  window.setInterval = ((fn: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms === 2000) checks.push(fn)
    return every(fn, ms, ...rest)
  }) as typeof window.setInterval
  type SetLocal = (description?: RTCLocalSessionDescriptionInit) => Promise<void>
  const native = RTCPeerConnection.prototype.setLocalDescription as SetLocal
  const checked: SetLocal = async function (this: RTCPeerConnection, description) {
    const newVoice = watch.trackAt !== undefined && watch.answeredAt === undefined && this.signalingState === 'have-remote-offer'
    if (newVoice) for (const check of checks) { check(); watch.checksInGap++ }
    await native.call(this, description)
    if (newVoice) watch.answeredAt = performance.now()
  }
  RTCPeerConnection.prototype.setLocalDescription = checked as typeof RTCPeerConnection.prototype.setLocalDescription
}

const startSampling = () => {
  const win = window as unknown as { __watch: Watch; __pcs: RTCPeerConnection[] }
  for (const pc of win.__pcs) pc.addEventListener('track', event => {
    if (event.track.kind === 'audio') win.__watch.trackAt ??= performance.now()
  })
  setInterval(async () => {
    const sample = { at: performance.now(), players: [...document.querySelectorAll<HTMLAudioElement>('#room .participant audio')]
      .filter(el => el.srcObject && !el.paused && !el.muted).length, energy: 0 }
    for (const pc of win.__pcs) (await pc.getStats()).forEach(r => {
      if (r.type === 'inbound-rtp' && r.kind === 'audio') sample.energy += r.totalAudioEnergy ?? 0
    })
    win.__watch.samples.push(sample)
  }, 50)
}

const read = (page: Page) => page.evaluate(() => (window as unknown as { __watch: Watch }).__watch)

test('a new voice keeps its player when the two-second check lands while it is being answered', async ({ browser, baseURL }) => {
  const listening = await newDeviceContext(browser, baseURL!), speaking = await newDeviceContext(browser, baseURL!)
  try {
    await listening.addInitScript(WATCH)
    await speaking.addInitScript(SYNTHETIC_MIC)
    const listener = await listening.newPage(), speaker = await speaking.newPage()
    const room = await createRoom(listener, baseURL!)
    await join(listener)
    await openCall(listener)
    await open(speaker, room, 'Grace')
    await join(speaker)
    await openCall(speaker)
    await speaker.locator('#toggleCamera').click()
    // Only a connection already in use is checked, so the picture comes first.
    await expect.poll(() => listener.evaluate(() =>
      [...document.querySelectorAll<HTMLVideoElement>('#room .participant video')].some(el => el.videoWidth > 0 && el.currentTime > 0)),
    { message: 'the call never carried a picture', timeout: 60_000 }).toBe(true)

    await listener.evaluate(startSampling)
    await turnOnMicrophone(speaker)
    await expect.poll(async () => (await read(listener)).answeredAt, { message: 'the new voice was never answered', timeout: 30_000 }).toBeDefined()
    await listener.waitForTimeout(1200)

    const watch = await read(listener)
    expect(watch.checksInGap, 'no two-second check was found to run').toBeGreaterThan(0)
    const settled = watch.samples.filter(sample => sample.at > watch.answeredAt!)
    expect(settled.length).toBeGreaterThan(5)
    expect(settled.filter(sample => sample.players === 0).length, 'samples in which the new voice had no player').toBe(0)
    expect(settled.at(-1)!.energy, 'the new voice was not heard within 1.2 seconds').toBeGreaterThan(0.001)
  } finally {
    await Promise.all([listening.close(), speaking.close()])
  }
})
