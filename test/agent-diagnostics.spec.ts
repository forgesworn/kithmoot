import { test, expect, type Page } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { createRoom, join, newDeviceContext, open, openCall, openSettings, SYNTHETIC_MIC, turnOnMedia, turnOnMicrophone } from './browser.js'

/** Keeps what the app puts on the clipboard, through either API. */
const CAPTURE_CLIPBOARD = () => {
  const store = window as unknown as { copied?: string }
  Object.defineProperty(navigator.clipboard, 'write', { configurable: true, value: async (items: ClipboardItem[]) => {
    store.copied = await (await items[0]!.getType('text/plain')).text()
  } })
  Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: async (text: string) => { store.copied = text } })
}

const REFUSE_CLIPBOARD = () => {
  const refuse = async () => { throw new DOMException('Denied', 'NotAllowedError') }
  Object.defineProperty(navigator.clipboard, 'write', { configurable: true, value: refuse })
  Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: refuse })
}

function body(text: string): any {
  return JSON.parse(text.slice(text.indexOf('```json\n') + 8, text.lastIndexOf('\n```')))
}

async function copied(page: Page): Promise<string> {
  await expect.poll(() => page.evaluate(() => (window as unknown as { copied?: string }).copied ?? '')).toContain('```json')
  return page.evaluate(() => (window as unknown as { copied: string }).copied)
}

test('support report previews locally and sends a sealed DM only on request', async ({ browser, baseURL }) => {
  const context = await newDeviceContext(browser, baseURL!)
  try {
    const offered: string[] = []
    // Intercept every non-fixture socket before loading the app. Never
    // contact a real inbox in this test.
    await context.routeWebSocket(url => !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), socket => {
      socket.onMessage(raw => {
        const [verb, event] = JSON.parse(String(raw))
        if (verb !== 'EVENT') return
        offered.push(String(raw))
        socket.send(JSON.stringify(['OK', event.id, true, '']))
      })
    })
    const page = await context.newPage()
    const url = await createRoom(page, baseURL!, undefined, 'Confidential reporter')
    await open(page, url, 'Confidential reporter')
    await join(page)
    await page.locator('#roomDiagnostics').click()
    await page.locator('#diagnosticsPanelReport').click()
    const preview = page.locator('#supportReportText')
    await expect(preview).toHaveValue(/^KithMoot report [0-9a-f]{12}/)
    const release = await (await context.request.get(new URL('whats-new.json', baseURL!).href)).json()
    expect(await preview.inputValue()).toContain(`Web ${release.desktopVersion ?? release.id} · room`)
    expect(await preview.inputValue()).not.toMatch(/Confidential|localhost|wss:|https:|127\.0\.0\.1/)
    expect(offered).toEqual([])
    await page.locator('#supportReportClose').click()
    await expect(preview).toHaveValue('')
    await page.locator('#roomDiagnostics').click()
    await page.locator('#diagnosticsPanelReport').click()
    await expect(page.locator('#supportReportSend')).toBeEnabled()
    const reference = (await preview.inputValue()).split('\n')[0]!.split(' ').at(-1)!
    await page.locator('#supportReportSend').click()
    await expect(page.locator('#supportReportStatus')).toContainText(`A relay accepted report ${reference}`)
    await expect(page.locator('#supportReportSend')).toBeDisabled()
    expect(offered.length).toBeGreaterThan(0)
    for (const wire of offered) {
      expect(JSON.parse(wire)[1].kind).toBe(1059)
      expect(wire).not.toContain(reference)
      expect(wire).not.toContain('Confidential reporter')
    }
  } finally { await context.close() }
})

test('call copies follow camera frames from encoding to the receiving tile', async ({ browser, baseURL }) => {
  const a = await newDeviceContext(browser, baseURL!), b = await newDeviceContext(browser, baseURL!)
  try {
    for (const context of [a, b]) await context.addInitScript(CAPTURE_CLIPBOARD)
    await a.addInitScript(SYNTHETIC_MIC)
    const ada = await a.newPage(), bob = await b.newPage()
    const url = await createRoom(ada, baseURL!)
    for (const [page, name] of [[ada, 'Ada'], [bob, 'Bob']] as const) {
      await open(page, url, name)
      await join(page)
      await openCall(page)
    }
    await turnOnMedia(ada)
    await expect(bob.locator('#room .participant video:not(.awaitingFrame)').first()).toBeVisible()
    async function read(page: Page, direction: 'inbound' | 'outbound') {
      await page.locator('#roomDiagnostics').click()
      const panel = page.getByRole('dialog', { name: 'Diagnostics · This call' })
      await expect.poll(async () => {
        await page.evaluate(() => { (window as any).copied = '' })
        await panel.getByRole('button', { name: 'Copy diagnostics' }).click()
        const facts = body(await copied(page))
        const streams = facts.connections.filter((c: any) => c.current).flatMap((c: any) => c.stats?.[direction] ?? [])
        return streams.some((row: any) => direction === 'outbound'
          ? row.role === 'camera' && row.recent?.framesEncoded > 0 && row.recent?.framesSent > 0
          : row.tile?.role === 'camera' && row.tile.state === 'visible' && row.recent?.framesDecoded > 0 && row.recent?.tileFrames > 0)
      }, { timeout: 20000, intervals: [1000] }).toBe(true)
    }
    await Promise.all([read(ada, 'outbound'), read(bob, 'inbound')])
  } finally { await a.close(); await b.close() }
})

test('one press in a call copies what an agent needs, without keys, links or names', async ({ browser, baseURL }, info) => {
  const a = await newDeviceContext(browser, baseURL!), b = await newDeviceContext(browser, baseURL!)
  try {
    await a.addInitScript(SYNTHETIC_MIC)
    await b.addInitScript(CAPTURE_CLIPBOARD)
    const ada = await a.newPage(), bob = await b.newPage()
    const url = await createRoom(ada, baseURL!)
    for (const [page, name] of [[ada, 'Ada'], [bob, 'Bob']] as const) {
      await open(page, url, name)
      await join(page)
      await openCall(page)
    }
    await turnOnMicrophone(ada)
    await bob.locator('#callExtras').click()
    await bob.getByRole('menuitem', { name: 'Connection details…' }).click()
    const details = bob.getByRole('dialog', { name: 'Connection details' })
    await expect(details).toContainText('Received audio · 1 stream ·', { timeout: 30_000 })
    await details.getByRole('button', { name: 'Close Connection details' }).click()

    // On the call, the room bar's button speaks for the call; the call bar keeps its six.
    await expect(bob.getByRole('toolbar', { name: 'Call controls' }).getByRole('button', { name: /Diagnostics/ })).toHaveCount(0)
    const opener = bob.locator('#roomDiagnostics')
    await expect(opener).toHaveAccessibleName('Diagnostics')
    await opener.click()
    const panel = bob.getByRole('dialog', { name: 'Diagnostics · This call' })
    await expect(panel).toBeVisible()
    await bob.screenshot({ path: info.outputPath('call-panel-1280.png') })
    await expect(opener).toHaveAttribute('aria-expanded', 'true')
    await panel.getByRole('button', { name: 'Copy diagnostics' }).click()
    await expect(panel.getByRole('status')).toHaveText('Copied. Paste it into your agent, or send it to whoever is helping.')

    const text = await copied(bob)
    expect(text.startsWith('KithMoot detailed diagnostics\n')).toBe(true)
    // Only Ada turned on a microphone. Bob receives sound without sending.
    expect(text).toContain('What stands out:\n- This device has no microphone, camera or screen track.')
    expect(text).not.toContain('no audio or video has arrived')
    const facts = body(text)
    expect(facts.media.localTracks).toEqual([])
    expect(facts.format).toBe('kithmoot-diagnostics/1')
    expect(facts.scope).toBe('call')
    expect(facts.room).toMatchObject({ route: 'relays', open: true })
    expect(facts.room.relays.length).toBeGreaterThan(0)
    expect(facts.call).toMatchObject({ onCall: true })
    expect(facts.call.id).toMatch(/^[0-9a-f]{8}$/)
    const live = facts.connections.filter((c: any) => c.current && c.connection === 'connected')
    expect(live.length).toBeGreaterThan(0)
    expect(live.some((c: any) => c.stats?.inbound.some((row: any) => row.kind === 'audio' && row.bytes > 0))).toBe(true)
    expect(live[0].timeline.some((line: string) => / connection connected$/.test(line))).toBe(true)

    // Nothing that opens the room, identifies a person or reaches a machine.
    expect(text).not.toContain(url.split('#')[1]!.slice(0, 24))
    expect(text).not.toMatch(/[0-9a-f]{64}/)
    expect(text).not.toMatch(/\bnsec1/)
    expect(text).not.toContain('Ada')
    expect(text).not.toContain('Bob')
    expect(text).not.toMatch(/"(address|ip|candidate|sdp)":/i)

    await bob.keyboard.press('Escape')
    await expect(panel).toBeHidden()
    await expect(opener).toBeFocused()
    await expect(opener).toHaveAttribute('aria-expanded', 'false')

    await opener.click()
    await expect(panel).toBeVisible()
    await opener.click()
    await expect(panel).toBeHidden()

    // More has it too, for a phone whose call hides the room bar.
    await bob.locator('#callExtras').click()
    await bob.getByRole('menuitem', { name: 'Diagnostics…' }).click()
    await expect(panel).toBeVisible()
    await expect(bob.getByRole('heading', { name: 'Diagnostics · This call' })).toBeFocused()
  } finally { await a.close(); await b.close() }
})

test('in a room the room bar button copies the room, without connections or media', async ({ browser, baseURL }, info) => {
  for (const size of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    const context = await newDeviceContext(browser, baseURL!, { viewport: size })
    try {
      await context.addInitScript(CAPTURE_CLIPBOARD)
      const page = await context.newPage()
      const url = await createRoom(page, baseURL!)
      await open(page, url, 'Ada')
      await join(page)
      // On a phone the header leaves Diagnostics to the ⋯ menu.
      if (size.width < 600) {
        await expect(page.locator('#roomDiagnostics')).toBeHidden()
        await page.locator('#roomMenu').click()
        await page.getByRole('menuitem', { name: 'Diagnostics…' }).click()
      } else await page.locator('#roomDiagnostics').click()
      const panel = page.getByRole('dialog', { name: 'Diagnostics · This room' })
      await expect(panel).toBeVisible()
      await expect(page.getByRole('heading', { name: 'Diagnostics · This room' })).toBeFocused()
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      const box = (await panel.boundingBox())!
      expect(box.x).toBeGreaterThanOrEqual(0)
      expect(box.x + box.width).toBeLessThanOrEqual(size.width)
      await page.screenshot({ path: info.outputPath(`room-panel-${size.width}.png`) })
      const scan = await new AxeBuilder({ page }).include('#diagnosticsPanel').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze()
      expect(scan.violations.map(v => `${v.id}: ${v.nodes.map(n => n.target.join(' ')).join(', ')}`)).toEqual([])
      await panel.getByRole('button', { name: 'Copy diagnostics' }).click()
      const facts = body(await copied(page))
      expect(facts.scope).toBe('room')
      expect(facts.room).toMatchObject({ open: true })
      expect(facts.connections).toEqual([])
      expect(facts.media).toBeUndefined()
      await panel.getByRole('button', { name: 'Run checks' }).click()
      await expect(page.locator('#diagnostics')).toBeVisible()
      await expect(page.locator('#diagnostics')).toContainText('This device opened the room.')
    } finally { await context.close() }
  }
})

test('the room owner turns detailed statistics on, everyone sees it, and one copy gathers every device', async ({ browser, baseURL }, info) => {
  const a = await newDeviceContext(browser, baseURL!), b = await newDeviceContext(browser, baseURL!, { viewport: { width: 390, height: 844 } })
  try {
    await b.addInitScript(CAPTURE_CLIPBOARD)
    const ada = await a.newPage(), bob = await b.newPage()
    const url = await createRoom(ada, baseURL!)
    for (const [page, name] of [[ada, 'Ada'], [bob, 'Bob']] as const) {
      await open(page, url, name)
      await join(page)
    }

    // Off by default; a guest is told who can turn it on, and has no switch.
    // On Bob's phone Diagnostics is a ⋯ item while statistics are off.
    await expect(bob.locator('#roomDiagnostics')).toBeHidden()
    await bob.locator('#roomMenu').click()
    await bob.getByRole('menuitem', { name: 'Diagnostics…' }).click()
    const bobPanel = bob.getByRole('dialog', { name: 'Diagnostics · This room' })
    await expect(bobPanel).toContainText('Detailed statistics are off, so Copy holds this device\'s view only. The person who made this room can turn them on.')
    await expect(bobPanel.getByRole('switch')).toBeHidden()
    await bob.keyboard.press('Escape')

    // The owner's switch is in the same panel.
    await ada.locator('#roomDiagnostics').click()
    const adaPanel = ada.getByRole('dialog', { name: 'Diagnostics · This room' })
    const sharing = adaPanel.getByRole('switch', { name: 'Detailed statistics in this room' })
    await expect(sharing).not.toBeChecked()
    await sharing.check()
    await expect(adaPanel.getByRole('status')).toHaveText('Detailed statistics are on for everyone in this room.')
    await expect(adaPanel).toContainText(/Detailed statistics are on in this room until \d/)
    const scan = await new AxeBuilder({ page: ada }).include('#diagnosticsPanel').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze()
    expect(scan.violations.map(v => `${v.id}: ${v.nodes.map(n => n.target.join(' ')).join(', ')}`)).toEqual([])
    await ada.screenshot({ path: info.outputPath('owner-switch-on-1280.png') })
    await ada.keyboard.press('Escape')
    await expect(ada.locator('#roomDiagnostics')).toHaveAccessibleName('Diagnostics, detailed statistics on')

    // Everyone sees it on the room's icon, in words, on a phone too.
    const icon = bob.locator('#roomDiagnostics')
    await expect(icon).toHaveAccessibleName('Diagnostics, detailed statistics on', { timeout: 15_000 })
    await expect(icon.getByText('Stats on')).toBeVisible()
    expect(await bob.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await bob.screenshot({ path: info.outputPath('guest-sees-on-390.png') })

    // One press copies this device's view and every other device's report.
    await icon.click()
    await expect(bobPanel).toContainText('Detailed statistics are on in this room')
    await bobPanel.getByRole('button', { name: 'Copy diagnostics' }).click()
    const text = await copied(bob)
    expect(text.split('\n')[1]).toMatch(/ · this room, from this device and 1 of 1 other$/)
    expect(text).toMatch(/Other devices in this room \(each answered for itself\):\n- [0-9a-f]{8} · Web · /)
    expect(text).not.toMatch(/\bAda\b|\bBob\b/)
    const facts = body(text)
    expect(facts.others).toHaveLength(1)
    expect(facts.others[0]).toMatchObject({ device: expect.stringMatching(/^[0-9a-f]{8}$/), report: { platform: 'Web', route: 'relays' } })
    // Only relays the room itself lists travel; the local test relay is not
    // one an invitation may carry, so this may be empty here.
    expect(Array.isArray(facts.others[0].report.relays)).toBe(true)
    await bob.keyboard.press('Escape')

    // On a phone in the call, More says it too.
    await openCall(bob)
    await bob.locator('#callExtras').click()
    await bob.getByRole('menuitem', { name: 'Diagnostics · stats on…' }).click()
    const callPanel = bob.getByRole('dialog', { name: 'Diagnostics · This call' })
    await expect(callPanel).toContainText('Detailed statistics are on in this room')
    await bob.screenshot({ path: info.outputPath('guest-call-more-390.png') })
    await bob.keyboard.press('Escape')

    // Off again, for everyone.
    await ada.locator('#roomDiagnostics').click()
    await sharing.uncheck()
    await expect(adaPanel.getByRole('status')).toHaveText('Detailed statistics are off.')
    // On the phone the icon leaves the header for the ⋯ menu again.
    await expect(icon).toHaveAttribute('aria-label', 'Diagnostics', { timeout: 15_000 })
    await expect(icon).toBeHidden()
  } finally { await a.close(); await b.close() }
})

test('Settings and the diagnostics dialog copy too, with no room open', async ({ browser, baseURL }) => {
  const context = await newDeviceContext(browser, baseURL!)
  try {
    await context.addInitScript(CAPTURE_CLIPBOARD)
    const page = await context.newPage()
    await page.goto(baseURL!)
    await expect(page.locator('html')).toHaveAttribute('data-ordinary-startup', 'ready')
    await openSettings(page, 'About and help')
    await page.getByRole('button', { name: 'Copy detailed diagnostics' }).click()
    await expect(page.locator('#copyAgentDiagnosticsStatus')).toContainText('Copied.')
    const facts = body(await copied(page))
    expect(facts.scope).toBe('device')
    expect(facts.account).toMatchObject({ signedIn: false })
    expect(facts.room).toBeUndefined()
    expect(facts.connections).toEqual([])

    // The rail's button: this device.
    await page.evaluate(() => { delete (window as unknown as { copied?: string }).copied })
    const stats = page.getByRole('button', { name: 'Diagnostics for this device' })
    const panel = page.getByRole('dialog', { name: 'Diagnostics · This device' })
    await stats.click()
    await expect(panel).toBeVisible()
    await stats.click()
    await expect(panel).toBeHidden()
    await expect(stats).toHaveAttribute('aria-expanded', 'false')
    await stats.click()
    await panel.getByRole('button', { name: 'Close diagnostics' }).click()
    await expect(panel).toBeHidden()
    await expect(stats).toBeFocused()
    await stats.click()
    await expect(panel).toBeVisible()
    await page.mouse.click(2, 2)
    await expect(panel).toBeHidden()
    await stats.click()
    await panel.getByRole('button', { name: 'Copy diagnostics' }).click()
    expect(body(await copied(page)).scope).toBe('device')
    await page.keyboard.press('Escape')

    await page.evaluate(() => { delete (window as unknown as { copied?: string }).copied })
    await page.getByRole('button', { name: 'Run diagnostics' }).click()
    const dialog = page.locator('#diagnostics')
    await expect(dialog.getByRole('heading')).toHaveText('What’s going wrong?')
    await dialog.getByRole('button', { name: 'Copy detailed diagnostics' }).click()
    await expect(dialog.getByRole('status')).toContainText('Copied.')
    expect(body(await copied(page)).format).toBe('kithmoot-diagnostics/1')
  } finally { await context.close() }
})

test('when the clipboard refuses, the text opens selected to copy by hand', async ({ browser, baseURL }) => {
  const context = await newDeviceContext(browser, baseURL!)
  try {
    await context.addInitScript(REFUSE_CLIPBOARD)
    const page = await context.newPage()
    await page.goto(baseURL!)
    await expect(page.locator('html')).toHaveAttribute('data-ordinary-startup', 'ready')
    await openSettings(page, 'About and help')
    await page.getByRole('button', { name: 'Copy detailed diagnostics' }).click()
    const dialog = page.getByRole('dialog', { name: 'Detailed diagnostics' })
    await expect(dialog).toBeVisible()
    const area = dialog.getByRole('textbox', { name: 'Detailed diagnostics' })
    await expect(area).toBeFocused()
    expect(await area.inputValue()).toContain('KithMoot detailed diagnostics')
    expect(await area.evaluate((el: HTMLTextAreaElement) => el.selectionEnd - el.selectionStart)).toBeGreaterThan(100)
    await expect(page.locator('#copyAgentDiagnosticsStatus')).toHaveText('Copying didn’t work here, so the text is open to copy by hand.')
    await dialog.getByRole('button', { name: 'Close' }).click()
    await expect(dialog).not.toBeVisible()
  } finally { await context.close() }
})
