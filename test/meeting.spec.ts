import { test, expect, type Page } from '@playwright/test'
import { createRoom, INSTRUMENT, joinWithMedia, newDeviceContext, open, openCall, remotePictures, openCallMeeting, chooseCallMore, callMoreState, join, nameCreator, openNewRoomForm, startRoom } from './browser.js'
import { collectAppDiagnostics } from './app-diagnostics.js'
import { openRoomCreationPage } from './room-creation-startup.js'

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
    await a.locator('#meetingPeople').getByRole('button', { name: 'Move to audience', exact: true }).click()
    await expect(b.locator('#toggleMic')).toHaveClass(/meetingLocked/)
    await expect(b.locator('#toggleCamera')).toHaveAttribute('data-on', 'false')
    await expect.poll(async () => (await a.evaluate(remotePictures)).length).toBe(0)
  } finally {
    await aContext.close()
    await bContext.close()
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

    await b.getByRole('button', { name: 'Moderation', exact: true }).click()
    const casey = b.locator('#meetingPeople .hostRow', { hasText: 'Casey' })
    await casey.getByRole('button', { name: 'Make speaker' }).click()
    await expect(c.locator('#toggleMic')).not.toHaveClass(/meetingLocked/)
    await expect(casey.getByRole('button', { name: 'Move to audience' })).toBeVisible()
  } finally {
    await Promise.all([aContext.close(), bContext.close(), cContext.close()])
  }
})
