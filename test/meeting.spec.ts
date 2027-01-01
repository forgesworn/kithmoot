import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Readable } from 'node:stream'
import { test, expect, type Browser, type BrowserContext, type Page, type TestInfo } from '@playwright/test'
import { WebSocketServer } from 'ws'
import { createRoom, INSTRUMENT, joinWithMedia, newDeviceContext, open, openCall, remotePictures, openCallMeeting, chooseCallMore, callMoreState, join, nameCreator, openNewRoomForm, startRoom, turnOnMedia } from './browser.js'
import { collectAppDiagnostics } from './app-diagnostics.js'
import { openRoomCreationPage } from './room-creation-startup.js'
import { createProgrammeIngress } from '../src/programme-ingress.js'

/**
 * Meeting mode and recording, from both sides of the call.
 *
 * Meeting mode is only worth anything if it holds against an app that
 * ignores it, so the first spec has the attendee's page do exactly that:
 * once its own app has locked the camera and microphone, it pushes a fresh
 * camera and microphone into its senders by hand. The packets reach the
 * host - the spec checks they do - and the host's app still shows and plays
 * nothing from them, because it gates on the signed speaker list, not on the
 * sender's good manners.
 */

/** What this page receives from the far end, in bytes, summed. Counted at
 *  the RTP layer, before anything the app decides to show or play. */
const bytesIn = async () => {
  const win = window as unknown as { __pcs: RTCPeerConnection[] }
  let audio = 0
  let video = 0
  for (const pc of win.__pcs ?? []) {
    let report: RTCStatsReport
    try { report = await pc.getStats() } catch { continue }
    report.forEach((r) => {
      if (r.type !== 'inbound-rtp') return
      if (r.kind === 'video') video += r.bytesReceived ?? 0
      else audio += r.bytesReceived ?? 0
    })
  }
  return { audio, video }
}

/** The hostile half: send a camera and a microphone the app has turned off,
 *  straight into every sender, and open any transceiver the app closed. */
const sendAnyway = async () => {
  const win = window as unknown as { __pcs: RTCPeerConnection[] }
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true })
  const audio = stream.getAudioTracks()[0]!
  const video = stream.getVideoTracks()[0]!
  let senders = 0
  for (const pc of win.__pcs ?? []) {
    if (pc.connectionState === 'closed') continue
    for (const t of pc.getTransceivers()) {
      const kind = t.receiver.track.kind
      if (t.sender.track) continue
      await t.sender.replaceTrack(kind === 'video' ? video : audio).catch(() => {})
      if (t.direction === 'recvonly') t.direction = 'sendrecv'
      if (t.direction === 'inactive') t.direction = 'sendonly'
      senders++
    }
  }
  return senders
}

/** Whether every remote `<audio>` on this page under `name`'s tile is muted. */
const audioFrom = (name: string) => {
  const tile = Array.from(document.querySelectorAll('#room .participant')).find(t => (t.textContent ?? '').includes(name))
  return Array.from(tile?.querySelectorAll('audio') ?? []).map(el => ({ muted: (el as HTMLAudioElement).muted, wired: (el as HTMLAudioElement).srcObject !== null }))
}

async function openMeetingPanel(page: Page): Promise<void> {
  await openCall(page)
  // Behind More, as Run as a meeting…, beside the call's other less-used controls.
  await openCallMeeting(page)
}

test('creates a room with its call already moderated', async ({ browser, baseURL }) => {
  const context = await newDeviceContext(browser, baseURL!)
  const guests = await newDeviceContext(browser, baseURL!)
  try {
    const owner = await context.newPage()
    await openRoomCreationPage(owner, baseURL!)
    await openNewRoomForm(owner)
    const form = owner.getByRole('dialog', { name: 'New room' })
    await expect(form.getByRole('radio', { name: 'Open call', exact: true })).toBeChecked()
    await form.getByRole('radio', { name: 'Moderated call' }).check()
    await expect(form.getByRole('radio', { name: 'Live audio' })).not.toBeChecked()
    await expect(form.getByRole('checkbox', { name: 'Ask me before anyone joins' })).not.toBeChecked()
    await form.getByRole('textbox', { name: 'Room name' }).fill('Moderated from creation')
    await nameCreator(owner, 'Ada')
    await form.getByRole('button', { name: 'Start a room' }).click()
    await expect(owner.locator('#roomArea')).toBeVisible()
    await expect(owner.locator('#meetingModeToggle')).toHaveAttribute('aria-pressed', 'true')
    const link = await owner.locator('#shareUrl').inputValue()

    const attendee = await guests.newPage()
    await open(attendee, link, 'Bob')
    await join(attendee)
    await expect(attendee.locator('#roomArea')).toBeVisible()
    await openCall(attendee)
    await expect(attendee.locator('#callSurface').getByRole('button', { name: 'Raise your hand' })).toBeVisible()
    await expect(attendee.locator('#toggleMic')).toHaveClass(/meetingLocked/)

    await openNewRoomForm(owner)
    await expect(form.getByRole('radio', { name: 'Open call', exact: true })).toBeChecked()
  } finally {
    await Promise.all([guests.close(), context.close()])
  }
})

test('a live audio room opens with levels, mixer and host moderation without the gallery', async ({ browser, baseURL }) => {
  test.skip(!baseURL, 'no baseURL resolved from playwright.config.ts')
  const host = await newDeviceContext(browser, baseURL!)
  const guest = await newDeviceContext(browser, baseURL!)
  try {
    const a = await host.newPage()
    const b = await guest.newPage()
    await openRoomCreationPage(a, baseURL!)
    await startRoom(a, { liveAudio: true })
    await expect(a.locator('#callSurface')).toHaveAttribute('data-audio-first', '', { timeout: 45_000 })
    await expect(a.locator('#whoIsHere')).toBeHidden()
    await expect(a.locator('#toggleMic')).toHaveAttribute('data-on', 'false')
    await a.locator('#openCallStudio').click()
    const mixer = a.getByRole('dialog', { name: 'Room mixer' })
    await expect(mixer).toBeVisible()
    await mixer.getByRole('button', { name: 'Done' }).click()
    await expect(a.locator('#openCallStudio')).toBeFocused()

    await open(b, await a.locator('#shareUrl').inputValue(), 'Bob')
    await join(b)
    await expect(b.locator('#meetingNoticeText')).toContainText('Live audio')
    await openCall(b)
    await expect(b.locator('#callAudioActivity')).toBeVisible()
    await expect(b.locator('#callSurface')).toHaveAttribute('data-gallery-collapsed', '')
    await expect(b.locator('#toggleMic')).toHaveAttribute('aria-disabled', 'true')
    await expect(b.locator('#openCallModeration')).toBeHidden()
    // Bob is listening, not running it: his mixer is in More, not on the stage.
    await expect.poll(() => callMoreState(b, 'Room mixer…')).not.toBeNull()
    await expect(b.locator('#openCallStudio')).toBeHidden()
    await expect(b.locator('#callRaiseHand')).toBeVisible()
    await a.locator('#toggleMic').click()
    await expect(b.locator('#room .participant[data-name="Ada"] audio')).toHaveCount(1, { timeout: 60_000 })

    await b.locator('#callRaiseHand').click()
    const moderation = a.getByRole('button', { name: 'Moderation, 1 hand raised' })
    await moderation.click()
    await a.locator('#meetingPeople').getByRole('button', { name: 'Make speaker' }).click()
    await expect(b.locator('#toggleMic')).not.toHaveAttribute('aria-disabled', 'true')
    await expect(b.locator('#toggleMic')).toHaveAttribute('data-on', 'false')
    await expect(b.locator('#callSurface')).toHaveAttribute('data-gallery-collapsed', '')
    await b.locator('#callAudioGallery').click()
    await expect(b.locator('#callSurface')).not.toHaveAttribute('data-gallery-collapsed', '')
  } finally {
    await Promise.all([host.close(), guest.close()])
  }
})

test('mixer and moderation come onto the call for a meeting, and go back to More when it ends', async ({ browser, baseURL }) => {
  test.skip(!baseURL, 'no baseURL resolved from playwright.config.ts')
  test.setTimeout(120_000)
  const host = await newDeviceContext(browser, baseURL!)
  const guest = await newDeviceContext(browser, baseURL!)
  try {
    const a = await host.newPage()
    const b = await guest.newPage()
    for (const page of [a, b]) await page.setViewportSize({ width: 1440, height: 900 })
    const url = await createRoom(a, baseURL!)
    await joinWithMedia(a, url, 'Ada')
    await joinWithMedia(b, url, 'Bob')
    const mixer = a.locator('#openCallStudio')
    const moderation = a.locator('#openCallModeration')
    const more = a.locator('#callExtras')
    const panel = a.getByRole('dialog', { name: 'Run as a meeting' })
    const closePanel = () => panel.getByRole('button', { name: 'Close Run as a meeting' }).click()

    // An ordinary call: Ada has both, in More and only there.
    await expect.poll(() => callMoreState(a, 'Room mixer…')).not.toBeNull()
    expect(await callMoreState(a, 'Run as a meeting…')).not.toBeNull()
    await expect(mixer).toBeHidden()
    await expect(moderation).toBeHidden()

    await openMeetingPanel(a)
    await a.locator('#meetingModeToggle').click()
    await expect(a.locator('#meetingModeToggle')).toHaveText('End meeting mode')
    await closePanel()
    await expect(more).toBeFocused()
    await expect(mixer).toBeVisible()
    await expect(moderation).toBeVisible()
    await expect(moderation).toHaveAccessibleName('Moderation')

    // Bob runs nothing: his hand is on the call, the mixer stays in More.
    await expect(b.locator('#callRaiseHand')).toBeVisible()
    await expect(b.locator('#openCallStudio')).toBeHidden()
    expect(await callMoreState(b, 'Room mixer…')).not.toBeNull()
    expect(await callMoreState(b, 'Run as a meeting…')).toBeNull()

    // A narrow call has room for what needs an answer, and nothing else.
    await a.setViewportSize({ width: 960, height: 650 })
    await expect(a.locator('#chatInput')).toBeVisible()
    await a.getByRole('separator', { name: 'Resize chat' }).press('End')
    await expect(moderation).toBeHidden()
    await expect(mixer).toBeHidden()
    await b.locator('#callRaiseHand').click()
    await expect(moderation).toBeVisible()
    await expect(moderation).toHaveAccessibleName('Moderation, 1 hand raised')
    await expect(mixer).toBeHidden()
    await moderation.click()
    await panel.locator('#meetingPeople').getByRole('button', { name: 'Make speaker' }).click()
    await expect(b.locator('#toggleMic')).not.toHaveClass(/meetingLocked/)
    await expect(moderation).toBeHidden()
    // The button that opened the panel has gone, so focus goes to More.
    await closePanel()
    await expect(more).toBeFocused()

    // Ended from its own button, with room for both again once chat is shut.
    await a.locator('#callChatToggle').click()
    await expect(a.locator('#chatInput')).toBeHidden()
    await a.setViewportSize({ width: 1440, height: 900 })
    await expect(mixer).toBeVisible()
    await expect(moderation).toBeVisible()
    await moderation.click()
    await expect(panel).toBeVisible()
    await a.locator('#meetingModeToggle').click()
    await expect(a.locator('#meetingModeToggle')).toHaveText('Start meeting mode')
    await expect(moderation).toBeHidden()
    await expect(mixer).toBeHidden()
    await closePanel()
    await expect(more).toBeFocused()
    expect(await callMoreState(a, 'Room mixer…')).not.toBeNull()
    expect(await callMoreState(a, 'Run as a meeting…')).not.toBeNull()
  } finally {
    await Promise.all([host.close(), guest.close()])
  }
})

test('meeting mode locks an attendee, and holds when the attendee\'s app ignores it', async ({ browser, baseURL }) => {
  test.skip(!baseURL, 'no baseURL resolved from playwright.config.ts')
  const aContext = await newDeviceContext(browser, baseURL!)
  const bContext = await newDeviceContext(browser, baseURL!)
  try {
    const a = await aContext.newPage()
    const b = await bContext.newPage()
    await a.addInitScript(INSTRUMENT)
    await b.addInitScript(INSTRUMENT)

    const url = await createRoom(a, baseURL!)
    await joinWithMedia(a, url, 'Ada')
    await joinWithMedia(b, url, 'Bob')
    await expect.poll(async () => (await a.evaluate(remotePictures)).length, { message: 'Ada should see Bob before meeting mode', timeout: 90_000 }).toBeGreaterThan(0)

    // Bob is not the room's creator, so he is not offered the controls.
    await expect(b.locator('#meetingPanel')).toBeHidden()

    await openMeetingPanel(a)
    await a.locator('#meetingModeToggle').click()
    await expect(a.locator('#meetingModeToggle')).toHaveText('End meeting mode')

    // Bob's own app turns everything off and locks it, and says why.
    await expect(b.locator('#meetingNotice')).toBeVisible()
    await expect(b.locator('#toggleCamera')).toHaveAttribute('data-on', 'false')
    await expect(b.locator('#toggleMic')).toHaveAttribute('data-on', 'false')
    await expect(b.locator('#toggleMic')).toHaveClass(/meetingLocked/)
    // Pressable, so it can say why; Playwright treats `aria-disabled` as
    // disabled, so the press is forced.
    await b.locator('#toggleMic').click({ force: true })
    await expect(b.locator('#toggleMic')).toHaveAttribute('data-on', 'false')
    // Ada, on the stage, keeps hers.
    await expect(a.locator('#toggleMic')).toHaveAttribute('data-on', 'true')
    await expect(a.locator('#toggleMic')).not.toHaveClass(/meetingLocked/)

    // An audience member whose app has stopped sending is not news: Ada's
    // screen says nothing about Bob until something of his actually arrives.
    await a.waitForTimeout(3_000)
    await expect(a.locator('#withheldMediaNote')).toBeHidden()
    await expect(a.locator('#room .participant', { hasText: 'Bob' }).locator('.withheldMark')).toHaveCount(0)

    // Now Bob's page sends anyway.
    const before = await a.evaluate(bytesIn)
    expect(await b.evaluate(sendAnyway), 'the hostile page found senders to use').toBeGreaterThan(0)
    await expect.poll(async () => (await a.evaluate(bytesIn)).video - before.video, {
      message: 'the hostile page\'s video should actually be arriving at Ada - otherwise this proves nothing',
      timeout: 60_000,
    }).toBeGreaterThan(50_000)

    // Arriving, and still neither seen nor heard.
    await a.waitForTimeout(3_000)
    expect(await a.evaluate(remotePictures), 'Ada is shown a picture from somebody who is not a speaker').toHaveLength(0)
    for (const el of await a.evaluate(audioFrom, 'Bob')) expect(el.muted, 'Ada is played sound from somebody who is not a speaker').toBe(true)
    // Withheld, but never silently: Bob's tile and the call's own notice say
    // what Ada is not being shown, and why.
    const bobTile = a.locator('#room .participant', { hasText: 'Bob' })
    await expect(bobTile.locator('.withheldMark')).toHaveText('Not a speaker', { timeout: 15_000 })
    await expect(a.locator('#withheldMediaNote')).toBeVisible()
    // The hostile page fills every video sender, so a share slot may carry it too.
    await expect(a.locator('#withheldMediaNote')).toHaveText(/^Bob is (sending video and sound|sharing a screen and sending sound), but isn't a speaker in this meeting, so this app isn't showing or playing it\.$/)
    expect(await a.evaluate(remotePictures), 'the notice is not a picture').toHaveLength(0)

    // Bob raises his hand; Ada sees it.
    await b.locator('#raiseHand').click()
    await expect(b.locator('#raiseHand')).toHaveText('Lower your hand')
    await expect(a.locator('#meetingPeople .handRaised')).toBeVisible()

    // Ada makes him a speaker: his hand goes down, his controls unlock, and
    // what he sends is shown again.
    await a.locator('#meetingPeople button', { hasText: 'Make speaker' }).click()
    await expect(b.locator('#toggleMic')).not.toHaveClass(/meetingLocked/)
    await expect(b.locator('#raiseHand')).toBeHidden()
    await expect(a.locator('#meetingPeople .handRaised')).toHaveCount(0)
    await b.locator('#toggleCamera').click()
    await expect(b.locator('#toggleCamera')).toHaveAttribute('data-on', 'true')
    await expect.poll(async () => (await a.evaluate(remotePictures)).length, { message: 'a speaker is seen again', timeout: 60_000 }).toBeGreaterThan(0)
    // Nothing is withheld from a speaker, so nothing is announced.
    await expect(bobTile.locator('.withheldMark')).toHaveCount(0)
    await expect(a.locator('#withheldMediaNote')).toBeHidden()
    await a.locator('#meetingPeople').getByRole('button', { name: 'Move to audience', exact: true }).click()
    await expect(b.locator('#toggleMic')).toHaveClass(/meetingLocked/)
    await expect(b.locator('#toggleCamera')).toHaveAttribute('data-on', 'false')
    await expect.poll(async () => (await a.evaluate(remotePictures)).length).toBe(0)
  } finally {
    await aContext.close()
    await bContext.close()
  }
})

test('returning to the audience cancels outstanding mic, camera and screen choices even after promotion', async ({ browser, baseURL, browserName }) => {
  test.skip(browserName !== 'chromium', 'Use the generated Chromium capture devices')
  const host = await newDeviceContext(browser, baseURL!)
  const guest = await newDeviceContext(browser, baseURL!)
  try {
    const a = await host.newPage(), b = await guest.newPage()
    const url = await createRoom(a, baseURL!)
    await joinWithMedia(a, url, 'Ada')
    await openMeetingPanel(a)
    await a.locator('#meetingModeToggle').click()
    await open(b, url, 'Bob')
    await join(b)
    await expect(b.locator('#meetingNotice')).toBeVisible()
    await openCall(b)
    const mic = b.locator('#toggleMic')
    await expect(mic).toHaveClass(/meetingLocked/)
    const panel = a.locator('#meetingPeople')
    const promote = panel.getByRole('button', { name: 'Make speaker', exact: true })
    await promote.click()
    await expect(mic).not.toHaveClass(/meetingLocked/)

    // Keep the three device responses pending across both policy changes.
    // The generated inputs must be released locally even if the receiver
    // would have independently hidden them while Bob was in the audience.
    await b.evaluate(() => {
      const acquire = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      const tracks: MediaStreamTrack[] = []
      const wait = async (stream: MediaStream) => {
        tracks.push(...stream.getTracks())
        await gate
        return stream
      }
      navigator.mediaDevices.getUserMedia = async constraints => wait(await acquire(constraints))
      navigator.mediaDevices.getDisplayMedia = async () => wait(document.createElement('canvas').captureStream(10))
      Object.assign(window, { pendingStageCapture: { tracks, release } })
    })
    const states = () => b.evaluate(() => (window as unknown as {
      pendingStageCapture: { tracks: MediaStreamTrack[] }
    }).pendingStageCapture.tracks.map(t => t.readyState))
    await mic.click()
    await b.locator('#toggleCamera').click()
    await b.locator('#toggleScreen').click()
    await expect.poll(states).toEqual(['live', 'live', 'live'])
    await panel.getByRole('button', { name: 'Move to audience', exact: true }).click()
    await expect(mic).toHaveClass(/meetingLocked/)
    await promote.click()
    await expect(mic).not.toHaveClass(/meetingLocked/)
    await b.evaluate(() => (window as unknown as { pendingStageCapture: { release(): void } }).pendingStageCapture.release())
    await expect.poll(states, { timeout: 5000 }).toEqual(['ended', 'ended', 'ended'])
    for (const id of ['toggleMic', 'toggleCamera', 'toggleScreen']) {
      await expect(b.locator('#' + id)).toHaveAttribute('data-on', 'false')
    }
    await mic.click()
    await expect(mic).toHaveAttribute('data-on', 'true')
    await b.locator('#toggleCamera').click()
    await expect(b.locator('#toggleCamera')).toHaveAttribute('data-on', 'true')
  } finally {
    await Promise.all([guest.close(), host.close()])
  }
})

test('a recording is announced to everybody, before joining as well as during, and stays on the recorder\'s device', async ({ browser, baseURL }, info) => {
  test.skip(!baseURL, 'no baseURL resolved from playwright.config.ts')
  const aContext = await newDeviceContext(browser, baseURL!)
  const bContext = await newDeviceContext(browser, baseURL!)
  const cContext = await newDeviceContext(browser, baseURL!)
  try {
    // Measure the browser recorder's actual capture intervals. The displayed
    // clock rounds down and refreshes once a second; reading it before a
    // delayed Stop click is not the duration of the exported file.
    await aContext.addInitScript(() => {
      const calls: Array<{ method: string; at: number }> = []
      Object.assign(window, { testRecordingCalls: calls })
      for (const method of ['start', 'pause', 'resume', 'stop'] as const) {
        const original = MediaRecorder.prototype[method]
        MediaRecorder.prototype[method] = function (...args: unknown[]) {
          Reflect.apply(original, this, args)
          calls.push({ method, at: performance.now() })
        }
      }
    })
    const a = await aContext.newPage()
    const b = await bContext.newPage()
    const c = await cContext.newPage()

    const url = await createRoom(a, baseURL!)
    await joinWithMedia(a, url, 'Ada')
    await joinWithMedia(b, url, 'Bob')
    await expect(a.locator('#room .participant')).toHaveCount(2, { timeout: 60_000 })

    await openCall(a)
    await expect(a.locator('#recordToggle')).toBeEnabled()
    await expect(a.locator('#callExtras')).toHaveAttribute('aria-expanded', 'false')
    await expect(b.locator('#recordToggle')).toBeEnabled()
    await expect(b.locator('#recordingAuthorityHint')).toBeHidden()
    await chooseCallMore(a, 'Record call…')
    await expect(a.locator('#actionDialog')).toBeVisible()
    await a.locator('#actionConfirm').click()
    await expect(a.locator('#recordToggle')).toHaveAttribute('aria-label', 'Stop recording')
    expect(await callMoreState(a, 'Stop recording'), 'More now offers Stop recording').not.toBeNull()
    await expect(a.locator('#recordingBanner')).toBeVisible()
    await expect(a.locator('#recordingBannerText')).toContainText('You are recording')

    // Somebody already on the call is told.
    try { await expect(b.locator('#recordingBanner')).toBeVisible() }
    catch (error) {
      for (const [label, page] of [['recorder', a], ['listener', b]] as const) await info.attach(`${label}-warning-diagnostics`, {
        contentType: 'application/json', body: await collectAppDiagnostics(page),
      })
      throw error
    }
    await expect(b.locator('#recordingBannerText')).toContainText('being recorded')
    await expect(b.locator('#recordingBannerText')).toContainText('Ada')
    await expect(b.locator('#recordingBannerText')).toContainText('capturing call audio')

    const elapsedSeconds = async () => {
      const text = await a.locator('#recordingElapsed').textContent()
      const [minutes, seconds] = text!.split(' ')[0]!.split(':').map(Number)
      return minutes! * 60 + seconds!
    }
    await expect.poll(elapsedSeconds).toBeGreaterThanOrEqual(2)
    await a.locator('#recordingPause').click()
    await expect(a.locator('#recordingPause')).toHaveText('Resume recording')
    await expect(a.locator('#recordingBannerText')).toContainText('paused')
    const heldTime = await elapsedSeconds()
    // Privacy remains explicit while paused: existing members and late
    // joiners still see the signed notice, and cannot pause somebody else.
    await expect(b.locator('#recordingPause')).toBeHidden()
    await expect(b.locator('#recordingBanner')).toBeVisible()

    // Somebody arriving is told in the room, and asked before the call.
    await open(c, url, 'Cy')
    await join(c)
    await expect(c.locator('#roomArea')).toBeVisible()
    await expect(c.locator('#recordingBanner')).toBeVisible({ timeout: 30_000 })
    await expect(c.locator('#joinCall')).toBeVisible({ timeout: 60_000 })
    await c.locator('#joinCall').click()
    await expect(c.locator('#actionDialog')).toBeVisible()
    await expect(c.locator('#actionTitle')).toHaveText('This call is being recorded')
    await expect(c.locator('#actionDescription')).toContainText('capturing call audio')
    await c.locator('#actionCancel').click()
    await expect(c.locator('#actionDialog')).toBeHidden()
    await a.waitForTimeout(1200)
    expect(await elapsedSeconds()).toBe(heldTime)
    await a.locator('#recordingPause').click()
    await expect(a.locator('#recordingPause')).toHaveText('Pause recording')
    await expect.poll(elapsedSeconds).toBeGreaterThanOrEqual(heldTime + 2)

    // Stopped: the notice comes down everywhere, and the file waits on
    // Ada's device for her to decide.
    // From the notice itself, where the recorder always sees it.
    await a.locator('#recordingStop').click()
    await expect(a.locator('#recordingReady')).toBeVisible({ timeout: 30_000 })
    await expect(a.locator('#recordingBanner')).toBeHidden()
    await expect(b.locator('#recordingBanner')).toBeHidden({ timeout: 30_000 })
    await expect(a.locator('#recordingSave')).toHaveAttribute('download', /^call-recording-.*\.(webm|ogg|m4a)$/)
    // Decode the actual exported bytes. A paused interval must be omitted
    // from the audio timeline rather than becoming an unexplained silent gap.
    const duration = await a.locator('#recordingSave').evaluate(async (link: HTMLAnchorElement) => {
      const bytes = await (await fetch(link.href)).arrayBuffer()
      const context = new AudioContext()
      try { return (await context.decodeAudioData(bytes)).duration }
      finally { await context.close() }
    })
    const calls = await a.evaluate(() => (window as unknown as {
      testRecordingCalls: Array<{ method: string; at: number }>
    }).testRecordingCalls)
    expect(calls.map(call => call.method)).toEqual(['start', 'pause', 'resume', 'stop'])
    const recordedSeconds = ((calls[1]!.at - calls[0]!.at) + (calls[3]!.at - calls[2]!.at)) / 1000
    await info.attach('recording-timeline', { contentType: 'application/json', body: JSON.stringify({
      recordedSeconds, decodedSeconds: duration, pausedSeconds: (calls[2]!.at - calls[1]!.at) / 1000,
    }) })
    expect(duration).toBeGreaterThan(recordedSeconds - 1)
    expect(duration).toBeLessThan(recordedSeconds + 1)
  } finally {
    await aContext.close()
    await bContext.close()
    await cContext.close()
  }
})

test('ordinary calls share one mixer and moderated calls enforce role changes', async ({ browser, baseURL }) => {
  const aContext = await newDeviceContext(browser, baseURL!)
  const bContext = await newDeviceContext(browser, baseURL!)
  const cContext = await newDeviceContext(browser, baseURL!)
  try {
    const a = await aContext.newPage()
    const b = await bContext.newPage()
    const url = await createRoom(a, baseURL!)
    await joinWithMedia(a, url, 'Ada')
    await joinWithMedia(b, url, 'Bob')

    const gain = (page: Page) => page.getByRole('dialog', { name: 'Room mixer' }).getByRole('slider', { name: 'Gain', exact: true })
    const openMixer = (page: Page) => chooseCallMore(page, 'Room mixer…')
    const closeMixer = (page: Page) => page.getByRole('dialog', { name: 'Room mixer' }).getByRole('button', { name: 'Done' }).click()

    await openMixer(a)
    await openMixer(b)
    await expect(a.locator('#studioSource option', { hasText: 'Bob · microphone' })).toHaveCount(1)
    await expect(gain(b)).toBeEnabled()
    await gain(b).fill('-6')
    await expect(gain(a)).toHaveValue('-6')
    await expect(a.getByText('Changed by Bob').first()).toBeVisible()
    await gain(a).fill('-3')
    await expect(gain(b)).toHaveValue('-3')
    const curve = a.locator('#studioEqGraph')
    const mid = (page: Page) => page.getByRole('slider', { name: 'Mid EQ' })
    await expect(curve).toHaveAttribute('data-editable', 'true')
    await curve.scrollIntoViewIfNeeded()
    const flat = await curve.evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL())
    const box = (await curve.boundingBox())!
    const midX = box.x + 42 + (box.width - 55) * Math.log(1100 / 20) / Math.log(1000)
    const midY = box.y + 15 + (box.height - 42) / 2
    await a.mouse.move(midX, midY)
    await a.mouse.down()
    await a.mouse.move(midX, midY - (box.height - 42) / 8, { steps: 4 })
    await a.mouse.up()
    await expect(mid(b)).toHaveValue('6')
    await expect.poll(() => curve.evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL())).not.toBe(flat)
    await closeMixer(a)
    await closeMixer(b)

    await openMeetingPanel(a)
    await a.locator('#meetingModeToggle').click()
    await expect(b.locator('#meetingNotice')).toBeVisible()
    await a.getByRole('button', { name: 'Close Run as a meeting' }).click()
    await openMixer(a)
    await openMixer(b)
    await expect(gain(b)).toBeDisabled()
    await expect(b.locator('#studioEqGraph')).toHaveAttribute('data-editable', 'false')
    await a.locator('#studioMember').selectOption({ label: 'Bob' })
    await a.locator('#studioRole').selectOption('co-host')
    await a.getByRole('button', { name: 'Apply role' }).click()
    await expect(gain(b)).toBeEnabled()
    await gain(b).fill('-9')
    await expect(gain(a)).toHaveValue('-9')
    const bobMute = (page: Page) => page.getByRole('button', { name: 'Mute Bob · microphone in mix', exact: true })
    const bobUnmute = (page: Page) => page.getByRole('button', { name: 'Unmute Bob · microphone in mix', exact: true })
    await a.getByRole('slider', { name: 'Gain for Bob · microphone', exact: true }).fill('4')
    await expect(b.getByRole('slider', { name: 'Gain for Bob · microphone', exact: true })).toHaveValue('4')
    await bobMute(a).click()
    await expect(bobUnmute(b)).toBeEnabled()
    await bobUnmute(b).click()
    await expect(bobMute(a)).toBeEnabled()
    await expect(b.locator('#toggleMic')).toHaveAttribute('data-on', 'false')
    await b.getByRole('button', { name: 'Mute Ada · microphone in mix', exact: true }).click()
    const unmuteAda = a.getByRole('button', { name: 'Unmute Ada · microphone in mix', exact: true })
    await expect(unmuteAda).toBeEnabled()
    await expect(a.locator('#toggleMic')).toHaveAttribute('data-on', 'true')
    await unmuteAda.click()

    await a.locator('#studioRole').selectOption('')
    await a.getByRole('button', { name: 'Apply role' }).click()
    await expect(gain(b)).toBeDisabled()
    await expect(gain(a)).toHaveValue('0')
    await a.locator('#studioRole').selectOption('moderator')
    const applyRole = a.getByRole('button', { name: 'Apply role' })
    await applyRole.focus()
    const c = await cContext.newPage()
    await open(c, url, 'Casey')
    await join(c)
    await expect(c.locator('#callToggle')).toHaveText('Join call')
    await openCall(c)
    await expect(c.locator('#toggleMic')).toHaveClass(/meetingLocked/)
    await expect(a.getByRole('slider', { name: 'Gain for Casey · microphone', exact: true })).toBeVisible()
    await expect(a.locator('#studioRole')).toHaveValue('moderator')
    await applyRole.click()
    await expect(b.locator('#studioAccess')).toContainText('moderator')
    await expect(gain(b)).toBeDisabled()
    await expect(b.getByRole('checkbox', { name: 'Mute in mix' })).toBeEnabled()
    await closeMixer(a)
    await closeMixer(b)

    await openMeetingPanel(b)
    const casey = b.locator('#meetingPeople .hostRow', { hasText: 'Casey' })
    await casey.getByRole('button', { name: 'Make speaker' }).click()
    await expect(c.locator('#toggleMic')).not.toHaveClass(/meetingLocked/)
    await expect(casey.getByRole('button', { name: 'Move to audience' })).toBeVisible()
  } finally {
    await Promise.all([aContext.close(), bContext.close(), cContext.close()])
  }
})

test('YouTube broadcast preparation asks each call device and honours withdrawal', async ({ browser, baseURL }, info) => {
  const hostContext = await newDeviceContext(browser, baseURL!)
  const guestContext = await newDeviceContext(browser, baseURL!)
  const lateContext = await newDeviceContext(browser, baseURL!)
  try {
    const host = await hostContext.newPage()
    const guest = await guestContext.newPage()
    const late = await lateContext.newPage()
    if (info.project.name === 'chromium') await guest.setViewportSize({ width: 390, height: 844 })
    const url = await createRoom(host, baseURL!)
    await joinWithMedia(host, url, 'Ada')
    await joinWithMedia(guest, url, 'Bob')

    const notices = (page: Page) => page.locator('#deviceControls [data-broadcast-notice]')
    const prepare = async () => {
      await chooseCallMore(host, 'Room mixer…')
      await host.getByRole('button', { name: 'Prepare YouTube broadcast…' }).click()
      const request = host.getByRole('dialog', { name: 'Prepare YouTube broadcast', exact: true })
      await request.getByRole('textbox').fill('https://www.youtube.com/channel/UCxxxxxxxxxxxxxxxxxxxxxx')
      await request.getByRole('button', { name: 'Ask for permission' }).click()
      await expect(request).toBeHidden()
    }

    await chooseCallMore(host, 'Room mixer…')
    await expect(host.locator('#studioBroadcast')).toBeHidden()
    await host.getByRole('button', { name: 'Done', exact: true }).click()
    await openMeetingPanel(host)
    await host.locator('#meetingModeToggle').click()
    await expect(guest.locator('#meetingNotice')).toBeVisible()
    await host.getByRole('button', { name: 'Close Run as a meeting' }).click()
    await chooseCallMore(guest, 'Room mixer…')
    await expect(guest.locator('#studioBroadcast')).toBeHidden()
    await guest.getByRole('dialog', { name: 'Room mixer' }).getByRole('button', { name: 'Done' }).click()

    await prepare()
    await expect(notices(guest)).toContainText('Ada is preparing a YouTube broadcast.')
    expect(await notices(guest).evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await expect(notices(guest).getByRole('link')).toHaveAttribute('href', 'https://www.youtube.com/channel/UCxxxxxxxxxxxxxxxxxxxxxx')
    await expect(notices(host)).toContainText('0 devices have agreed.')
    await notices(guest).getByRole('button', { name: 'Allow this device' }).click()
    await expect(notices(host)).toContainText('1 device has agreed.')

    await open(late, url, 'Casey')
    await join(late)
    await expect(notices(late)).toBeHidden()
    await openCall(late)
    await expect(notices(late).getByRole('button', { name: 'Allow this device' })).toBeVisible()
    await expect(notices(host)).toContainText('1 device has agreed.')
    await notices(late).getByRole('button', { name: 'Keep this device private' }).click()
    await expect(notices(late)).toContainText('This device will stay private.')
    await expect(notices(host)).toContainText('1 device has agreed.')

    await notices(guest).getByRole('button', { name: 'Withdraw permission' }).click()
    await expect(notices(guest)).toContainText('This device will stay private.')
    await expect(notices(host)).toContainText('0 devices have agreed.')
    await notices(host).getByRole('button', { name: 'Cancel broadcast request' }).click()
    await expect(notices(guest)).toBeHidden()
    await expect(notices(late)).toBeHidden()

    await prepare()
    const allow = notices(guest).getByRole('button', { name: 'Allow this device' })
    await expect(allow).toBeVisible()
    await expect(notices(host)).toContainText('0 devices have agreed.')
    await allow.click()
    await expect(notices(host)).toContainText('1 device has agreed.')
    await guest.locator('#leaveCall').click()
    await expect(notices(host)).toContainText('0 devices have agreed.')
    await openCall(guest)
    await expect(allow).toBeVisible()
    await expect(notices(host)).toContainText('0 devices have agreed.')
  } finally {
    await Promise.all([hostContext.close(), guestContext.close(), lateContext.close()])
  }
})

test('the host sees Sending only after the receiver acknowledges a media frame', async ({ browser, baseURL }) => {
  const context = await newDeviceContext(browser, baseURL!)
  const receiver = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  try {
    await once(receiver, 'listening')
    const address = `ws://127.0.0.1:${(receiver.address() as AddressInfo).port}/programme`
    let frames = 0
    let acknowledgeFirst: (() => void) | undefined
    let ended = false
    receiver.on('connection', socket => socket.on('message', (data, binary) => {
      if (binary) {
        if (++frames === 1) acknowledgeFirst = () => socket.send('ack')
        else socket.send('ack')
      } else if (data.toString() === 'end') {
        ended = true
        socket.send('done', () => socket.close())
      } else socket.send('ready')
    }))

    const host = await context.newPage()
    const url = await createRoom(host, baseURL!)
    await joinWithMedia(host, url, 'Ada')
    await openMeetingPanel(host)
    await host.locator('#meetingModeToggle').click()
    await host.getByRole('button', { name: 'Close Run as a meeting' }).click()
    await chooseCallMore(host, 'Room mixer…')
    await host.getByRole('button', { name: 'Prepare YouTube broadcast…' }).click()
    const request = host.getByRole('dialog', { name: 'Prepare YouTube broadcast', exact: true })
    await request.getByRole('textbox').fill('UC' + 'x'.repeat(22))
    await request.getByRole('button', { name: 'Ask for permission' }).click()
    const notice = host.locator('#deviceControls [data-broadcast-notice]')
    await notice.getByRole('button', { name: 'Allow this device' }).click()
    await notice.getByRole('button', { name: 'Go live…' }).click()
    const output = host.getByRole('dialog', { name: 'Go live', exact: true })
    await output.getByLabel('Programme receiver address').fill(address)
    await output.getByLabel('Single-use receiver ticket').fill('a'.repeat(64))
    await output.getByRole('button', { name: 'Start broadcast' }).click()

    await expect.poll(() => frames, { timeout: 15_000 }).toBe(1)
    await expect(notice).toContainText('Connecting the broadcast…')
    await expect(notice.getByRole('button', { name: 'Cancel broadcast', exact: true })).toBeVisible()
    acknowledgeFirst!()
    await expect(notice).toContainText('Sending programme to the receiver.')
    await notice.getByRole('button', { name: 'Stop broadcast', exact: true }).click()
    await expect(notice).toBeHidden()
    expect(ended).toBe(true)
  } finally {
    await context.close()
    for (const socket of receiver.clients) socket.terminate()
    await new Promise<void>(resolve => receiver.close(() => resolve()))
  }
})

async function useBroadcastSources(page: Page, colour: string, frequency: number, shareColour = colour, shareTone = 0): Promise<void> {
  await page.addInitScript(({ colour, frequency, shareColour, shareTone }) => {
    const fromDevice = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
    const video = (fill: string) => {
      const canvas = document.createElement('canvas')
      canvas.width = 320; canvas.height = 180
      const pixels = canvas.getContext('2d')!
      pixels.fillStyle = fill
      pixels.fillRect(0, 0, 320, 180)
      const track = canvas.captureStream(0).getVideoTracks()[0] as CanvasCaptureMediaStreamTrack
      const timer = setInterval(() => { pixels.fillRect(0, 0, 320, 180); track.requestFrame() }, 65)
      const stop = track.stop.bind(track)
      track.stop = () => { clearInterval(timer); stop() }
      return track
    }
    const audioTrack = async (frequency: number) => {
      // A tone needs no output device: see observeBroadcastAudioOutput.
      const audio = new AudioContext({ sinkId: { type: 'none' } } as AudioContextOptions)
      const destination = audio.createMediaStreamDestination()
      const tone = audio.createOscillator()
      const gain = audio.createGain()
      tone.frequency.value = frequency
      gain.gain.value = 0.35
      tone.connect(gain).connect(destination)
      tone.start()
      await audio.resume()
      const track = destination.stream.getAudioTracks()[0]!
      const stop = track.stop.bind(track)
      track.stop = () => { stop(); void audio.close() }
      return track
    }
    navigator.mediaDevices.getUserMedia = async constraints => {
      if (!constraints?.audio && !constraints?.video) return fromDevice(constraints)
      const stream = new MediaStream()
      if (constraints.audio) stream.addTrack(await audioTrack(frequency))
      if (constraints.video) stream.addTrack(video(colour))
      return stream
    }
    navigator.mediaDevices.getDisplayMedia = async () => {
      const stream = new MediaStream([video(shareColour)])
      if (shareTone) stream.addTrack(await audioTrack(shareTone))
      return stream
    }
  }, { colour, frequency, shareColour, shareTone })
}

interface BroadcastAudioTestOutput {
  selected: string[]
  unplug(): void
  read(): { attached: boolean; videoTracks: number; allowedMic: number; privateMic: number; shareAudio: number }
}

async function observeBroadcastAudioOutput(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const id = 'test-interface'
    const output = (deviceId: string, label: string) => ({ deviceId, label, kind: 'audiooutput' } as MediaDeviceInfo)
    const devices = navigator.mediaDevices
    const enumerate = devices.enumerateDevices.bind(devices)
    let present = true
    devices.enumerateDevices = async () => [
      ...(await enumerate()).filter(device => device.kind !== 'audiooutput'),
      output('default', 'System default'),
      ...(present ? [output(id, 'USB broadcast interface')] : []),
    ]
    const routes = new WeakMap<HTMLMediaElement, string>()
    const selected: string[] = []
    Object.defineProperty(HTMLMediaElement.prototype, 'sinkId', {
      configurable: true, get(this: HTMLMediaElement) { return routes.get(this) ?? '' },
    })
    HTMLMediaElement.prototype.setSinkId = async function (deviceId: string) {
      selected.push(deviceId)
      if (!present || deviceId !== id) throw new DOMException('Unknown output', 'NotFoundError')
      routes.set(this, deviceId)
    }
    const play = HTMLMediaElement.prototype.play
    let player: HTMLMediaElement | undefined
    let monitor: AudioContext | undefined
    let analyser: AnalyserNode | undefined
    HTMLMediaElement.prototype.play = function () {
      if (routes.get(this) === id && this.srcObject instanceof MediaStream) {
        player = this
        void monitor?.close()
        // Measure without an output device, as the tones do. In the pinned
        // Linux image, one more output-backed AudioContext in any of the three
        // pages here left the broadcast player failing with MEDIA_ERR_DECODE
        // before it played a sample, most likely because the browser's audio
        // service caps the output streams it opens across every page.
        monitor = new AudioContext({ sinkId: { type: 'none' } } as AudioContextOptions)
        analyser = monitor.createAnalyser()
        analyser.fftSize = 8192
        analyser.smoothingTimeConstant = 0
        monitor.createMediaStreamSource(this.srcObject).connect(analyser)
        void monitor.resume()
      }
      return play.call(this)
    }
    const instrument: BroadcastAudioTestOutput = {
      selected,
      unplug() { present = false; devices.dispatchEvent(new Event('devicechange')) },
      read() {
        const stream = player?.srcObject as MediaStream | null
        const bands = new Float32Array(analyser?.frequencyBinCount ?? 0)
        analyser?.getFloatFrequencyData(bands)
        function level(hz: number) {
          if (!monitor || !analyser) return -Infinity
          const bin = Math.round(hz * analyser.fftSize / monitor.sampleRate)
          return Math.max(...bands.subarray(bin - 1, bin + 2))
        }
        return { attached: !!stream, videoTracks: stream?.getVideoTracks().length ?? 0,
          allowedMic: level(440), privateMic: level(1200), shareAudio: level(880) }
      },
    }
    Object.assign(window, { broadcastAudioOutput: instrument })
  })
}

test('moderated X Spaces audio routes only consenting microphones and stops on withdrawal or output loss', async ({ browser, baseURL }, info) => {
  test.setTimeout(90_000)
  const devices: BrowserContext[] = []
  try {
    for (let i = 0; i < 3; i++) devices.push(await newDeviceContext(browser, baseURL!))
    const [host, guest, privateGuest] = await Promise.all(devices.map(device => device.newPage())) as [Page, Page, Page]
    if (info.project.name === 'chromium') await host.setViewportSize({ width: 390, height: 844 })
    await Promise.all([
      observeBroadcastAudioOutput(host),
      useBroadcastSources(guest, '#00ee00', 440, '#00ee00', 880),
      useBroadcastSources(privateGuest, '#ee0000', 1200),
    ])
    const url = await createRoom(host, baseURL!)
    for (const [page, name] of [[host, 'Ada'], [guest, 'Bob'], [privateGuest, 'Casey']] as const) {
      await open(page, url, name)
      await join(page)
      await openCall(page)
    }
    await openMeetingPanel(host)
    await host.locator('#meetingModeToggle').click()
    for (const name of ['Bob', 'Casey']) {
      await host.locator('#meetingPeople .hostRow', { hasText: name }).getByRole('button', { name: 'Make speaker' }).click()
    }
    await host.getByRole('button', { name: 'Close Run as a meeting' }).click()
    await Promise.all([turnOnMedia(guest), turnOnMedia(privateGuest)])
    await guest.locator('#toggleScreen').click()
    await expect(host.getByRole('button', { name: 'Expand screen share from Bob', exact: true })).toBeVisible()
    await expect.poll(() => host.locator('audio[data-track]').count()).toBeGreaterThanOrEqual(3)

    const notice = (page: Page) => page.locator('#deviceControls [data-broadcast-notice]')
    const read = () => host.evaluate(() => (window as unknown as { broadcastAudioOutput: BroadcastAudioTestOutput }).broadcastAudioOutput.read())
    async function start(capture = false) {
      await chooseCallMore(host, 'Room mixer…')
      await host.getByRole('button', { name: 'Prepare X Spaces audio…' }).click()
      const request = host.getByRole('dialog', { name: 'Prepare X Spaces audio', exact: true })
      await request.getByRole('textbox').fill('https://twitter.com/i/spaces/1abcDeFg?s=20')
      await request.getByRole('button', { name: 'Ask for permission' }).click()
      await expect(notice(guest)).toContainText('Allow microphone audio from this device in this public X Space.')
      await expect(notice(guest).getByRole('link')).toHaveAttribute('href', 'https://x.com/i/spaces/1abcDeFg')
      const openOutput = notice(host).getByRole('button', { name: 'Choose broadcast audio output…' })
      await expect(openOutput).toBeDisabled()
      await notice(guest).getByRole('button', { name: 'Allow this device' }).click()
      await notice(privateGuest).getByRole('button', { name: 'Keep this device private' }).click()
      await openOutput.click()
      const output = host.getByRole('dialog', { name: 'Send audio to X Spaces' })
      const send = output.getByRole('button', { name: 'Send audio', exact: true })
      await expect(send).toBeDisabled()
      await expect(output.locator('option')).toHaveText(['Select an audio output', 'USB broadcast interface'])
      expect(await output.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
      const back = await output.getByRole('button', { name: 'Back', exact: true }).boundingBox()
      expect((await send.boundingBox())?.y).toBe(back?.y)
      expect((await read()).attached).toBe(false)
      await output.getByRole('combobox', { name: 'Broadcast audio output' }).selectOption({ label: 'USB broadcast interface' }, { timeout: 7_000 })
      if (capture) await output.screenshot({ path: info.outputPath('select-x-spaces-output.png'), animations: 'disabled' })
      await send.click()
      await expect(notice(host)).toContainText('Sending approved microphones to the selected audio output.', { timeout: 22_000 })
      await expect.poll(async () => (await read()).allowedMic).toBeGreaterThan(-55)
      const audio = await read()
      expect(audio.attached).toBe(true)
      expect(audio.videoTracks).toBe(0)
      expect(audio.privateMic).toBeLessThan(audio.allowedMic - 20)
      expect(audio.shareAudio).toBeLessThan(audio.allowedMic - 20)
    }
    await start(true)
    const firstOutput = Date.now()
    await guest.locator('#toggleMic').click()
    await expect(guest.locator('#toggleMic')).toHaveAttribute('data-on', 'false')
    await expect.poll(async () => (await read()).allowedMic).toBeLessThan(-65)
    await guest.locator('#toggleMic').click()
    await expect.poll(async () => (await read()).allowedMic).toBeGreaterThan(-55)
    await expect.poll(async () => Date.now() - firstOutput >= 17_000 && (await read()).allowedMic > -55,
      { intervals: [1000], timeout: 22_000 }).toBe(true)
    await notice(guest).getByRole('button', { name: 'Withdraw permission' }).click()
    await expect.poll(async () => (await read()).attached).toBe(false)
    await expect(notice(host)).toBeHidden()
    await expect(notice(guest)).toBeHidden()
    await start()
    const routes = await host.evaluate(() => {
      const fixture = (window as unknown as { broadcastAudioOutput: BroadcastAudioTestOutput }).broadcastAudioOutput
      fixture.unplug()
      return fixture.selected
    })
    expect(routes).toEqual(['test-interface', 'test-interface'])
    await expect.poll(async () => (await read()).attached).toBe(false)
    await expect(notice(host)).toBeHidden()
    for (const page of [host, guest, privateGuest]) await expect(page.locator('#leaveCall')).toBeVisible()
  } finally {
    await Promise.all(devices.map(device => device.close()))
  }
})

async function decodeBroadcast(bytes: Buffer, mimeType: string) {
  const ffmpeg = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-threads', '1', '-f', mimeType.includes('/mp4') ? 'mov' : 'matroska', '-i', 'pipe:0',
    '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-f', 'f32le', 'pipe:1',
    '-map', '0:v:0', '-vf', 'scale=12:8', '-pix_fmt', 'rgb24', '-threads', '1', '-f', 'rawvideo', 'pipe:3',
  ], { stdio: ['pipe', 'pipe', 'pipe', 'pipe'] })
  const sound: Buffer[] = [], pixels: Buffer[] = [], errors: Buffer[] = []
  ffmpeg.stdout!.on('data', data => sound.push(data))
  ffmpeg.stderr!.on('data', data => errors.push(data))
  ;(ffmpeg.stdio[3] as Readable).on('data', data => pixels.push(data))
  ffmpeg.stdin!.on('error', () => {})
  const ended = once(ffmpeg, 'close')
  ffmpeg.stdin!.end(bytes)
  const [exitCode] = await ended
  expect(exitCode, Buffer.concat(errors).toString()).toBe(0)
  return { sound: Buffer.concat(sound), pixels: Buffer.concat(pixels) }
}

function toneLevel(sound: Buffer, frequency: number): number {
  let sine = 0, cosine = 0
  const samples = Math.min(16000, sound.length / 4)
  const start = sound.length / 4 - samples
  for (let i = 0; i < samples; i++) {
    const radians = 2 * Math.PI * frequency * i / 16000
    const amplitude = sound.readFloatLE((start + i) * 4)
    sine += amplitude * Math.sin(radians)
    cosine += amplitude * Math.cos(radians)
  }
  return 2 * Math.hypot(sine, cosine) / samples
}

test('moderated Go live sends consenting media and stops when a device withdraws', async ({ browser, baseURL }, info) => {
  test.skip(spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status !== 0, 'FFmpeg is needed to check the received picture and sound.')
  const destination = 'UC' + 'x'.repeat(22)
  const received: Buffer[] = []
  let mimeType = ''
  let disconnected = false
  let firstMediaAt = 0
  const ingress = createProgrammeIngress({ origin: new URL(baseURL!).origin, destination, async publish(input, mime, signal) {
    mimeType = mime
    try {
      for await (const data of input) {
        firstMediaAt ||= Date.now()
        received.push(data)
      }
    } catch (error) { if (!signal.aborted) throw error }
    finally { disconnected = signal.aborted }
  } })
  const receiver = createServer((_, response) => response.writeHead(404).end())
  receiver.on('upgrade', ingress.upgrade)
  await once(receiver.listen(0, '127.0.0.1'), 'listening')
  const receiverUrl = `ws://127.0.0.1:${(receiver.address() as AddressInfo).port}/programme`
  const devices: BrowserContext[] = []
  try {
    for (let i = 0; i < 3; i++) devices.push(await newDeviceContext(browser, baseURL!))
    const [host, guest, privateGuest] = await Promise.all(devices.map(device => device.newPage())) as [Page, Page, Page]
    const screenScene = info.project.name === 'chromium-desktop'
    if (!screenScene) await host.setViewportSize({ width: 390, height: 844 })
    await Promise.all([useBroadcastSources(guest, screenScene ? '#2828ee' : '#00ee00', 440, '#00ee00'), useBroadcastSources(privateGuest, '#ee0000', 1200)])
    const url = await createRoom(host, baseURL!)
    await open(host, url, 'Ada')
    await join(host)
    await openCall(host)
    for (const [page, name] of [[guest, 'Bob'], [privateGuest, 'Casey']] as const) {
      await open(page, url, name)
      await join(page)
      await openCall(page)
    }
    await openMeetingPanel(host)
    await host.locator('#meetingModeToggle').click()
    for (const name of ['Bob', 'Casey']) {
      await host.locator('#meetingPeople .hostRow', { hasText: name }).getByRole('button', { name: 'Make speaker' }).click()
    }
    await host.getByRole('button', { name: 'Close Run as a meeting' }).click()
    await Promise.all([turnOnMedia(guest), turnOnMedia(privateGuest)])
    await expect.poll(async () => (await host.evaluate(remotePictures)).filter(picture => picture.width > 0).length).toBeGreaterThanOrEqual(2)
    if (screenScene) {
      await guest.locator('#toggleScreen').click()
      await privateGuest.locator('#toggleScreen').click()
      await expect(host.getByRole('button', { name: 'Expand screen share from Bob', exact: true })).toBeVisible()
      await expect(host.getByRole('button', { name: 'Expand screen share from Casey', exact: true })).toBeVisible()
    }

    const notice = (page: Page) => page.locator('#deviceControls [data-broadcast-notice]')
    await chooseCallMore(host, 'Room mixer…')
    if (screenScene) {
      await host.locator('#studioSource').selectOption('room')
      const programmeScene = host.getByLabel('Programme scene', { exact: true })
      await programmeScene.selectOption({ label: 'Screen share' })
      await expect(programmeScene).toHaveValue('2')
    }
    await host.getByRole('button', { name: 'Prepare YouTube broadcast…' }).click()
    const request = host.getByRole('dialog', { name: 'Prepare YouTube broadcast' })
    await request.getByRole('textbox').fill(destination)
    await request.getByRole('button', { name: 'Ask for permission' }).click()
    await expect(notice(host).getByRole('button', { name: 'Go live…' })).toBeDisabled()
    await notice(guest).getByRole('button', { name: 'Allow this device' }).click()
    await notice(privateGuest).getByRole('button', { name: 'Keep this device private' }).click()
    await expect(notice(privateGuest)).toContainText('This device will stay private.')
    expect(received).toHaveLength(0)

    await notice(host).getByRole('button', { name: 'Go live…' }).click()
    const output = host.getByRole('dialog', { name: 'Go live' })
    expect(await output.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    const picture = output.getByRole('combobox', { name: 'Broadcast picture', exact: true })
    if (screenScene) {
      await expect(picture).toHaveValue('')
      await expect(picture.locator('option').filter({ hasText: 'Casey' })).toHaveCount(0)
      const bob = picture.locator('option').filter({ hasText: 'Bob' })
      await expect(bob).toHaveCount(1)
      await picture.selectOption((await bob.getAttribute('value'))!)
      // Stopping a share must clear the choice. A new share from the same
      // device needs a new decision, even when it is the only one available.
      await guest.locator('#toggleScreen').click()
      await expect(bob).toHaveCount(0)
      await expect(picture).toHaveValue('')
      await guest.locator('#toggleScreen').click()
      const warning = guest.getByRole('alertdialog', { name: 'Share during a broadcast?' })
      await expect(warning).toContainText(destination)
      await warning.getByRole('button', { name: 'Cancel', exact: true }).click()
      await expect(guest.locator('#toggleScreen')).toHaveAttribute('aria-pressed', 'false')
      await expect(bob).toHaveCount(0)
      await guest.locator('#toggleScreen').click()
      await warning.getByRole('button', { name: 'Share with broadcast' }).click()
      await expect(bob).toHaveCount(1)
      await expect(picture).toHaveValue('')
      await picture.selectOption((await bob.getAttribute('value'))!)
    } else await expect(picture).toHaveValue('gallery')
    await output.getByLabel('Programme receiver address').fill(receiverUrl)
    await output.getByLabel('Single-use receiver ticket').fill('mistyped-ticket')
    await output.getByRole('button', { name: 'Start broadcast' }).click()
    await expect(output.locator('#broadcastOutputError')).toContainText('single-use ticket')
    expect(received).toHaveLength(0)
    await output.getByLabel('Single-use receiver ticket').fill(ingress.issueTicket())
    await output.getByRole('button', { name: 'Start broadcast' }).click()
    await expect(notice(host)).toContainText('Sending programme to the receiver.', { timeout: 23_000 })
    await expect(notice(privateGuest)).toContainText('This device stays private.')
    await expect.poll(() => received.length, { timeout: 10_000 }).toBeGreaterThan(10)
    const { sound, pixels } = await decodeBroadcast(Buffer.concat(received), mimeType)
    expect(sound.length).toBeGreaterThan(16000 * 4)
    const allowedTone = toneLevel(sound, 440)
    expect(allowedTone).toBeGreaterThan(0.01)
    expect(toneLevel(sound, 1200)).toBeLessThan(allowedTone / 12)
    let green = 0, red = 0
    for (let offset = 0; offset < pixels.length; offset += 3) {
      const [r, g, b] = pixels.subarray(offset, offset + 3)
      if (g! > 110 && r! < 90 && b! < 90) green++
      if (r! > 110 && g! < 90 && b! < 90) red++
    }
    expect(green).toBeGreaterThan(20)
    expect(red).toBe(0)

    const firstChunks = received.length
    await expect.poll(() => firstMediaAt && Date.now() - firstMediaAt > 17_000 ? received.length : 0,
      { timeout: 21_000 }).toBeGreaterThan(firstChunks)
    expect(disconnected).toBe(false)
    await notice(guest).getByRole('button', { name: 'Withdraw permission' }).click()
    await expect.poll(() => disconnected, { timeout: 6500 }).toBe(true)
    await expect(notice(host)).toBeHidden()
    await expect(guest.locator('#leaveCall')).toBeVisible()
    await expect(privateGuest.locator('#leaveCall')).toBeVisible()
  } finally {
    await Promise.all(devices.map(device => device.close()))
    await ingress.close()
    await new Promise<void>(resolve => receiver.close(() => resolve()))
  }
})

async function startModeratedFeed(browser: Browser, baseURL: string, info: TestInfo,
  devices: BrowserContext[], destination: string, receiverUrl: string, ingress: ReturnType<typeof createProgrammeIngress>,
  connections: () => number) {
  for (let i = 0; i < 3; i++) devices.push(await newDeviceContext(browser, baseURL))
  const [host, bob, casey] = await Promise.all(devices.map(device => device.newPage())) as [Page, Page, Page]
  if (info.project.name === 'chromium') await host.setViewportSize({ width: 390, height: 844 })
  const presenters = [
    { page: bob, name: 'Bob', camera: '#2020ee', mic: 440, screen: '#ee0000', colour: 'red', screenTone: 970 },
    { page: casey, name: 'Casey', camera: '#ee20ee', mic: 660, screen: '#00ee00', colour: 'green', screenTone: 1370 },
  ] as const
  await Promise.all(presenters.map(({ page, camera, mic, screen, screenTone }) => useBroadcastSources(page, camera, mic, screen, screenTone)))
  const url = await createRoom(host, baseURL)
  for (const [page, name] of [[host, 'Ada'], [bob, 'Bob'], [casey, 'Casey']] as const) {
    await open(page, url, name)
    await join(page)
    await openCall(page)
  }
  await openMeetingPanel(host)
  await host.locator('#meetingModeToggle').click()
  for (const { name } of presenters) {
    await host.locator('#meetingPeople .hostRow', { hasText: name }).getByRole('button', { name: 'Make speaker' }).click()
  }
  await host.getByRole('button', { name: 'Close Run as a meeting' }).click()
  await Promise.all(presenters.map(({ page }) => turnOnMedia(page)))
  await expect.poll(() => host.evaluate(remotePictures).then(pictures => pictures.length)).toBeGreaterThanOrEqual(2)
  for (const { page, name } of presenters) {
    await page.locator('#toggleScreen').click()
    await expect(host.getByRole('button', { name: `Expand screen share from ${name}`, exact: true })).toBeVisible()
  }
  await expect.poll(() => host.locator('audio[data-track]').count()).toBeGreaterThanOrEqual(4)

  const notice = (page: Page) => page.locator('#deviceControls [data-broadcast-notice]')
  await chooseCallMore(host, 'Room mixer…')
  await host.locator('#studioSource').selectOption('room')
  await host.getByLabel('Programme scene', { exact: true }).selectOption({ label: 'Screen share' })
  await host.getByRole('button', { name: 'Prepare YouTube broadcast…' }).click()
  const request = host.getByRole('dialog', { name: 'Prepare YouTube broadcast', exact: true })
  await request.getByRole('textbox').fill(destination)
  await request.getByRole('button', { name: 'Ask for permission' }).click()
  for (const { page } of presenters) await notice(page).getByRole('button', { name: 'Allow this device' }).click()
  await expect(notice(host)).toContainText('2 devices have agreed.')
  await notice(host).getByRole('button', { name: 'Go live…' }).click()

  const output = host.locator('#broadcastOutput')
  await expect(output).toBeVisible()
  expect(await output.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  const picture = output.getByRole('combobox', { name: 'Broadcast picture' })
  const screenOptions = picture.locator('option[value^="screen:"]')
  await expect(screenOptions).toHaveCount(2)
  const screens = (await screenOptions.evaluateAll(options => options.map(option => {
    const { label, value } = option as HTMLOptionElement
    return { label, value }
  }))).map(option => {
    const presenter = presenters.find(({ name }) => option.label.startsWith(`Screen · ${name} · `))
    expect(presenter, option.label).toBeDefined()
    return { ...option, presenter: presenter! }
  })
  expect(screens.map(({ presenter }) => presenter.name).sort()).toEqual(['Bob', 'Casey'])
  const [first, second] = [screens[0]!, screens[1]!]
  await output.screenshot({ path: info.outputPath('go-live-picture.png'), animations: 'disabled' })

  await output.getByLabel('Programme receiver address').fill(receiverUrl)
  await output.getByLabel('Single-use receiver ticket').fill(ingress.issueTicket())
  const start = output.getByRole('button', { name: 'Start broadcast' })
  await expect(picture).toHaveValue('')
  await expect(start).toBeDisabled()
  expect(connections()).toBe(0)
  await picture.selectOption(second.value)
  await start.click()
  await expect(notice(host)).toContainText('Sending programme to the receiver.')
  await expect(notice(host)).toContainText(second.presenter.name)
  return { host, presenters, notice, output, picture, first, second }
}

test('moderated Go live switches between two approved screens, gallery and speaker on one feed', async ({ browser, baseURL }, info) => {
  test.skip(!baseURL, 'no baseURL resolved from playwright.config.ts')
  test.skip(spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status !== 0, 'FFmpeg is needed to check the received picture and sound.')
  const destination = 'UC' + 'y'.repeat(22)
  const received: Buffer[] = []
  let mimeType = ''
  let connections = 0
  let publications = 0
  let finished = false
  const ingress = createProgrammeIngress({ origin: new URL(baseURL!).origin, destination, async publish(input, mime, signal) {
    publications++
    mimeType = mime
    try {
      for await (const data of input) received.push(data)
      finished = !signal.aborted
    } catch (error) { if (!signal.aborted) throw error }
  } })
  const receiver = createServer((_, response) => response.writeHead(404).end())
  receiver.on('upgrade', (request, socket, head) => {
    connections++
    ingress.upgrade(request, socket, head)
  })
  await once(receiver.listen(0, '127.0.0.1'), 'listening')
  const receiverUrl = `ws://127.0.0.1:${(receiver.address() as AddressInfo).port}/programme`
  const devices: BrowserContext[] = []
  try {
    const { host, presenters, notice, output, picture, first, second } =
      await startModeratedFeed(browser, baseURL!, info, devices, destination, receiverUrl, ingress, () => connections)
    await expect.poll(() => received.length).toBeGreaterThan(3)

    const secondOfAudio = 16_000 * 4
    let sound = Buffer.alloc(0)
    async function checkProgramme(label: string, layout: 'screen' | 'gallery' | 'speaker' | 'unavailable', presenter?: typeof presenters[number]) {
      const lastLength = sound.length
      await expect(async () => {
        const decoded = await decodeBroadcast(Buffer.concat(received), mimeType)
        expect(decoded.sound.length).toBeGreaterThanOrEqual(lastLength + secondOfAudio)
        const frame = decoded.pixels.subarray(-12 * 8 * 3)
        const count = { red: 0, green: 0, blue: 0, magenta: 0 }
        for (let offset = 0; offset < frame.length; offset += 3) {
          const r = frame[offset]!, g = frame[offset + 1]!, b = frame[offset + 2]!
          if (r > 110 && g < 90 && b < 90) count.red++
          if (g > 110 && r < 90 && b < 90) count.green++
          if (b > 110 && r < 90 && g < 90) count.blue++
          if (r > 110 && b > 110 && g < 90) count.magenta++
        }
        if (layout === 'screen' && presenter) {
          expect(count[presenter.colour], label).toBeGreaterThan(40)
          expect(count[presenter.colour === 'red' ? 'green' : 'red'], label).toBe(0)
        } else {
          expect(count.red + count.green, label).toBe(0)
          if (layout === 'unavailable') expect(count.blue + count.magenta, label).toBe(0)
          else if (layout === 'gallery') expect(Math.min(count.blue, count.magenta), label).toBeGreaterThan(4)
          else {
            expect(Math.max(count.blue, count.magenta), label).toBeGreaterThan(40)
            expect(Math.min(count.blue, count.magenta), label).toBe(0)
          }
        }
        const micLevel = Math.min(...presenters.map(({ mic }) => toneLevel(decoded.sound, mic)))
        expect(micLevel, `${label} microphones`).toBeGreaterThan(0.01)
        for (const source of presenters) {
          const level = toneLevel(decoded.sound, source.screenTone)
          const description = `${label}: screen audio from ${source.name}`
          if (source === presenter) expect(level, description).toBeGreaterThan(0.01)
          else expect(level, description).toBeLessThan(micLevel / 12)
        }
        sound = decoded.sound
      }).toPass({ intervals: [500], timeout: 12_000 })
      expect(connections).toBe(1)
      expect(publications).toBe(1)
      expect(finished).toBe(false)
    }
    async function switchPicture(value: string, label: string) {
      await notice(host).getByRole('button', { name: 'Switch picture…', exact: true }).click()
      await picture.selectOption(value)
      await output.getByRole('button', { name: 'Switch picture', exact: true }).click()
      await expect(output).toBeHidden()
      await expect(notice(host)).toContainText(label)
    }

    await checkProgramme(second.label, 'screen', second.presenter)
    const continuityStart = sound.length - secondOfAudio / 2
    await switchPicture(first.value, first.presenter.name)
    await checkProgramme(first.label, 'screen', first.presenter)
    // Ending a selected share must leave a slate, even with another approved
    // screen available and a fresh capture on the original device.
    await notice(host).getByRole('button', { name: 'Switch picture…', exact: true }).click()
    await picture.selectOption(second.value)
    await expect(output.locator('#broadcastOutputPrivacy')).toContainText(first.presenter.name)
    await output.screenshot({ path: info.outputPath('switch-live-picture.png'), animations: 'disabled' })
    await first.presenter.page.locator('#toggleScreen').click()
    await expect(output.locator('#broadcastOutputPrivacy')).toContainText('Screen unavailable')
    await expect(picture).toHaveValue(second.value)
    await output.getByRole('button', { name: 'Back' }).click()
    await expect(notice(host)).toContainText('Screen unavailable')
    await first.presenter.page.locator('#toggleScreen').click()
    const warning = first.presenter.page.getByRole('alertdialog', { name: 'Share during a broadcast?' })
    await expect(warning).toContainText(destination)
    await checkProgramme('Capture pending', 'unavailable')
    await warning.getByRole('button', { name: 'Share with broadcast' }).click()
    await expect(host.getByRole('button', { name: `Expand screen share from ${first.presenter.name}`, exact: true })).toBeVisible()
    await checkProgramme('Screen ended', 'unavailable')
    await switchPicture('gallery', 'Gallery')
    await checkProgramme('Gallery', 'gallery')
    await switchPicture('speaker', 'Speaker')
    await checkProgramme('Speaker', 'speaker')

    // Check the decoded samples during the switches as well as in settled scenes.
    const audioWindow = secondOfAudio / 10
    for (const { name, mic } of presenters) {
      let quietest = Infinity
      for (let offset = continuityStart; offset + audioWindow <= sound.length; offset += audioWindow) {
        quietest = Math.min(quietest, toneLevel(sound.subarray(offset, offset + audioWindow), mic))
      }
      expect(quietest, `${name}'s microphone in every 100 ms window across the switches`).toBeGreaterThan(0.005)
    }
    await notice(host).getByRole('button', { name: 'Stop broadcast', exact: true }).click()
    await expect.poll(() => finished).toBe(true)
    await expect(notice(host)).toBeHidden()
    expect(connections).toBe(1)
    expect(publications).toBe(1)
  } finally {
    await Promise.all(devices.map(device => device.close()))
    await ingress.close()
    await new Promise<void>(resolve => receiver.close(() => resolve()))
  }
})

// Opt in only with a disposable local origin. No real channel or publishing key.
if (process.env.KITHMOOT_SAPFLOW_BIN) {
  test('moderated stage reaches the Sapflow audience and withdrawal clears playback', async ({ browser, baseURL }, info) => {
    test.setTimeout(180_000)
    const { disposableCertificate } = await import('./programme-certificate.js')
    const { createRequire } = await import('node:module')
    const { sapflowPublisher } = await import('../src/programme-rtmps.js')
    const sapflow = process.env.KITHMOOT_TEST_SAPFLOW_RTMPS === '1'
    const listen = process.env.KITHMOOT_TEST_SAPFLOW_LISTEN === '1'
    if (listen) expect(sapflow).toBe(true)
    const { publishProgramme } = await import('../src/programme-publisher.js')
    const { rehearseStage } = await import(new URL('../experiments/meeting-audience/stage-rehearsal.mjs', import.meta.url).href)
    interface Audience {
      end(): void
      watch(): Promise<void>
      observe(source: { colour: string; screenTone: number }): Promise<{ time: number }[]>
      load(change: () => Promise<void>): Promise<void>
      pause(): Promise<void>
      checkEnd(): Promise<number>
    }
    await rehearseStage(browser, await disposableCertificate(), async (
      options: { destination: string; streamKey: string; lowStreamKey?: string; audioStreamKey?: string; ca: Buffer }, audience: Audience,
    ) => {
      const destination = 'UC' + 'y'.repeat(22)
      let connections = 0, publications = 0, endedAt = 0
      const direct = sapflow ? sapflowPublisher(createRequire(import.meta.url)('../dist/sapflow-rtmp/kithmoot_rtmp.js').Output, options) : undefined
      const mode = direct ? (options.lowStreamKey ? 'dual' : 'single') : 'container'
      const ingress = createProgrammeIngress({ mode, origin: new URL(baseURL!).origin, destination, async publish(input, mimeType, signal) {
        publications++
        const end = () => {
          if (!endedAt) endedAt = performance.now()
          audience.end()
        }
        signal.addEventListener('abort', end, { once: true })
        try {
          if (direct) await direct(input, mimeType, signal)
          else await publishProgramme(input, { ...options, mimeType, signal })
        }
        finally { end() }
      } })
      const receiver = createServer((_, response) => response.writeHead(404).end())
      receiver.on('upgrade', (request, socket, head) => {
        connections++
        ingress.upgrade(request, socket, head)
      })
      await once(receiver.listen(0, '127.0.0.1'), 'listening')
      const receiverUrl = `ws://127.0.0.1:${(receiver.address() as AddressInfo).port}/programme`
      const devices: BrowserContext[] = []
      try {
        const { host, first, second, notice, picture, output } =
          await startModeratedFeed(browser, baseURL!, info, devices, destination, receiverUrl, ingress, () => connections)
        await audience.watch()
        const before = await audience.observe(second.presenter)
        const change = async () => {
          await notice(host).getByRole('button', { name: 'Switch picture…', exact: true }).click()
          await picture.selectOption(first.value)
          await output.getByRole('button', { name: 'Switch picture', exact: true }).click()
          await expect(notice(host)).toContainText(first.presenter.name)
        }
        await audience.load(change)
        const after = await audience.observe(first.presenter)
        after.forEach(({ time }, i) => expect(time).toBeGreaterThan(before[i]!.time))
        await audience.pause()
        expect(endedAt).toBe(0)
        const start = performance.now()
        await notice(first.presenter.page).getByRole('button', { name: 'Withdraw permission' }).click()
        const clearedAt = await audience.checkEnd()
        expect(endedAt).toBeGreaterThan(start)
        console.log(JSON.stringify({ stageToReceiverStopMs: Math.round(endedAt - start), allClearedMs: Math.round(clearedAt - start), connections, publications }))
        await expect(notice(host)).toBeHidden()
        for (const page of [first.presenter.page, second.presenter.page]) await expect(page.locator('#leaveCall')).toBeVisible()
        expect(connections).toBe(1)
        expect(publications).toBe(1)
      } finally {
        await Promise.allSettled(devices.map(device => device.close()))
        await ingress.close()
        await new Promise<void>(resolve => receiver.close(() => resolve()))
      }
    }, listen ? { withAudio: true, saveData: 5 } : {})
  })
}

test('invited stage keeps the preview private, asks again after refusal and releases a demoted speaker', async ({ browser, baseURL, browserName }, info) => {
  test.skip(browserName !== 'chromium', 'Use generated Chromium devices')
  const host = await newDeviceContext(browser, baseURL!)
  const guest = await newDeviceContext(browser, baseURL!)
  try {
    const a = await host.newPage(), b = await guest.newPage()
    const url = await createRoom(a, baseURL!)
    await joinWithMedia(a, url, 'Ada')
    await openMeetingPanel(a)
    await expect(a.locator('#startStage')).toBeVisible({ timeout: 10000 })
    await a.locator('#startStage').click()
    await expect(a.locator('#stageCount')).toContainText('1 of 16')
    await open(b, url, 'Bob')
    await join(b)
    await openCall(b)
    const mic = b.locator('#toggleMic')
    await expect(mic).toHaveClass(/meetingLocked/)
    const panel = a.locator('#meetingPeople')
    const invite = panel.getByRole('button', { name: 'Invite to stage' })
    await invite.click()
    await b.locator('#declineSeat').click()
    await expect(invite).toBeVisible()
    await expect(mic).toHaveAttribute('data-on', 'false')
    await invite.click()
    await b.setViewportSize({ width: 390, height: 844 })
    await b.locator('#reviewSeat').click()
    await b.locator('#seatCamera').click()
    await expect(b.locator('#seatVideo')).toBeVisible()
    await b.locator('#seatMic').click()
    await expect(b.locator('#seatMeter')).toBeVisible()
    await expect(mic).toHaveClass(/meetingLocked/)
    await expect(b.locator('#backstage')).toBeInViewport({ ratio: 1 })
    await b.screenshot({ path: info.outputPath('backstage.png') })
    expect(await a.evaluate(remotePictures)).toHaveLength(0)
    await panel.getByRole('button', { name: 'Cancel invitation' }).click()
    await expect(b.locator('#backstage')).not.toBeVisible()
    await expect.poll(() => b.locator('#seatVideo').evaluate(v => (v as HTMLVideoElement).srcObject === null)).toBe(true)
    await invite.click()
    await b.locator('#reviewSeat').click()
    await b.locator('#seatJoin').click()
    await expect(mic).not.toHaveClass(/meetingLocked/)
    await expect(mic).toHaveAttribute('data-on', 'false')
    await expect(b.locator('#toggleCamera')).toHaveAttribute('data-on', 'false')
    await mic.click()
    await expect(mic).toHaveAttribute('data-on', 'true')
    await expect(b.locator('#meetingNoticeText')).toHaveText('On air')
    await panel.getByRole('button', { name: 'Move to audience' }).click()
    await expect(mic).toHaveClass(/meetingLocked/)
    await expect(mic).toHaveAttribute('data-on', 'false')
    await expect(b.locator('#status')).toContainText('You are in the audience now. Your microphone was turned off.')
    await expect(a.locator('#stageCount')).toContainText('1 of 16')
    await invite.click()
    await b.locator('#reviewSeat').click()
    await b.locator('#seatJoin').click()
    await expect(mic).not.toHaveClass(/meetingLocked/)
    const bobRow = panel.locator('.hostRow', { hasText: 'Bob' })
    await b.locator('#leaveCall').click()
    await expect(b.locator('#callToggle')).toHaveText('Join call')
    await expect(bobRow).toContainText('(left the call)')
    await openCall(b)
    await expect(mic).toHaveClass(/meetingLocked/)
    // Bob's seat stayed with the connection they left. They are told that,
    // not that only speakers may talk, and the host is told they are back
    // rather than gone (#1281).
    await expect(b.locator('#meetingNoticeText')).toHaveText('Watching · Your seat is with an earlier connection. Raise your hand to be invited again.')
    await expect(mic).toHaveAttribute('title', /^Your stage seat is with an earlier connection/)
    await expect(bobRow).toContainText('(seat is with an earlier connection)')
    await expect(a.locator('#status')).toHaveText('Bob is in the call again, but their seat is still with an earlier connection. Choose Invite again to offer it to them here.')
    // Their hand reaches the host, which it did not while the seat was held.
    await b.locator('#raiseHand').click()
    await expect(bobRow.locator('.handRaised')).toBeVisible()
    // One step offers the same seat to their new connection. It is never
    // given up meanwhile, so nobody queued could take it.
    await bobRow.getByRole('button', { name: 'Invite again' }).click()
    await expect(a.locator('#status')).toHaveText('Offered Bob their seat again. The offer lasts a minute.')
    await expect(a.locator('#stageCount')).toContainText('2 of 16 seats taken · 1 awaiting a reply')
    await expect(bobRow.getByRole('button', { name: 'Invite again' })).toHaveCount(0)
    await b.locator('#reviewSeat').click()
    await b.locator('#seatJoin').click()
    await expect(mic).not.toHaveClass(/meetingLocked/)
    await expect(bobRow).not.toContainText('earlier connection')
    await expect(bobRow.locator('.handRaised')).toHaveCount(0)
    await a.locator('#meetingModeToggle').click()
    await expect(b.locator('#meetingNotice')).toBeHidden()
    await expect(mic).not.toHaveClass(/meetingLocked/)
  } finally {
    await guest.close()
    await host.close()
  }
})

test('invited stage lets a moderator offer a seat but only the guest can accept it', async ({ browser, baseURL, browserName }) => {
  test.skip(browserName !== 'chromium', 'Use generated Chromium devices')
  const host = await newDeviceContext(browser, baseURL!)
  const moderator = await newDeviceContext(browser, baseURL!)
  const guest = await newDeviceContext(browser, baseURL!)
  try {
    const a = await host.newPage(), b = await moderator.newPage(), c = await guest.newPage()
    const url = await createRoom(a, baseURL!)
    await joinWithMedia(a, url, 'Ada')
    await joinWithMedia(b, url, 'Bob')
    await openMeetingPanel(a)
    await a.locator('#startStage').click()
    await expect(b.locator('#toggleMic')).toHaveClass(/meetingLocked/)
    await a.getByRole('button', { name: 'Close Run as a meeting' }).click()
    await chooseCallMore(a, 'Room mixer…')
    await a.locator('#studioMember').selectOption({ label: 'Bob' })
    await a.locator('#studioRole').selectOption('moderator')
    await a.getByRole('button', { name: 'Apply role' }).click()
    await open(c, url, 'Casey')
    await join(c)
    await openCall(c)
    await openMeetingPanel(b)
    const row = b.locator('#meetingPeople .hostRow', { hasText: 'Casey' })
    await row.getByRole('button', { name: 'Invite to stage' }).click()
    await c.locator('#reviewSeat').click()
    await expect(c.locator('#toggleMic')).toHaveClass(/meetingLocked/)
    await c.locator('#seatJoin').click()
    await expect(row.getByRole('button', { name: 'Move to audience' })).toBeVisible()
    await expect(c.locator('#toggleMic')).not.toHaveClass(/meetingLocked/)
    await c.locator('#leaveSeat').click()
    await expect(c.locator('#toggleMic')).toHaveClass(/meetingLocked/)
    await expect(c.locator('#status')).toHaveText('You are in the audience now.')
    await expect(row.getByRole('button', { name: 'Invite to stage' })).toBeVisible()
  } finally {
    await Promise.all([host.close(), moderator.close(), guest.close()])
  }
})

test('invited stage lets the returning owner resume hosting without reopening the floor', async ({ browser, baseURL, browserName }, info) => {
  test.skip(browserName !== 'chromium', 'Use generated Chromium devices')
  const host = await newDeviceContext(browser, baseURL!)
  const speaker = await newDeviceContext(browser, baseURL!)
  const audience = await newDeviceContext(browser, baseURL!)
  try {
    const a = await host.newPage(), b = await speaker.newPage(), c = await audience.newPage()
    await a.addInitScript(INSTRUMENT)
    const url = await createRoom(a, baseURL!)
    await joinWithMedia(a, url, 'Ada')
    await openMeetingPanel(a)
    await a.locator('#startStage').click()
    await expect(a.locator('#stageCount')).toContainText('1 of 16')
    for (const [page, name] of [[b, 'Bob'], [c, 'Casey']] as const) {
      await open(page, url, name)
      await join(page)
      await openCall(page)
      await expect(page.locator('#toggleMic')).toHaveClass(/meetingLocked/)
      await expect(page.locator('#resumeStage')).toBeHidden()
    }
    const row = a.locator('#meetingPeople .hostRow', { hasText: 'Bob' })
    await row.getByRole('button', { name: 'Invite to stage' }).click()
    await b.locator('#reviewSeat').click()
    await b.locator('#seatJoin').click()
    await expect(b.locator('#toggleMic')).not.toHaveClass(/meetingLocked/)
    await b.locator('#toggleCamera').click()
    await expect(b.locator('#toggleCamera')).toHaveAttribute('data-on', 'true')
    await expect.poll(async () => (await c.evaluate(remotePictures)).length).toBeGreaterThan(0)
    await a.getByRole('button', { name: 'Close Run as a meeting' }).click()
    await a.locator('#leaveCall').click()
    await expect(a.locator('#callToggle')).toHaveText('Join call')
    await openMeetingPanel(a)
    await expect(a.locator('#toggleMic')).toHaveClass(/meetingLocked/)
    if (info.project.name === 'chromium') await a.setViewportSize({ width: 390, height: 844 })
    const resume = a.getByRole('button', { name: 'Resume hosting' })
    await expect(resume).toBeInViewport()
    await expect(a.locator('#meetingNoticeText')).toHaveText('Watching · Your seat is with an earlier connection. Resume hosting to take it back.')
    await expect(a.locator('#raiseHand')).toBeHidden()
    await expect(a.locator('#stageCount')).toContainText('2 of 16')
    await a.locator('#meetingPanel').screenshot({ path: info.outputPath('resume-hosting.png') })
    // Ada's seat is still on the old connection. If the new one sends
    // anyway, the audience is told it is a seat held elsewhere, not that the
    // host is off the stage, and is never left with a silent tile.
    expect(await a.evaluate(sendAnyway), 'the rejoined page found senders to use').toBeGreaterThan(0)
    const adaTile = c.locator('#room .participant', { hasText: 'Ada' })
    await expect(adaTile.locator('.withheldMark')).toHaveText('Seated elsewhere', { timeout: 30_000 })
    await expect(c.locator('#withheldMediaNote')).toContainText('Ada is ')
    await expect(c.locator('#withheldMediaNote')).toContainText("from a connection that doesn't hold their seat on the stage")
    await resume.click()
    await expect(resume).toBeHidden()
    // Seated again on this connection: nothing withheld, nothing said.
    await expect(adaTile.locator('.withheldMark')).toHaveCount(0)
    await expect(a.locator('#stageCount')).toContainText('2 of 16')
    await expect(a.locator('#toggleMic')).not.toHaveClass(/meetingLocked/)
    for (const id of ['toggleMic', 'toggleCamera']) await expect(a.locator('#' + id)).toHaveAttribute('data-on', 'false')
    await expect(b.locator('#toggleCamera')).toHaveAttribute('data-on', 'true')
    await expect(c.locator('#toggleMic')).toHaveClass(/meetingLocked/)
    await expect.poll(async () => (await a.evaluate(remotePictures)).length).toBeGreaterThan(0)
    await row.getByRole('button', { name: 'Move to audience' }).click()
    await expect(b.locator('#toggleCamera')).toHaveAttribute('data-on', 'false')
    await expect(b.locator('#toggleMic')).toHaveClass(/meetingLocked/)
    await expect(a.locator('#stageCount')).toContainText('1 of 16')
  } finally {
    await Promise.all([host.close(), speaker.close(), audience.close()])
  }
})
