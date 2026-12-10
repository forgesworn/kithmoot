import { test, expect } from '@playwright/test'
import { createRoom, joinWithMedia, newDeviceContext, open, join, openCallSettings } from './browser.js'

// Read the real ICE configuration from both browsers. A missing issuer must
// leave the call on direct candidates without supplying a public STUN server.
test('a default room has no ICE server when the issuer is unavailable', async ({ browser, baseURL }) => {
  test.skip(!baseURL, 'no baseURL resolved from playwright.config.ts')

  const contextA = await newDeviceContext(browser, baseURL!)
  const contextB = await newDeviceContext(browser, baseURL!)
  try {
    for (const context of [contextA, contextB]) await context.route('**/turn', route => route.fulfill({ status: 404 }))
    const pageA = await contextA.newPage()
    const pageB = await contextB.newPage()

    const url = await createRoom(pageA, baseURL!)
    await joinWithMedia(pageA, url, 'Ada')
    await joinWithMedia(pageB, url, 'Bob')

    // At least one RTCPeerConnection must actually have been built on each
    // side - a pass because nothing was ever checked would not be a pass.
    for (const page of [pageA, pageB]) {
      await expect
        .poll(() => page.evaluate(() => (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs.length), {
          message: 'no RTCPeerConnection was ever constructed - nothing to assert',
          timeout: 60_000,
        })
        .toBeGreaterThan(0)
    }

    for (const [label, page] of [
      ['A', pageA],
      ['B', pageB],
    ] as const) {
      const iceServerUrls = await page.evaluate(() =>
        (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs.flatMap((pc) =>
          (pc.getConfiguration().iceServers ?? []).flatMap((server) =>
            (Array.isArray(server.urls) ? server.urls : [server.urls]) as string[],
          ),
        ),
      )
      expect(iceServerUrls, `ICE servers on device ${label}`).toEqual([])
    }
  } finally {
    await contextA.close()
    await contextB.close()
  }
})

test('a production-style TURN response does not invent optional STUN/TLS', async ({ browser, baseURL }) => {
  test.skip(!baseURL, 'no baseURL resolved from playwright.config.ts')

  const contextA = await newDeviceContext(browser, baseURL!)
  const contextB = await newDeviceContext(browser, baseURL!)
  const turnCredential = {
    urls: [
      'turn:kithmoot.example:3478',
      'turn:kithmoot.example:3478?transport=tcp',
      'turns:kithmoot.example:5349',
    ],
    username: 'test-user',
    credential: 'test-password',
    ttl: 3600,
  }
  const answerTurn = (context: typeof contextA) => context.route('**/turn', route =>
    route.fulfill({ contentType: 'application/json', body: JSON.stringify(turnCredential) }),
  )

  try {
    await Promise.all([answerTurn(contextA), answerTurn(contextB)])
    const pageA = await contextA.newPage()
    const pageB = await contextB.newPage()

    const url = await createRoom(pageA, baseURL!)
    await joinWithMedia(pageA, url, 'Ada')
    await joinWithMedia(pageB, url, 'Bob')

    for (const page of [pageA, pageB]) {
      await expect
        .poll(() => page.evaluate(() => (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs.length), {
          message: 'no RTCPeerConnection was ever constructed - nothing to assert',
          timeout: 60_000,
        })
        .toBeGreaterThan(0)
    }

    const iceServerUrls = await pageB.evaluate(() =>
      (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs.flatMap((pc) =>
        (pc.getConfiguration().iceServers ?? []).flatMap((server) =>
          (Array.isArray(server.urls) ? server.urls : [server.urls]) as string[],
        ),
      ),
    )
    expect(iceServerUrls).toContain('stun:kithmoot.example:3478')
    expect(iceServerUrls.filter(url => url.toLowerCase().startsWith('stuns:'))).toEqual([])
  } finally {
    await contextA.close()
    await contextB.close()
  }
})

test('a member can require credentialed relay-only ICE without querying STUN', async ({ browser, baseURL }) => {
  test.skip(!baseURL, 'no baseURL resolved from playwright.config.ts')

  const contextA = await newDeviceContext(browser, baseURL!)
  const contextB = await newDeviceContext(browser, baseURL!)
  const turnCredential = {
    urls: ['turn:kithmoot.example:3478', 'turns:kithmoot.example:5349'],
    username: 'time-bound-user',
    credential: 'time-bound-password',
    ttl: 3600,
  }
  const answerTurn = (context: typeof contextA) => context.route('**/turn', route =>
    route.fulfill({ contentType: 'application/json', body: JSON.stringify(turnCredential) }),
  )

  try {
    await Promise.all([answerTurn(contextA), answerTurn(contextB)])
    const pageA = await contextA.newPage()
    const pageB = await contextB.newPage()
    const url = await createRoom(pageA, baseURL!)
    await joinWithMedia(pageA, url, 'Ada')

    await open(pageB, url, 'Bob')
    await pageB.locator('#joinNetworkPrivacy > summary').click()
    await pageB.locator('#joinRelayOnly').check()
    await expect(pageB.locator('#joinNetworkPrivacy')).toContainText('TURN provider can still see')
    await join(pageB)
    await expect(pageB.locator('#roomArea')).toBeVisible()

    await expect.poll(() => pageB.evaluate(() => (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs.length), {
      message: 'the relay-only member made no peer connection', timeout: 60_000,
    }).toBeGreaterThan(0)

    const configurations = await pageB.evaluate(() =>
      (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs.map(pc => {
        const config = pc.getConfiguration()
        return {
          policy: config.iceTransportPolicy,
          servers: (config.iceServers ?? []).map(server => ({
            urls: Array.isArray(server.urls) ? server.urls : [server.urls],
            username: server.username,
            credential: server.credential,
          })),
        }
      }),
    )
    for (const configuration of configurations) {
      expect(configuration.policy).toBe('relay')
      expect(configuration.servers).not.toHaveLength(0)
      expect(configuration.servers.every(server =>
        server.urls.every(url => url.toLowerCase().startsWith('turn')) &&
        server.username === turnCredential.username && server.credential === turnCredential.credential,
      )).toBe(true)
    }
  } finally {
    await contextA.close()
    await contextB.close()
  }
})

test('a STUN server saved in Calls › Advanced is the only STUN its own calls use, and stays off the room link', async ({ browser, baseURL }) => {
  test.skip(!baseURL, 'no baseURL resolved from playwright.config.ts')

  const contextA = await newDeviceContext(browser, baseURL!)
  const contextB = await newDeviceContext(browser, baseURL!)
  const allUrls = (page: import('@playwright/test').Page) => page.evaluate(() =>
    (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs.flatMap((pc) =>
      (pc.getConfiguration().iceServers ?? []).flatMap((server) => (Array.isArray(server.urls) ? server.urls : [server.urls]) as string[]),
    ),
  )
  try {
    const pageA = await contextA.newPage()
    const pageB = await contextB.newPage()
    const url = await createRoom(pageA, baseURL!)

    await pageB.goto(baseURL!)
    await openCallSettings(pageB, 'Advanced')
    const field = pageB.getByLabel('Your STUN server')
    const status = pageB.locator('#callStunStatus')
    // No example in the field: it would look like a value. The example is in the note.
    await expect(field).not.toHaveAttribute('placeholder', /.+/)
    await expect(status).toHaveText("No separate STUN server set.")

    // A relay address is refused here, said why, and nothing is saved.
    await field.fill('turn:relay.example:3478')
    await field.press('Enter')
    await expect(status).toHaveText('Use stun:host:3478, separated by commas. A relay goes under Relay server.')
    await expect(field).toHaveAttribute('aria-invalid', 'true')
    expect(await pageB.evaluate(() => localStorage.getItem('kithmoot.call-stun.v1'))).toBeNull()

    await field.fill(' STUN:Home.Example:3478 ')
    await field.press('Enter')
    await expect(status).toHaveText('Using your STUN server: home.example.')
    await expect(field).not.toHaveAttribute('aria-invalid', 'true')
    await expect(field).toHaveValue('stun:home.example:3478')

    await joinWithMedia(pageA, url, 'Ada')
    await joinWithMedia(pageB, url, 'Bob')
    for (const page of [pageA, pageB]) {
      await expect
        .poll(() => page.evaluate(() => (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs.length), {
          message: 'no RTCPeerConnection was ever constructed - nothing to assert',
          timeout: 60_000,
        })
        .toBeGreaterThan(0)
    }

    const bStun = [...new Set((await allUrls(pageB)).filter(u => /^stuns?:/i.test(u)))]
    expect(bStun).toEqual(['stun:home.example:3478'])
    // Kept on B's device: A's calls never hear of it, and the link does not carry it.
    expect((await allUrls(pageA)).filter(u => u.includes('home.example'))).toEqual([])
    expect(url).not.toContain('home.example')

    // Clearing it goes back to the default.
    await openCallSettings(pageB, 'Advanced')
    await expect(field).toHaveValue('stun:home.example:3478')
    await field.fill('')
    await field.press('Enter')
    await expect(status).toHaveText("No separate STUN server set.")
    expect(await pageB.evaluate(() => localStorage.getItem('kithmoot.call-stun.v1'))).toBeNull()
  } finally {
    await contextA.close()
    await contextB.close()
  }
})
