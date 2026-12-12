import { test, expect, type WebSocketRoute } from '@playwright/test'
import { decodeChatEvent, type ChatMessage } from '../src/chat.js'
import { KINDS } from '../src/kinds.js'
import { encodeRoomLink } from '../src/link.js'
import { deriveRoom, generateRoomSecret } from '../src/room.js'
import {
  NEARBY_INBOX_CHARACTERISTIC, NEARBY_WIDE_INBOX_CHARACTERISTIC, NEARBY_WIDE_WRITE_CHARACTERISTIC,
  NEARBY_WRITE_BUDGET_CHARACTERISTIC, NEARBY_WRITE_CHARACTERISTIC, NearbyEnvelopeReader, nearbyRoomDiscovery,
} from '../src/nearby-ble-wire.js'
import { showChats } from './browser.js'

const nearbyTest = test.extend({
  launchOptions: async ({ browserName, launchOptions }, use) => {
    // Enable the Web Bluetooth API on Linux for the simulated radio. Each
    // page still uses Chromium's own Permissions Policy.
    await use(browserName === 'chromium'
      ? { ...launchOptions, args: [...(launchOptions.args ?? []), '--enable-blink-features=WebBluetooth'] }
      : launchOptions)
  },
})

test('a room member can post a poll, vote in chat, change their vote and share the results', async ({ browser, baseURL }) => {
  const relay = new URL('/__test-relay', baseURL)
  relay.protocol = 'wss:'
  const link = encodeRoomLink(baseURL!, { secret: generateRoomSecret(), name: 'Poll workshop', relays: [relay.href], iceUrls: [] })
  const desktop = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block' })
  const phone = await browser.newContext({
    ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: { width: 390, height: 844 }, hasTouch: true,
  })
  try {
    for (const context of [desktop, phone]) {
      await context.routeWebSocket(url => url.href !== relay.href, ws => ws.close())
      await context.route('**/turn', route => route.fulfill({ status: 503, body: '' }))
    }
    const ada = await desktop.newPage()
    const rowan = await phone.newPage()
    await ada.addInitScript(() => {
      Object.defineProperty(navigator, 'canShare', { value: () => true })
      Object.defineProperty(navigator, 'share', { value: async ({ text }: ShareData) => {
        document.body.dataset.sharedPoll = text
      } })
    })
    await Promise.all([ada.goto(link), rowan.goto(link)])
    for (const [page, name] of [[ada, 'Ada'], [rowan, 'Rowan']] as const) {
      await page.locator('#displayName').fill(name)
      await page.locator('#join').click()
    }

    // On a phone the composer row keeps room to type: Poll… is under +.
    await expect(rowan.locator('#chatInput')).toBeVisible()
    await expect(rowan.getByRole('button', { name: 'Create a poll' })).toBeHidden()
    const composerMenu = rowan.getByRole('button', { name: 'Add a file or poll', exact: true })
    await expect(composerMenu).toHaveAttribute('aria-haspopup', 'menu')
    await expect(composerMenu).toHaveAttribute('data-tip', 'Add a file or poll')
    await composerMenu.click()
    await expect(rowan.getByRole('menuitem')).toHaveText(['Photo or file…', 'Poll…'])
    await rowan.getByRole('menuitem', { name: 'Poll…' }).click()
    const phoneDialog = rowan.getByRole('dialog', { name: 'Create a poll' })
    await expect(phoneDialog).toBeVisible()
    await phoneDialog.getByRole('button', { name: 'Add option' }).click()
    const focusedOption = phoneDialog.getByRole('textbox', { name: 'Option 3' })
    await expect(focusedOption).toBeFocused()

    // The iOS keyboard shrinks and can move the visual viewport while the layout viewport stays full-height.
    await rowan.evaluate(() => {
      const viewport = window.visualViewport!
      Object.defineProperty(viewport, 'height', { configurable: true, value: 285 })
      Object.defineProperty(viewport, 'offsetTop', { configurable: true, value: 104 })
      viewport.dispatchEvent(new Event('resize'))
    })

    await rowan.setViewportSize({ width: 800, height: 390 })
    await expect(rowan.getByRole('button', { name: 'Add a file', exact: true })).toBeVisible()
    await expect(rowan.getByRole('button', { name: 'Create a poll' })).toBeVisible()
    await rowan.setViewportSize({ width: 390, height: 844 })
    await expect(composerMenu).toBeVisible()
    await expect(rowan.getByRole('button', { name: 'Create a poll' })).toBeHidden()
    const phoneSubmit = phoneDialog.getByRole('button', { name: 'Post poll' })
    await expect.poll(async () => {
      const [submitBounds, fieldBounds] = await Promise.all([phoneSubmit.boundingBox(), focusedOption.boundingBox()])
      return !!submitBounds && !!fieldBounds && fieldBounds.y >= 104
        && fieldBounds.y + fieldBounds.height <= submitBounds.y && submitBounds.y + submitBounds.height <= 389
    }).toBe(true)
    expect(await phoneDialog.locator('.chatPollEditor').evaluate(editor => editor.scrollHeight > editor.clientHeight)).toBe(true)

    await rowan.keyboard.press('Escape')
    await expect(phoneDialog).toBeHidden()
    await rowan.evaluate(() => {
      const viewport = window.visualViewport!
      Reflect.deleteProperty(viewport, 'height')
      Reflect.deleteProperty(viewport, 'offsetTop')
      viewport.dispatchEvent(new Event('resize'))
    })
    await expect(ada.getByRole('button', { name: 'Create a poll' })).toBeVisible()

    await ada.locator('#chatInput').fill('A separate draft')
    await ada.getByRole('button', { name: 'Create a poll' }).click()
    const dialog = ada.getByRole('dialog', { name: 'Create a poll' })
    await dialog.getByRole('textbox', { name: 'Question' }).fill('Where should we meet?')
    await dialog.getByRole('button', { name: 'Use Yes and No' }).click()
    await expect(dialog.getByRole('textbox', { name: 'Option 1' })).toHaveValue('Yes')
    await expect(dialog.getByRole('textbox', { name: 'Option 2' })).toHaveValue('No')
    await dialog.getByRole('textbox', { name: 'Option 1' }).fill('Library')
    await dialog.getByRole('textbox', { name: 'Option 2' }).fill('Park')
    await dialog.getByRole('button', { name: 'Add option' }).click()
    await dialog.getByRole('textbox', { name: 'Option 3' }).fill('Cafe')
    await dialog.getByRole('button', { name: 'Post poll' }).click()
    await expect(dialog).toBeHidden()
    await expect(ada.locator('#chatInput')).toHaveValue('A separate draft')

    const poll = (page: typeof ada) => page.getByRole('region', { name: 'Poll: Where should we meet?' })
    await rowan.bringToFront()
    await poll(rowan).getByRole('button', { name: 'Cafe 0 votes' }).click()
    await expect(poll(rowan).getByRole('button', { name: 'Cafe 1 vote' })).toHaveAttribute('aria-pressed', 'true')
    await expect(poll(ada).getByRole('button', { name: 'Cafe 1 vote' })).toHaveAttribute('aria-pressed', 'false')
    await expect(poll(rowan)).toContainText('1 vote total')
    await expect(poll(rowan).getByRole('button', { name: 'Cafe 1 vote' }).locator('.chatPollMeter'))
      .toHaveCSS('--vote-share', '100%')
    await expect(poll(rowan).getByRole('button', { name: 'Library 0 votes' }).locator('.chatPollMeter'))
      .toHaveCSS('--vote-share', '0%')
    const fitsWithinChat = await poll(rowan).evaluate(card => {
      const chat = card.closest('#chatLog')
      if (!chat) return false
      const { left, right } = card.getBoundingClientRect()
      const bounds = chat.getBoundingClientRect()
      return card.scrollWidth <= card.clientWidth && left >= bounds.left && right <= bounds.right
    })
    expect(fitsWithinChat).toBe(true)
    await poll(rowan).getByRole('button', { name: 'Park 0 votes' }).click()
    await expect(poll(ada).getByRole('button', { name: 'Park 1 vote' })).toBeVisible()
    await expect(poll(ada).getByRole('button', { name: 'Cafe 0 votes' })).toBeVisible()
    await expect(ada.locator('#chatLog')).not.toContainText('Voted in a room poll.')

    await ada.bringToFront()
    await poll(ada).getByRole('button', { name: 'Share results' }).click()
    await expect(ada.locator('body')).toHaveAttribute('data-shared-poll',
      'Where should we meet?\nLibrary: 0\nPark: 1\nCafe: 0\nResults from the votes loaded in chat.')
  } finally {
    await Promise.all([desktop.close(), phone.close()])
  }
})

nearbyTest('a saved room leaves Nearby Bluetooth out of the web menu when the site blocks it', async ({ page, baseURL }, testInfo) => {
  test.skip(testInfo.project.name !== 'chromium', 'Chromium site permission policy')
  const app = new URL(baseURL!)
  const relay = new URL('/__test-relay', app)
  relay.protocol = 'wss:'
  await page.context().routeWebSocket(url => url.href !== relay.href, ws => ws.close())
  await page.route('**/turn', route => route.fulfill({ status: 503, body: '' }))

  await page.goto(encodeRoomLink(app.href, { secret: generateRoomSecret(), name: 'Policy workshop', relays: [relay.href], iceUrls: [] }))
  await page.locator('#displayName').fill('Ada')
  await page.locator('#join').click()
  await expect(page.locator('#roomArea')).toBeVisible()
  await showChats(page)
  await page.getByRole('button', { name: 'More for Policy workshop' }).click()
  await expect(page.getByRole('menuitem', { name: 'Open over Nearby Bluetooth' })).toBeVisible()

  await page.route(url => url.origin === app.origin && url.pathname === app.pathname, async route => {
    const response = await route.fetch()
    await route.fulfill({ response, headers: { ...response.headers(), 'permissions-policy': 'bluetooth=()' } })
  })
  const response = await page.goto(app.href)
  expect(response?.headers()['permissions-policy']).toBe('bluetooth=()')
  await showChats(page)
  await page.getByRole('button', { name: 'More for Policy workshop' }).click()
  await expect(page.getByRole('menu')).toBeVisible()
  await expect(page.getByRole('menuitem', { name: 'Open over Nearby Bluetooth' })).toHaveCount(0)
})

nearbyTest('a saved room can post chat, create a poll and change a pending Bluetooth vote', async ({ page, baseURL, browserName }, testInfo) => {
  test.skip(browserName !== 'chromium', 'The Nearby browser UI uses Web Bluetooth')
  const desktop = testInfo.project.name === 'chromium-desktop'
  const relay = new URL('/__test-relay', baseURL)
  relay.protocol = 'wss:'
  await page.context().routeWebSocket(url => url.href !== relay.href, ws => ws.close())
  await page.route('**/turn', route => route.fulfill({ status: 503, body: '' }))
  const secret = generateRoomSecret()
  const discovery = nearbyRoomDiscovery(deriveRoom(secret).roomId)
  await page.addInitScript(({ desktop, serviceUuid, write, inbox, budget, wideWrite, wideInbox }) => {
    const socket = new EventTarget()
    let discoveryCalls = 0
    let activeScan: string | undefined
    let showDevices: ((devices: { id: string; name: string }[]) => void) | undefined
    let selectDevice: ((id: string) => void) | undefined
    if (desktop) Object.assign(window, { kithmootDesktop: {
      platform: 'darwin', onOpenRoom() {}, setUnread() {}, setCallActive() {}, notify() {},
      nearbyBluetooth: {
        async arm(scan: string) {
          if (activeScan) return false
          activeScan = scan
          return true
        },
        async choose(scan: string, device: string) {
          if (activeScan !== scan) return false
          activeScan = undefined
          selectDevice?.(device)
          selectDevice = undefined
          return true
        },
        subscribe(_scan: string, listener: typeof showDevices) {
          showDevices = listener
          return () => { showDevices = undefined }
        },
      },
    } })
    const outgoing = {
      writeValueWithResponse: async () => {
        const root = document.documentElement
        root.dataset.nearbyWrites = String(Number(root.dataset.nearbyWrites ?? '0') + 1)
      },
    }
    const incoming = Object.assign(new EventTarget(), { async startNotifications() {} })
    const gatt = {
      connected: false,
      async connect() { this.connected = true; return this },
      disconnect() { this.connected = false; document.documentElement.dataset.nearbyClosed = 'true' },
      async getPrimaryService(id: string) {
        if (id !== serviceUuid) throw new Error('Unexpected service')
        return {
          async getCharacteristic(characteristic: string) {
            if (characteristic === write) return outgoing
            if (characteristic === inbox) return incoming
            if (characteristic === budget) return { readValue: async () => new DataView(Uint8Array.of(167).buffer) }
            if (characteristic === wideWrite || characteristic === wideInbox) {
              throw new DOMException('Legacy Android peer', 'NotFoundError')
            }
            throw new Error('Unexpected characteristic')
          },
        }
      },
    }
    Object.defineProperty(navigator, 'bluetooth', { value: {
      async requestDevice({ filters }: { filters: { services: string[] }[] }) {
        if (!navigator.userActivation.isActive || JSON.stringify(filters) !== JSON.stringify([{ services: [serviceUuid] }])) {
          throw new Error('Expected an activated, room-scoped chooser')
        }
        if (desktop) {
          document.documentElement.dataset.nearbyScans = String(++discoveryCalls)
          if (discoveryCalls === 1) throw new DOMException('Cold macOS adapter', 'NotFoundError')
          await new Promise<void>((resolve, reject) => {
            selectDevice = id => id === 'test-phone' ? resolve() : reject(new DOMException('Cancelled', 'NotFoundError'))
            showDevices?.([{ id: 'test-phone', name: 'Test phone' }])
          })
        }
        document.documentElement.dataset.nearbyChosen = 'true'
        return Object.assign(socket, { gatt })
      },
    } })
    Object.defineProperty(navigator, 'canShare', { value: () => true })
    Object.defineProperty(navigator, 'share', { value: async ({ text }: ShareData) => {
      document.documentElement.dataset.sharedNearbyPoll = text
    } })
  }, {
    desktop, serviceUuid: discovery.serviceUuid, write: NEARBY_WRITE_CHARACTERISTIC,
    inbox: NEARBY_INBOX_CHARACTERISTIC, budget: NEARBY_WRITE_BUDGET_CHARACTERISTIC,
    wideWrite: NEARBY_WIDE_WRITE_CHARACTERISTIC, wideInbox: NEARBY_WIDE_INBOX_CHARACTERISTIC,
  })

  await page.goto(encodeRoomLink(baseURL!, { secret, name: 'Nearby workshop', relays: [relay.href], iceUrls: [] }))
  await page.locator('#displayName').fill('Ada')
  await page.locator('#join').click()
  await expect(page.locator('#roomArea')).toBeVisible()
  await showChats(page)
  await page.getByRole('button', { name: 'More for Nearby workshop' }).click()
  await page.getByRole('menuitem', { name: 'Open over Nearby Bluetooth' }).click()
  const nearby = page.getByRole('dialog', { name: 'Nearby workshop · Nearby Bluetooth' })
  const root = page.locator('html')
  await expect(nearby).toContainText('Turn on Nearby for this room on the other device')
  await expect(root).not.toHaveAttribute('data-nearby-chosen', 'true')
  await nearby.getByRole('button', { name: desktop ? 'Scan for nearby devices' : 'Choose nearby device' }).click()
  if (desktop) {
    const phone = nearby.getByRole('button', { name: 'Test phone' })
    await expect(phone).toBeVisible()
    await expect(root).toHaveAttribute('data-nearby-scans', '2')
    await expect(root).not.toHaveAttribute('data-nearby-chosen', 'true')
    await phone.click()
  }
  await expect(root).toHaveAttribute('data-nearby-chosen', 'true')
  await expect(nearby.getByRole('status')).toHaveText('Bluetooth connected.')

  await nearby.getByRole('textbox', { name: 'Nearby message' }).fill('Hello from Bluetooth')
  await nearby.getByRole('button', { name: 'Send', exact: true }).click()
  const log = nearby.getByRole('log')
  await expect(log).toContainText('Hello from Bluetooth')
  await expect(log).toContainText('Delivery unconfirmed')

  await nearby.getByRole('button', { name: 'Create a poll' }).click()
  const poll = page.getByRole('dialog', { name: 'Create a poll' })
  await poll.getByRole('textbox', { name: 'Question' }).fill('Meet nearby?')
  await poll.getByRole('button', { name: 'Use Yes and No' }).click()
  await poll.getByRole('button', { name: 'Post poll' }).click()
  await expect(poll).toBeHidden()
  const ballot = log.getByRole('region', { name: 'Poll: Meet nearby?' })
  const yes = ballot.getByRole('button', { name: 'Yes 0 votes' })
  const no = ballot.getByRole('button', { name: 'No 0 votes' })
  await yes.click()
  await expect(yes).toHaveAttribute('aria-pressed', 'true')
  await expect(ballot).toContainText('Vote for Yes awaiting confirmation.')
  await no.click()
  await expect(no).toHaveAttribute('aria-pressed', 'true')
  await expect(yes).toHaveAttribute('aria-pressed', 'false')
  await expect(ballot).toContainText('Vote for No awaiting confirmation.')
  await expect(ballot).toContainText('0 votes total')
  await ballot.getByRole('button', { name: 'Share results' }).click()
  await expect(root).toHaveAttribute('data-shared-nearby-poll', /Meet nearby\?\nYes: 0\nNo: 0/)
  await expect(root).toHaveAttribute('data-nearby-writes', /^[1-9]\d*$/)
  await expect(page.locator('#chatLog')).not.toContainText('Hello from Bluetooth')

  await nearby.getByRole('button', { name: 'Close Nearby' }).click()
  await expect(nearby).toBeHidden()
  await expect(root).toHaveAttribute('data-nearby-closed', 'true')
})

nearbyTest('Chromium filters a fresh Nearby advertisement and sends signed poll and vote events', async ({ browser, baseURL }, testInfo) => {
  test.skip(testInfo.project.name !== 'chromium', 'This exercises the browser’s own Web Bluetooth chooser')
  // Chrome DevTools supplies GATT peers. The page uses the real chooser and
  // navigator.bluetooth instead of the mocked API used in the desktop test.
  test.setTimeout(48_000)
  const radio = await browser.newBrowserCDPSession()
  await radio.send('BluetoothEmulation.enable', { state: 'powered-on', leSupported: true })
  const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block' })
  try {
    const relay = new URL('/__test-relay', baseURL!)
    relay.protocol = 'wss:'
    const sockets = new Set<WebSocketRoute>()
    let relayAllowed = true
    await context.routeWebSocket('**/*', socket => {
      if (socket.url() !== relay.href || !relayAllowed) { socket.close(); return }
      sockets.add(socket)
      socket.connectToServer()
    })
    await context.route('**/turn', route => route.fulfill({ status: 503, body: '' }))
    const page = await context.newPage()
    page.setDefaultTimeout(8000)
    const secret = generateRoomSecret()
    const room = deriveRoom(secret)
    const { scope, serviceUuid } = nearbyRoomDiscovery(room.roomId)
    const peer = '02:00:00:00:00:01'
    const reader = new NearbyEnvelopeReader(scope, 'f'.repeat(64))
    const verifiedMessages: ChatMessage[] = []
    const candidates = new Set<string>()
    const connected = new Set<string>()
    const errors: string[] = []
    let chooserId: string | undefined
    let chosen: { id: string; deviceId: string } | undefined
    let writeId: string
    let budgetId: string

    const chooser = await context.newCDPSession(page)
    await chooser.send('DeviceAccess.enable')
    chooser.on('DeviceAccess.deviceRequestPrompted', ({ id, devices }) => {
      chooserId = id
      for (const device of devices) {
        candidates.add(device.id)
        chosen = { id, deviceId: device.id }
      }
    })
    const reply = (operation: Promise<unknown>) => void operation.catch(error => errors.push(error.message))
    radio.on('BluetoothEmulation.gattOperationReceived', ({ address, type }) => {
      connected.add(address)
      reply(radio.send('BluetoothEmulation.simulateGATTOperationResponse', { address, type, code: 0 }))
    })
    radio.on('BluetoothEmulation.characteristicOperationReceived', ({ characteristicId, type, data }) => {
      try {
        if (type === 'write' && characteristicId === writeId && data) {
          const packet = Buffer.from(data, 'base64')
          const frame = reader.receive(new DataView(packet.buffer, packet.byteOffset, packet.byteLength))
          if (frame) {
            const bytes = Buffer.from(frame.bytes)
            if (bytes.readUInt32BE() !== bytes.length - 4) throw new Error('Bad room frame length')
            const envelope = JSON.parse(bytes.subarray(4).toString('utf8'))
            const event = envelope.p?.event
            if (event?.kind === KINDS.CHAT) {
              if (envelope.k !== 'kithmoot-lab/event/v1' || envelope.p.scope !== scope) {
                throw new Error('Bluetooth chat event did not use the fixture room')
              }
              const message = decodeChatEvent(event, { ...room, now: Math.floor(Date.now() / 1000) })
              if (!message) throw new Error('Could not verify and decode the Bluetooth chat event')
              verifiedMessages.push(message)
            }
          }
        }
      } catch (error) { errors.push(String(error)) }
      const response = type === 'read' && characteristicId === budgetId
        ? { data: Buffer.from([167]).toString('base64') } : {}
      reply(radio.send('BluetoothEmulation.simulateCharacteristicOperationResponse', { characteristicId, type, code: 0, ...response }))
    })

    await page.goto(encodeRoomLink(baseURL!, { secret, name: 'Chrome Nearby Workshop', relays: [relay.href], iceUrls: [] }), { waitUntil: 'domcontentloaded' })
    await page.locator('#displayName').fill('Ada')
    await page.locator('#join').click()
    await expect(page.locator('#roomArea')).toBeVisible()
    await showChats(page)
    await page.getByRole('button', { name: 'More for Chrome Nearby Workshop' }).click()
    await page.getByRole('menuitem', { name: 'Open over Nearby Bluetooth' }).click()
    const nearby = page.getByRole('dialog', { name: 'Chrome Nearby Workshop · Nearby Bluetooth' })
    await expect(nearby).toContainText('Turn on Nearby for this room on the other device')
    expect(sockets.size).toBeGreaterThan(0)
    relayAllowed = false
    for (const socket of sockets) socket.close()
    const click = nearby.getByRole('button', { name: 'Choose nearby device' }).click({ noWaitAfter: true })
    click.catch(() => {})
    await expect.poll(() => !!chooserId, { timeout: 5500 }).toBe(true)

    const announce = (deviceAddress: string, uuid: string) => radio.send('BluetoothEmulation.simulateAdvertisement', {
      entry: { deviceAddress, rssi: -49, scanRecord: { uuids: [uuid], appearance: 0, txPower: 0, manufacturerData: [] } },
    })
    await announce('02:00:00:00:00:02', '0000180d-0000-1000-8000-00805f9b34fb')
    await announce(peer, serviceUuid)
    await expect.poll(() => candidates.size, { timeout: 5500 }).toBe(1)
    await expect.poll(() => !!chosen, { timeout: 5500 }).toBe(true)
    const { serviceId } = await radio.send('BluetoothEmulation.addService', { address: peer, serviceUuid })
    const characteristic = (characteristicUuid: string, properties: Record<string, boolean>) =>
      radio.send('BluetoothEmulation.addCharacteristic', { serviceId, characteristicUuid, properties })
    writeId = (await characteristic(NEARBY_WRITE_CHARACTERISTIC, { write: true })).characteristicId
    const { characteristicId } = await characteristic(NEARBY_INBOX_CHARACTERISTIC, { notify: true })
    await radio.send('BluetoothEmulation.addDescriptor', { characteristicId, descriptorUuid: '00002902-0000-1000-8000-00805f9b34fb' })
    budgetId = (await characteristic(NEARBY_WRITE_BUDGET_CHARACTERISTIC, { read: true })).characteristicId

    await chooser.send('DeviceAccess.selectPrompt', chosen!)
    await click
    await expect(nearby.getByRole('status')).toHaveText('Bluetooth connected.')
    expect([...connected]).toEqual([peer])
    expect(candidates.size).toBe(1)

    await nearby.getByRole('button', { name: 'Create a poll' }).click()
    const editor = page.getByRole('dialog', { name: 'Create a poll' })
    await editor.getByRole('textbox', { name: 'Question' }).fill('Meet nearby?')
    await editor.getByRole('button', { name: 'Use Yes and No' }).click()
    await editor.getByRole('button', { name: 'Add option' }).click()
    await editor.getByRole('textbox', { name: 'Option 3' }).fill('Later')
    await editor.getByRole('button', { name: 'Post poll' }).click()
    const poll = nearby.getByRole('region', { name: 'Poll: Meet nearby?' })
    await expect(poll.getByRole('button', { name: 'Later 0 votes' })).toBeVisible()
    await poll.getByRole('button', { name: 'Yes 0 votes' }).click()
    await expect(poll).toContainText('Vote for Yes awaiting confirmation.')
    await poll.getByRole('button', { name: 'No 0 votes' }).click()
    await expect(poll).toContainText('Vote for No awaiting confirmation.')
    await expect.poll(() => verifiedMessages.map(message => message.poll?.kind)).toEqual(['open', 'vote', 'vote'])
    expect(verifiedMessages[0].poll).toEqual({ kind: 'open', question: 'Meet nearby?', options: ['Yes', 'No', 'Later'] })
    expect(verifiedMessages.slice(1).map(message => message.poll?.kind === 'vote' && message.poll.option)).toEqual([0, 1])
    expect(errors).toEqual([])
    await radio.send('BluetoothEmulation.simulateGATTDisconnection', { address: peer })
    await expect(nearby.getByRole('status')).toContainText('disconnected')
  } finally {
    try {
      await context.close()
    } finally {
      await radio.send('BluetoothEmulation.disable')
    }
  }
})
