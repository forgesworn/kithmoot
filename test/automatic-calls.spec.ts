import { test, expect, type Page } from '@playwright/test'
import { guestProgress } from './automatic-call-progress.js'
import { once } from 'node:events'
import { connect as connectTls } from 'node:tls'
import { createRoom, join, open, joinWithMedia, newDeviceContext, openCallSettings, closeSettings, openSettings, turnOnMedia, chooseCallMore, SYNTHETIC_MIC } from './browser.js'
import { RELAY_ONLY_NO_RELAY } from '../app/src/relay-only.js'
import { automaticCallState, observeAutomaticCallErrors } from './automatic-call-state.js'
import { rethrowStartupFailure, type StartupIssue } from './automatic-call-startup-diagnostic.js'
import { syntheticSource } from './browser-protected-share-fixture.js'

const issuer = `https://localhost:${process.env.E2E_AUTOMATIC_TURN_PORT ?? 7794}`
const observerCpuRate = Number(process.env.E2E_CALL_OBSERVER_CPU_RATE ?? 1)
if (!Number.isInteger(observerCpuRate) || observerCpuRate < 1 || observerCpuRate > 4) throw new Error('Observer CPU rate must be an integer from 1 to 4')

test('issuer requests omit cookies and room information while fresh guests receive distinct logins', async ({ browser, baseURL, request }) => {
  // A browser may pre-open TLS without sending HTTP. That idle connection
  // must not monopolise the local credential facade's only request handler.
  const idle = connectTls({ host: '127.0.0.1', port: Number(new URL(issuer).port), servername: 'localhost', rejectUnauthorized: false })
  idle.on('error', () => {})
  idle.setTimeout(25_000, () => idle.destroy())
  await once(idle, 'secureConnect')
  const contexts = await Promise.all([0, 1].map(() => newDeviceContext(browser, baseURL!)))
  const replies: { username: string; credential: string }[] = []
  const denied: string[] = []
  let failed = false
  try {
    for (const context of contexts) {
      await context.route('**/*', route => {
        if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(route.request().url()).hostname)) {
          denied.push('non-loopback HTTP'); return route.abort('blockedbyclient')
        }
        return route.continue()
      })
      await context.routeWebSocket(/.*/, socket => {
        if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(socket.url()).hostname)) {
          denied.push('non-loopback WebSocket'); socket.close(); return
        }
        socket.connectToServer()
      })
      await context.addInitScript(SYNTHETIC_MIC)
      await context.addCookies([{ name: 'issuer-cookie-probe', value: 'must-not-be-sent', url: issuer, secure: true, sameSite: 'None' }])
      await context.addInitScript(() => {
        localStorage.setItem('kithmoot.hide-ip.v1', '1')
        localStorage.setItem('kithmoot.profiles.enabled', 'false')
      })
    }
    const pages = await Promise.all(contexts.map(context => context.newPage()))
    const startupIssues: StartupIssue[] = []
    const note = (issue: StartupIssue) => { if (startupIssues.length < 12) startupIssues.push(issue) }
    pages[0].on('pageerror', error => note({ kind: 'page-error', category: /dynamically imported|module script/i.test(error.message) ? 'module-load'
      : error.name === 'TypeError' ? 'type' : error.name === 'ReferenceError' ? 'reference' : 'script' }))
    pages[0].on('requestfailed', req => note({ kind: 'request-failed', resource: req.resourceType(),
      category: /ABORT|interrupted/i.test(req.failure()?.errorText ?? '') ? 'aborted'
        : /CERT/i.test(req.failure()?.errorText ?? '') ? 'certificate' : /CONNECTION|REFUSED/i.test(req.failure()?.errorText ?? '') ? 'connection' : 'other' }))
    pages[0].on('response', response => {
      if (response.status() >= 400) note({ kind: 'http-error', resource: response.request().resourceType(), status: response.status() })
    })
    // "Hide my IP address" is on, so a room is opened only after its credential
    // request has been answered, and a refusal (the issuer's rate limit, say)
    // leaves the call button refused with no relay. Without this the failure
    // reads as "#deviceControls hidden" five seconds later and names nothing.
    const issuerStatus: (number | undefined)[] = [undefined, undefined]
    pages.forEach((page, index) => page.on('response', response => {
      if (response.url().startsWith(`${issuer}/turn`)) issuerStatus[index] ??= response.status()
    }))
    const issuerAnswered = async (index: number) => {
      await expect.poll(() => issuerStatus[index], { message: `guest ${index + 1} credential request answered`, timeout: 15_000 }).toBeDefined()
      expect(issuerStatus[index], `issuer status for guest ${index + 1}'s credential request`).toBe(200)
    }
    let link: string
    try { link = await createRoom(pages[0], baseURL!) }
    catch (error) { return await rethrowStartupFailure(error, pages[0], startupIssues) }
    await issuerAnswered(0)
    await turnOnMedia(pages[0])
    await open(pages[1], link, 'Rowan'); await join(pages[1])
    await expect(pages[1].locator('#roomArea')).toBeVisible()
    await issuerAnswered(1)
    // Publish media on both sides: an idle/chat-only guest need not request
    // its own transport allocation yet.
    await turnOnMedia(pages[1])
    // Inspect the credentials actually accepted by native WebRTC instead of
    // depending on DevTools retaining a second readable response body.
    await expect.poll(async () => {
      replies.length = 0
      for (const page of pages) {
        const relay = await page.evaluate(() => (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs
          .flatMap(pc => pc.getConfiguration().iceServers ?? []).find(server => server.username && typeof server.credential === 'string'))
        if (relay?.username && typeof relay.credential === 'string') replies.push({ username: relay.username, credential: relay.credential })
      }
      return replies.length
    }, { timeout: 10_000 }).toBe(2)
    expect(new Set(replies.map(reply => reply.username)).size).toBe(replies.length)
    for (const page of pages) {
      const stored = await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }))
      const payload = Buffer.from(link.split('#')[1], 'base64url').toString()
      for (const reply of replies) {
        expect(stored.includes(reply.username) || stored.includes(reply.credential), 'transport login persisted').toBe(false)
        expect(payload.includes(reply.username) || payload.includes(reply.credential), 'transport login entered room link').toBe(false)
      }
    }
    const stats = await (await request.get(`${issuer}/stats`)).json()
    expect(stats.turnBackend).toBe(process.env.E2E_TURN_BACKEND ?? 'coturn')
    if (stats.turnBackend === 'spry') expect(stats.turnBinarySha256).toMatch(/^[a-f0-9]{64}$/)
    expect(stats.distinctLogins).toBeGreaterThanOrEqual(2)
    for (const key of ['cookies', 'authorisation', 'referrer', 'query', 'body']) expect(stats[key], key).toBe(false)
    expect(denied).toEqual([])
    expect(idle.destroyed, 'credentials must arrive while the pre-opened TLS socket remains idle').toBe(false)
    await test.info().attach('automatic-issuer-request-boundary', { contentType: 'application/json', body: JSON.stringify({
      freshBrowserGuests: 2, guestSettingsOrImport: false, distinctTemporaryLogins: replies.length,
      idleTlsSocketDidNotBlockCredentials: true,
      credentialObservation: 'native RTCPeerConnection configuration',
      persistedInLocalOrSessionStorage: false, credentialsInRoomLink: false,
      issuerRequestBoundary: stats, externalRequests: denied,
      separateNetworks: false, publicPkiQualified: false, commercialProviderQualified: false,
    }, null, 2) })
  } catch (error) {
    failed = true; throw error
  } finally {
    idle.destroy()
    const closed = await Promise.allSettled(contexts.map(context => context.close()))
    // Preserve an existing assertion/navigation failure if teardown also fails.
    if (!failed) { const rejected = closed.find(result => result.status === 'rejected'); if (rejected?.status === 'rejected') throw rejected.reason }
  }
})

async function sample(page: Page) {
  return page.evaluate(async () => {
    const rows: { peer: number; frames: number; energy: number; local: string; remote: string; protocol: string; epoch: string; sinkTime: number }[] = []
    const pcs = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs
    for (let peer = 0; peer < pcs.length; peer++) {
      const pc = pcs[peer]
      if (pc.connectionState !== 'connected') continue
      const report = await pc.getStats()
      const videoTracks = pc.getReceivers().map(receiver => receiver.track).filter(track => track.kind === 'video')
      const sinkTime = Math.max(0, ...[...document.querySelectorAll<HTMLVideoElement>('#room video')]
        .filter(video => !video.paused && video.checkVisibility() && video.srcObject instanceof MediaStream &&
          video.srcObject.getTracks().some(track => videoTracks.includes(track)))
        .map(video => video.currentTime))
      let frames = 0, energy = 0
      const streams: string[] = []
      report.forEach(stat => {
        if (stat.type !== 'inbound-rtp') return
        streams.push(stat.id)
        if (stat.kind === 'video') frames += stat.framesDecoded ?? 0
        if (stat.kind === 'audio') energy += stat.totalAudioEnergy ?? 0
      })
      report.forEach(stat => {
        if (stat.type !== 'candidate-pair' || !stat.nominated || stat.state !== 'succeeded') return
        const local = report.get(stat.localCandidateId), remote = report.get(stat.remoteCandidateId)
        rows.push({ peer, frames, energy, local: local?.candidateType, remote: remote?.candidateType, protocol: local?.relayProtocol, epoch: streams.sort().join('|'), sinkTime })
      })
    }
    return rows
  })
}

async function movingMedia(page: Page, peers: number, progress?: ReturnType<typeof guestProgress>, cycle = 0, guest = 0) {
  if (peers > 1) {
    progress?.('gallery', cycle, guest)
    // The two observers never left. Reopening their menus on every rejoin
    // masks a lost layout preference and delays sampling the returning guest.
    if (cycle === 0 || guest === 3) await chooseCallMore(page, 'Gallery', 'Layout')
    await expect(page.locator('#room')).toHaveAttribute('data-layout', 'gallery')
  }
  type Row = Awaited<ReturnType<typeof sample>>[number]
  const check = (step: 'ready' | 'advancing', matches: (row: Row) => boolean) => {
    progress?.(step, cycle, guest)
    return async () => {
      const rows = await sample(page)
      // Two nominated candidate pairs for one connection cannot stand in for two guests.
      const passing = new Set(rows.filter(matches).map(row => row.peer)).size
      progress?.(step, cycle, guest, rows, passing)
      return passing
    }
  }
  await expect.poll(check('ready', row => row.frames > 5 && row.energy > 0 && row.sinkTime > 0),
    { timeout: 45_000, message: 'every remote participant must supply decoded video, audio and a playing video sink' }).toBe(peers)
  const baseline = new Map((await sample(page)).map(row => [row.peer, row]))
  await expect.poll(check('advancing', row => {
    const before = baseline.get(row.peer)
    if (!before || before.epoch !== row.epoch || row.frames < before.frames || row.energy < before.energy || row.sinkTime < before.sinkTime) {
      baseline.set(row.peer, row)
      return false
    }
    return row.frames > before.frames + 2 && row.energy > before.energy && row.sinkTime > before.sinkTime
  }), { timeout: 30_000, message: 'stale counters must not pass' }).toBe(peers)
  const result = await sample(page)
  expect(result.every(row => row.local === 'relay' && row.remote === 'relay' && row.protocol === 'tls')).toBe(true)
  return result
}

test('a delayed first camera frame after rejoin keeps its playback sink attached', async ({ browser, baseURL }) => {
  const contexts = await Promise.all([0, 1].map(() => newDeviceContext(browser, baseURL!)))
  const pages: Page[] = []
  try {
    for (const context of contexts) {
      await context.addInitScript(SYNTHETIC_MIC)
      await context.addInitScript(() => {
        localStorage.setItem('kithmoot.hide-ip.v1', '1')
        localStorage.setItem('kithmoot.profiles.enabled', 'false')
      })
    }
    pages.push(...await Promise.all(contexts.map(context => context.newPage())))
    const link = await createRoom(pages[0], baseURL!)
    await turnOnMedia(pages[0]); await joinWithMedia(pages[1], link, 'Rowan')
    for (const page of pages) await movingMedia(page, 1)
    const oldPeerCount = await pages[0].evaluate(() => (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs.length)
    // Defer only the outgoing canvas's first paint on the next page load.
    // Real WebRTC, the owned privacy compositor and its capture track remain
    // intact. No raw camera, ICE configuration or incoming sink is substituted.
    await contexts[1].addInitScript(() => {
      // The deferral is of a canvas capture track's first paint, so keep the
      // camera pipeline on its canvas track rather than the frame generator
      // it uses where the browser has one.
      Reflect.deleteProperty(window, 'MediaStreamTrackGenerator')
      const deadlines = new WeakMap<HTMLCanvasElement, number>()
      const capture = HTMLCanvasElement.prototype.captureStream
      const draw = CanvasRenderingContext2D.prototype.drawImage
      const state = window as unknown as { __firstCameraPaint: { until: number; painted: boolean } }
      HTMLCanvasElement.prototype.captureStream = function(rate?: number) {
        const until = performance.now() + 12_000
        deadlines.set(this, until); state.__firstCameraPaint = { until, painted: false }
        return capture.call(this, rate)
      }
      CanvasRenderingContext2D.prototype.drawImage = function(this: CanvasRenderingContext2D, ...args: unknown[]) {
        const deadline = deadlines.get(this.canvas as HTMLCanvasElement)
        if (deadline !== undefined) {
          if (performance.now() < deadline) return
          state.__firstCameraPaint.painted = true
        }
        Reflect.apply(draw, this, args)
      }
    })
    await pages[1].reload(); await joinWithMedia(pages[1], link, 'Rowan')
    const pending = () => pages[0].evaluate(previous => {
      const pcs = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs.slice(previous)
      const tracks = pcs.flatMap(pc => pc.getReceivers().map(receiver => receiver.track)).filter(track => track.kind === 'video')
      const video = [...document.querySelectorAll<HTMLVideoElement>('video')].find(el =>
        el.srcObject instanceof MediaStream && el.srcObject.getTracks().some(track => tracks.includes(track)))
      return video ? { insideRoom: !!video.closest('#room'), clock: video.currentTime,
        awaiting: video.classList.contains('awaitingFrame'), width: video.videoWidth } : undefined
    }, oldPeerCount)
    await expect.poll(pending).toBeTruthy()
    await pages[0].waitForTimeout(3500) // exercise several one-second recovery ticks
    const held = await pending()
    const paint = await pages[1].evaluate(() => (window as unknown as { __firstCameraPaint: { painted: boolean } }).__firstCameraPaint)
    expect(paint.painted, 'fixture must still be withholding the first output paint').toBe(false)
    expect(held?.clock).toBe(0)
    expect(held?.width).toBe(0)
    expect(held?.insideRoom, 'a sink with no first frame was parked out of the rendering tree').toBe(true)
    expect(held?.awaiting).toBe(true)
    for (const page of pages) await movingMedia(page, 1)
    await test.info().attach('delayed-first-frame-rejoin', { contentType: 'application/json', body: JSON.stringify({
      firstPaintDelayMs: 12_000, recoveryTicksBeforeFirstPaint: 3, held,
      realPrivacyCompositor: true, sourceSubstituted: false,
      receivedAfterDelay: await Promise.all(pages.map(sample)),
    }, null, 2) })
  } finally { await Promise.all(contexts.map(context => context.close())) }
})

test('fresh guests automatically obtain separate temporary transport logins and group-call without Settings or files', async ({ browser, baseURL, request }) => {
  const progress = guestProgress(test.info().outputPath('guest-rejoin.jsonl'))
  progress('create', 0, 1)
  const contexts = await Promise.all([0, 1, 2].map(() => newDeviceContext(browser, baseURL!, { viewport: { width: 1920, height: 1080 } })))
  const denied: string[] = []
  const pages: Page[] = []
  let phase = 'create'
  try {
    for (const context of contexts) {
      await context.route('**/*', route => {
        const url = new URL(route.request().url())
        if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
          denied.push(url.origin); return route.abort('blockedbyclient')
        }
        return route.continue()
      })
      await context.routeWebSocket(/.*/, socket => {
        if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(socket.url()).hostname)) {
          denied.push(new URL(socket.url()).origin); socket.close(); return
        }
        socket.connectToServer()
      })
      await context.addCookies([{ name: 'issuer-cookie-probe', value: 'must-not-be-sent', url: issuer, secure: true, sameSite: 'None' }])
      await context.addInitScript(SYNTHETIC_MIC)
      await context.addInitScript(() => {
        localStorage.setItem('kithmoot.hide-ip.v1', '1')
        localStorage.setItem('kithmoot.profiles.enabled', 'false')
      })
    }
    pages.push(...await Promise.all(contexts.map(context => context.newPage())))
    pages.forEach(observeAutomaticCallErrors)
    const link = await createRoom(pages[0], baseURL!)
    await turnOnMedia(pages[0])
    phase = 'one-to-one'
    progress('join', 0, 2)
    await joinWithMedia(pages[1], link, 'Rowan')
    const oneToOne = await Promise.all(pages.slice(0, 2).map((page, index) => movingMedia(page, 1, progress, 0, index + 1)))
    phase = 'initial group'
    progress('join', 0, 3)
    await joinWithMedia(pages[2], link, 'PeerC')
    const group = []
    for (const [index, page] of pages.entries()) group.push(await movingMedia(page, 2, progress, 0, index + 1))
    progress('logins', 0, 0)
    const logins = []
    for (const page of pages) {
      const configs = await page.evaluate(() => {
        const pcs = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs
        const login = pcs.flatMap(pc => pc.getConfiguration().iceServers ?? []).find(server => server.username)
        return { policy: pcs.filter(pc => pc.connectionState === 'connected').map(pc => pc.getConfiguration().iceTransportPolicy),
          username: login?.username, credential: login?.credential, saved: localStorage.getItem('kithmoot.call-relay.v1'),
          persisted: JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }) }
      })
      expect(configs.policy.every(policy => policy === 'relay')).toBe(true)
      expect(configs.saved).toBeNull()
      expect(configs.username).toMatch(/^\d+:km-[a-f0-9]{16}$/)
      expect(configs.credential).toBeTruthy()
      expect(configs.persisted).not.toContain(configs.username!)
      expect(configs.persisted).not.toContain(configs.credential!)
      expect(link).not.toContain(configs.username!)
      const payload = Buffer.from(link.split('#')[1], 'base64url').toString()
      expect(payload).not.toContain(configs.username!)
      expect(payload).not.toContain(configs.credential!)
      expect(payload).not.toContain(issuer)
      logins.push(configs.username)
    }
    expect(new Set(logins).size).toBe(3)
    if (observerCpuRate > 1) for (const page of pages.slice(0, 2)) {
      const cdp = await page.context().newCDPSession(page)
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: observerCpuRate })
    }
    // A fresh rejoin asks the independent issuer again; no saved login to import.
    const rejoined = []
    for (let cycle = 1; cycle <= 3; cycle++) {
      phase = `rejoin ${cycle}`
      progress('reload', cycle, 3)
      await pages[2].reload()
      progress('join', cycle, 3)
      await joinWithMedia(pages[2], link, 'PeerC')
      const peers = []
      for (const [index, page] of pages.entries()) peers.push(await movingMedia(page, 2, progress, cycle, index + 1))
      rejoined.push({ cycle, peers })
    }
    progress('chat', 3, 3)
    await pages[2].locator('#chatInput').fill('Automatic transport; participant room keys')
    await pages[2].locator('#chatInput').press('Enter')
    for (const page of pages.slice(0, 2)) await expect(page.locator('#chatLog')).toContainText('Automatic transport; participant room keys')
    progress('issuer', 3, 0)
    const stats = await (await request.get(`${issuer}/stats`)).json()
    expect(stats.requests).toBeGreaterThanOrEqual(4)
    expect(stats.distinctLogins).toBeGreaterThanOrEqual(4)
    for (const key of ['cookies', 'authorisation', 'referrer', 'query', 'body']) expect(stats[key], key).toBe(false)
    expect(denied).toEqual([])
    await test.info().attach('automatic-independent-guest-transport', { contentType: 'application/json', body: JSON.stringify({
      model: 'independently operated static app with build-selected issuer; all fixtures local',
      guestsConfiguredRelay: false, fileImportUsed: false, realTurnRestAuthentication: true,
      turnBackend: stats.turnBackend,
      issuerImplementation: 'server/turn-credentials.mjs', ttlSeconds: 3600,
      observerCpuRate,
      separateBrowserLogins: true, credentialsInLocalOrSessionStorage: false,
      issuerRequestBoundary: stats, oneToOne, group, rejoined,
      externalRequests: denied, separateNetworks: false, publicPkiQualified: false,
      independentRealOperatorsQualified: false, publicProviderSelected: false,
      forgeSwornWebsiteProviderSelection: false, legalExemptionEstablished: false,
    }, null, 2) })
    progress('close', 3, 0)
  } catch (error) {
    await test.info().attach('bounded-automatic-call-failure', { contentType: 'application/json', body: JSON.stringify({ phase, observerCpuRate,
      peers: await Promise.all(pages.map(async page => ({ media: await sample(page), state: await automaticCallState(page),
        sinks: await page.evaluate(() => [...document.querySelectorAll<HTMLVideoElement>('#room video')].map(video => ({
          connected: video.isConnected, paused: video.paused, visible: video.checkVisibility(),
          offPage: video.hasAttribute('data-gallery-off-page'), time: video.currentTime,
          tracks: video.srcObject instanceof MediaStream ? video.srcObject.getTracks().map(track => ({
            kind: track.kind, state: track.readyState, muted: track.muted, enabled: track.enabled,
          })) : [],
        }))),
      })).map(result => result.catch(() => ({ unavailable: true })))),
    }, null, 2) })
    throw error
  } finally { await Promise.all(contexts.map(context => context.close())) }
})

test('callers receive protected screen pixels through the selected TURN backend', async ({ browser, baseURL }) => {
  const contexts = await Promise.all([0, 1].map(() => newDeviceContext(browser, baseURL!)))
  const denied: string[] = []
  try {
    for (const context of contexts) {
      await context.route('**/*', route => {
        if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(route.request().url()).hostname)) {
          denied.push('non-loopback HTTP'); return route.abort('blockedbyclient')
        }
        return route.continue()
      })
      await context.routeWebSocket(/.*/, socket => {
        if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(socket.url()).hostname)) {
          denied.push('non-loopback WebSocket'); socket.close(); return
        }
        socket.connectToServer()
      })
      await context.addInitScript(SYNTHETIC_MIC)
      await context.addInitScript(() => {
        localStorage.setItem('kithmoot.hide-ip.v1', '1')
        localStorage.setItem('kithmoot.profiles.enabled', 'false')
      })
    }
    const [sender, receiver] = await Promise.all(contexts.map(context => context.newPage()))
    const link = await createRoom(sender, baseURL!)
    await turnOnMedia(sender); await joinWithMedia(receiver, link, 'Rowan')
    for (const page of [sender, receiver]) await movingMedia(page, 1)
    const pending = sender.waitForEvent('popup')
    await chooseCallMore(sender, 'Share with redaction')
    const popup = await pending; await syntheticSource(popup)
    await popup.getByRole('button', { name: 'Choose a window or tab' }).click()
    await expect(popup.getByRole('button', { name: 'Start protected sharing' })).toBeEnabled()
    await popup.getByRole('button', { name: 'Hide a region', exact: true }).click()
    await popup.getByRole('button', { name: 'Start protected sharing' }).click()
    await expect(sender.locator('#toggleScreen')).toHaveAttribute('data-on', 'true')
    const share = receiver.locator('video.screenPreview').first()
    await expect(share).toBeVisible({ timeout: 45_000 })
    const pixels = () => share.evaluate((video: HTMLVideoElement) => {
      const canvas = document.createElement('canvas'); canvas.width = 32; canvas.height = 18
      const ctx = canvas.getContext('2d')!; ctx.drawImage(video, 0, 0, 32, 18)
      return { centre: [...ctx.getImageData(16, 9, 1, 1).data], edge: [...ctx.getImageData(2, 2, 1, 1).data] }
    })
    await expect.poll(async () => (await pixels()).edge[1]).toBeGreaterThan(130)
    const decodedPixels = await pixels()
    expect(decodedPixels.centre[0]).toBeLessThan(80)
    for (const page of [sender, receiver]) await movingMedia(page, 1)
    await sender.locator('#toggleScreen').click()
    await expect.poll(() => popup.isClosed()).toBe(true)
    expect(denied).toEqual([])
    await test.info().attach('protected-share-selected-turn', { contentType: 'application/json', body: JSON.stringify({
      turnBackend: process.env.E2E_TURN_BACKEND ?? 'coturn', generatedMediaOnly: true,
      realOsCapturePicker: false, decodedPixels, selectedTransport: 'relay/relay TLS',
      externalRequests: denied, separateNetworks: false, installedArchyPackage: false,
    }, null, 2) })
  } finally { await Promise.all(contexts.map(context => context.close())) }
})

test('issuer refusal preserves chat and refuses a relay-only call without creating a peer', async ({ browser, baseURL, request }) => {
  expect((await request.post(`${issuer}/refuse`)).ok()).toBe(true)
  const context = await newDeviceContext(browser, baseURL!)
  try {
    await context.addInitScript(() => {
      localStorage.setItem('kithmoot.hide-ip.v1', '1')
      localStorage.setItem('kithmoot.profiles.enabled', 'false')
    })
    const page = await context.newPage()
    await createRoom(page, baseURL!)
    await expect(page.locator('#roomArea')).toBeVisible()
    await page.locator('#callToggle').click()
    await expect(page.locator('#status')).toContainText(RELAY_ONLY_NO_RELAY)
    expect(await page.evaluate(() => (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs.length)).toBe(0)
    await page.locator('#failureDiagnostics').click()
    const diagnostic = page.locator('#diagnostics')
    await expect(diagnostic.getByRole('heading')).toHaveText('Call relay')
    await expect(diagnostic).toContainText('a relay isn’t ready')
    await diagnostic.getByRole('button', { name: 'Close', exact: true }).click()
    await page.locator('#chatInput').fill('Room chat survives issuer refusal')
    await page.locator('#chatInput').press('Enter')
    await expect(page.locator('#chatLog')).toContainText('Room chat survives issuer refusal')
  } finally {
    await context.close()
    expect((await request.post(`${issuer}/resume`)).ok()).toBe(true)
  }
})

test('diagnostics rechecks a real call relay after correcting an unreachable address and confirms two-way media', async ({ browser, baseURL, request }) => {
  const reply = await request.get(`${issuer}/turn`)
  expect(reply.ok()).toBe(true)
  const relay = await reply.json() as { urls: string[]; username: string; credential: string }
  const [context, friendContext] = await Promise.all([0, 1].map(() => newDeviceContext(browser, baseURL!)))
  try {
    for (const device of [context, friendContext]) {
      await device.addInitScript(SYNTHETIC_MIC)
      await device.addInitScript(() => {
        localStorage.setItem('kithmoot.hide-ip.v1', '1')
        localStorage.setItem('kithmoot.profiles.enabled', 'false')
      })
    }
    const page = await context.newPage()
    await page.goto(baseURL!)
    await openCallSettings(page, 'Relay server')
    await page.getByLabel('Addresses', { exact: true }).fill('turns:127.0.0.1:1?transport=tcp')
    await page.getByLabel('Username', { exact: true }).fill(relay.username)
    await page.getByLabel('Password', { exact: true }).fill(relay.credential)
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.locator('#callRelayStatus')).toContainText('Saved.')
    await closeSettings(page)
    const link = await createRoom(page, baseURL!, undefined, 'Relay recovery room')
    await expect(page.locator('#roomArea')).toBeVisible()
    await page.locator('#callToggle').click()
    await expect(page.locator('#leaveCall')).toBeVisible()
    await openSettings(page, 'About and help')
    await page.getByRole('button', { name: 'Run diagnostics' }).click()
    const dialog = page.locator('#diagnostics')
    await dialog.getByRole('button', { name: 'The call won’t connect' }).click()
    await expect(dialog).toContainText('couldn’t get a connection from the configured call relay', { timeout: 20_000 })
    await dialog.getByRole('button', { name: 'Preview support summary' }).click()
    const summary = await dialog.getByRole('textbox', { name: 'Support summary preview' }).inputValue()
    expect(summary).toContain('CALL_RELAY_NO_ALLOCATION')
    for (const hidden of [relay.username, relay.credential, 'Relay recovery room', '127.0.0.1']) expect(summary.includes(hidden)).toBe(false)
    await dialog.getByRole('button', { name: 'Back to results' }).click()
    const relaySettings = dialog.getByRole('button', { name: 'Leave call and open relay settings' })
    await expect(relaySettings).toBeVisible()
    await relaySettings.click()
    await expect(page.locator('#settingsTitle')).toHaveText('Relay server')
    await page.getByLabel('Addresses', { exact: true }).fill(relay.urls.join(', '))
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.locator('#callRelayStatus')).toContainText('Saved.')
    await page.getByRole('button', { name: 'Return to diagnostics' }).click()
    await expect(dialog).toContainText('Test data passed through the configured call relay', { timeout: 25_000 })
    await expect(page.locator('#leaveCall')).toBeHidden()
    await dialog.getByRole('button', { name: 'Call media · Couldn’t verify' }).click()
    await expect(dialog).toContainText('Two-way audio and video need another person.')
    await expect(dialog.getByRole('button', { name: 'We could hear and see each other' })).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()

    const friend = await friendContext.newPage()
    await turnOnMedia(page)
    await joinWithMedia(friend, link, 'Friend')
    for (const device of [page, friend]) await movingMedia(device, 1)

    await openSettings(page, 'About and help')
    await page.getByRole('button', { name: 'Run diagnostics' }).click()
    await dialog.getByRole('button', { name: 'The call won’t connect' }).click()
    await expect(dialog).toContainText('A call connection is open.', { timeout: 25_000 })
    await expect(dialog.getByRole('list')).toContainText('Call media · Couldn’t verify')
    await dialog.getByRole('button', { name: 'We could hear and see each other' }).click()
    await expect(dialog).toContainText('You confirmed two-way audio and video.', { timeout: 25_000 })
    await expect(dialog.getByRole('list')).toContainText('Call relay · Confirmed')
    await expect(dialog.getByRole('list')).toContainText('Call media · Confirmed')
    await expect(dialog.getByRole('button', { name: 'Preview support summary' })).toHaveCount(0)
    for (const device of [page, friend]) expect(await device.evaluate(() => localStorage.getItem('kithmoot.hide-ip.v1'))).toBe('1')
  } finally { await Promise.all([context.close(), friendContext.close()]) }
})
