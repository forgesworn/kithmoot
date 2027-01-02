import { expect, test, type Page } from '@playwright/test'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { decrypt, encrypt, getConversationKey } from 'nostr-tools/nip44'
import { encodeRoomLink } from '../src/link.js'
import { deriveRoom, generateRoomSecret } from '../src/room.js'
import { NostrRelayPool } from '../src/relay-pool.js'
import { createRoom, join, joinWithMedia, newDeviceContext, open, openSettings, SYNTHETIC_MIC } from './browser.js'
import { accountDevice, signInAccount } from './nostr-account.js'
import { TEST_RELAY_WS } from './relays.js'

test('a returning account can recover its missing rooms after its signer refuses one bookmark', async ({ browser, baseURL }) => {
  test.setTimeout(60_000)
  const secret = generateSecretKey()
  const pubkey = getPublicKey(secret)
  const key = getConversationKey(secret, pubkey)
  let refused = false
  let allow = false
  let bookmarkCiphertext: string
  const context = await accountDevice(browser, baseURL!, secret, true, undefined, undefined, undefined, {
    decrypt: async (peer, text) => {
      if (text === bookmarkCiphertext && !allow) {
        refused = true
        throw new Error('Synthetic private signer error')
      }
      return decrypt(text, getConversationKey(secret, peer))
    },
  })
  const relay = new NostrRelayPool([TEST_RELAY_WS])
  try {
    const page = await context.newPage()
    await signInAccount(page, baseURL!)
    await expect(page.locator('#homeSyncStatus')).toContainText('No room bookmarks were loaded')
    await page.close()

    const roomSecret = generateRoomSecret()
    const { roomId } = deriveRoom(roomSecret)
    const openedAt = Math.floor(Date.now() / 1000)
    const name = 'Private saved room'
    const link = encodeRoomLink(baseURL!, { secret: roomSecret, name, relays: [], iceUrls: [] })
    bookmarkCiphertext = encrypt(JSON.stringify({ roomId, at: openedAt * 1000, room: { roomId, openedAt, name, link } }), key)
    await relay.publish(finalizeEvent({ kind: 30078, content: bookmarkCiphertext, created_at: openedAt,
      tags: [['d', 'kithmoot.rooms.v1.' + crypto.randomUUID()], ['l', 'kithmoot.rooms.v1']] }, secret))

    const returning = await context.newPage()
    await returning.goto(baseURL!)
    await expect.poll(() => refused).toBe(true)
    await expect(returning.locator('#roomList .roomName')).toHaveCount(0)
    await expect(returning.locator('#roomListDiagnostics')).toBeVisible()
    await returning.locator('#roomListDiagnostics').press('Enter')
    const dialog = returning.locator('#diagnostics')
    await expect(dialog).toContainText('Your signer could not decrypt')
    await dialog.getByRole('button', { name: 'Preview support summary' }).click()
    const report = dialog.getByRole('textbox', { name: 'Support summary preview' })
    await expect(report).toHaveValue(/ROOM_BOOKMARK_DECRYPT_FAILED/)
    await expect(report).not.toHaveValue(/Private saved room|Synthetic private signer error|https?:/)
    await dialog.getByRole('button', { name: 'Back to results' }).click()

    allow = true
    await dialog.getByRole('button', { name: 'Retry room sync' }).click()
    await expect(dialog).toContainText('Your room list has loaded.')
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(returning.locator('#roomList .roomName')).toHaveText(name)
    await returning.reload()
    await expect(returning.locator('#roomList .roomName')).toHaveText(name)
  } finally {
    relay.close()
    await context.close()
  }
})

test('a blocked camera can be fixed and checked again in the phone layout', async ({ browser, baseURL }) => {
  const context = await newDeviceContext(browser, baseURL!, { viewport: { width: 360, height: 640 } })
  await context.addInitScript(SYNTHETIC_MIC)
  await context.addInitScript(() => {
    const media = navigator.mediaDevices
    if (!media) return
    const capture = media.getUserMedia.bind(media)
    let opened = 0
    const tracks: MediaStreamTrack[] = []
    const fixture = { blocked: true, get opened() { return opened }, tracks, copied: '' }
    Object.assign(window, { diagnosticCameraFixture: fixture })
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => { fixture.copied = text } } })
    media.getUserMedia = async constraints => {
      if (constraints?.video && fixture.blocked) throw new DOMException('fixture permission', 'NotAllowedError')
      const stream = await capture(constraints)
      if (constraints?.video) { opened++; tracks.push(...stream.getTracks()) }
      return stream
    }
  })
  try {
    const page = await context.newPage()
    await page.goto(baseURL!)
    await expect(page.locator('html')).toHaveAttribute('data-ordinary-startup', 'ready')
    await openSettings(page, 'About and help')
    const run = page.getByRole('button', { name: 'Run diagnostics' })
    await run.focus()
    await page.keyboard.press('Enter')
    const dialog = page.locator('#diagnostics')
    await expect(dialog.getByRole('heading')).toHaveText('What’s going wrong?')
    await dialog.getByRole('button', { name: 'My mic, camera or sound isn’t working' }).click()
    await dialog.getByRole('button', { name: /^Camera ·/ }).click()
    await expect(dialog.locator('video')).toHaveCount(0)
    expect(await page.evaluate(() => (window as any).diagnosticCameraFixture.opened)).toBe(0)
    await dialog.getByRole('button', { name: 'Start preview' }).click()
    await expect(dialog).toContainText('KithMoot was denied access to the camera.')
    await dialog.getByText('Show details', { exact: true }).click()
    await expect(dialog.getByText('MEDIA_PERMISSION_BLOCKED', { exact: true })).toBeVisible()
    await dialog.getByRole('button', { name: 'Preview support summary' }).click()
    const report = dialog.getByRole('textbox', { name: 'Support summary preview' })
    await expect(report).toHaveValue(/KithMoot support summary\nApp version: .+\nPlatform: Web\nCamera: Needs attention \(MEDIA_PERMISSION_BLOCKED\)/)
    await expect(report).not.toHaveValue(/fixture permission|https?:|127\.0\.0\.1/)
    const preview = await report.inputValue()
    expect(await page.evaluate(() => (window as any).diagnosticCameraFixture.copied)).toBe('')
    await dialog.getByRole('button', { name: 'Copy support summary' }).click()
    await expect(dialog.getByRole('status')).toHaveText('Support summary copied.')
    expect(await page.evaluate(() => (window as any).diagnosticCameraFixture.copied)).toBe(preview)
    await dialog.getByRole('button', { name: 'Back to results' }).click()
    await page.evaluate(() => { (window as any).diagnosticCameraFixture.blocked = false })
    await dialog.getByRole('button', { name: 'Check again' }).click()
    await expect(dialog.locator('video')).toBeVisible()
    await dialog.getByRole('button', { name: 'I can see the picture' }).click()
    await expect(dialog).toContainText('You confirmed the camera picture.')
    await expect(dialog.getByRole('list')).toContainText('Camera · Confirmed')
    await dialog.getByRole('button', { name: 'Check again' }).click()
    await expect(dialog.locator('video')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(run).toBeFocused()
    await expect.poll(() => page.evaluate(() => (window as any).diagnosticCameraFixture.tracks.map((track: MediaStreamTrack) => track.readyState)))
      .toEqual(['ended', 'ended'])
    await run.press('Enter')
    await dialog.getByRole('button', { name: 'My mic, camera or sound isn’t working' }).click()
    await dialog.getByRole('button', { name: 'Start microphone test' }).click()
    await expect(dialog.getByRole('meter', { name: 'Local microphone level' })).toBeVisible()
    await expect(dialog).toContainText('The microphone picked up sound on this device.')
  } finally { await context.close() }
})

test('an incomplete invitation leads to a corrected link and a successful room check', async ({ browser, baseURL }) => {
  const host = await newDeviceContext(browser, baseURL!)
  const guest = await newDeviceContext(browser, baseURL!)
  try {
    const link = await createRoom(await host.newPage(), baseURL!, undefined, 'Diagnostics host')
    const page = await guest.newPage()
    await page.goto(link.replace(/#.+$/, '#incomplete'))
    const run = page.locator('#failureDiagnostics')
    await expect(run).toBeVisible()
    await run.click()
    const dialog = page.locator('#diagnostics')
    await expect(dialog.getByRole('heading')).toHaveText('Invitation')
    await expect(dialog).toContainText('Ask the room owner for the whole link')
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    await open(page, link, 'Diagnostics guest')
    await join(page)
    await openSettings(page, 'About and help')
    await page.getByRole('button', { name: 'Run diagnostics' }).click()
    await dialog.getByRole('button', { name: 'I can’t open a room' }).click()
    await expect(dialog).toContainText('This device opened the room.')
    await expect(dialog).toContainText('Confirmed')
  } finally { await Promise.all([host.close(), guest.close()]) }
})

/**
 * Test only: every incoming audio receiver gets an encoded transform that can
 * drop one frame in ten before the decoder, so NetEq conceals real gaps. A
 * Chromium fake-network field trial was tried first and changed nothing.
 */
const LOSSY_AUDIO_RECEIVER = () => {
  const source = `let drop = false, n = 0
    onmessage = event => { drop = event.data === 'drop' }
    onrtctransform = event => {
      const t = event.transformer
      t.readable.pipeThrough(new TransformStream({ transform(frame, out) { n++; if (!(drop && n % 10 === 0)) out.enqueue(frame) } })).pipeTo(t.writable)
    }`
  const worker = new Worker(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })))
  ;(window as unknown as { __audioDrop: (on: boolean) => void }).__audioDrop = on => worker.postMessage(on ? 'drop' : 'pass')
  // Attached as soon as each audio receiver exists: one attached later, at
  // the track event, was given no frames in Chromium.
  const attach = (pc: RTCPeerConnection) => {
    for (const receiver of pc.getReceivers()) {
      if (receiver.track.kind === 'audio' && !receiver.transform) receiver.transform = new RTCRtpScriptTransform(worker, {})
    }
  }
  const Native = window.RTCPeerConnection
  window.RTCPeerConnection = class extends Native {
    constructor(...args: ConstructorParameters<typeof RTCPeerConnection>) {
      super(...args)
      this.addEventListener('track', () => attach(this))
    }
    addTransceiver(...args: Parameters<RTCPeerConnection['addTransceiver']>) { const made = super.addTransceiver(...args); attach(this); return made }
    addTrack(...args: Parameters<RTCPeerConnection['addTrack']>) { const made = super.addTrack(...args); attach(this); return made }
    async setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> { await super.setRemoteDescription(description); attach(this) }
  } as typeof RTCPeerConnection
}

const receivedAudioSeconds = (page: Page) => page.evaluate(async () => {
  let seconds = 0
  for (const pc of (window as unknown as { __pcs?: RTCPeerConnection[] }).__pcs ?? []) {
    try {
      (await pc.getStats()).forEach(row => {
        if (row.type === 'inbound-rtp' && row.kind === 'audio') seconds += (row as { totalSamplesDuration?: number }).totalSamplesDuration ?? 0
      })
    } catch { /* A closed connection has nothing to add. */ }
  }
  return seconds
})

test('call diagnostics reports patchy incoming audio, and not a clean or muted call', async ({ browser, baseURL }) => {
  test.setTimeout(180_000)
  const [context, friendContext] = await Promise.all([0, 1].map(() => newDeviceContext(browser, baseURL!)))
  try {
    for (const device of [context, friendContext]) await device.addInitScript(SYNTHETIC_MIC)
    await context.addInitScript(LOSSY_AUDIO_RECEIVER)
    const page = await context.newPage()
    const link = await createRoom(page, baseURL!)
    await joinWithMedia(page, link, 'Ada')
    const friend = await friendContext.newPage()
    await joinWithMedia(friend, link, 'Friend')
    await expect.poll(() => receivedAudioSeconds(page), { timeout: 60_000, message: 'Ada must receive a full window of audio' }).toBeGreaterThan(12)

    await openSettings(page, 'About and help')
    await page.getByRole('button', { name: 'Run diagnostics' }).click()
    const dialog = page.locator('#diagnostics')
    await dialog.getByRole('button', { name: 'The call won’t connect' }).click()
    const audio = (outcome: string) => dialog.getByRole('button', { name: `Call audio · ${outcome}` })
    const until = async (outcome: string) => expect(async () => {
      if (!await audio(outcome).isVisible()) {
        await dialog.getByRole('button', { name: 'Check again' }).click({ timeout: 2_000 })
        await expect(audio(outcome)).toBeVisible({ timeout: 3_000 })
      }
    }).toPass({ timeout: 45_000 })

    await until('Confirmed')
    await audio('Confirmed').click()
    await expect(dialog).toContainText('Audio from Friend arrived cleanly over the last 10 seconds.')

    await page.evaluate(() => (window as unknown as { __audioDrop: (on: boolean) => void }).__audioDrop(true))
    await until('Needs attention')
    await audio('Needs attention').click()
    await expect(dialog).toContainText(/Audio from Friend is patchy: about 1 in \d+ of the last 10 seconds was filled in\./)
    await expect(dialog).toContainText('Run this check on both devices while the sound is breaking up.')
    await dialog.getByRole('button', { name: 'Preview support summary' }).click()
    const summary = await dialog.getByRole('textbox', { name: 'Support summary preview' }).inputValue()
    expect(summary).toMatch(/Call audio: Needs attention \(CALL_AUDIO_PATCHY\) · last 10 s: filled in \d+(\.\d)?%/)
    for (const hidden of ['Friend', 'Ada']) expect(summary.includes(hidden)).toBe(false)
    expect(summary).not.toMatch(/\b\d{1,3}(\.\d{1,3}){3}\b|https?:|wss?:/)
    await dialog.getByRole('button', { name: 'Back to results' }).click()

    await page.evaluate(() => (window as unknown as { __audioDrop: (on: boolean) => void }).__audioDrop(false))
    await until('Confirmed')

    // A muted far end still sends silence: nothing is filled in, so nothing is patchy.
    await friend.locator('#toggleMic').click()
    await expect(friend.locator('#toggleMic')).toHaveAttribute('data-on', 'false')
    await page.waitForTimeout(12_000)
    await dialog.getByRole('button', { name: 'Check again' }).click()
    await expect(dialog.getByRole('button', { name: /^Call media · / })).toBeVisible({ timeout: 20_000 })
    await expect(audio('Needs attention')).toHaveCount(0)
  } finally { await Promise.all([context.close(), friendContext.close()]) }
})

test('call diagnostics counts skips in this device’s outgoing microphone audio', async ({ browser, baseURL }) => {
  test.setTimeout(150_000)
  const [context, friendContext] = await Promise.all([0, 1].map(() => newDeviceContext(browser, baseURL!)))
  try {
    for (const device of [context, friendContext]) await device.addInitScript(SYNTHETIC_MIC)
    const page = await context.newPage()
    const link = await createRoom(page, baseURL!)
    await joinWithMedia(page, link, 'Ada')
    const friend = await friendContext.newPage()
    await joinWithMedia(friend, link, 'Friend')
    await expect.poll(() => receivedAudioSeconds(friend), { timeout: 60_000, message: 'Friend must hear Ada for a while' }).toBeGreaterThan(12)

    await openSettings(page, 'About and help')
    await page.getByRole('button', { name: 'Run diagnostics' }).click()
    const dialog = page.locator('#diagnostics')
    await dialog.getByRole('button', { name: 'The call won’t connect' }).click()
    const outgoing = (outcome: string) => dialog.getByRole('button', { name: `Outgoing audio · ${outcome}` })
    const until = async (outcome: string) => expect(async () => {
      if (!await outgoing(outcome).isVisible()) {
        await dialog.getByRole('button', { name: 'Check again' }).click({ timeout: 2_000 })
        await expect(outgoing(outcome)).toBeVisible({ timeout: 3_000 })
      }
    }).toPass({ timeout: 45_000 })

    // A continuous tone. A loaded machine can still skip once or twice on its own.
    await until('Confirmed')
    await outgoing('Confirmed').click()
    await expect(dialog).toContainText(/Your microphone’s audio (has run without a skip|skipped (once|twice)) since it opened for this call\./)

    const before = await dialog.innerText()
    const initialSkips = before.includes('audio skipped twice') ? 2 : before.includes('audio skipped once') ? 1 : 0

    // The detector counts 5–100 ms of silence between live samples. Feed
    // those samples into the real graph on the tone's clock. Suspending the
    // source on a page timer also tests Chromium's buffering, which can
    // absorb the gap or stretch it past 100 ms on a busy runner.
    const finished = await page.evaluate(() => {
      const { ctx, gain } = (window as unknown as { __syntheticMic: { ctx: AudioContext; gain: GainNode } }).__syntheticMic
      const level = gain.gain.value
      const start = ctx.currentTime + 0.25
      for (let i = 0; i < 3; i++) {
        gain.gain.setValueAtTime(0, start + i)
        gain.gain.setValueAtTime(level, start + i + 0.03)
      }
      return start + 2.5
    })
    await expect.poll(() => page.evaluate(() =>
      (window as unknown as { __syntheticMic: { ctx: AudioContext } }).__syntheticMic.ctx.currentTime,
    )).toBeGreaterThan(finished)
    await until('Needs attention')
    await outgoing('Needs attention').click()
    await expect(dialog).toContainText(/Your microphone’s audio skipped \d+ times since it opened for this call\./)
    await expect(dialog).toContainText('leave the call and join again')
    await dialog.getByRole('button', { name: 'Preview support summary' }).click()
    const summary = await dialog.getByRole('textbox', { name: 'Support summary preview' }).inputValue()
    const counted = summary.match(/Outgoing audio: Needs attention \(CALL_MIC_SKIPPING\) · since the microphone opened: (\d+) skips, \d+ ms silent/)
    expect(counted, summary).not.toBeNull()
    expect(Number(counted![1])).toBeGreaterThanOrEqual(initialSkips + 3)
    for (const hidden of ['Friend', 'Ada']) expect(summary.includes(hidden)).toBe(false)
  } finally { await Promise.all([context.close(), friendContext.close()]) }
})
