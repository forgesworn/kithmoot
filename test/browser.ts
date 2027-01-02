import { expect, test, type Browser, type BrowserContextOptions, type BrowserContext, type Page } from '@playwright/test'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { openRoomUrl, sameRoomLink, withRelays, testRelays } from './relays.js'
import { openRoomCreationPage } from './room-creation-startup.js'

/** The companion relay's port, and the two addresses built from it. See the
 *  comment above `TEST_RELAY_PORT` in relays.ts for how the port is chosen;
 *  re-exported here because most specs already import from this file. */
export { TEST_RELAY_PORT, TEST_RELAY_WS, TEST_RELAY_HTTP } from './relays.js'

/** Explicit opt-in for synthetic uploads to local fixtures only. */
export async function allowTestFileStorage(page: Page, origin: string): Promise<void> {
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(origin).hostname)) throw new Error('File fixture must stay local')
  await openSettings(page, 'Privacy')
  const details = page.locator('#privacyDeviceDetails')
  if (!(await details.evaluate(element => (element as HTMLDetailsElement).open))) await details.locator('summary').first().click()
  await page.locator('#privacyFiles').click()
  await expect(page.locator('#settingsTitle')).toHaveText('Where files go')
  await page.getByRole('radio', { name: 'My own server' }).check()
  await page.locator('#attachServer').fill(origin)
  // The app asks a server whether it takes files before using it. That is
  // answered here, so what a spec counts or holds at `/upload` is an upload.
  const uploads = `${new URL(origin).origin}/upload`
  await page.route(uploads, route => route.request().method() === 'HEAD' ? route.fulfill({ status: 200, body: '' }) : route.fallback())
  await page.locator('#saveFileStorage').click()
  await expect(page.locator('#fileOwnCheck')).toHaveText(`Files you send go to ${new URL(origin).host}.`)
  await page.unroute(uploads)
  await closeSettings(page)
}

/** The form for a file that is already on Wildbloom: + is a menu once the
 *  device has its own server (see `allowTestFileStorage`), and this picks
 *  the second item. */
export async function openWildbloomAttach(page: Page): Promise<void> {
  await page.locator('#attachToggle').click()
  await page.getByRole('menuitem', { name: 'File already on Wildbloom…' }).click()
  await expect(page.locator('#attachPanel')).toBeVisible()
  await expect(page.locator('#attachEvent')).toBeVisible()
}

/**
 * What the browser acceptance specs share: how to reach every peer
 * connection the app builds, how to read a remote picture off its pixels,
 * and how to drive the app's own controls. Extracted from media.spec.ts so
 * a soak test - the one question that file never asks, whether a call that
 * came up stays up - measures with exactly the same instruments.
 */

/**
 * A microphone that is never silent: every audio `getUserMedia` returns a
 * steady tone from an oscillator, video untouched.
 *
 * Chromium's fake microphone is supposed to emit a tone, and on macOS it
 * sometimes emits silence instead - present, `live`, unmuted, and empty -
 * at the `getUserMedia` level with no application code anywhere near it.
 * media.spec.ts gates its sound assertions on measuring that; a spec whose
 * whole point is that an agent HEARS somebody cannot gate it away, so it
 * brings its own sound.
 */
export const SYNTHETIC_MIC = () => {
  const native = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
  navigator.mediaDevices.getUserMedia = async (constraints?: MediaStreamConstraints) => {
    if (!constraints?.audio) return native(constraints)
    const ctx = new AudioContext()
    await ctx.resume().catch(() => {})
    const osc = ctx.createOscillator()
    osc.frequency.value = 440
    const gain = ctx.createGain()
    gain.gain.value = 0.3
    const dest = ctx.createMediaStreamDestination()
    osc.connect(gain).connect(dest)
    osc.start()
    const stream = dest.stream
    if (constraints.video) for (const t of (await native({ video: constraints.video })).getVideoTracks()) stream.addTrack(t)
    ;(window as unknown as { __syntheticMic: unknown }).__syntheticMic = { ctx, osc, gain, stream }
    return stream
  }
}

declare global {
  interface Window {
    __performancePresenter?: 1 | 2
    __syntheticPresentation?: {
      trackId: string
      drawnFrames: number
      lastDrawAtMs: number
      maxGapMs: number
      maxGapEndedAtMs: number | null
      pauseUntilMs: number
      resumedAtMs: number | null
    }
  }
}

/** Synthetic presentation only: tests never capture the machine's desktop. */
export const SYNTHETIC_SCREEN = () => {
  navigator.mediaDevices.getDisplayMedia = async () => {
    const canvas = document.createElement('canvas'); canvas.width = 1600; canvas.height = 900
    const ctx = canvas.getContext('2d')!
    const source: NonNullable<Window['__syntheticPresentation']> = {
      trackId: '',
      drawnFrames: 0,
      lastDrawAtMs: 0,
      maxGapMs: 0,
      maxGapEndedAtMs: null,
      pauseUntilMs: 0,
      resumedAtMs: null,
    }
    const draw = () => {
      const now = performance.now()
      if (now < source.pauseUntilMs) return
      ctx.fillStyle = '#123047'; ctx.fillRect(0, 0, 1600, 900)
      ctx.fillStyle = '#fff'; ctx.font = '70px sans-serif'; ctx.fillText('Synthetic workshop presentation', 65, 150)
      ctx.fillStyle = '#efb64c'; ctx.fillRect((source.drawnFrames * 7) % 1300, 300, 250, 350)
      ctx.fillStyle = '#65dfba'; ctx.fillRect(1500, 0, 100, 900)
      // The two-share performance workload checks decoded pixels against
      // the named tile. The top four bits identify the source, the rest
      // advance with each draw. Leave the ordinary fixture unchanged.
      if (window.__performancePresenter) {
        const word = (window.__performancePresenter === 1 ? 0xa000 : 0x5000) | (source.drawnFrames & 0xfff)
        for (let bit = 0; bit < 16; bit++) {
          ctx.fillStyle = word & (1 << bit) ? '#fff' : '#000'
          ctx.fillRect(100 * bit, 800, 100, 100)
        }
      }
      const gapMs = now - source.lastDrawAtMs
      if (source.drawnFrames > 0 && gapMs > source.maxGapMs) {
        source.maxGapMs = gapMs
        source.maxGapEndedAtMs = now
      }
      if (source.pauseUntilMs > 0) source.resumedAtMs ??= now
      source.drawnFrames++
      source.lastDrawAtMs = now
    }
    draw(); const timer = setInterval(draw, 80)
    const stream = canvas.captureStream(12)
    const track = stream.getVideoTracks()[0]!
    source.trackId = track.id
    window.__syntheticPresentation = source
    const stop = track.stop.bind(track)
    track.stop = () => {
      clearInterval(timer)
      if (window.__syntheticPresentation === source) delete window.__syntheticPresentation
      stop()
    }
    // A canvas capture has no `displaySurface`, and a share with no hint is
    // treated as one that may show KithMoot itself, which withholds its own
    // preview (`mayShowItself`, app/src/self-mirror-guard.ts). These stand
    // for a shared tab, so they say so.
    { const settings = track.getSettings.bind(track); track.getSettings = () => ({ ...settings(), displaySurface: 'browser' }) as MediaTrackSettings }
    return stream
  }
}


/**
 * The same synthetic presentation, with sound: a canvas capture combined
 * with a WebAudio oscillator tapped through a `MediaStreamDestination`, the
 * same trick `SYNTHETIC_MIC` uses for the microphone.
 *
 * Chromium's fake desktop capture - `--auto-select-desktop-capture-source` -
 * picks a video source only, so a spec proving a shared tab's sound actually
 * reaches the far end has to bring its own audio track rather than rely on
 * the fake picker to produce one. Register this AFTER `SYNTHETIC_SCREEN` (or
 * instead of it) on a context: `addInitScript` runs registered scripts in
 * order, so the later assignment to `getDisplayMedia` wins.
 */
export const SYNTHETIC_SCREEN_WITH_AUDIO = () => {
  navigator.mediaDevices.getDisplayMedia = async () => {
    const canvas = document.createElement('canvas'); canvas.width = 1600; canvas.height = 900
    const ctx = canvas.getContext('2d')!
    let frame = 0
    const draw = () => {
      ctx.fillStyle = '#123047'; ctx.fillRect(0, 0, 1600, 900)
      ctx.fillStyle = '#fff'; ctx.font = '70px sans-serif'; ctx.fillText('Synthetic workshop presentation', 65, 150)
      ctx.fillStyle = '#efb64c'; ctx.fillRect((frame++ * 7) % 1300, 300, 250, 350)
      ctx.fillStyle = '#65dfba'; ctx.fillRect(1500, 0, 100, 900)
    }
    draw(); const timer = setInterval(draw, 80)
    const videoTrack = canvas.captureStream(12).getVideoTracks()[0]!
    const stopVideo = videoTrack.stop.bind(videoTrack)
    videoTrack.stop = () => { clearInterval(timer); stopVideo() }
    // A canvas capture has no `displaySurface`, and a share with no hint is
    // treated as one that may show KithMoot itself, which withholds its own
    // preview (`mayShowItself`, app/src/self-mirror-guard.ts). These stand
    // for a shared tab, so they say so.
    { const settings = videoTrack.getSettings.bind(videoTrack); videoTrack.getSettings = () => ({ ...settings(), displaySurface: 'browser' }) as MediaTrackSettings }

    const audioCtx = new AudioContext()
    await audioCtx.resume().catch(() => {})
    const osc = audioCtx.createOscillator()
    osc.frequency.value = 660
    const gain = audioCtx.createGain()
    gain.gain.value = 0.3
    const dest = audioCtx.createMediaStreamDestination()
    osc.connect(gain).connect(dest)
    osc.start()
    const audioTrack = dest.stream.getAudioTracks()[0]!
    const stopAudio = audioTrack.stop.bind(audioTrack)
    audioTrack.stop = () => { osc.stop(); audioCtx.close().catch(() => {}); stopAudio() }

    return new MediaStream([videoTrack, audioTrack])
  }
}

/** Reaches every RTCPeerConnection the app builds without the app having to
 *  expose one. Installed before any page script runs. */
export const INSTRUMENT = () => {
  const win = window as unknown as { __pcs: RTCPeerConnection[]; __observePeer?: (pc: RTCPeerConnection) => void }
  win.__pcs = []
  const Original = window.RTCPeerConnection
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  window.RTCPeerConnection = class extends Original {
    constructor(...args: any[]) {
      super(...(args as [RTCConfiguration?]))
      win.__pcs.push(this)
      win.__observePeer?.(this)
    }
  } as unknown as typeof RTCPeerConnection
}

/** Inbound receive statistics, summed across every connection this device
 *  holds - the mesh is one connection per remote device, and the question
 *  here is only ever "is anything arriving". */
export const inbound = async () => {
  const win = window as unknown as { __pcs: RTCPeerConnection[] }
  let framesDecoded = 0
  let audioEnergy = 0
  let videoStreams = 0
  for (const pc of win.__pcs ?? []) {
    let report: RTCStatsReport
    try {
      report = await pc.getStats()
    } catch {
      continue
    }
    report.forEach((r) => {
      if (r.type !== 'inbound-rtp') return
      if (r.kind === 'video') {
        videoStreams++
        framesDecoded += r.framesDecoded ?? 0
      } else {
        audioEnergy += r.totalAudioEnergy ?? 0
      }
    })
  }
  return { framesDecoded, audioEnergy, videoStreams }
}

/** Every remote `<video>` in the room, with the picture it is currently
 *  showing reduced to a mean and a spread. A tile that never got a track has
 *  no element at all; one showing a black frame has a spread near zero. */
export const remotePictures = () => {
  const out: { width: number; height: number; mean: number; spread: number; hash: number }[] = []
  for (const tile of Array.from(document.querySelectorAll('#room .participant'))) {
    if ((tile.querySelector('h3')?.textContent ?? '').includes('(you)')) continue
    for (const video of Array.from(tile.querySelectorAll('video'))) {
      if (!video.videoWidth || !video.videoHeight) continue
      const canvas = document.createElement('canvas')
      canvas.width = 96
      canvas.height = 72
      const ctx = canvas.getContext('2d')!
      ctx.drawImage(video, 0, 0, 96, 72)
      const data = ctx.getImageData(0, 0, 96, 72).data
      let sum = 0
      let sumSquares = 0
      let count = 0
      let hash = 0
      for (let p = 0; p < data.length; p += 4) {
        const luminance = data[p]! * 0.299 + data[p + 1]! * 0.587 + data[p + 2]! * 0.114
        sum += luminance
        sumSquares += luminance * luminance
        count++
        hash = (hash * 31 + (luminance | 0)) >>> 0
      }
      const mean = sum / count
      out.push({
        width: video.videoWidth,
        height: video.videoHeight,
        mean,
        spread: Math.sqrt(Math.max(0, sumSquares / count - mean * mean)),
        hash,
      })
    }
  }
  return out
}

/**
 * Does this browser's fake microphone actually make a sound?
 *
 * It is supposed to: `--use-fake-device-for-media-stream` feeds a tone.
 * On macOS it sometimes stops - the device is present, `live` and unmuted,
 * and emits pure silence, at the `getUserMedia` level with no application
 * code anywhere near it. Every audio assertion below then fails for a reason
 * that has nothing to do with this project, and reads exactly like the bug
 * they exist to catch.
 *
 * So they are gated on this, and the gate is a real measurement rather than
 * an assumption: if the source is silent the audio checks are skipped with a
 * note saying why, and the video and roster checks carry on regardless. It
 * never makes a failing audio path look like a passing one - silence
 * downstream is only excused when silence upstream has been demonstrated.
 */
export const fakeMicMakesSound = async () => {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
  const ctx = new AudioContext()
  if (ctx.state === 'suspended') await ctx.resume().catch(() => {})
  const analyser = ctx.createAnalyser()
  analyser.fftSize = 2048
  ctx.createMediaStreamSource(stream).connect(analyser)
  const buffer = new Float32Array(analyser.fftSize)
  let peak = 0
  const started = performance.now()
  while (performance.now() - started < 2000) {
    analyser.getFloatTimeDomainData(buffer)
    for (const sample of buffer) peak = Math.max(peak, Math.abs(sample))
    if (peak > 0.001) break
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  for (const track of stream.getTracks()) track.stop()
  await ctx.close().catch(() => {})
  return peak > 0.001
}

/** Remote `<audio>` elements that are actually wired to a stream. Zero of
 *  these is precisely what the silent room looked like. */
export const remoteAudioCount = () =>
  Array.from(document.querySelectorAll('#room .participant audio')).filter(
    (el) => (el as HTMLAudioElement).srcObject !== null,
  ).length

/** Starts a pairing exchange on the page that will host it. That page must
 *  stay put afterwards: closing or navigating retires the code, and it is
 *  the page that answers the request with a device credential. The caller
 *  approves its in-app dialog while the second device opens the link. */
export async function offerPairing(page: Page): Promise<string> {
  // The pass for a second device is offered from inside the room now, out of
  // the sheet that holds everything which is not the conversation. A page
  // still at the door has no `#addDevice` to click.
  await openRoomInfoPage(page, 'Use your phone here too')
  await page.locator('#addDevice').click()
  const pairUrl = await page.locator('#pairUrl').inputValue()
  expect(pairUrl, 'add device did not produce a pairing URL').toContain('#')
  // Shut the sheet again. It is a modal dialog, so leaving it open makes
  // the rest of the page inert - and what a person does after taking a
  // pairing link is go back to the room.
  await page.locator('#roomSheetClose').click()
  await expect(page.locator('#roomSheet')).toHaveJSProperty('open', false)
  return pairUrl
}

/**
 * The room's details: everything that is not the conversation. The room's
 * own link, the pass for a second device, who is here, the conversations,
 * the admin controls, the bug report.
 *
 * It is a sheet now rather than a drawer on the page, because a message
 * screen shows a header, the messages and the box to type in and nothing
 * else. Anything reaching for one of those controls opens the sheet itself
 * rather than assuming it is already open.
 */
export async function openRoomDetails(page: Page): Promise<void> {
  const sheet = page.locator('#roomSheet')
  if (!(await sheet.evaluate((el) => (el as HTMLDialogElement).open))) {
    // The room's name is the control that opens it (the ⋯ beside it is a menu
    // of verbs now, and Room info is only the first of them).
    await page.locator('#roomIdentity').click()
  }
  await expect(sheet).toHaveJSProperty('open', true)
  // Room info is a panel with subpages. This is its first page, wherever it
  // was left.
  if ((await sheet.getAttribute('data-page')) !== 'main') {
    if (await page.locator('#roomInfoBack').isVisible()) await page.locator('#roomInfoBack').click()
    await expect(sheet).toHaveAttribute('data-page', 'main')
  }
}

/** The pages of Room info that hold what the old long sheet held. */
export type RoomInfoPage = 'Conversations' | 'Invite link' | 'Notifications' | 'Privacy and connection' | 'Name and picture' | 'Use your phone here too' | 'How you appear' | 'Contact cards'

/** One subpage of Room info, opened from its first page by its row. */
export async function openRoomInfoPage(page: Page, name: RoomInfoPage): Promise<void> {
  // A click can be lost to a re-render of the sheet; retry it until the page opens.
  await expect(async () => {
    await openRoomDetails(page)
    await page.locator('#roomSheet .infoRow', { has: page.locator('.infoRowTitle', { hasText: new RegExp(`^${name}$`) }) }).click({ timeout: 5_000 })
    await expect(page.locator('#roomSheetTitle')).toHaveText(name, { timeout: 3_000 })
  }).toPass({ timeout: 20_000 })
}

/** In the sender picker: choose the room by its name and send the invite. The
 *  picker closes when the invite has gone. */
export async function chooseInviteRoom(page: Page, roomName: string): Promise<void> {
  const picker = page.locator('#inviteToRoom')
  await expect(picker).toBeVisible()
  await picker.getByRole('radio', { name: new RegExp(`^${roomName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`) }).check()
  await picker.getByRole('button', { name: 'Send invite', exact: true }).click()
  await expect(picker).toBeHidden()
}

/** One member of the room, opened in Room info's list: what can be done with
 *  them (volume, message, invite, the word check) shows once it is open. */
export async function openMember(page: Page, name: string | RegExp): Promise<import('@playwright/test').Locator> {
  await openRoomDetails(page)
  const row = page.locator('#sheetRoster .rosterRow', { hasText: name }).first()
  await expect(row).toBeVisible()
  if (!(await row.evaluate(el => (el as HTMLDetailsElement).open))) await row.locator('summary').click()
  await expect(row).toHaveJSProperty('open', true)
  return row
}

/** Leave the room, through the confirm. With `tidy` the box is ticked, and the
 *  tidy-up steps are what comes next (the caller runs or closes them). */
export async function leaveRoom(page: Page, { tidy = false }: { tidy?: boolean } = {}): Promise<void> {
  await page.evaluate(() => (document.getElementById('leave') as HTMLButtonElement).click())
  const confirm = page.locator('#actionDialog')
  await expect(confirm).toBeVisible()
  if (tidy) await confirm.getByLabel('Also ask relays and the file server to delete what I left').check()
  await confirm.getByRole('button', { name: 'Leave', exact: true }).click()
}

/** The pages of Settings. */
export type SettingsPage = 'Account' | 'Profile' | 'Notifications' | 'Messages' | 'Display' | 'Privacy' | 'Calls' | 'Relays' | 'Keyboard shortcuts' | 'Updates' | 'About and help'

/** Settings, on the page named (or its list). It is the main pane, one click
 *  from the rail; a row that opens a dialog (Profile, Keyboard shortcuts) has no
 *  page, so those stay on the list. */
export async function openSettings(page: Page, name?: SettingsPage): Promise<void> {
  const pane = page.locator('#settingsPane')
  // The first press can land before the page has wired the rail, so it is repeated until the pane is there.
  await expect(async () => {
    if (!(await pane.isVisible())) await page.locator('#openAppSettings').evaluate(button => (button as HTMLButtonElement).click())
    await expect(pane).toBeVisible({ timeout: 1_000 })
  }).toPass({ timeout: 30_000 })
  // A page under Calls or Privacy takes more than one Back to reach the list.
  for (let step = 0; step < 4 && (await pane.getAttribute('data-page')) !== 'main'; step++) await page.locator('#settingsBack').click()
  await expect(pane).toHaveAttribute('data-page', 'main')
  if (name && !['Profile', 'Keyboard shortcuts', 'Updates'].includes(name)) {
    await pane.locator('.infoRow', { has: page.locator('.infoRowTitle', { hasText: new RegExp(`^${name}$`) }) }).click()
    await expect(page.locator('#settingsTitle')).toHaveText(name)
  }
}

/** A page under Calls (the row on Calls that opens it). */
export type CallSettingsPage = 'Your KithMoot node' | 'Your Spry node' | 'Relay server' | 'Public call relays' | 'STUN settings'

/** Settings › Calls › the page named. */
export async function openCallSettings(page: Page, name: CallSettingsPage): Promise<void> {
  await openSettings(page, 'Calls')
  await page.locator('#settingsPane').locator('.infoRow', { has: page.locator('.infoRowTitle', { hasText: new RegExp(`^${name}$`) }) }).click()
  await expect(page.locator('#settingsTitle')).toHaveText(name)
}

/** Out of Settings, back to the chats and the room that was open. */
export async function closeSettings(page: Page): Promise<void> {
  await page.locator('#railChats').evaluate(button => (button as HTMLButtonElement).click())
  await expect(page.locator('#settingsPane')).toBeHidden()
}

/** Profile pictures and names, the dialog Settings opens from its Profile row. */
export async function openProfileSettings(page: Page): Promise<void> {
  await openSettings(page)
  await page.locator('#appProfileSettings').click()
  await expect(page.locator('#profileSettings')).toBeVisible()
}

/** Done with that dialog, and out of Settings. */
export async function closeProfileSettings(page: Page): Promise<void> {
  await page.locator('#profileSettingsClose').click()
  await expect(page.locator('#profileSettings')).toBeHidden()
  await closeSettings(page)
}

/** Text size, chosen in Settings and left there. */
export async function setTextSize(page: Page, size: 'Standard' | 'Large' | 'Huge'): Promise<void> {
  await openSettings(page, 'Display')
  await page.locator('#settingsPane').getByRole('radio', { name: size }).check()
  await closeSettings(page)
}

/** The room's ⋯ menu, open. Idempotent. */
export async function openRoomMenu(page: Page): Promise<void> {
  const menu = page.locator('#roomMoreMenu')
  if (!(await menu.evaluate(el => el.matches(':popover-open')))) await page.locator('#roomMenu').click()
  await expect(menu).toBeVisible()
}

/** Choose an item from the room's ⋯ menu by its name, opening the menu first. */
export async function roomMenuItem(page: Page, name: string | RegExp): Promise<void> {
  await openRoomMenu(page)
  await page.locator('#roomMoreMenu').getByRole('menuitem', { name, exact: typeof name === 'string' }).click()
}

/** The Invite sheet, from the menu or, with `qr`, from the empty room's own
 *  "Show QR code" where that is on screen, else the sheet's QR summary. */
export async function openInvite(page: Page, { qr = false }: { qr?: boolean } = {}): Promise<void> {
  if (qr && await page.locator('#emptyShowQr').isVisible()) await page.locator('#emptyShowQr').click()
  else {
    await roomMenuItem(page, 'Invite people…')
    if (qr) {
      await expect(page.locator('#inviteDialog')).toHaveJSProperty('open', true)
      await page.locator('#shareQrDetails > summary').click()
    }
  }
  await expect(page.locator('#inviteDialog')).toHaveJSProperty('open', true)
}

/** Message search: the header's icon, or the menu where the header has none. */
export async function openRoomSearch(page: Page): Promise<void> {
  if (await page.locator('#chatSearch').isVisible()) await page.locator('#chatSearch').click()
  else await roomMenuItem(page, 'Search in room')
  await expect(page.locator('#conversationSearch')).toBeVisible()
}

/** Open the active room's board from its chat header. */
export async function openRoomBoard(page: Page): Promise<void> {
  // Under 600 px the room's bar keeps one line and Board is an item of its ⋯.
  if (await page.evaluate(() => matchMedia('(max-width: 599px)').matches)) await roomMenuItem(page, 'Board')
  else await page.getByRole('button', { name: 'Room board', exact: true }).click()
  await expect(page.locator('#roomArea #roomBoardPanel')).toBeVisible()
  await expect(page.locator('#roomBoardButton')).toHaveAttribute('aria-expanded', 'true')
}

/** From the room's board back to the room's conversation. */
export async function closeRoomBoard(page: Page): Promise<void> {
  await page.locator('#roomBoardBack').click()
  await expect(page.locator('#roomArea')).toBeVisible()
  await expect(page.locator('#roomBoardPanel')).toBeHidden()
}

/** From Boards back to the room that is open, by the rail. */
export async function backToRoom(page: Page): Promise<void> {
  await page.locator('#railChats').click()
  await expect(page.locator('#roomArea')).toBeVisible()
}

/** A person's own boards, opened with a room open: Your own boards, under
 *  the other tabs of Boards. The room is not offered any of them. */
export async function openRoomBoards(page: Page): Promise<void> {
  await openBoardsDestination(page)
  await page.locator('#workspaceWorkTab').click()
  await page.locator('#workspaceBoardsOpen').click()
  await expect(page.locator('#boardsPanel')).toBeVisible()
}

/** The room's tasks panel, the way these specs always reached it: through
 *  Boards, whose All tab has the tasks of the room that is open. */
export async function openRoomTasks(page: Page): Promise<void> {
  await openBoardsDestination(page)
  await page.locator('#workspaceWorkTab').click()
  await page.getByRole('button', { name: 'Current room tasks', exact: true }).click()
  await expect(page.locator('#assignmentPanel')).toBeVisible()
}

/** Move to one of the room's conversations. Picking one closes the sheet it
 *  was picked in, which is what makes it a switcher rather than a tab row. */
export async function goToConversation(page: Page, name: string): Promise<void> {
  await openRoomInfoPage(page, 'Conversations')
  await page.locator('#channelBar button', { hasText: name }).click()
  await expect(page.locator('#roomSheet')).toHaveJSProperty('open', false)
}

/**
 * Up to the door and no further: a room link opened and a name typed, with
 * the way in ready to click. The caller decides when this device actually
 * goes in, because that is what decides who is listening when.
 *
 * There is nothing else to do out here. The camera and microphone buttons
 * are not on the entry page: the rebuilt page shows nothing that is not the
 * conversation until there is a conversation, so they arrive with the room.
 */
export async function open(page: Page, url: string, name: string): Promise<void> {
  const remembered = async () => page.evaluate(() => localStorage.getItem('kithmoot.name'))
  // A signed-in creator whose profile has a name was never asked for one, so
  // nothing is remembered to compare: only a name that was typed can differ.
  const sameName = async () => {
    const typed = await remembered()
    if (typed !== null) expect(typed, 'createRoom(page, …, name) was called with a different creator name; pass it').toBe(name)
  }
  // The page is already in this room (the creator, who goes straight in).
  // The same room, and the same query too: a link with a query of its own (a call profile) is a reload.
  if (await page.locator('#roomArea').isVisible() && sameRoomLink(page.url(), url) && new URL(page.url()).search === new URL(url).search) { await sameName(); return }
  await openRoomUrl(page, url)
  await expect(page.locator('#roomArea:visible, #displayName:visible, #joinVisitor:visible').first()).toBeVisible({ timeout: 60_000 })
  // A room this device has joined opens itself.
  if (await page.locator('#roomArea').isVisible()) { await sameName(); return }
  // A browser with a Nostr extension offers the extension first; these specs
  // are about going in under a name, which is the step down under it.
  const field = page.locator('#displayName')
  if (!await field.isVisible() && /extension/.test(await page.locator('#join').innerText())) await page.locator('#joinVisitor').click()
  await field.fill(name)
  await expect(page.locator('#join')).toBeVisible({ timeout: 60_000 })
  await expect(page.locator('#join')).toBeEnabled({ timeout: 60_000 })
}

export async function newDeviceContext(browser: Browser, baseURL: string, options?: BrowserContextOptions): Promise<BrowserContext> {
  // Manually created contexts do not inherit Playwright's fixture storage.
  // Honour the suite's saved device preferences, with explicit fresh-device
  // storage taking precedence (for example, the default mic-on-join tests).
  const context = await browser.newContext({ storageState: test.info().project.use.storageState, ...options })
  // Playwright's Firefox has no camera or microphone permission to grant -
  // it throws "Unknown permission: camera" - and the specs that run there
  // put nobody on camera, so there is nothing to grant. The other browsers
  // still get the grant, because the media specs need it.
  if (browser.browserType().name() !== 'firefox') {
    await context.grantPermissions(['camera', 'microphone'], { origin: new URL(baseURL).origin })
  }
  const relays = testRelays()
  if (relays) await context.addInitScript(urls => {
    if (!localStorage.getItem('kithmoot.relays.v1')) localStorage.setItem('kithmoot.relays.v1', JSON.stringify({ default: urls.map(url => ({ url, read: true, write: true })) }))
  }, relays)
  await context.addInitScript(INSTRUMENT)
  await context.addInitScript(SYNTHETIC_SCREEN)
  // A call somebody else started rings as a banner pinned over the top of the
  // window (calm shell, stage 5). The specs that use these devices join calls
  // by the header's button, which the banner would cover, so these devices
  // dismiss it with Escape the moment it shows. Escape only stops the ringing
  // here; Decline would tell the caller, who would then see "<name> declined
  // the call." above the call. The ring banner's own specs (calm-shell.spec.ts,
  // call-devices.spec.ts) use plain contexts and answer or decline it.
  await context.addInitScript(() => {
    const dismiss = (): void => {
      const banner = document.getElementById('ringBanner')
      if (banner?.matches(':popover-open')) banner.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    }
    document.addEventListener('DOMContentLoaded', () => {
      new MutationObserver(dismiss).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['open', 'class', 'style'] })
      setInterval(dismiss, 250)
    })
  })
  return context
}

/** Open the New room sheet, from wherever the page is. On a first run it is
 *  the start page's own "Start a room"; once there are chats it is the New
 *  menu's first item. Either way `#roomName` and `#create` are on screen. */
export async function openNewRoomForm(page: Page): Promise<void> {
  const name = page.locator('#roomName')
  await expect(page.locator('#newRoom:visible, #newMenuButton:visible').first()).toBeVisible({ timeout: 30_000 })
  if (await name.isVisible()) return
  if (await page.locator('#newRoom').isVisible()) await page.locator('#newRoom').click()
  else {
    await page.locator('#newMenuButton').click()
    await page.locator('#newMenuRoom').click()
  }
  await expect(name).toBeVisible()
}

/** The list of chats, on screen. Below 900 px the list and the room do not
 *  share the screen, and a room is left for the list with its back arrow;
 *  wider, the list is always there. */
export async function showChats(page: Page): Promise<void> {
  // Out of Boards or People first, if that is where the page is.
  const chats = page.locator('#railChats')
  if (await chats.isVisible() && (await chats.getAttribute('aria-current')) !== 'page') await chats.click()
  const back = page.locator('#backToRooms')
  await expect(page.locator('#rooms:visible, #backToRooms:visible').first()).toBeVisible()
  if (await back.isVisible()) await back.click()
  await expect(page.locator('#rooms')).toBeVisible()
}

/** Open the Projects sheet, from the New menu. */
export async function openProjects(page: Page): Promise<void> {
  await showChats(page)
  await page.locator('#newMenuButton').click()
  await page.locator('#newMenuProjects').click()
}

/** Open the New project form, from the New menu. */
export async function openNewProject(page: Page): Promise<void> {
  await showChats(page)
  await page.locator('#newMenuButton').click()
  await page.locator('#newMenuProject').click()
}

/** The Boards destination: what needs you, and what is on the boards. It
 *  has no rail or bar button since each room has its own board, so this
 *  takes the keyboard's way there, Control or Command+3. A press that lands
 *  while a dialog is still up is ignored, so it is repeated until the pane
 *  is there, as a person would. */
export async function openBoardsDestination(page: Page): Promise<void> {
  const panel = page.locator('#workspaceWorkPanel')
  await expect(async () => {
    if (!await panel.isVisible()) await page.keyboard.press('Control+3')
    await expect(panel).toBeVisible({ timeout: 2_000 })
  }).toPass({ timeout: 30_000 })
}

/** Your own boards (the embedded boards panel) from the Boards destination. */
export async function openBoardsPanel(page: Page): Promise<void> {
  await openBoardsDestination(page)
  await page.locator('#workspaceBoardsOpen').click()
}

/** Switch to a known room from the list, whatever the window size. */
export async function switchToRoom(page: Page, name: string): Promise<void> {
  await showChats(page)
  await page.locator('#roomList').getByRole('button', { name: `Open ${name}`, exact: true }).click()
}

/** Leave the open room for the start page, as the logo in the rail does.
 *  Not needed to see the list (use `showChats`): this is the way out of a
 *  room that ends its session, and keeps a call docked. */
export async function leaveToChats(page: Page): Promise<void> {
  const logo = page.locator('#appHome')
  // Under 600 px the rail is the bottom bar and has no logo: the same handler
  // is reached by script, which is what a back-to-start gesture would be.
  if (await logo.isVisible()) await logo.click()
  else await logo.evaluate(button => (button as HTMLButtonElement).click())
  // The start page is the main pane where it shows, and the list where it is the only pane.
  await expect(page.locator('#home:visible, #rooms:visible').first()).toBeVisible()
}

/**
 * Start a room from the New room form and land in it: the creator goes
 * straight in under `name`, with no door in between. `#newRoomYourName` is
 * filled when the form asks for it (a device with no name yet). A creator
 * who has a real choice to make at the door (an account to reconnect, an
 * extension to use) sees the door instead; such specs handle it themselves.
 */
export async function startRoom(page: Page, {
  name = 'Ada', roomName, ask = false, liveAudio = false, moderated = false,
}: { name?: string; roomName?: string; ask?: boolean; liveAudio?: boolean; moderated?: boolean } = {}): Promise<void> {
  await openNewRoomForm(page)
  if (roomName !== undefined) await page.locator('#roomName').fill(roomName)
  if (ask) await page.locator('#roomAsk').check()
  if (liveAudio) await page.getByRole('radio', { name: 'Live audio', exact: true }).check()
  else if (moderated) await page.getByRole('radio', { name: 'Moderated call', exact: true }).check()
  await nameCreator(page, name)
  await page.locator('#create').click()
  await expect(page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
}

/** Give the New room form the creator's name, when it asks for one. */
export async function nameCreator(page: Page, name: string): Promise<void> {
  const yourName = page.locator('#newRoomYourName')
  if (await yourName.isVisible()) await yourName.fill(name)
}

/** Start a room and return its link. The creator is inside it as `name`. */
export async function createRoom(page: Page, baseURL: string, relays = testRelays(), name = 'Ada', { moderated = false, ask = false } = {}): Promise<string> {
  if (relays) await page.addInitScript(urls => localStorage.setItem('kithmoot.relays.v1', JSON.stringify({ default: urls.map(url => ({ url, read: true, write: true })) })), relays)
  await openRoomCreationPage(page, baseURL)
  await startRoom(page, { name, moderated, ask })
  // The link exists as soon as the room does, but the drawer around it stays
  // hidden until somebody opens it: wait for the value rather than for it to
  // be on screen.
  const share = page.locator('#shareUrl')
  await expect.poll(async () => (await share.inputValue()).length, { timeout: 30_000 }).toBeGreaterThan(0)
  return relays ? withRelays(await share.inputValue(), relays) : await share.inputValue()
}

/** Go in, from the door; a no-op when the page is in the room, or is opening
 *  one it has joined (a creator, or any page after a reload). */
export async function join(page: Page): Promise<void> {
  await expect(page.locator('#roomArea:visible, #join:visible').first()).toBeVisible({ timeout: 60_000 })
  if (await page.locator('#roomArea').isVisible()) return
  await page.locator('#join').click()
}

/**
 * In, with a camera and a microphone on - in the order a person can
 * actually do it.
 *
 * This used to turn the camera and microphone on and THEN join, because the
 * media row was on the entry page. It is not any more: a person puts in a
 * name, goes in, and turns their camera or microphone on once they are
 * inside, where there is a room for it to be about. Turning them on before
 * joining is not a thing the app offers, so a helper that did it was not
 * walking the product - it was walking a page that no longer exists.
 *
 * Joining a call now switches the microphone on unless the device saved
 * that preference off. Adding a camera afterwards still exercises media
 * renegotiation on the existing call.
 */
export async function joinWithMedia(page: Page, url: string, name: string): Promise<void> {
  await open(page, url, name)
  await join(page)
  await expect(page.locator('#roomArea')).toBeVisible()
  await turnOnMedia(page)
}

/**
 * Open the call.
 *
 * The camera, microphone and screen share live behind the call control in
 * the room's bar: the message screen carries a header, the conversation and
 * the box to type in, and the call controls appear when there is a call to
 * point them at. Idempotent, so a caller that does not know whether the
 * call is already open can just say so.
 */
export async function openCall(page: Page): Promise<void> {
  // Already open. On a call the controls are the bar under the stage, and
  // they stay on screen while the phone shows the conversation.
  if (await page.locator('#deviceControls').isVisible()) return
  await expect(
    page.locator('#callToggle:visible'),
    'the call control only appears once this device is in the room',
  ).toBeVisible()
  // The header's call button starts (or joins) the call, on a phone too.
  await page.locator('#callToggle:visible').click()
  await expect(page.locator('#deviceControls')).toBeVisible()
}

/** Confirm the microphone is on after opening the call's controls. */
export async function turnOnMicrophone(page: Page): Promise<void> {
  // Default devices open the microphone asynchronously as the call starts.
  // Wait for that path: a second click would mute an already-open mic or
  // race capture startup. Suites which saved mic-on-join off enable it here.
  const microphone = page.locator('#toggleMic')
  const automaticMic = await page.evaluate(() => localStorage.getItem('kithmoot.call.micOnJoin') !== 'off')
  if (!automaticMic && await microphone.getAttribute('data-on') !== 'true') await microphone.click()
  await expect(microphone).toHaveAttribute('data-on', 'true', { timeout: 30_000 })
}

/** Camera and microphone on, from inside the room. The controls arrive with
 *  the room, so this is only ever called after joining. */
export async function turnOnMedia(page: Page): Promise<void> {
  await openCall(page)
  if (await page.locator('#toggleCamera').getAttribute('data-on') !== 'true') await page.locator('#toggleCamera').click()
  await expect(page.locator('#toggleCamera')).toHaveAttribute('data-on', 'true')
  await turnOnMicrophone(page)
}

/**
 * The whole assertion, from one person's screen: the other person is there,
 * visible, moving, and audible.
 */
export async function expectToSeeAndHear(page: Page, who: string): Promise<void> {
  await expect(page.locator('#room .participant'), `${who} never saw anybody`).toHaveCount(2, {
    timeout: 60_000,
  })

  // A real element, with a real picture in it. Both halves matter: the bug
  // this guards produced no element at all, and a tile can also exist and
  // show nothing.
  await expect
    .poll(async () => (await page.evaluate(remotePictures)).length, {
      message: `${who} has no remote <video> element - the room is invisible`,
      timeout: 90_000,
    })
    .toBeGreaterThan(0)

  await expect
    .poll(async () => (await page.evaluate(inbound)).framesDecoded, {
      message: `${who} is decoding no video frames`,
      timeout: 90_000,
    })
    .toBeGreaterThan(0)

  // Camera recovery initially blurs the whole new source. A decoded frame
  // can therefore still be flat while the privacy pipeline is warming up.
  // Keep the actual picture threshold and use the successful sample as the
  // movement baseline, rather than assuming metadata means it has settled.
  let first = await page.evaluate(remotePictures)
  await expect.poll(async () => {
    first = await page.evaluate(remotePictures)
    return first[0]?.spread ?? 0
  }, {
    message: `${who}'s remote tile remains a flat colour, not a picture`, timeout: 30_000,
  }).toBeGreaterThan(3)

  // Moving, not a single frame frozen on arrival. Sampled twice with a real
  // gap, because "changed" is the only evidence of "live".
  await page.waitForTimeout(3000)
  const second = await page.evaluate(remotePictures)
  expect(second[0]!.hash, `${who}'s remote picture is frozen`).not.toBe(first[0]!.hash)

  // Wired up for sound. This half holds whatever the microphone is doing:
  // the element is what the bug removed, and its absence is what made the
  // room silent.
  // Audio can finish its own renegotiation after the camera is already
  // carrying frames. Wait for its sink just as we wait for the video sink;
  // a permanently missing element still fails, and decoded sound is checked
  // separately below.
  await expect.poll(() => page.evaluate(remoteAudioCount), {
    message: `${who} has no remote <audio> element`, timeout: 30_000,
  }).toBeGreaterThan(0)

  // Actually carrying sound. `totalAudioEnergy` is reported for audio that
  // reached a sink, so it stays at exactly zero when nothing was attached -
  // which is what made the silent room measurable rather than suspected.
  if (!(await page.evaluate(fakeMicMakesSound))) {
    test.info().annotations.push({
      type: 'audio not checked',
      description:
        "this browser's fake microphone is emitting silence, so there is no sound for the far end to receive - an environment fault, not a finding",
    })
    return
  }
  await expect
    .poll(async () => (await page.evaluate(inbound)).audioEnergy, {
      message: `${who} is receiving audio that carries no sound`,
      timeout: 60_000,
    })
    .toBeGreaterThan(0)
}

/**
 * A second copy of test/ws-relay.mjs on its own port, acknowledging late.
 * See `RELAY_OK_DELAY_MS` there. Resolves once it answers HTTP, which is how
 * playwright.config.ts waits for the main one too.
 */
export async function startSlowAckRelay(port: number, okDelayMs: number): Promise<{ url: string; stop(): Promise<void> }> {
  return startRelay(port, okDelayMs)
}

/** A copy of test/ws-relay.mjs on its own port, so a spec can stop and
 *  restart the relay under a live call. */
export async function startRelay(port: number, okDelayMs = 0): Promise<{ url: string; stop(): Promise<void> }> {
  const script = fileURLToPath(new URL('./ws-relay.mjs', import.meta.url))
  const child = spawn(process.execPath, [script], {
    env: { ...process.env, RELAY_PORT: String(port), RELAY_OK_DELAY_MS: String(okDelayMs) },
    stdio: 'ignore',
  })
  // Resolved when the process is gone, however it went. `stop()` waits on
  // this rather than on a fresh `once('exit')`, which never fires for a
  // process that has already exited - and a spec that stops the relay
  // deliberately, then again in its teardown, would otherwise hang there
  // until the test timeout.
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  const started = Date.now()
  for (;;) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/`)).ok) break
    } catch {
      // Not up yet.
    }
    if (Date.now() - started > 15_000) {
      child.kill()
      throw new Error('the slow-ack relay did not start')
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  return {
    url: `ws://127.0.0.1:${port}`,
    stop: () => {
      child.kill()
      return exited
    },
  }
}

/** What the call bar's More menu can offer, by its words. Items appear only
 *  when they apply, so a helper that names one says so with a failing wait. */
export type CallMoreItem =
  | 'Share screen' | 'Stop sharing' | 'Effects…' | 'Layout' | 'Record call…' | 'Stop recording' | 'Run as a meeting…'
  | 'Use beside another device' | 'Mirror my view' | 'Let agents hear me' | 'Show drawings in a floating window' | 'Invite people…'
  | 'Resume call media' | 'Share an area' | 'Hide part of the screen' | 'Share with redaction'

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The items of the call's More menu, whatever their role. */
const callMoreItems = (page: Page, scope = '#callMoreMenu') => page.locator(`${scope} [role="menuitem"], ${scope} [role="menuitemcheckbox"], ${scope} [role="menuitemradio"]`)

/** The call bar's More menu, open. Opens the call first if it is not. */
export async function openCallMore(page: Page): Promise<void> {
  await openCall(page)
  // Asked of the popover itself: the button's `aria-expanded` follows it a task later.
  if (!await page.locator('#callMoreMenu').evaluate(menu => menu.matches(':popover-open'))) await page.locator('#callExtras').click()
  await expect(page.locator('#callMoreMenu')).toBeVisible()
}

/** Choose an item of the call's More menu: `item` in the menu, or inside the
 *  submenu `submenu` ('Layout'). */
export async function chooseCallMore(page: Page, item: CallMoreItem | string | RegExp, submenu?: 'Layout'): Promise<void> {
  await openCallMore(page)
  const named = (name: string | RegExp) => typeof name === 'string' ? new RegExp(`^\\s*${escapeRegExp(name)}\\s*$`) : name
  if (submenu) {
    await callMoreItems(page).filter({ hasText: named(submenu) }).click()
    await callMoreItems(page, '#callMoreMenu .menuSub:not([hidden])').filter({ hasText: named(item) }).click()
  } else {
    await callMoreItems(page).filter({ hasText: named(item) }).click()
  }
}

/** A Layout choice: Gallery, Speaker or Screen, or one of its options. */
export async function chooseCallLayout(page: Page, choice: 'Gallery' | 'Speaker' | 'Screen' | 'Move my picture' | 'Hide my own picture' | 'Hide people without video' | 'Hide the gallery' | 'Show the gallery'): Promise<void> {
  await chooseCallMore(page, choice, 'Layout')
}

/** The state of a More item, read without choosing it: `aria-checked` for a
 *  switch or a layout choice, undefined for one that is not a switch, and
 *  `null` where the menu does not offer it. */
export async function callMoreState(page: Page, item: CallMoreItem | string, submenu?: 'Layout'): Promise<string | null | undefined> {
  await openCallMore(page)
  const named = (name: string) => new RegExp(`^\\s*${escapeRegExp(name)}\\s*$`)
  if (submenu) await callMoreItems(page).filter({ hasText: named(submenu) }).click()
  const found = callMoreItems(page, submenu ? '#callMoreMenu .menuSub:not([hidden])' : '#callMoreMenu').filter({ hasText: named(item) })
  const state = await found.count() === 0 ? null : (await found.first().getAttribute('aria-checked')) ?? undefined
  await page.keyboard.press('Escape')
  if (submenu) await page.keyboard.press('Escape')
  await expect(page.locator('#callMoreMenu')).toBeHidden()
  return state
}

/** The Effects panel, open, on its section: Face, Background or Voice. */
export async function openCallEffects(page: Page, section?: 'Face' | 'Background' | 'Voice'): Promise<void> {
  if (!(await page.locator('#effects[data-panel="open"]').count())) await chooseCallMore(page, 'Effects…')
  await expect(page.locator('#effects')).toBeVisible()
  await expect(page.locator('#effectsHeading')).toBeFocused()
  if (section) {
    const id = { Face: '#facePrivacyEffects', Background: '#cameraEffects', Voice: '#voiceEffects' }[section]
    await page.locator(id).scrollIntoViewIfNeeded()
  }
}

/** Effects put away again, if it is open. */
export async function closeCallEffects(page: Page): Promise<void> {
  if (await page.locator('#effects[data-panel="open"]').count()) await page.locator('#effects .callPanelClose').click()
  await expect(page.locator('#effects')).toBeHidden()
}

/** The meeting controls, open, as Run as a meeting… opens them. */
export async function openCallMeeting(page: Page): Promise<void> {
  if (!(await page.locator('#meetingPanel[data-panel="open"]').count())) await chooseCallMore(page, 'Run as a meeting…')
  await expect(page.locator('#meetingPanel')).toBeVisible()
}

/** The call bar's Chat button: the conversation or the stage, whichever the
 *  screen is not showing. On a wide screen it opens or shuts the chat panel;
 *  on a phone it swaps the stage and the conversation. */
export async function toggleCallChat(page: Page): Promise<void> {
  const chat = page.locator('#callChatToggle')
  await expect(chat).toBeVisible()
  await chat.click()
}

/** The phone's conversation, in front of the call bar: Chat from the stage. */
export async function showCallConversation(page: Page): Promise<void> {
  if (await page.locator('#roomArea').getAttribute('data-mobile-view') !== 'chat') await toggleCallChat(page)
  await expect(page.locator('#roomArea')).toHaveAttribute('data-mobile-view', 'chat')
}

/** The phone's stage, from the conversation: Return, on the one-line call bar over it. */
export async function showCallStage(page: Page): Promise<void> {
  if (await page.locator('#roomArea').getAttribute('data-mobile-view') !== 'call') await page.locator('#callChatBarReturn').click()
  await expect(page.locator('#roomArea')).toHaveAttribute('data-mobile-view', 'call')
}

/** The other panels More opens, and how to open each again: opening one puts
 *  the rest away. */
const otherCallPanels: Record<string, (page: Page) => Promise<void>> = {
  '#effects': page => openCallEffects(page),
  '#meetingPanel': page => openCallMeeting(page),
  '#sharedWindows': page => chooseCallMore(page, 'Manage windows…'),
}

/** What More > Connection details says about signed media on a call already
 *  open, read there and nowhere else. Without `says`: that it says nothing.
 *  The panel's own first answer is awaited, so a missing section means there
 *  is nothing to say. Not proof that media is signed: the transforms and
 *  decoded frames beside each use are. Leaves the phone's view, an open panel
 *  and focus as it found them. */
export async function signedMediaDetails(page: Page, says?: string, timeout = 20_000): Promise<void> {
  const focused = await page.evaluateHandle(() => document.activeElement)
  const conversation = await page.locator('#callChatBarReturn').isVisible()
  if (conversation) await showCallStage(page)
  // Opening More would start or join a call that is not open.
  await expect(page.locator('#deviceControls'), 'Connection details are read on a call already open').toBeVisible()
  let reopen: string | undefined
  for (const id of Object.keys(otherCallPanels)) if (await page.locator(`${id}[data-panel="open"]`).count()) reopen = id
  if (reopen) {
    await page.locator(`${reopen} .callPanelClose`).click()
    await expect(page.locator(`${reopen}[data-panel="open"]`)).toHaveCount(0)
  }
  const panel = page.getByRole('dialog', { name: 'Connection details' })
  const close = panel.getByRole('button', { name: 'Close Connection details' })
  const section = panel.locator('section', { has: page.getByRole('heading', { name: 'Signed media' }) })
  try {
    await chooseCallMore(page, 'Connection details…')
    await expect(panel.getByRole('heading', { name: 'Media from this device' })).toBeVisible({ timeout })
    if (says) {
      await expect(section).toContainText(says, { timeout })
      await expect(section).toContainText('since it joined the call', { timeout })
    } else await expect(section).toHaveCount(0, { timeout })
  } catch (error) {
    // Put the panel away, but report what went wrong first.
    await close.click({ timeout: 5_000 }).catch(() => {})
    throw error
  }
  await close.click()
  await expect(panel).toBeHidden()
  await expect(page.locator('#callConnectionsContent')).toBeEmpty()
  if (reopen) await otherCallPanels[reopen]!(page)
  if (conversation) await showCallConversation(page)
  await focused.evaluate(was => {
    if (was === document.body) (document.activeElement as HTMLElement | null)?.blur()
    else if (was instanceof HTMLElement && was.isConnected && was.getClientRects().length) was.focus({ preventScroll: true })
  })
  await focused.dispose()
}

/** Whether this build names a call relay of its own: the web acceptance build
 *  does and the desktop one doesn't (`webServer` in playwright.config.ts). */
export const namesCallRelay = (): boolean => test.info().project.name !== 'chromium-desktop'

/** A temporary invitation sends nothing until the guest chooses to ask. */
export async function requestAdmission(page: Page): Promise<void> {
  await expect(page.locator("#requestAdmission")).toBeVisible()
  await page.locator("#requestAdmission").click()
}

/** Leave a docked call: the dock's own Leave, or More's where the bar keeps only Mute, Return and More. */
export async function leaveDock(page: Page, bar: '#callDock' | '#callChatBar' = '#callDock'): Promise<void> {
  const leave = page.locator(bar === '#callDock' ? '#callDockLeave' : '#callChatBarLeave')
  if (await leave.isVisible()) { await leave.click(); return }
  await page.locator(bar === '#callDock' ? '#callDockMore' : '#callChatBarMore').click()
  await page.getByRole('menuitem', { name: 'Leave call' }).click()
}
