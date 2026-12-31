import { test, expect, type Page } from '@playwright/test'
import { createRoom, namesCallRelay, newDeviceContext, openCall, openCallSettings, openSettings, roomMenuItem, showChats, startRoom } from './browser.js'
import { accountDevice, signInAccount } from './nostr-account.js'
import { testRelays } from './relays.js'

/**
 * Settings › Calls and Settings › Relays (design-connections-calls, 12.1):
 * the list, the summary and the rows it explains, Back and its focus, the
 * relay server form, the STUN status, and the rule that only the Public call
 * relays page asks any Nostr relay for adverts.
 */

/** What a fresh device says, with and without a relay named by the build. */
const fresh = () => namesCallRelay()
  ? { head: 'Direct, with automatic relay fallback', body: 'Calls try a direct connection, then use the default call relay when the network needs it. You do not need to set anything up. A relay you choose below takes priority.' }
  : { head: 'Direct only', body: 'Calls connect device to device. Some networks block that, so a call may not connect. Set up a relay below to carry those calls.' }
const SERVER = { 'kithmoot.call-relay.v1': JSON.stringify({ urls: ['turn:relay.example.org:3478'], username: 'user', credential: 'password' }) }

async function visit(browser: Parameters<typeof newDeviceContext>[0], baseURL: string, storage: Record<string, string> = {},
  viewport = { width: 1280, height: 860 }, hasTouch = false): Promise<{ close(): Promise<void>; page: Page }> {
  test.skip(!testRelays()?.length, 'needs the offline test relay')
  const context = await newDeviceContext(browser, baseURL, { viewport, hasTouch })
  await context.addInitScript(items => { for (const [key, value] of Object.entries(items)) localStorage.setItem(key, value) }, storage)
  const page = await context.newPage()
  await page.goto(baseURL)
  await expect(page.locator('#openAppSettings')).toBeVisible({ timeout: 30_000 })
  return { page, close: () => context.close() }
}

test('the list has Calls after Messages and a fresh device says whether a relay stands behind its calls', async ({ browser, baseURL }) => {
  const { page, close } = await visit(browser, baseURL!)
  try {
    await openSettings(page)
    await expect(page.locator('#settingsPane [data-settings-page="main"] .infoRowTitle')).toHaveText(['Account', 'Profile', 'Notifications', 'Messages', 'Calls', 'Display', 'Privacy', 'Relays', 'Keyboard shortcuts', 'About and help', 'What’s new'])
    await expect(page.getByRole('button', { name: /Connections/ })).toHaveCount(0)
    await expect(page.locator('#settingsSubcalls')).toHaveText(fresh().head)
    await openSettings(page, 'Calls')
    await expect(page.locator('#callsHead')).toHaveText(fresh().head)
    await expect(page.locator('#callsBody')).toHaveText(fresh().body)
    // A browser has no built-in relay.
    const rows = page.locator('[data-settings-page="calls"] .infoRows > button:not([hidden]) .infoRowTitle')
    await expect(rows).toHaveText(['My microphone', 'Your KithMoot node', 'Your Spry node', 'Relay server', 'Public call relays', 'STUN settings'])
    await expect(page.locator('#callsSubSpry')).toHaveText('Not paired')
    await expect(page.locator('#callsSubServer')).toHaveText('Not set up')
    await expect(page.locator('#callsSubPublic')).toHaveText('Off')
    await expect(page.locator('#callsSubAdvanced')).toHaveText('STUN server: Cloudflare (default fallback)')
    await expect(page.locator('#callsHead')).toHaveAttribute('aria-live', 'polite')
    // No bordered boxes from the old page: the only fieldsets are Display's and Where files go.
    const fieldsets = await page.evaluate(() => ({
      all: document.querySelectorAll('#settingsPane fieldset').length,
      others: document.querySelectorAll('#settingsPane [data-settings-page="display"] fieldset, #settingsPane [data-settings-page="files"] fieldset').length,
    }))
    expect(fieldsets.all).toBe(fieldsets.others)
  } finally { await close() }
})

test('the same Calls settings on a phone', async ({ browser, baseURL }) => {
  const { page, close } = await visit(browser, baseURL!, {}, { width: 390, height: 844 })
  try {
    await openSettings(page, 'Calls')
    await expect(page.locator('[data-settings-page="calls"] .infoRows > button:not([hidden]) .infoRowTitle')).toHaveText(['My microphone', 'Your KithMoot node', 'Your Spry node', 'Relay server', 'Public call relays', 'STUN settings'])
    await expect(page.locator('#settingsRowCallRelay')).toBeHidden()
  } finally { await close() }
})

test('Mic setup is in the room menu on a phone before joining, and in More during the call', async ({ browser, baseURL }) => {
  const { page, close } = await visit(browser, baseURL!, { 'kithmoot.call.micOnJoin': 'off' }, { width: 390, height: 844 })
  try {
    await createRoom(page, baseURL!)
    const roomSetup = page.locator('#roomMicSetup')
    const panel = page.getByRole('dialog', { name: 'Microphone & background noise' })
    // The phone's room bar keeps one line: Mic setup is an item of its ⋯.
    await expect(roomSetup).toBeHidden()
    await roomMenuItem(page, 'Mic setup…')
    await expect(panel.getByText('Your settings apply in every room on this device.', { exact: false })).toBeVisible()
    await expect(panel.getByRole('button', { name: 'Test microphone' })).toBeEnabled()
    await panel.getByRole('checkbox', { name: 'Noise gate' }).check()
    await panel.getByRole('slider', { name: 'Threshold' }).fill('-42')
    await panel.getByRole('button', { name: 'Done' }).click()
    await expect(page.locator('#roomMenu')).toBeFocused()
    await expect(page.locator('#deviceControls')).toBeHidden()

    await openCall(page)
    // In the call it is the call's own, so the room no longer offers it.
    await expect(roomSetup).toHaveJSProperty('hidden', true)
    const mic = page.locator('#toggleMic')
    const more = page.getByRole('button', { name: 'More call controls' })
    const updateNotice = page.locator('#updateNotice')
    await updateNotice.evaluate(element => { (element as HTMLElement).hidden = false })
    await expect(updateNotice).toBeInViewport()
    // The phone's bar keeps one row: Mic setup is My microphone… in More.
    await expect(page.locator('#callMicSetup')).toBeHidden()
    await more.click()
    await page.getByRole('menuitem', { name: 'My microphone…' }).click()
    await expect(panel.getByRole('slider', { name: 'Threshold' })).toHaveValue('-42')
    await expect(panel.getByRole('button', { name: 'Test microphone' })).toBeEnabled()
    await panel.getByRole('button', { name: 'Done' }).click()
    await expect(more).toBeFocused()
    await expect(mic).toHaveAttribute('data-on', 'false')
    await expect(page.locator('#updateApp')).toBeInViewport()
    await updateNotice.evaluate(element => { (element as HTMLElement).hidden = true })
    await page.locator('#leaveCall').click()
    await showChats(page)
    await startRoom(page, { roomName: 'Second microphone room' })
    await roomMenuItem(page, 'Mic setup…')
    await expect(panel.getByRole('slider', { name: 'Threshold' })).toHaveValue('-42')
  } finally { await close() }
})

test('a private soundcheck meters the noise gate and releases the microphone when closed', async ({ browser, baseURL }) => {
  const { page, close } = await visit(browser, baseURL!, {}, { width: 390, height: 844 })
  try {
    const input = await page.evaluateHandle(() => {
      const captures: { track: MediaStreamTrack; gain: GainNode; context: AudioContext; input: MediaTrackConstraints }[] = []
      const control: { hold: boolean; pending?: { allow: () => void; deny: () => void }; captures: typeof captures } = { hold: false, captures }
      navigator.mediaDevices.enumerateDevices = async () => [
        { kind: 'audioinput', deviceId: 'studio-mic', label: 'Studio microphone' } as MediaDeviceInfo,
      ]
      navigator.mediaDevices.getUserMedia = async constraints => {
        if (control.hold) await new Promise<void>((resolve, reject) => {
          control.pending = {
            allow: resolve,
            deny: () => reject(new DOMException('Permission denied', 'NotAllowedError')),
          }
        })
        const context = new AudioContext()
        await context.resume()
        const tone = context.createOscillator()
        const gain = context.createGain()
        gain.gain.value = 0.001
        const output = context.createMediaStreamDestination()
        tone.connect(gain).connect(output)
        tone.start()
        const track = output.stream.getAudioTracks()[0]!
        captures.push({ track, gain, context, input: constraints!.audio as MediaTrackConstraints })
        const stop = track.stop.bind(track)
        track.stop = () => { stop(); void context.close() }
        return output.stream
      }
      return control
    })
    await openSettings(page, 'Calls')
    const row = page.getByRole('button', { name: /My microphone/ })
    await row.click()
    const dialog = page.getByRole('dialog', { name: 'Microphone & background noise' })
    await expect(dialog).toBeVisible()
    await dialog.getByLabel('Microphone input').selectOption({ label: 'Studio microphone' })
    const gate = dialog.getByLabel('Noise gate', { exact: true })
    const threshold = dialog.getByRole('slider', { name: 'Threshold' })
    const calibrate = dialog.getByRole('button', { name: 'Calibrate automatically' })
    await expect(calibrate).toBeEnabled()
    expect(await input.evaluate(({ captures }) => captures.length)).toBe(0)

    await calibrate.click()
    await expect(dialog.getByText('Stay quiet for 3 seconds', { exact: false })).toBeVisible()
    await expect(dialog.getByText(/Threshold set to -5[34] dBFS/)).toBeVisible()
    await expect(gate).toBeChecked()
    const automaticThreshold = await threshold.inputValue()
    await expect.poll(() => input.evaluate(({ captures }) => captures[0]!.track.readyState)).toBe('ended')

    await dialog.getByRole('button', { name: 'Test microphone' }).click()
    await expect(dialog.locator('#micGateInputValue')).toHaveText('-60 dBFS')
    await input.evaluate(({ captures }) => { captures[1]!.gain.gain.value = 0.35 })
    await expect(dialog.getByText('Gate open')).toBeVisible()
    await calibrate.click()
    await expect(dialog.getByText('It was too loud to calibrate.', { exact: false })).toBeVisible()
    await expect(threshold).toHaveValue(automaticThreshold)

    await calibrate.click()
    await dialog.getByRole('button', { name: 'Cancel calibration' }).click()
    await expect(dialog.getByText('Calibration cancelled.', { exact: false })).toBeVisible()
    await expect(threshold).toHaveValue(automaticThreshold)
    await dialog.getByRole('button', { name: 'Reset to default' }).click()
    await expect(threshold).toHaveValue('-48')
    await threshold.fill('-45')
    await input.evaluate(({ captures }) => { captures[1]!.gain.gain.value = 0.0005 })
    await expect(dialog.getByText('Gate closed')).toBeVisible()
    expect(await input.evaluate(({ captures }) => captures[1]!.input.deviceId)).toEqual({ exact: 'studio-mic' })
    await input.evaluate(({ captures }) => { captures[1]!.gain.gain.value = 0.12 })
    await expect(dialog.getByText('Gate open')).toBeVisible()
    await dialog.getByRole('button', { name: 'Record a soundcheck' }).click()
    await expect(dialog.locator('audio')).toHaveAttribute('src', /^blob:/)
    await expect(dialog.locator('audio')).toBeVisible()
    await dialog.getByRole('button', { name: 'Done' }).click()
    await expect(row).toBeFocused()
    await expect.poll(() => input.evaluate(({ captures }) => captures[1]!.track.readyState)).toBe('ended')
    await expect(dialog).toBeHidden()

    await row.click()
    await input.evaluate(control => { control.hold = true })
    await calibrate.click()
    await expect(dialog.getByText('Starting microphone…')).toBeVisible()
    await expect.poll(() => input.evaluate(control => !!control.pending)).toBe(true)
    await dialog.getByRole('button', { name: 'Cancel calibration' }).click()
    await input.evaluate(control => { control.pending!.allow(); control.pending = undefined })
    await expect.poll(() => input.evaluate(({ captures }) => captures[2]?.track.readyState)).toBe('ended')
    await expect(threshold).toHaveValue('-45')
    await calibrate.click()
    await expect.poll(() => input.evaluate(control => !!control.pending)).toBe(true)
    await input.evaluate(control => control.pending!.deny())
    await expect(dialog.getByText('Allow microphone access', { exact: false })).toBeVisible()
    await expect(threshold).toHaveValue('-45')
    await dialog.getByRole('button', { name: 'Done' }).click()

    await page.reload()
    await openSettings(page, 'Calls')
    await row.click()
    await expect(dialog.getByRole('slider', { name: 'Threshold' })).toHaveValue('-45')
    await expect(dialog.getByLabel('Microphone input')).toHaveValue('studio-mic')
  } finally { await close() }
})

test('a saved relay server names itself, outranks public relays, and is removed only after asking', async ({ browser, baseURL }) => {
  const { page, close } = await visit(browser, baseURL!)
  try {
    await openCallSettings(page, 'Relay server')
    const urls = page.getByLabel('Addresses', { exact: true })
    await expect(urls).not.toHaveAttribute('placeholder', /.+/)
    await expect(page.locator('#callRelayRemove')).toBeHidden()
    // An invalid address is marked and the parser's words sit beside the field.
    await urls.fill('relay.example.org')
    await page.getByLabel('Username', { exact: true }).fill('user')
    await page.getByLabel('Password', { exact: true }).fill('password')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(urls).toHaveAttribute('aria-invalid', 'true')
    await expect(page.locator('#callRelayFieldError')).toContainText('Use turn:host:3478 or turns:host:5349')
    await expect(urls).toHaveAccessibleDescription(/They start with turn: or turns:\./)
    await urls.fill('turn:relay.example.org:3478')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(urls).not.toHaveAttribute('aria-invalid', 'true')
    await expect(page.locator('#callRelayStatus')).toHaveText('Saved. Leave and reopen a room to use it.')
    await expect(page.locator('#callRelayHead')).toHaveText('Set up: relay.example.org')

    await page.locator('#settingsBack').click()
    await expect(page.locator('#callsHead')).toHaveText('Direct, or through your relay server')
    await expect(page.locator('#callsSubServer')).toHaveText('Set up · relay.example.org')
    await expect(page.locator('#settingsSubcalls')).toHaveText('Direct, or through your relay server')

    // A saved private server prevents turning on public discovery.
    await page.locator('#callsRowPublic').click()
    const toggle = page.getByLabel('Find public call relays on my Nostr relays')
    await expect(toggle).toBeDisabled()
    await expect(toggle).not.toBeChecked()
    await expect(page.locator('#publicRelaysBlocked')).toHaveText('Your device or this room has its own connection settings. Public call relays won’t be looked up.')
    await expect(page.locator('#publicRelaysPicker')).toBeHidden()
    await page.locator('#settingsBack').click()
    await expect(page.locator('#callsSubPublic')).toHaveText('Off')

    await page.locator('#callsRowServer').click()
    await page.getByRole('button', { name: 'Remove…', exact: true }).click()
    await expect(page.locator('#actionDialog')).toContainText('Remove this relay server?')
    await page.locator('#actionCancel').click()
    expect(await page.evaluate(() => localStorage.getItem('kithmoot.call-relay.v1'))).not.toBeNull()
    await page.getByRole('button', { name: 'Remove…', exact: true }).click()
    await page.locator('#actionConfirm').click()
    await expect.poll(() => page.evaluate(() => localStorage.getItem('kithmoot.call-relay.v1'))).toBeNull()
    await page.locator('#settingsBack').click()
    await expect(page.locator('#callsSubServer')).toHaveText('Not set up')
    await page.locator('#callsRowPublic').click()
    await expect(toggle).toBeEnabled()
    await expect(toggle).not.toBeChecked()
    await expect(page.locator('#publicRelaysBlocked')).toBeHidden()
  } finally { await close() }
})

test('a saved server takes priority over earlier public discovery and still lets the user turn it off', async ({ browser, baseURL }) => {
  const { page, close } = await visit(browser, baseURL!, {
    ...SERVER, 'kithmoot.public-call-relays.v1': JSON.stringify({ v: 1, on: true }),
  })
  try {
    await openSettings(page, 'Calls')
    await expect(page.locator('#callsSubPublic')).toHaveText('On · not used: you have your own relay')
    await page.locator('#callsRowPublic').click()
    const toggle = page.getByLabel('Find public call relays on my Nostr relays')
    await expect(toggle).toBeChecked()
    await expect(page.locator('#publicRelaysBlocked')).toBeVisible()
    await expect(page.locator('#publicRelaysPicker')).toBeHidden()
    await toggle.uncheck()
    await expect(toggle).toBeDisabled()
    await page.locator('#settingsBack').click()
    await expect(page.locator('#callsSubPublic')).toHaveText('Off')
    await expect(page.locator('#callsSubServer')).toHaveText('Set up · relay.example.org')
  } finally { await close() }
})

test('only the Public call relays page asks Nostr relays for adverts', async ({ browser, baseURL }) => {
  const { page, close } = await visit(browser, baseURL!, { 'kithmoot.public-call-relays.v1': JSON.stringify({ v: 1, on: true }) })
  try {
    let lookups = 0
    page.on('websocket', socket => socket.on('framesent', frame => {
      const text = typeof frame.payload === 'string' ? frame.payload : frame.payload.toString()
      if (text.startsWith('["REQ"') && text.includes('31478')) lookups++
    }))
    await openSettings(page, 'Calls')
    await expect(page.locator('#callsSubPublic')).toHaveText('On · none chosen')
    await page.waitForTimeout(3000)
    expect(lookups).toBe(0)
    await page.locator('#callsRowPublic').click()
    await expect.poll(() => lookups, { timeout: 10_000 }).toBe(1)
    await page.waitForTimeout(1500)
    expect(lookups).toBe(1)
  } finally { await close() }
})

test('Back from each page under Calls lands on Calls with focus on the row, and Back from Calls on the list', async ({ browser, baseURL }) => {
  const { page, close } = await visit(browser, baseURL!)
  try {
    for (const [row, title] of [['callsRowSpry', 'Your Spry node'], ['callsRowServer', 'Relay server'], ['callsRowPublic', 'Public call relays'], ['callsRowAdvanced', 'STUN settings']] as const) {
      await openSettings(page, 'Calls')
      await page.locator(`#${row}`).click()
      await expect(page.locator('#settingsTitle')).toHaveText(title)
      await expect(page.locator('#settingsTitle')).toBeFocused()
      await page.locator('#settingsBack').click()
      await expect(page.locator('#settingsTitle')).toHaveText('Calls')
      await expect(page.locator(`#${row}`)).toBeFocused()
    }
    await page.locator('#settingsBack').click()
    await expect(page.locator('#settingsTitle')).toHaveText('Settings')
    await expect(page.locator('#settingsRowcalls')).toBeFocused()
  } finally { await close() }
})

test('STUN settings show the default, custom server and saved off choice', async ({ browser, baseURL }) => {
  const { page, close } = await visit(browser, baseURL!)
  try {
    await openCallSettings(page, 'STUN settings')
    await expect(page.locator('#callStunStatus')).toHaveText("Default STUN fallback is Cloudflare.")
    const field = page.getByLabel('Your STUN server')
    await field.fill('stun:stun.example.org:3478')
    await field.press('Enter')
    await expect(page.locator('#callStunStatus')).toHaveText('Using your STUN server: stun.example.org.')
    await page.locator('#settingsBack').click()
    await expect(page.locator('#callsSubAdvanced')).toHaveText('STUN server: stun.example.org')
    await page.locator('#callsRowAdvanced').click()
    await page.getByRole('button', { name: 'Turn off STUN' }).click()
    await expect(page.locator('#callStunStatus')).toHaveText('STUN is off on this device.')
    await page.reload()
    await openCallSettings(page, 'STUN settings')
    await expect(page.locator('#callStunStatus')).toHaveText('STUN is off on this device.')
    await page.getByRole('button', { name: 'Use default STUN' }).click()
    await expect(page.locator('#callStunStatus')).toHaveText('Default STUN fallback is Cloudflare.')
  } finally { await close() }
})

test('Privacy keeps a row for Hide my IP that opens Calls with the checkbox focused', async ({ browser, baseURL }) => {
  const { page, close } = await visit(browser, baseURL!, SERVER)
  try {
    await openSettings(page, 'Privacy')
    await page.locator('#privacyDeviceDetails > summary').click()
    await expect(page.locator('#privacyHideIpState')).toHaveText('Off')
    await page.locator('#privacyHideIpRow').click()
    await expect(page.locator('#settingsTitle')).toHaveText('Calls')
    expect(await page.evaluate(() => document.activeElement?.id)).toBe('privacyHideIp')
    await page.locator('#privacyHideIp').check()
    await expect(page.locator('#callsHead')).toHaveText('Always through your relay server')
    expect(await page.evaluate(() => localStorage.getItem('kithmoot.hide-ip.v1'))).toBe('1')
  } finally { await close() }
})

test('privacy badge sits with the navigation and tracks device settings', async ({ browser, baseURL }) => {
  const context = await accountDevice(browser, baseURL!)
  try {
    await context.addInitScript(() => localStorage.setItem('kithmoot.call-stun.v1', JSON.stringify(['stun:stun.cloudflare.com:3478'])))
    const page = await context.newPage()
    await page.setViewportSize({ width: 1280, height: 860 })
    await signInAccount(page, baseURL!)
    const badge = page.locator('#railMetadata + #railPrivacyScore')
    await expect(badge).toHaveAccessibleName('Privacy level 1 of 11')
    await expect(badge).toBeInViewport()
    await expect(badge.locator('.privacyScoreCircle')).toHaveText('1')
    expect(await badge.evaluate(b => getComputedStyle(b).getPropertyValue('--mini-dial-angle'))).toBe('-142deg')
    await badge.click()
    await expect(page.locator('#settingsTitle')).toHaveText('Privacy')
    await expect(page.locator('#settingsTitle')).toBeFocused()
    const dial = page.locator('#devicePrivacyDial')
    await expect(dial.locator('[data-dial-heading]')).toHaveText('Keep profile lookups local')
    await expect(dial.locator('[data-dial-why]')).toContainText('which profiles')
    await expect(page.locator('#privacyDeviceDetails')).toHaveJSProperty('open', false)
    await page.screenshot({ path: test.info().outputPath('privacy-dial-desktop.png') })
    const explore = dial.getByRole('slider', { name: 'Explore levels' })
    await explore.focus()
    await explore.press('End')
    await expect(dial.locator('[data-dial-status]')).toHaveText('In development · Level 11 · 100/100 goal')
    await page.screenshot({ path: test.info().outputPath('privacy-dial-eleven.png'), animations: 'disabled' })
    await expect(badge).toHaveAccessibleName('Privacy level 1 of 11')
    await expect(page.locator('#privacyHideIpState')).toHaveText('Off')
    await dial.getByRole('button', { name: 'Back to my next step' }).click()
    await expect(explore).toBeFocused()
    await expect(dial.locator('[data-dial-status]')).toHaveText('Next step · Level 2')
    await page.locator('#privacyDeviceDetails > summary').click()
    await expect(page.locator('#privacyScoreChecks li')).toHaveCount(12)
    await expect(page.locator('#privacyScoreChecks')).toContainText('Cloudflare')
    await expect(page.locator('#privacyScoreChecks')).toContainText('TURN and call relays')
    await expect(page.locator('#privacyScoreChecks')).toContainText('Includes public relays')
    await page.getByText('Compare messaging apps').click()
    const comparison = page.locator('#privacyComparisonRows')
    await expect(comparison.locator('li strong')).toHaveText([
      'KithMoot on this device55 / 100', 'SMS0 / 100', 'Telegram10 / 100',
      'WhatsApp50 / 100', 'Signal60 / 100',
    ])
    await page.getByRole('button', { name: 'Open call settings' }).click()
    await expect(page.locator('#settingsTitle')).toHaveText('Calls')
    await page.locator('#privacyHideIp').check()
    await expect(badge).toHaveAccessibleName('Privacy level 1 of 11')
    await badge.click()
    await expect(page.locator('#privacyScoreTotal')).toHaveText('64 / 100')
    // Hiding the address is only configured once a relay can carry the call.
    if (namesCallRelay()) await expect(dial.locator('[data-level="4"]')).toHaveClass(/configured/)
    else await expect(dial.locator('[data-level="4"]')).not.toHaveClass(/configured/)
    await dial.locator('[data-level="4"]').click()
    if (namesCallRelay()) await expect(dial.locator('[data-dial-status]')).toHaveText('Configured · Level 4')
    else await expect(dial.locator('[data-dial-status]')).not.toContainText('Configured')
    await expect(comparison.locator('li').first()).toContainText('64 / 100')
    await expect(page.locator('#privacyScoreChecks')).toContainText('Relay-only calls skip separate STUN discovery.')
    await page.getByRole('button', { name: 'Change STUN server' }).click()
    await expect(page.locator('#callStun')).toBeVisible()
    await badge.click()
    await page.getByRole('button', { name: 'Open message settings' }).click()
    await page.locator('#sendDeliveryReceipts').uncheck()
    await expect(badge).toHaveAccessibleName('Privacy level 1 of 11')
    await badge.click()
    const profiles = page.getByRole('button', { name: 'Open profile settings' })
    await profiles.click()
    await page.locator('#lookupProfiles').uncheck()
    await page.locator('#profileSettingsClose').click()
    await expect(profiles).toBeFocused()
    await expect(badge).toHaveAccessibleName(`Privacy level ${namesCallRelay() ? 4 : 3} of 11`)
  } finally { await context.close() }
})

test('privacy badge is in the phone navigation and opens copyable setup guidance', async ({ browser, baseURL }) => {
  const { page, close } = await visit(browser, baseURL!, {
    'kithmoot.account-network.v1': 'private-invitations',
    'kithmoot.hide-ip.v1': '1',
    'kithmoot.file-storage.v1': JSON.stringify({ mode: 'off', disclosure: 3 }),
    'kithmoot.delivery-receipts.v1': 'off',
    ...SERVER,
  }, { width: 320, height: 760 }, true)
  try {
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(baseURL!).origin })
    const badge = page.locator('#railMetadata + #railPrivacyScore')
    await expect(badge).toHaveAccessibleName('Privacy level 7 of 11')
    await expect(badge).toBeInViewport({ ratio: 1 })
    await expect(page.locator('.listHead #openAppSettings')).toBeInViewport({ ratio: 1 })
    await badge.click()
    const dial = page.locator('#devicePrivacyDial')
    await expect(dial.locator('[data-dial-status]')).toHaveText('Next step · Level 8')
    await expect(dial.locator('[data-dial-requirements] li.ready')).toHaveCount(2)
    const instrument = dial.locator('.privacyDialInstrument')
    const box = (await instrument.boundingBox())!
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(320)
    await page.screenshot({ path: test.info().outputPath('privacy-dial-phone.png') })
    await expect(dial.locator('[data-dial-agent]')).toHaveJSProperty('open', false)
    await dial.getByRole('button', { name: 'Copy AI prompt' }).tap()
    await expect(dial.getByRole('status')).toContainText('Copied. Paste into your AI assistant.')
    const agentPrompt = await page.evaluate(() => navigator.clipboard.readText())
    expect(agentPrompt).toContain('Level 8 of 11')
    expect(agentPrompt).toContain('Configured — Controlled storage')
    expect(agentPrompt).toContain('Still needed — Managed call relay')
    expect(agentPrompt).toContain('public fallback')
    expect(agentPrompt).not.toContain('relay.example.org')
    expect(agentPrompt).not.toContain('password')
    await page.locator('#privacyDeviceDetails > summary').click()
    await expect(page.locator('#privacyScoreTotal')).toHaveText('87 / 100')
    await expect(page.locator('#privacyScoreChecks')).toContainText('Your chosen TURN · relay.example.org')
    await expect(page.locator('#privacyScoreChecks')).not.toContainText('password')
    await page.getByText('Ask an AI for help with privacy').click()
    await page.locator('#copyPrivacyScorePrompt').click()
    await expect(page.locator('#privacyScoreCopyStatus')).toHaveText('Prompt copied.')
    const prompt = await page.evaluate(() => navigator.clipboard.readText())
    expect(prompt).toContain('private STUN, TURN, Nostr relays and Wildbloom')
    expect(prompt).not.toContain('relay.example.org')
    expect(prompt).not.toContain('password')
  } finally { await close() }
})

test('room privacy reports its own rules independently of the device score', async ({ browser, baseURL }) => {
  const { page, close } = await visit(browser, baseURL!, {
    'kithmoot.hide-ip.v1': '1',
    'kithmoot.profiles.enabled': 'false',
    'kithmoot.delivery-receipts.v1': 'off',
    'kithmoot.account-network.v1': 'nostr',
  })
  try {
    await createRoom(page, baseURL!)
    const roomScore = page.locator('.roomBar #chatSearch + #roomPrivacyScore')
    await expect(roomScore).toBeInViewport()
    await expect(roomScore).toHaveAccessibleName('Room privacy level 1 of 11')
    await expect(roomScore.locator('.privacyScoreCircle')).toHaveText('1')
    await page.locator('#roomPrivacyScore + #roomDiagnostics').click()
    const diagnostics = page.getByRole('dialog', { name: 'Diagnostics · This room' })
    await expect(diagnostics).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(diagnostics).toBeHidden()
    await roomScore.click()
    await expect(page.locator('#roomSheetTitle')).toHaveText('Privacy and connection')
    await expect(page.locator('#roomSheetTitle')).toBeFocused()
    const roomDial = page.locator('#roomPrivacyDial')
    await expect(roomDial.locator('[data-level="3"]')).toHaveClass(/configured/)
    await expect(roomDial.locator('[data-dial-heading]')).toHaveText('Decide who can join')
    await expect(roomDial.locator('[data-dial-status]')).toHaveText('Next step · Level 2')
    await page.screenshot({ path: test.info().outputPath('privacy-dial-room.png') })
    await roomDial.locator('[data-level="4"]').click()
    await expect(roomDial.locator('[data-dial-heading]')).toHaveText('Choose this room’s message route')
    await roomDial.getByRole('button', { name: 'Review room routes' }).click()
    await expect(page.locator('#relaySettings')).toBeVisible()
    await expect(page.locator('#relayScope option:checked')).toHaveText('This room')
    await page.locator('#relaySettingsClose').click()
    await expect(roomDial.locator('[data-dial-number]')).toHaveText('4')
    await roomDial.locator('[data-level="3"]').click()
    await roomDial.locator('[data-dial-action]').click()
    await expect(page.locator('#sendDeliveryReceipts')).toBeFocused()
    await page.locator('#backToPrivacyDial').click()
    await expect(roomDial.locator('[data-dial-status]')).toHaveText('Configured · Level 3')
    await page.locator('#privacyRoomDetails > summary').click()
    await expect(page.locator('#roomPrivacyScoreHeading')).toHaveText('Room configuration score 47 / 100')
    await expect(page.locator('#roomPrivacyJoinDetail')).toContainText('Anyone with a valid shared link')
    await expect(page.locator('#roomPrivacyChecks')).toContainText('Room message relays')
    await expect(page.locator('#roomPrivacyChecks')).toContainText('Members choose where uploads go')
    // Opening the room asked for a relay login and got none, so Hide my IP
    // address has nothing to go through and level 4 is not reached.
    await expect(page.locator('#railPrivacyScore')).toHaveAccessibleName('Privacy level 3 of 11')
  } finally { await close() }
})

test('the draft privacy benchmark presents setup-specific scores and evidence on a phone', async ({ browser, baseURL }) => {
  const { page, close } = await visit(browser, baseURL!, {}, { width: 390, height: 844 }, true)
  try {
    await openSettings(page, 'Privacy')
    const currentLevel = page.locator('#devicePrivacyDial [data-dial-current]')
    const before = await currentLevel.innerText()
    await page.getByText('Review the draft app benchmark').click()
    const rows = page.locator('#privacyBenchmarkRows > li')
    await expect(rows).toHaveCount(13)
    const whatsapp = rows.filter({ has: page.getByText('WhatsApp', { exact: true }) })
    await expect(whatsapp.locator('summary').getByText('Closed-source client')).toBeVisible()
    await whatsapp.locator('summary').click()
    await expect(whatsapp.getByRole('link', { name: 'Independent protocol research' })).toBeVisible()
    await expect(rows.filter({ hasText: 'Standard link rooms and public defaults' })).toContainText('Overall 57/100')
    const privateInvitations = rows.filter({ hasText: 'Private invitations, selected Bothy and file permission' })
    await expect(privateInvitations.locator('summary')).toContainText('Messages 66/100')
    await privateInvitations.locator('summary').click()
    await expect(privateInvitations.getByText(/delivery goal is 100\/100 overall for private invitations, including calls/)).toBeVisible()
    const anagram = rows.filter({ hasText: 'LNbits private chats and Iroh calls' })
    await anagram.locator('summary').click()
    await expect(anagram).toContainText('Calls 12/15')
    await expect(anagram.getByText('End-to-end encrypted private attachments · 0/5')).toBeVisible()
    await expect(anagram.getByRole('link', { name: 'Iroh call protocol' })).toBeVisible()
    const signal = rows.filter({ has: page.getByText('Signal', { exact: true }) })
    await expect(signal.locator('summary').getByText('Open-source client')).toBeVisible()
    await signal.locator('summary').click()
    await expect(signal.getByRole('link', { name: 'Android rebuild verification' })).toBeVisible()
    await expect(signal.getByText('Unverified checks could add up to 2 raw points for this setup.')).toBeVisible()
    await expect(rows.filter({ hasText: 'Android private conversations over Tor' })).toContainText('Messages 94/100 · Calls unavailable on this route')
    await expect(rows.filter({ hasText: '2.2.1 live private Bluetooth mesh' })).toContainText('Messages 82/100')
    await expect(rows.filter({ hasText: '2.2.1 private internet delivery over Tor' })).toContainText('Messages 74/100')
    await expect(currentLevel).toHaveText(before)
  } finally { await close() }
})

test('turning the privacy dial previews a step, then a real saved setting lights it ahead of time', async ({ browser, baseURL }) => {
  const { page, close } = await visit(browser, baseURL!)
  try {
    const badge = page.locator('#railPrivacyScore')
    await badge.click()
    const dial = page.locator('#devicePrivacyDial')
    const face = dial.locator('[data-dial-face]')
    const box = (await face.boundingBox())!
    const centre = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
    const moveTo = async (angle: number) => page.mouse.move(
      centre.x + box.width * .23 * Math.sin(angle * Math.PI / 180),
      centre.y - box.height * .23 * Math.cos(angle * Math.PI / 180))
    // A plain press between the numbers must work before the first move.
    // The surrounding navigation also has a non-numeric data-level.
    const errors: Error[] = []
    page.on('pageerror', error => errors.push(error))
    await moveTo(-90)
    await page.mouse.down()
    await expect(dial.locator('[data-dial-number]')).toHaveText('3')
    expect(errors).toEqual([])
    await moveTo(0)
    await expect(dial.locator('[data-dial-number]')).toHaveText('6')
    await moveTo(90)
    await moveTo(145)
    await moveTo(-170)
    await page.mouse.up()
    await expect(dial.locator('[data-dial-number]')).toHaveText('11')
    await expect(dial.locator('[data-dial-status]')).toContainText('In development')
    await expect(badge).toHaveAccessibleName('Privacy level 1 of 11')
    expect(await page.evaluate(() => localStorage.getItem('kithmoot.delivery-receipts.v1'))).toBeNull()
    await dial.locator('[data-level="4"]').click()
    await dial.getByRole('button', { name: 'Previous level' }).click()
    await expect(dial.locator('[data-dial-status]')).toHaveText('Plan ahead · Level 3')
    await dial.getByRole('button', { name: 'Turn off confirmations on this device' }).click()
    await expect(dial.getByRole('status')).toHaveText('Saved on this device.')
    await dial.locator('[data-dial-action]').click()
    await expect(page.locator('#sendDeliveryReceipts')).toBeFocused()
    await expect(page.locator('#sendDeliveryReceipts')).not.toBeChecked()
    await page.locator('#settingsBack').click()
    await expect(dial.locator('[data-dial-status]')).toHaveText('Configured · Level 3')
    await expect(dial.locator('[data-dial-how]')).toContainText('Ready ahead of time')
    await expect(dial.locator('[data-dial-evidence]')).toContainText('confirmations are off')
    await expect(badge).toHaveAccessibleName('Privacy level 1 of 11')
    await page.reload()
    await badge.click()
    await expect(dial.locator('[data-level="3"]')).toHaveClass(/configured/)
    await dial.locator('[data-level="2"]').click()
    await dial.getByRole('button', { name: 'Turn off public lookups' }).click()
    await expect(dial.getByRole('status')).toHaveText('Saved on this device.')
    await expect(page.locator('#lookupProfiles')).not.toBeChecked()
    await expect(badge).toHaveAccessibleName('Privacy level 3 of 11')
    await expect(dial.locator('[data-dial-status]')).toHaveText('Configured · Level 2')
    await expect(dial.locator('[data-dial-reset]')).toContainText('4')
    await page.screenshot({ path: test.info().outputPath('privacy-dial-configured.png'), animations: 'disabled' })
  } finally { await close() }
})

test('a touch drag turns the privacy dial and a blocked clipboard selects the matching prompt', async ({ browser, baseURL }) => {
  const { page, close } = await visit(browser, baseURL!, {}, { width: 390, height: 844 }, true)
  try {
    await page.locator('#railPrivacyScore').tap()
    const dial = page.locator('#devicePrivacyDial')
    const box = (await dial.locator('[data-dial-face]').boundingBox())!
    const cdp = await page.context().newCDPSession(page)
    const x = box.x + box.width / 2, y = box.y + box.height / 2
    // Model a drag that comes to rest before lifting the finger. Three
    // back-to-back events simulate a fling, so Chromium can consume the
    // next tap to stop it without sending a click to the Copy button.
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - box.width * .35 }] })
    await expect(dial.locator('[data-dial-number]')).toHaveText('7')
    await page.waitForTimeout(120) // Stationary part of the gesture.
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await expect(dial.locator('[data-dial-face]')).not.toHaveClass(/turning/)
    await cdp.detach()
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }))
    await dial.locator('[data-dial-copy]').tap()
    await expect(dial.getByRole('status')).toContainText('Copy the selected prompt')
    expect(await page.evaluate(() => window.getSelection()?.toString())).toContain('Level 7 of 11')
    await dial.locator('[data-level="11"]').tap()
    await expect(dial.getByRole('status')).toBeEmpty()
    await expect(dial.locator('[data-dial-prompt]')).toContainText('in development')
  } finally { await close() }
})

test('privacy dial takes a saved TURN route to Test and reports a failed check on return', async ({ browser, baseURL }) => {
  const { page, close } = await visit(browser, baseURL!, SERVER)
  try {
    await page.locator('#railPrivacyScore').click()
    const dial = page.locator('#devicePrivacyDial')
    await dial.locator('[data-level="7"]').click()
    await expect(dial.locator('[data-dial-status]')).toHaveText('Configured · Level 7')
    await expect(dial.locator('[data-dial-evidence]')).toContainText('Use Test')
    await dial.locator('[data-dial-action]').click()
    await expect(page.locator('#callRelayCheck')).toBeFocused()
    // Reject creation before any test data can leave this browser.
    await page.evaluate(() => Object.defineProperty(window, 'RTCPeerConnection', { value: class { constructor() { throw Error('Offline') } } }))
    await page.locator('#callRelayCheck').click()
    await expect(page.locator('#callRelayStatus')).toContainText('did not complete')
    await page.locator('#backToPrivacyDial').click()
    await expect(dial.locator('[data-dial-number]')).toHaveText('7')
    await expect(dial.locator('[data-level="7"]')).not.toHaveClass(/configured/)
    await expect(dial.locator('[data-dial-evidence]')).toContainText('last relay test failed')
    await expect(dial.locator('[data-dial-prompt]')).not.toContainText('relay.example.org')
  } finally { await close() }
})

test('privacy dial does not report a saved change when browser storage refuses it', async ({ browser, baseURL }) => {
  const { page, close } = await visit(browser, baseURL!)
  try {
    await page.locator('#railPrivacyScore').click()
    const dial = page.locator('#devicePrivacyDial')
    await dial.locator('[data-level="3"]').click()
    await page.evaluate(() => {
      const write = Storage.prototype.setItem
      Storage.prototype.setItem = function (key, value) {
        if (key === 'kithmoot.delivery-receipts.v1') throw new DOMException('Storage unavailable')
        write.call(this, key, value)
      }
    })
    await dial.locator('[data-dial-action]').click()
    await expect(dial.getByRole('status')).toContainText('could not be saved')
    await expect(dial.locator('[data-level="3"]')).not.toHaveClass(/configured/)
    await expect(page.locator('#sendDeliveryReceipts')).toBeChecked()
  } finally { await close() }
})
