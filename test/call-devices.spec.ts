import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test'
import WebSocket from 'ws'
import { finalizeEvent, generateSecretKey, getPublicKey, type Event, type EventTemplate } from 'nostr-tools/pure'
import { encrypt, getConversationKey } from 'nostr-tools/nip44'
import { deriveRoom, generateRoomSecret } from '../src/room.js'
import { encodeRoomLink } from '../src/link.js'
import { callBellTag, decodeCallBellEvent } from '../src/call-bell.js'
import { KINDS } from '../src/kinds.js'
import { testRelays, testRelaysFor } from './relays.js'
import { accountDevice, signInAccount } from './nostr-account.js'
import { INSTRUMENT, TEST_RELAY_WS, newDeviceContext, open, openCall } from './browser.js'

/**
 * A person's devices on a call, and a call's devices that go away.
 *
 * - The microphone and the sound move together between a person's devices
 *   (3 December 2026): turning the microphone on, or "Use mic and sound
 *   here", takes both, and the device giving them up really stops its
 *   microphone and silences its playback. Only "Mic only here" or "Sound
 *   only here", behind More, splits them.
 * - A call whose only device died without a farewell is not joined: Call
 *   starts a fresh one, rings a `start` bell and the room rings.
 * - A pass that runs out during a call takes the device off the call and
 *   says so, with the signer one press away.
 *
 * Synthetic people only: Ada, Bob and Cy.
 */

test.describe.configure({ mode: 'serial' })

/** Every audio track `getUserMedia` handed this page, so a spec can read
 *  the real microphone rather than the label on a button. */
const MIC_TRACKS = () => {
  const win = window as unknown as { __micTracks: MediaStreamTrack[] }
  win.__micTracks = []
  const media = navigator.mediaDevices
  if (!media?.getUserMedia) return
  const original = media.getUserMedia.bind(media)
  media.getUserMedia = async (constraints?: MediaStreamConstraints) => {
    const stream = await original(constraints)
    win.__micTracks.push(...stream.getAudioTracks())
    return stream
  }
}

/** The microphone as this page really has it: capture tracks still live and
 *  switched on, and audio senders still sending a live, enabled track. */
const micState = () => {
  const win = window as unknown as { __micTracks?: MediaStreamTrack[]; __pcs?: RTCPeerConnection[] }
  const capturing = (win.__micTracks ?? []).filter(track => track.readyState === 'live' && track.enabled).length
  let sending = 0
  for (const pc of win.__pcs ?? []) {
    if (pc.connectionState === 'closed') continue
    for (const sender of pc.getSenders()) if (sender.track?.kind === 'audio' && sender.track.readyState === 'live' && sender.track.enabled) sending++
  }
  return { capturing, sending }
}

/** Other people's `<audio>` elements carrying a stream, and whether each
 *  plays. Ada's own other device is on her own tile, and never plays. */
const playback = () => [...document.querySelectorAll<HTMLAudioElement>('#room .participant[data-self="false"] audio')]
  .filter(el => el.srcObject !== null).map(el => `${el.muted ? 'muted' : 'playing'}${(el.srcObject as MediaStream).getAudioTracks().some(t => t.readyState === 'live') ? '' : ' (ended)'}`)

/** Every remote voice on this page plays, or every one is silenced. */
async function allVoices(page: Page, state: 'playing' | 'muted'): Promise<void> {
  await expect.poll(async () => {
    const els = await page.evaluate(playback)
    return els.length > 0 && els.every(el => el === state) ? `all ${state}` : els.join()
  }, { timeout: 30_000 }).toBe(`all ${state}`)
}

async function holdsBoth(page: Page): Promise<void> {
  await expect(page.locator('#toggleMic')).toHaveAttribute('aria-pressed', 'true', { timeout: 30_000 })
  await expect(page.locator('#micIndicator')).toHaveText('Mic: this device', { timeout: 30_000 })
  await expect(page.locator('#monitorIndicator')).toHaveText('Sound plays on this device.', { timeout: 30_000 })
  await expect.poll(async () => { const mic = await page.evaluate(micState); return mic.capturing > 0 && mic.sending > 0 }, { timeout: 30_000 }).toBe(true)
  await allVoices(page, 'playing')
}

async function holdsNeither(page: Page): Promise<void> {
  await expect(page.locator('#toggleMic')).toHaveAttribute('aria-pressed', 'false', { timeout: 30_000 })
  await expect(page.locator('#monitorIndicator')).toHaveText('Mic and sound are on your other device.', { timeout: 30_000 })
  await expect(page.locator('#claimMic')).toBeVisible()
  await expect(page.locator('#claimMic')).toHaveText('Use mic and sound here')
  await expect.poll(() => page.evaluate(micState), { timeout: 30_000 }).toEqual({ capturing: 0, sending: 0 })
  await allVoices(page, 'muted')
}

/** Joining switches the microphone on unless the device saved that off,
 *  as the suite's devices do (playwright.config.ts); turned on by hand here. */
async function micOn(page: Page): Promise<void> {
  if (await page.locator('#toggleMic').getAttribute('aria-pressed') !== 'true') await page.locator('#toggleMic').click()
  await expect(page.locator('#toggleMic')).toHaveAttribute('aria-pressed', 'true', { timeout: 30_000 })
}

/** One of Ada's devices, signed in to her account, in the room. */
async function adaDevice(browser: Browser, baseURL: string, url: string, secret: Uint8Array, opts: {
  sign?: (template: EventTemplate) => Promise<Event>
  init?: () => void
} = {}): Promise<{ context: BrowserContext; page: Page }> {
  const effects = opts.sign ? {
    sign: opts.sign,
    encrypt: async (peer: string, text: string) => encrypt(text, getConversationKey(secret, peer)),
  } : undefined
  const context = await accountDevice(browser, baseURL, secret, true, async () => {}, undefined, effects)
  await context.grantPermissions(['camera', 'microphone'], { origin: new URL(baseURL).origin })
  await context.addInitScript(INSTRUMENT)
  await context.addInitScript(MIC_TRACKS)
  if (opts.init) await context.addInitScript(opts.init)
  const page = await context.newPage()
  page.on('dialog', dialog => { void dialog.accept() })
  await page.setViewportSize({ width: 1280, height: 800 })
  await signInAccount(page, baseURL)
  await page.goto('about:blank'); await page.goto(url)
  await expect(page.locator('#join')).toBeEnabled({ timeout: 60_000 })
  await page.locator('#join').click()
  await expect(page.locator('#chatLog')).toBeVisible({ timeout: 60_000 })
  return { context, page }
}

/** A name-only device in the room. `rings` keeps the ring banner, which the
 *  suite's ordinary devices decline the moment it shows. */
async function person(browser: Browser, baseURL: string, url: string, name: string, rings = false): Promise<{ context: BrowserContext; page: Page }> {
  const context = rings
    ? await browser.newContext({ storageState: test.info().project.use.storageState })
    : await newDeviceContext(browser, baseURL)
  if (rings) {
    await context.grantPermissions(['camera', 'microphone'], { origin: new URL(baseURL).origin })
    const relays = testRelays()
    if (relays) await context.addInitScript(urls => {
      if (!localStorage.getItem('kithmoot.relays.v1')) localStorage.setItem('kithmoot.relays.v1', JSON.stringify({ default: urls.map(url => ({ url, read: true, write: true })) }))
    }, relays)
    await context.addInitScript(INSTRUMENT)
  }
  await context.addInitScript(MIC_TRACKS)
  const page = await context.newPage()
  page.on('dialog', dialog => { void dialog.accept() })
  await open(page, url, name)
  await page.locator('#join').click()
  await expect(page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
  return { context, page }
}

function roomLink(baseURL: string) {
  const secret = generateRoomSecret()
  const url = encodeRoomLink(baseURL, { secret, relays: testRelaysFor(baseURL) ?? [], iceUrls: [] })
  return { secret, url }
}

test('the microphone and the sound move together between two of a person\'s devices, and split only by choice', async ({ browser, baseURL }) => {
  test.skip(!testRelaysFor(baseURL!)?.length, 'needs the local test relay')
  const { url } = roomLink(baseURL!)
  const secret = generateSecretKey()
  const contexts: BrowserContext[] = []
  try {
    // Bob talks, so each of Ada's devices has a voice to play or not.
    const bob = await person(browser, baseURL!, url, 'Bob')
    contexts.push(bob.context)
    await openCall(bob.page)
    await bob.page.locator('#toggleMic').click()
    await expect(bob.page.locator('#toggleMic')).toHaveAttribute('aria-pressed', 'true', { timeout: 30_000 })

    const laptop = await adaDevice(browser, baseURL!, url, secret)
    contexts.push(laptop.context)
    const phone = await adaDevice(browser, baseURL!, url, secret)
    contexts.push(phone.context)

    // The first of Ada's devices on the call has both.
    await laptop.page.locator('#callToggle').click()
    await expect(laptop.page.locator('#callToggle')).toHaveAttribute('aria-label', 'Leave call')
    await micOn(laptop.page)
    await holdsBoth(laptop.page)

    // The second joins fully quiet: no microphone, no sound.
    await phone.page.locator('#callToggle').click()
    await expect(phone.page.locator('#callToggle')).toHaveAttribute('aria-label', 'Leave call')
    await holdsNeither(phone.page)
    await holdsBoth(laptop.page)

    // Unmuting on the phone takes both; the laptop really gives both up, and
    // its Mute button says so.
    await phone.page.locator('#toggleMic').click()
    await holdsBoth(phone.page)
    await holdsNeither(laptop.page)
    await expect(laptop.page.locator('#micIndicator')).toHaveText('Your microphone is on your other device.')

    // The one control on the line moves both back.
    await laptop.page.locator('#claimMic').click()
    await holdsBoth(laptop.page)
    await holdsNeither(phone.page)

    // The split is a deliberate second choice, behind More.
    await phone.page.locator('#callExtras').click()
    await phone.page.locator('#callMoreMenu [data-action="micOnlyHere"]').click()
    await expect(phone.page.locator('#toggleMic')).toHaveAttribute('aria-pressed', 'true', { timeout: 30_000 })
    await expect(phone.page.locator('#micIndicator')).toHaveText('Mic: this device', { timeout: 30_000 })
    await expect(phone.page.locator('#monitorIndicator')).toHaveText('Sound plays on your other device.', { timeout: 30_000 })
    await expect.poll(async () => (await phone.page.evaluate(micState)).capturing, { timeout: 30_000 }).toBeGreaterThan(0)
    await allVoices(phone.page, 'muted')
    await expect(laptop.page.locator('#toggleMic')).toHaveAttribute('aria-pressed', 'false', { timeout: 30_000 })
    await expect(laptop.page.locator('#monitorIndicator')).toHaveText('Sound plays on this device.', { timeout: 30_000 })
    await expect.poll(() => laptop.page.evaluate(micState), { timeout: 30_000 }).toEqual({ capturing: 0, sending: 0 })
    await allVoices(laptop.page, 'playing')

    // A chosen split survives a mute and an unmute.
    await phone.page.locator('#toggleMic').click()
    await expect(phone.page.locator('#toggleMic')).toHaveAttribute('aria-pressed', 'false')
    await phone.page.locator('#toggleMic').click()
    await expect(phone.page.locator('#toggleMic')).toHaveAttribute('aria-pressed', 'true')
    await phone.page.waitForTimeout(3_000)
    await expect(phone.page.locator('#monitorIndicator')).toHaveText('Sound plays on your other device.')
    await expect(laptop.page.locator('#monitorIndicator')).toHaveText('Sound plays on this device.')
  } finally {
    for (const context of contexts) await context.close().catch(() => {})
  }
})

test('a new voice never plays on the device that does not hold the sound, not even before the next render', async ({ browser, baseURL }) => {
  test.skip(!testRelaysFor(baseURL!)?.length, 'needs the local test relay')
  const { url } = roomLink(baseURL!)
  const secret = generateSecretKey()
  const contexts: BrowserContext[] = []
  try {
    const laptop = await adaDevice(browser, baseURL!, url, secret)
    contexts.push(laptop.context)
    // Every remote <audio> the phone starts, and whether it was muted at the
    // moment it was asked to play: the app calls play() as it adds one, in
    // the same task, before any render could apply the rule.
    const phone = await adaDevice(browser, baseURL!, url, secret, { init: () => {
      const win = window as unknown as { __addedAudio: string[] }
      win.__addedAudio = []
      const play = HTMLMediaElement.prototype.play
      HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
        // A remote voice carries its track id; Ada's own other device is
        // muted by the same rule, so it may be counted too.
        if (this instanceof HTMLAudioElement && this.dataset.track) win.__addedAudio.push(this.muted ? 'muted' : 'playing')
        return play.call(this)
      }
    } })
    contexts.push(phone.context)
    await laptop.page.locator('#callToggle').click()
    await expect(laptop.page.locator('#callToggle')).toHaveAttribute('aria-label', 'Leave call')
    await micOn(laptop.page)
    await phone.page.locator('#callToggle').click()
    await expect(phone.page.locator('#callToggle')).toHaveAttribute('aria-label', 'Leave call')
    await expect(phone.page.locator('#monitorIndicator')).toHaveText('Mic and sound are on your other device.', { timeout: 30_000 })
    await expect(laptop.page.locator('#monitorIndicator')).toHaveText('Sound plays on this device.', { timeout: 30_000 })

    // Bob arrives and talks only now, so his voice is a new element on the
    // phone, which does not hold the sound.
    const bob = await person(browser, baseURL!, url, 'Bob')
    contexts.push(bob.context)
    await openCall(bob.page)
    await bob.page.locator('#toggleMic').click()
    await expect.poll(() => phone.page.evaluate(() => (window as unknown as { __addedAudio: string[] }).__addedAudio.length), { timeout: 60_000 }).toBeGreaterThan(0)
    expect(await phone.page.evaluate(() => (window as unknown as { __addedAudio: string[] }).__addedAudio)).not.toContain('playing')
    await allVoices(phone.page, 'muted')
    await allVoices(laptop.page, 'playing')
  } finally {
    for (const context of contexts) await context.close().catch(() => {})
  }
})

/** Every event the relay carries for these filters from now on. */
function listen(filters: Record<string, unknown>[]): { events: Event[]; close: () => void; ready: Promise<void> } {
  const socket = new WebSocket(TEST_RELAY_WS)
  const events: Event[] = []
  const ready = new Promise<void>((resolve, reject) => {
    socket.on('open', () => socket.send(JSON.stringify(['REQ', 'bell', ...filters])))
    socket.on('message', raw => {
      const frame = JSON.parse(String(raw))
      if (frame[0] === 'EOSE' && frame[1] === 'bell') resolve()
      if (frame[0] === 'EVENT' && frame[1] === 'bell') events.push(frame[2])
    })
    socket.on('error', reject)
  })
  return { events, close: () => socket.close(), ready }
}

test('the caller sees who declined and stays in the call, until they join after all', async ({ browser, baseURL }) => {
  test.skip(!testRelaysFor(baseURL!)?.length, 'needs the local test relay')
  const { url } = roomLink(baseURL!)
  const caller = await person(browser, baseURL!, url, 'Bob')
  try {
    const recipient = await person(browser, baseURL!, url, 'Cy', true)
    try {
      await openCall(caller.page)
      await expect(recipient.page.locator('#ringBanner')).toBeVisible()
      await recipient.page.locator('#ringDecline').click()
      await expect(recipient.page.locator('#ringBanner')).toBeHidden()
      const notice = caller.page.locator('#callSurface [data-call-decline]')
      await expect(notice).toBeVisible()
      await expect(notice).toHaveText('Cy declined the call.')
      await expect(caller.page.locator('#deviceControls')).toBeVisible()
      // Cy changes their mind and joins: the notice is no longer true.
      await openCall(recipient.page)
      await expect(notice).toBeHidden()
    } finally {
      await recipient.context.close()
    }
  } finally {
    await caller.context.close()
  }
})

test('a call whose only device crashed is never joined: Call starts a fresh one, rings a start bell and the room rings', async ({ browser, baseURL }) => {
  test.skip(!testRelaysFor(baseURL!)?.length, 'needs the local test relay to read the wire')
  const { secret, url } = roomLink(baseURL!)
  const { roomId, roomKey } = deriveRoom(secret)
  const nowSeconds = Math.floor(Date.now() / 1000)
  const tags = [...new Set([nowSeconds - 120, nowSeconds, nowSeconds + 900].map(t => callBellTag(roomKey, t)))]
  const wire = listen([{ kinds: [KINDS.CALL_BELL], '#d': tags }])
  await wire.ready
  const bells = () => wire.events.map(e => decodeCallBellEvent(e, { roomId, key: roomKey, now: Math.floor(Date.now() / 1000) })).filter(b => b !== null)
  const contexts: BrowserContext[] = []
  try {
    const ada = await person(browser, baseURL!, url, 'Ada')
    contexts.push(ada.context)
    const cy = await person(browser, baseURL!, url, 'Cy', true)
    contexts.push(cy.context)
    const bob = await person(browser, baseURL!, url, 'Bob')
    contexts.push(bob.context)

    await openCall(bob.page)
    await expect.poll(() => bells().length, { timeout: 30_000 }).toBe(1)
    const dead = bells()[0]!
    expect(dead.state).toBe('start')
    // Cy is rung for Bob's call and puts it down.
    await expect(cy.page.locator('#ringBanner')).toBeVisible({ timeout: 60_000 })
    await cy.page.locator('#ringDecline').click()
    await expect(cy.page.locator('#ringBanner')).toBeHidden()
    await expect(ada.page.locator('#callStripText')).toHaveText('A call is on in this room.', { timeout: 30_000 })

    // Bob's page dies: no farewell, no unload.
    const crashed = new Promise(resolve => bob.page.once('crash', resolve))
    const cdp = await bob.context.newCDPSession(bob.page)
    void cdp.send('Page.crash').catch(() => {})
    await crashed
    const crashedAt = Date.now()

    // Bob's entry, call and all, lives for the 100-second presence window.
    // Within it, and long before it ends, the room stops offering his call.
    await expect(ada.page.locator('#callStripText')).toHaveText('Nobody is on a call.', { timeout: 90_000 })
    const judged = Date.now() - crashedAt
    expect(judged, 'judged dead by its silence, not by presence lapsing').toBeLessThan(60_000)

    await openCall(ada.page)
    expect(Date.now() - crashedAt, 'pressed while the dead entry is still present').toBeLessThan(100_000)
    await expect.poll(() => bells().length, { timeout: 30_000 }).toBe(2)
    const fresh = bells()[1]!
    expect(fresh.state).toBe('start')
    expect(fresh.call.id).not.toBe(dead.call.id)

    await expect(cy.page.locator('#ringBanner')).toBeVisible({ timeout: 30_000 })
    await expect(cy.page.locator('#ringBannerTitle')).toContainText('Ada')
  } finally {
    wire.close()
    for (const context of contexts) await context.close().catch(() => {})
  }
})

test('a pass that runs out during a call takes the device off it and says so, and the signer brings it back', async ({ browser, baseURL }) => {
  test.skip(!testRelaysFor(baseURL!)?.length, 'needs the local test relay')
  const { url } = roomLink(baseURL!)
  const secret = generateSecretKey()
  const adaKey = getPublicKey(secret)
  let refuse = false
  const contexts: BrowserContext[] = []
  try {
    const bob = await person(browser, baseURL!, url, 'Bob')
    contexts.push(bob.context)
    await openCall(bob.page)

    // A 75-second pass, through the acceptance build's test hook, from a
    // signer the test can send away.
    const ada = await adaDevice(browser, baseURL!, url, secret, {
      sign: async template => {
        if (refuse && template.kind === KINDS.CREDENTIAL) throw new Error('The signer is not answering')
        return finalizeEvent(template, secret)
      },
      init: () => { localStorage.setItem('kithmoot.test.pass-seconds', '75') },
    })
    contexts.push(ada.context)
    await ada.page.locator('#callToggle').click()
    await expect(ada.page.locator('#callToggle')).toHaveAttribute('aria-label', 'Leave call')
    await micOn(ada.page)
    const adaOnBobs = bob.page.locator(`#room > .participant[data-participant="${adaKey}"]`)
    await expect(adaOnBobs).toHaveClass(/\bonCall\b/, { timeout: 30_000 })

    // The signer goes away: the renewal at half-life fails, and the pass runs out.
    refuse = true
    await expect(ada.page.locator('#passLapsedNotice')).toBeVisible({ timeout: 150_000 })
    await expect(ada.page.locator('#passLapsedText')).toContainText('Your pass for this room has run out')
    await expect(ada.page.locator('#passLapsedConfirm')).toHaveText('Confirm with signer')
    // Off the call here as the others see it, with the microphone stopped.
    await expect(ada.page.locator('#callToggle')).not.toHaveAttribute('aria-label', 'Leave call')
    await expect(ada.page.locator(`#room > .participant.onCall[data-participant="${adaKey}"]`)).toHaveCount(0)
    await expect.poll(() => ada.page.evaluate(micState)).toEqual({ capturing: 0, sending: 0 })
    await expect(adaOnBobs).toHaveCount(0, { timeout: 30_000 })

    // Still refusing: the notice says so and keeps the button.
    await ada.page.locator('#passLapsedConfirm').click()
    await expect(ada.page.locator('#passLapsedText')).toContainText('did not confirm', { timeout: 30_000 })

    // The signer is back: one press renews the pass and rejoins the call.
    refuse = false
    await ada.page.locator('#passLapsedConfirm').click()
    await expect(ada.page.locator('#passLapsedNotice')).toBeHidden({ timeout: 30_000 })
    await expect(ada.page.locator('#callToggle')).toHaveAttribute('aria-label', 'Leave call', { timeout: 30_000 })
    await expect(adaOnBobs).toHaveClass(/\bonCall\b/, { timeout: 30_000 })
  } finally {
    for (const context of contexts) await context.close().catch(() => {})
  }
})
