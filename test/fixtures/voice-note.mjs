/** Generate a disposable interoperability fixture for Kinclude and other
 * readers. Synthetic audio only. Run npm run build:lib first. The descriptor
 * contains a test recovery key, so never use this script for personal media. */
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium } from '@playwright/test'
import { decryptEnvelope, encryptEnvelope } from '@forgesworn/context/blossom'

const out = process.argv[2]
if (!out) throw Error('Provide a new output directory')
const browser = await chromium.launch({ args: ['--disable-audio-output'] })
try {
  const page = await browser.newPage()
  const sample = await page.evaluate(async () => {
    const ctx = new AudioContext()
    const sink = ctx.createMediaStreamDestination()
    const mimeType = 'audio/webm;codecs=opus'
    const recorder = new MediaRecorder(sink.stream, { mimeType, audioBitsPerSecond: 64000 })
    const data = []
    recorder.ondataavailable = event => { if (event.data.size) data.push(event.data) }
    const done = new Promise((resolve, reject) => {
      recorder.onstop = resolve
      recorder.onerror = reject
      setTimeout(() => reject(Error('Synthetic recording timed out')), 20000)
    })
    await ctx.resume()
    recorder.start(1000)
    // A short low tone close to the start and a higher tone after a gap.
    const start = ctx.currentTime
    for (const [time, hz] of [[0.05, 440], [1.15, 880]]) {
      const tone = ctx.createOscillator()
      tone.frequency.value = hz
      tone.connect(sink)
      tone.start(start + time)
      tone.stop(start + time + 0.45)
      if (hz === 880) tone.onended = () => recorder.stop()
    }
    await done
    sink.stream.getTracks().forEach(track => track.stop())
    const bytes = await new Blob(data).arrayBuffer()
    const audio = await ctx.decodeAudioData(bytes.slice(0))
    const samples = audio.getChannelData(0)
    function loud(t) {
      const offset = Math.floor(t * audio.sampleRate)
      return samples.slice(offset, offset + 1024).some(v => Math.abs(v) > 0.1)
    }
    if (!loud(0.18) || loud(0.8) || !loud(1.3)) throw Error('Missing first tone, gap or second tone')
    await ctx.close()
    return { bytes: [...new Uint8Array(bytes)], duration: audio.duration, type: recorder.mimeType }
  })
  const source = Uint8Array.from(sample.bytes)
  const { envelope, key, sha256, name, type, size } = encryptEnvelope(source, { name: 'Voice note.webm', type: sample.type })
  assert.deepEqual(decryptEnvelope(envelope, key), { source, name, type, size })
  await mkdir(out, { mode: 0o700 })
  const descriptor = { url: 'https://files.example.invalid/' + sha256, sha256, key, name, type, size }
  await writeFile(join(out, sha256), envelope, { mode: 0o600 })
  await writeFile(join(out, 'note.json'), JSON.stringify({ descriptor, duration: sample.duration }, null, 2) + '\n', { mode: 0o600 })
  console.log('Verified synthetic WebM/Opus recording and FSWNENC2 round trip', size, sample.duration)
} finally { await browser.close() }
