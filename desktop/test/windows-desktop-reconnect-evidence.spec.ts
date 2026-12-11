import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import { chooseCallMore, createRoom, inbound, INSTRUMENT, join as joinRoom, open, openCall, SYNTHETIC_MIC, turnOnMicrophone } from '../../test/browser.js'
import { HOME } from '../policy.mjs'
import { confirmFixtureCallClose, stopIsolatedApp } from './isolated-app.mjs'

const desktop = fileURLToPath(new URL('../', import.meta.url))
const relay = 'wss://desktop-microphone-test.invalid'
const packagedExecutable = process.env.DESKTOP_EXECUTABLE
const electronBinary = { darwin: 'Electron.app/Contents/MacOS/Electron', linux: 'electron', win32: 'electron.exe' }
const executablePath = packagedExecutable ?? process.env.ELECTRON_EXECUTABLE
  ?? join(desktop, 'node_modules/electron/dist', electronBinary[process.platform as keyof typeof electronBinary])
const turnUrl = process.env.E2E_DESKTOP_MIC_TURN

async function launch(profile: string): Promise<ElectronApplication> {
  const app = await electron.launch({
    executablePath,
    args: ['--no-sandbox', ...(packagedExecutable ? [] : [desktop]), `--user-data-dir=${profile}`,
      '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--allow-loopback-in-peer-connection',
      '--autoplay-policy=no-user-gesture-required', '--disable-background-timer-throttling'],
    env: { ...process.env, KITHMOOT_DESKTOP_TEST_PROFILE: profile },
  })
  try {
    expect(await app.evaluate(({ app }) => app.getVersion())).toBe('0.1.252')
    expect(await app.evaluate(() => process.platform)).toBe('win32')
    await confirmFixtureCallClose(app)
    await app.context().routeWebSocket(url => url.origin === relay, socket => {
      const backend = new WebSocket('ws://127.0.0.1:17777')
      const pending: (string | Buffer)[] = []
      socket.onMessage(message => {
        if (backend.readyState === WebSocket.OPEN) backend.send(message)
        else pending.push(message)
      })
      backend.on('open', () => {
        for (const message of pending.splice(0)) backend.send(message)
      })
      backend.on('message', message => socket.send(message.toString()))
      backend.on('error', () => socket.close())
      backend.on('close', () => socket.close())
      socket.onClose(() => backend.close())
    })
    if (!turnUrl) {
      // Without a TURN fixture, allow the two isolated apps to meet on loopback.
      await app.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows()[0]!.webContents.setWebRTCIPHandlingPolicy('default')
      })
    }
    return app
  } catch (error) {
    await stopIsolatedApp(app, profile).catch(cleanupError => console.error(cleanupError))
    throw error
  }
}

async function measureAudio(page: Page): Promise<void> {
  await page.addInitScript(INSTRUMENT)
  await page.addInitScript(SYNTHETIC_MIC)
  await page.addInitScript(url => localStorage.setItem('kithmoot.relays.v1', JSON.stringify({ default: [{ url, read: true, write: true }] })), relay)
  if (turnUrl) {
    await page.addInitScript(url => {
      localStorage.setItem('kithmoot.hide-ip.v1', '1')
      localStorage.setItem('kithmoot.call-relay.v1', JSON.stringify({ urls: [url], username: 'fixture', credential: 'fixture' }))
    }, turnUrl)
  }
  await page.addInitScript(() => {
    const playback = { now: 0, peak: 0 }
    Object.assign(window, { playback })
    setInterval(() => {
      playback.now = Array.from(document.querySelectorAll<HTMLAudioElement>('#room .participant[data-self="false"] audio'))
        .filter(audio => {
          const track = (audio.srcObject as MediaStream | null)?.getAudioTracks()[0]
          return !audio.muted && !audio.paused && track?.readyState === 'live' && !track.muted
        }).length
      playback.peak = Math.max(playback.peak, playback.now)
    }, 20)
  })
}

async function expectLiveMic(page: Page): Promise<void> {
  const audioEnergy = (await page.evaluate(inbound)).audioEnergy
  await expect.poll(async () => (await page.evaluate(inbound)).audioEnergy, {
    message: 'Fresh microphone samples must arrive from the other desktop',
  }).toBeGreaterThan(audioEnergy).catch(async error => {
    const states = await page.evaluate(() => {
      const pcs = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs
      return pcs.map(pc => ({ peer: pc.connectionState, ice: pc.iceConnectionState, signal: pc.signalingState }))
    })
    throw new Error(`${error.message}\nPeer states: ${JSON.stringify(states)}`)
  })
  await expect.poll(() => page.evaluate(() => (window as unknown as { playback: unknown }).playback))
    .toEqual({ now: 1, peak: 1 })
}

test('two desktop apps keep one audible microphone per person when one peer reconnects', async () => {
  test.setTimeout(135_000)
  process.env.E2E_RELAYS = relay
  const profiles = await Promise.all([mkdtemp(join(tmpdir(), 'kithmoot-mic-host-')), mkdtemp(join(tmpdir(), 'kithmoot-mic-guest-'))])
  const apps: ElectronApplication[] = []
  try {
    for (const profile of profiles) {
      const app = await launch(profile)
      apps.push(app)
      expect(await app.evaluate(({ app }) => app.getPath('userData'))).toBe(profile)
    }
    const [host, guest] = await Promise.all(apps.map(app => app.firstWindow())) as [Page, Page]
    await Promise.all([measureAudio(host), measureAudio(guest)])
    const url = await createRoom(host, HOME, [relay], 'Host')
    for (const [page, name] of [[host, 'Host'], [guest, 'Guest']] as const) {
      await open(page, url, name)
      await joinRoom(page)
      if (page === guest) await expect(page.locator('#callToggle')).toHaveText('Join call')
      await openCall(page).catch(async (error: Error) => {
        const status = (await page.locator('#status').textContent({ timeout: 1_000 }).catch(() => null))?.trim()
        const detail = status ? ` (${status})` : ''
        throw new Error(`${name} could not open the call${detail}.\n${error.message}`, { cause: error })
      })
      await turnOnMicrophone(page)
    }
    await test.step('each desktop hears one mic after joining', async () => {
      await Promise.all([expectLiveMic(host), expectLiveMic(guest)])
      if (turnUrl) {
        for (const page of [host, guest]) {
          const localCandidateType = await page.evaluate(async () => {
            const pcs = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs
            const report = await pcs.find(pc => pc.connectionState === 'connected')?.getStats()
            const transport = [...(report?.values() ?? [])].find(row => row.type === 'transport')
            const pair = report?.get(transport?.selectedCandidatePairId)
            return report?.get(pair?.localCandidateId)?.candidateType
          })
          expect(localCandidateType).toBe('relay')
        }
      }
    })

    console.log('Two isolated desktops admitted. Both received one active microphone.')

    // Only the guest sees its WebRTC connection fail. The host's old
    // receiver is still on screen while the guest negotiates a new peer.
    const connections = () => host.evaluate(() => {
      const pcs = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs
      return pcs.map(pc => pc.connectionState)
    })
    const originalCount = (await connections()).length
    await guest.evaluate(() => {
      const pcs = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs
      const pc = pcs.find(pc => pc.connectionState === 'connected')
      if (!pc) throw new Error('Guest has no connected peer')
      Object.defineProperty(pc, 'restartIce', { value: undefined })
      Object.defineProperty(pc, 'connectionState', { get: () => 'failed' })
      pc.onconnectionstatechange?.(new Event('connectionstatechange'))
    })
    await test.step('both microphones resume after one desktop replaces its peer', async () => {
      await expect.poll(async () => (await connections()).length).toBeGreaterThan(originalCount)
      await Promise.all([expectLiveMic(host), expectLiveMic(guest)])
    })

    console.log('Replacement peer carried fresh microphone samples both ways.')
    await test.step('explicit leave and rejoin keeps a single playback path', async () => {
      await guest.locator('#leaveCall').click()
      await expect(guest.locator('#deviceControls')).toBeHidden()
      await openCall(guest)
      await turnOnMicrophone(guest)
      await Promise.all([expectLiveMic(host), expectLiveMic(guest)])
    })
    console.log('Explicit leave and rejoin kept a single live microphone on each desktop.')
  } finally {
    await Promise.allSettled(apps.map((app, index) => stopIsolatedApp(app, profiles[index])))
    await Promise.all(profiles.map(profile => rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })))
  }
})
