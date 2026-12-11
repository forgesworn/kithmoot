import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import { createRoom, INSTRUMENT, join as joinRoom, open, openCall, SYNTHETIC_MIC, turnOnMicrophone } from '../../test/browser.js'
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

async function audioRoutes(page: Page) {
  return page.evaluate(async () => {
    const { __pcs } = window as unknown as { __pcs: RTCPeerConnection[] }
    const routes = [...document.querySelectorAll<HTMLAudioElement>('#room .participant[data-self="false"] audio')]
    return Promise.all(__pcs.flatMap(pc => pc.getReceivers().filter(receiver => receiver.track.kind === 'audio').map(async receiver => {
      const track = receiver.track
      const audio = routes.find(el => (el.srcObject as MediaStream | null)?.getAudioTracks()[0] === track)
      const stats = await receiver.getStats().catch(() => undefined)
      const inbound = stats && [...stats.values()].find(report => report.type === 'inbound-rtp' && report.kind === 'audio')
      return {
        id: track.id,
        state: pc.connectionState,
        trackMuted: track.muted,
        packets: inbound?.packetsReceived ?? 0,
        energy: inbound?.totalAudioEnergy ?? 0,
        audible: !!audio && !audio.muted && !audio.paused && audio.volume > 0,
        clock: audio?.currentTime ?? null,
      }
    })))
  })
}

for (const departure of ['leave', 'close'] as const) {
  test(`Windows desktop microphone packets stop after ${departure}`, async () => {
    test.setTimeout(120_000)
    process.env.E2E_RELAYS = relay
    const profiles = await Promise.all(['host', 'guest', 'second'].map(name =>
      mkdtemp(join(tmpdir(), 'kithmoot-departure-' + name + '-'))))
    const apps: ElectronApplication[] = []
    try {
      for (const profile of profiles) {
        const app = await launch(profile)
        apps.push(app)
        expect(await app.evaluate(({ app }) => app.getPath('userData'))).toBe(profile)
      }
      const [listener, main, extra] = await Promise.all(apps.map(app => app.firstWindow()))
      await Promise.all([listener, main, extra].map(measureAudio))
      const url = await createRoom(listener, HOME, [relay], 'Listener')
      async function joinPlaying(page: Page, name: string) {
        await open(page, url, name)
        await joinRoom(page)
        if (page !== listener) await expect(page.locator('#callToggle')).toHaveText('Join call')
        await openCall(page)
        await turnOnMicrophone(page)
      }
      await joinPlaying(listener, 'Listener')
      await joinPlaying(main, 'Guest')
      const heard = () => audioRoutes(listener)
      await expect.poll(async () => (await heard()).filter(route => route.audible && route.energy > 0).length, { timeout: 30_000 }).toBe(1)
      const firstId = (await heard()).find(route => route.audible)!.id
      await joinPlaying(extra, 'Guest')
      await expect.poll(async () => (await heard()).filter(route => route.audible && route.energy > 0).length, { timeout: 30_000 }).toBe(2)
      const before = (await heard()).filter(route => route.audible)
      const extraId = before.find(route => route.id !== firstId)!.id
      if (departure === 'leave') await extra.locator('#leaveCall').click()
      else {
        const app = apps[2]
        const child = app.process()
        await app.evaluate(({ BrowserWindow }) => {
          const window = BrowserWindow.getAllWindows()[0]
          setTimeout(() => window.close(), 50)
        })
        await expect.poll(() => child.exitCode, { timeout: 12_000, message: 'The confirmed call window close must exit the Windows app' }).toBe(0)
      }
      const start = Date.now()
      const samples: { elapsed: number; routes: Awaited<ReturnType<typeof audioRoutes>> }[] = []
      try {
        await expect.poll(async () => {
          const routes = await heard()
          samples.push({ elapsed: Date.now() - start, routes })
          const latest = routes.find(route => route.id === extraId)
          const prior = samples.at(-2)?.routes.find(route => route.id === extraId)
          const survivor = routes.find(route => route.id === firstId)
          return Date.now() - start >= 22_000 && !!survivor?.audible &&
            survivor.energy > before.find(route => route.id === firstId)!.energy &&
            (!latest || (!!prior && latest.packets === prior.packets && latest.energy === prior.energy))
        }, { intervals: [2_000], timeout: 32_000 }).toBe(true)
      } finally {
        console.log(JSON.stringify({ departure, firstId, extraId, before, samples }))
      }
    } finally {
      await Promise.allSettled(apps.map((app, index) => stopIsolatedApp(app, profiles[index])))
      await Promise.all(profiles.map(profile => rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })))
    }
  })
}
