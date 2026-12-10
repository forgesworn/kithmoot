import {test, expect} from '@playwright/test'
import {encodeRoomLink} from '../src/link.js'
import {generateRoomSecret} from '../src/room.js'
import { newDeviceContext, open, openCall, turnOnMedia, chooseCallMore } from './browser.js'
import {testRelaysFor} from './relays.js'
import {fileURLToPath} from 'node:url'
import {build} from 'esbuild'

// Exercise Chromium's actual audio activation policy. The normal media suite
// disables that policy, which can hide a recorder started after relay awaits.
test.skip(({browserName}) => browserName !== 'chromium', 'Synthetic microphones require Chromium')
test.use({launchOptions: {args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--allow-loopback-in-peer-connection', '--disable-audio-output']}})

test('the programme audio package feeds a live stereo consumer and releases only its own output', async ({page, baseURL}) => {
  const fixture = new URL('/__programme-audio', baseURL!)
  await page.route(fixture.href, route => route.fulfill({
    contentType: 'text/html',
    body: '<button disabled>Start sound check</button>',
  }))
  const entry = new URL('/__programme-audio.js', baseURL!).href
  const workletUrl = new URL('voice-worklet.js', baseURL!).href
  const module = await build({
    entryPoints: [fileURLToPath(new URL('../src/programme-audio.ts', import.meta.url))],
    bundle: true, format: 'esm', write: false,
  })
  await page.route(entry, route => route.fulfill({contentType: 'text/javascript', body: module.outputFiles[0]!.text}))
  await page.goto(fixture.href)
  const session = page.evaluate(async ({entry, workletUrl}) => {
    const { ProgrammeAudio } = await import(entry) as typeof import('../src/programme-audio.js')
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const start = document.querySelector('button')!
      start.addEventListener('click', () => {
        void (async () => {
          const source = new AudioContext()
          const failures: string[] = []
          const output = new ProgrammeAudio({processing: {
            workletUrl,
            onFailure: reason => failures.push(reason),
          }})
          try {
            await Promise.all([source.resume(), output.resume()])
            const input = source.createMediaStreamDestination()
            const tone = source.createOscillator(), level = source.createGain()
            level.gain.value = 0.2
            tone.connect(level).connect(input)
            tone.start()
            const track = input.stream.getAudioTracks()[0]!
            const outputTrack = output.stream.getAudioTracks()[0]!
            const splitter = source.createChannelSplitter(2), left = source.createAnalyser(), right = source.createAnalyser()
            const quiet = source.createGain()
            quiet.gain.value = 0
            source.createMediaStreamSource(output.stream).connect(splitter)
            splitter.connect(left, 0); splitter.connect(right, 1)
            left.connect(quiet); right.connect(quiet); quiet.connect(source.destination)
            const measure = async () => {
              await new Promise(resolve => setTimeout(resolve, 250))
              return [left, right].map(analyser => {
                const samples = new Float32Array(analyser.fftSize)
                analyser.getFloatTimeDomainData(samples)
                return Math.sqrt(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length)
              })
            }
            const settings = {gain: 0, gate: 0, low: 0, mid: 0, high: 0, compressor: 0, mute: 0}
            output.setTracks(new Map([[track, settings]]))
            const stereo = await measure()
            output.setTracks(new Map([[track, {...settings, gain: -12}]]))
            const reduced = await measure()
            output.setTracks(new Map([[track, settings]]), {...settings, mute: 1})
            const muted = await measure()
            level.gain.value = 0.002
            output.setTracks(new Map([[track, settings]]))
            const quietInput = await measure()
            output.setTracks(new Map([[track, {...settings, gate: -30}]]))
            // Observe the worklet on a real input rather than relying on graph construction.
            let gated = await measure()
            for (let attempt = 0; attempt < 8 && gated[0]! > 0.0001; attempt++) gated = await measure()
            level.gain.value = 0.2
            const reopened = await measure()
            output.setTracks(new Map())
            const removed = await measure()
            const sameOutput = output.stream.getAudioTracks()[0] === outputTrack
            output.close()
            output.close()
            resolve({stereo, reduced, muted, quietInput, gated, reopened, removed, sameOutput, failures,
              inputState: track.readyState, outputState: outputTrack.readyState})
            track.stop()
          } finally {
            output.close()
            await source.close()
          }
        })().catch(reject)
      }, {once: true})
      start.disabled = false
    })
  }, {entry, workletUrl})
  await page.getByRole('button', {name: 'Start sound check'}).click()
  const result = await session
  expect(result).toMatchObject({sameOutput: true, failures: [], inputState: 'live', outputState: 'ended'})
  for (const value of result.stereo as number[]) expect(value).toBeGreaterThan(0.09)
  for (const value of result.reduced as number[]) {
    expect(value).toBeGreaterThan(0.02)
    expect(value).toBeLessThan(0.055)
  }
  for (const value of result.quietInput as number[]) expect(value).toBeGreaterThan(0.0007)
  for (const value of result.reopened as number[]) expect(value).toBeGreaterThan(0.09)
  for (const values of [result.muted, result.gated, result.removed]) {
    for (const value of values as number[]) expect(value).toBeLessThan(0.0001)
  }
})

for (const [layout, simultaneous] of [['audio', false], ['gallery', false], ['gallery', true]] as const) test(`saved ${layout} recording contains the remote voice with the recorder microphone muted${simultaneous ? ' after simultaneous call starts' : ''}`,  async ({browser, baseURL}, info) => {
  const contexts = await Promise.all([0, 1].map(() => newDeviceContext(browser, baseURL!, {viewport: {width: 1440, height: 900}})))
  let holding = false
  const held: Array<() => void> = []
  if (simultaneous) for (const context of contexts) await context.routeWebSocket(url => url.href === new URL('/__test-relay', baseURL!).href.replace('https:', 'wss:'), socket => {
    const upstream = socket.connectToServer()
    socket.onMessage(message => upstream.send(message))
    upstream.onMessage(message => {const frame = JSON.parse(String(message)); if (holding && frame[0] === 'EVENT' && frame[2]?.kind === 20461) held.push(() => socket.send(message)); else socket.send(message)})
  })
  try {
    const a = await contexts[0]!.newPage(), b = await contexts[1]!.newPage()
    const url = encodeRoomLink(baseURL!, {secret: generateRoomSecret(), name: 'Recording audio', relays: testRelaysFor(baseURL!) ?? [], iceUrls: []})
    for (const [page, name] of [[a, 'Ada'], [b, 'Bob']] as const) {await open(page, url, name); await page.locator('#join').click()}
    if (simultaneous) {holding = true; await Promise.all([turnOnMedia(a), turnOnMedia(b)]); holding = false; held.splice(0).forEach(send => send())}
    else {await turnOnMedia(a); await expect(b.locator('#callToggle')).toHaveText('Join call'); await turnOnMedia(b)}
    await openCall(a)
    await a.locator('#toggleMic').click()
    await expect(a.locator('#toggleMic')).toHaveAttribute('aria-pressed', 'false')
    // Prove remote audio reached this device before testing the export.
    await expect.poll(() => a.evaluate(async () => {
      const element = Array.from(document.querySelectorAll<HTMLAudioElement>('audio')).find(el => el.srcObject instanceof MediaStream && (el.srcObject as MediaStream).getAudioTracks().length)
      if (!element) return 0
      const context = new AudioContext(), analyser = context.createAnalyser(), source = context.createMediaStreamSource(element.srcObject as MediaStream)
      const silent = context.createGain(); silent.gain.value = 0; source.connect(analyser); analyser.connect(silent); silent.connect(context.destination)
      try {await context.resume(); await new Promise(resolve => setTimeout(resolve, 100)); const samples = new Float32Array(analyser.fftSize); analyser.getFloatTimeDomainData(samples); return Math.sqrt(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length)}
      finally {await context.close()}
    })).toBeGreaterThan(0.001)
    await chooseCallMore(a, 'Record call…')
    await a.locator(`input[name="recording-layout"][value="${layout}"]`).check()
    await a.locator('#actionConfirm').click()
    await expect(a.locator('#recordingElapsed')).toBeVisible()
    await a.waitForTimeout(2200)
    await a.locator('#recordingStop').click()
    await expect(a.locator('#recordingReady')).toBeVisible()
    const result = await a.locator('#recordingSave').evaluate(async (link: HTMLAnchorElement) => {
      const bytes = await (await fetch(link.href)).arrayBuffer(), context = new AudioContext()
      try {const audio = await context.decodeAudioData(bytes), samples = audio.getChannelData(0); return {duration: audio.duration, rms: Math.sqrt(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length)}}
      finally {await context.close()}
    })
    await info.attach('remote-only-recording-audio.json', {body: JSON.stringify(result), contentType: 'application/json'})
    expect(result.duration).toBeGreaterThan(1)
    expect(result.rms).toBeGreaterThan(0.001)
  } finally {await Promise.all(contexts.map(context => context.close()))}
})
