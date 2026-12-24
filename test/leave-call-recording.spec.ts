import { test, expect } from '@playwright/test'
import { encodeRoomLink } from '../src/link.js'
import { generateRoomSecret } from '../src/room.js'
import { INSTRUMENT, chooseCallMore, newDeviceContext, open, turnOnMedia } from './browser.js'
import { testRelaysFor } from './relays.js'

test.skip(({ browserName }) => browserName !== 'chromium', 'Synthetic media and WebRTC checks require Chromium')

test('leaving a recorded call cuts local mic and camera before a stalled recording finishes stopping', async ({ browser, baseURL }) => {
  test.setTimeout(90_000)
  const contexts = await Promise.all([0, 1].map(() => newDeviceContext(browser, baseURL!)))
  try {
    const [caller, peer] = await Promise.all(contexts.map(c => c.newPage()))
    await caller!.addInitScript(INSTRUMENT)
    await caller!.addInitScript(() => {
      const tracks: MediaStreamTrack[] = []
      ;(window as unknown as { __capturedTracks: MediaStreamTrack[] }).__capturedTracks = tracks
      ;(window as unknown as { __stallRecordingStop?: boolean }).__stallRecordingStop = false
      const originalGUM = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
      navigator.mediaDevices.getUserMedia = async constraints => {
        const stream = await originalGUM(constraints)
        tracks.push(...stream.getTracks())
        return stream
      }
      const originalStop = MediaRecorder.prototype.stop
      MediaRecorder.prototype.stop = function (this: MediaRecorder) {
        if ((window as unknown as { __stallRecordingStop?: boolean }).__stallRecordingStop) {
          // Hold the recorder teardown indefinitely; call leave must not keep mic/camera live.
          return
        }
        return originalStop.call(this)
      }
    })

    const url = encodeRoomLink(baseURL!, {
      secret: generateRoomSecret(),
      name: 'Leave Recording',
      relays: testRelaysFor(baseURL!) ?? [],
      iceUrls: [],
    })
    await open(caller!, url, 'Ada')
    await caller!.locator('#join').click()
    await expect(caller!.locator('#roomArea')).toBeVisible()

    await open(peer!, url, 'Bob')
    await peer!.locator('#join').click()
    await expect(peer!.locator('#roomArea')).toBeVisible()

    await turnOnMedia(caller!)
    await turnOnMedia(peer!)

    await expect.poll(() => caller!.evaluate(() => {
      const pcs = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs ?? []
      return pcs.some(pc => pc.getSenders().some(s => s.track !== null))
    }), { timeout: 15_000 }).toBe(true)

    await chooseCallMore(caller!, 'Record call…')
    await caller!.locator('input[name="recording-layout"][value="audio"]').check()
    await caller!.locator('#actionConfirm').click()
    await expect(caller!.locator('#recordingBannerText')).toContainText('You are recording')

    await caller!.evaluate(() => {
      ;(window as unknown as { __stallRecordingStop?: boolean }).__stallRecordingStop = true
    })

    await caller!.locator('#leaveCall').click()

    // While the stalled recorder has not finished, local tracks and outbound RTP must already be dead.
    await expect.poll(() => caller!.evaluate(() => {
      const tracks = (window as unknown as { __capturedTracks: MediaStreamTrack[] }).__capturedTracks
      const pcs = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs ?? []
      const senders = pcs.flatMap(pc => pc.getSenders())
      return {
        trackCount: tracks.length,
        allEnded: tracks.length >= 2 && tracks.every(t => t.readyState === 'ended'),
        allSendersDetached: senders.every(s => s.track === null),
      }
    }), { timeout: 1_000 }).toEqual({
      trackCount: expect.any(Number),
      allEnded: true,
      allSendersDetached: true,
    })
  } finally {
    await Promise.all(contexts.map(c => c.close()))
  }
})

test('leaving a call during a normal recording still saves the recorded clip cleanly', async ({ browser, baseURL }) => {
  test.setTimeout(90_000)
  const contexts = await Promise.all([0, 1].map(() => newDeviceContext(browser, baseURL!)))
  try {
    const [caller, peer] = await Promise.all(contexts.map(c => c.newPage()))
    await caller!.addInitScript(() => {
      const tracks: MediaStreamTrack[] = []
      ;(window as unknown as { __capturedTracks: MediaStreamTrack[] }).__capturedTracks = tracks
      const originalGUM = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
      navigator.mediaDevices.getUserMedia = async constraints => {
        const stream = await originalGUM(constraints)
        tracks.push(...stream.getTracks())
        return stream
      }
    })
    const url = encodeRoomLink(baseURL!, {
      secret: generateRoomSecret(),
      name: 'Save On Leave',
      relays: testRelaysFor(baseURL!) ?? [],
      iceUrls: [],
    })
    await open(caller!, url, 'Ada')
    await caller!.locator('#join').click()
    await expect(caller!.locator('#roomArea')).toBeVisible()
    await open(peer!, url, 'Bob')
    await peer!.locator('#join').click()
    await expect(peer!.locator('#roomArea')).toBeVisible()

    await turnOnMedia(caller!)
    await turnOnMedia(peer!)

    await chooseCallMore(caller!, 'Record call…')
    await caller!.locator('input[name="recording-layout"][value="audio"]').check()
    await caller!.locator('#actionConfirm').click()
    await expect(caller!.locator('#recordingBannerText')).toContainText('You are recording')
    await caller!.waitForTimeout(1_600)

    await caller!.locator('#leaveCall').click()
    await expect.poll(() => caller!.evaluate(() => {
      const tracks = (window as unknown as { __capturedTracks: MediaStreamTrack[] }).__capturedTracks
      return tracks.length >= 2 && tracks.every(t => t.readyState === 'ended')
    }), { timeout: 2_000 }).toBe(true)

    await expect(caller!.locator('#recordingReady')).toBeVisible({ timeout: 5_000 })
    const duration = await caller!.locator('#recordingSave').evaluate(async (link: HTMLAnchorElement) => {
      const bytes = await (await fetch(link.href)).arrayBuffer()
      const audio = new AudioContext()
      try { return (await audio.decodeAudioData(bytes)).duration }
      finally { await audio.close() }
    })
    expect(duration).toBeGreaterThan(0.5)
  } finally {
    await Promise.all(contexts.map(c => c.close()))
  }
})
