import { expect, type Page } from '@playwright/test'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { encodeJoinUrl, generateRoomSecret } from '../src/room.js'
import { SYNTHETIC_MIC, closeSettings, inbound, join, open, openSettings, turnOnMedia } from './browser.js'

const pkg = 'dev.forgesworn.kithmoot.callprobe'
const path = 'files/browser-fleetwing.json'
const run = promisify(execFile)

interface TurnLogin { urls: string; username: string; credential: string }
interface ProbeOptions {
  checkHistory?: () => Promise<void>
  turn?: { desktop: TurnLogin; android: TurnLogin }
}

// Requires a disposable emulator with synthetic cameras and host audio disabled.
// The probe uses just one local relay, even when the desktop has more routes.
export async function callAndroid(page: Page, baseURL: string, required: 'browser' | 'android', serial: string,
  hostPort: string, relays: string[], { checkHistory, turn }: ProbeOptions = {}) {
  expect(serial).toMatch(/^emulator-[0-9]+$/)
  const target = ['-s', serial]
  const adb = (...args: string[]) => execFileSync('adb', [...target, ...args], { encoding: 'utf8', timeout: 10_000 }).trim()
  expect(adb('shell', 'getprop', 'ro.kernel.qemu')).toBe('1')
  expect(adb('shell', 'pm', 'path', pkg)).toMatch(/^package:/)
  const seed = generateRoomSecret()
  const turnPort = turn && Number(/^turn:127\.0\.0\.1:(\d+)\?transport=udp$/.exec(turn.android.urls)?.[1])
  if (turn) {
    expect(turnPort).toBeGreaterThan(1023)
    expect(turn.desktop.urls).toBe(turn.android.urls)
  }
  let port: string | undefined
  try {
    await page.addInitScript(SYNTHETIC_MIC)
    await page.addInitScript(({ urls, login }) => {
      localStorage.setItem('kithmoot.relays.v1', JSON.stringify({ default: urls.map(url => ({ url, read: true, write: true })) }))
      if (login) {
        // Use the app's normal relay-only settings, including Electron's
        // local-address policy. Both logins belong to a local Spry fixture.
        localStorage.setItem('kithmoot.call-relay.v1', JSON.stringify({ ...login, urls: [login.urls] }))
        localStorage.setItem('kithmoot.hide-ip.v1', '1')
        return
      }
      // Browser-only control. No external STUN or TURN in this fixture.
      const Native = window.RTCPeerConnection
      window.RTCPeerConnection = class extends Native {
        constructor(configuration?: RTCConfiguration) { super({ ...configuration, iceServers: [] }) }
      }
    }, { urls: relays, login: turn?.desktop })
    if (required === 'browser') {
      await page.goto(baseURL)
      await openSettings(page, 'Calls')
      await page.getByRole('checkbox', { name: /Require Fleetwing/ }).check()
      await closeSettings(page)
    }
    await open(page, encodeJoinUrl(baseURL, seed, relays), 'Browser')
    await join(page)
    await checkHistory?.()
    await turnOnMedia(page)

    port = adb('reverse', '--no-rebind', 'tcp:0', 'tcp:' + hostPort)
    expect(port).toMatch(/^\d+$/)
    execFileSync('adb', [...target, 'shell', `run-as ${pkg} sh -c 'mkdir -p files && cat > ${path}'`], {
      timeout: 10_000, input: JSON.stringify({ port: Number(port), seed: Buffer.from(seed).toString('hex'), required: required === 'android',
        turn: turn && { port: turnPort, username: turn.android.username, credential: turn.android.credential } }),
    })
    const native = run('adb', [...target, 'shell', 'am', 'instrument', '-w', '-e', 'browserFleetwing', 'true',
      '-e', 'class', 'dev.forgesworn.kithmoot.media.BrowserFleetwingCallTest',
      pkg + '.test/androidx.test.runner.AndroidJUnitRunner'], { timeout: 95_000 }).then(({ stdout }) => {
      const summary = stdout.split(/\r?\n/).filter(line => /Browser call|Exception|Error|Failure|OK \(/.test(line)).join('\n')
      console.log(summary)
      if (turn) expect(summary).toContain('Browser call both relayed')
      expect(summary).toContain('Browser call two-way chat')
      expect(summary).toContain('Browser call media passed')
      expect(summary).toContain('OK (1 test)')
    })
    const web = (async () => {
      await expect(page.locator('#chatLog')).toContainText('Android connected', { timeout: 65_000 })
      await page.locator('#chatInput').fill('Desktop received')
      await page.locator('#chatInput').press('Enter')
      await expect(page.locator('#fleetwingCall')).toContainText('Received signed media', { timeout: 65_000 })
      if (turn) {
        const routes = await page.evaluate(async () => {
          const { __pcs } = window as unknown as { __pcs: RTCPeerConnection[] }
          const result: string[] = []
          for (const pc of __pcs.filter(pc => pc.connectionState === 'connected')) {
            const stats = await pc.getStats()
            stats.forEach(entry => {
              if (entry.type !== 'transport' || !entry.selectedCandidatePairId) return
              const selected = stats.get(entry.selectedCandidatePairId)
              result.push(stats.get(selected.localCandidateId).candidateType + '/' + stats.get(selected.remoteCandidateId).candidateType)
            })
          }
          return result
        })
        expect(routes).toEqual(['relay/relay'])
      }
      const counts = () => page.evaluate(async () => {
        const pcs = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs
        let packets = 0
        for (const pc of pcs) (await pc.getStats()).forEach(report => {
          if (report.type === 'inbound-rtp' && report.kind === 'audio') packets += report.packetsReceived ?? 0
        })
        return packets
      })
      const first = await page.evaluate(inbound), audio = await counts()
      await expect.poll(() => counts(), { timeout: 10_000 }).toBeGreaterThan(audio + 20)
      await expect.poll(async () => (await page.evaluate(inbound)).framesDecoded, { timeout: 10_000 }).toBeGreaterThan(first.framesDecoded + 5)
    })()
    const results = await Promise.allSettled([native, web])
    for (const result of results) if (result.status === 'rejected') throw result.reason
  } finally {
    if (port && /^\d+$/.test(port)) adb('reverse', '--remove', 'tcp:' + port)
    adb('shell', 'run-as', pkg, 'rm', '-f', path)
  }
}
