import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { expect, it } from 'vitest'
import { encodeProgramme, publishProgramme, verifyProgrammePublisher } from '../src/programme-publisher.js'

const destination = 'rtmps://example.invalid/live'
const streamKey = 'fixture-only'

it('rejects unknown encoder choices before invoking a binary', async () => {
  const options = { ffmpeg: '/missing', videoEncoder: 'other' as never, destination, streamKey }
  await expect(verifyProgrammePublisher(options)).rejects.toThrow(/video encoder/)
  await expect(encodeProgramme(Readable.from([]), new Writable(), { ...options, mimeType: 'video/mp4' }))
    .rejects.toThrow(/video encoder/)
})

it('requires a separate valid key and a video feed for Save data', async () => {
  const options = { ffmpeg: '/missing', destination, streamKey }
  for (const lowStreamKey of [streamKey, '', 'space here', 'abc\n', 'x'.repeat(513), null as never]) {
    await expect(verifyProgrammePublisher({ ...options, lowStreamKey })).rejects.toThrow(/distinct/)
  }
  await expect(publishProgramme(Readable.from([]), { ...options, lowStreamKey: 'second', mimeType: 'audio/mp4' }))
    .rejects.toThrow(/requires video/)
})

it.skipIf(process.platform === 'win32')('probes hardware before connecting and keeps the default and audio path independent', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'km-test-encoder-'))
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const ffmpeg = join(dir, 'ffmpeg')
  const args = () => readFile(ffmpeg + '.args', 'utf8')
  await writeFile(ffmpeg, `#!/bin/sh
echo "$@" >"$0.args"
if [ "$1" = -version ]; then echo 'ffmpeg version 8.0.1'; exit 0; fi
case "$*" in *lavfi*) exit 1;; esac
cat >/dev/null
`, { mode: 0o700 })
  const options = { ffmpeg, destination, streamKey }
  await verifyProgrammePublisher(options)
  expect((await args()).trim()).toBe('-version')
  await expect(verifyProgrammePublisher({ ...options, videoEncoder: 'videotoolbox' })).rejects.toThrow(/VideoToolbox/)
  const probe = await args()
  expect(probe).toContain('-f lavfi')
  expect(probe).toContain('-c:v h264_videotoolbox')
  expect(probe).toContain('-allow_sw 0')
  expect(probe).not.toContain(destination)
  expect(probe).not.toContain(streamKey)
  await expect(verifyProgrammePublisher({ ...options, videoEncoder: 'videotoolbox', keyframeSeconds: 1 }))
    .rejects.toThrow(/VideoToolbox/)
  expect(await args()).toContain('-g 30')
  expect(probe).not.toContain('640:360')
  const lowStreamKey = 'second-fixture'
  await expect(verifyProgrammePublisher({ ...options, videoEncoder: 'videotoolbox', lowStreamKey }))
    .rejects.toThrow(/VideoToolbox/)
  const dual = await args()
  expect(dual.match(/-c:v h264_videotoolbox/g)).toHaveLength(2)
  expect(dual).toContain('scale=640:360')
  expect(dual).toContain('-b:v 500k')
  expect(dual).not.toContain(streamKey)
  expect(dual).not.toContain(lowStreamKey)
  const encode = async (mimeType: string, videoEncoder?: 'videotoolbox') => {
    await encodeProgramme(Readable.from(['fixture']), new Writable(), { mimeType, ffmpeg, videoEncoder })
    return args()
  }
  const software = await encode('video/webm')
  expect(software).toContain('-c:v libx264 -preset veryfast -tune zerolatency')
  const hardware = await encode('video/mp4', 'videotoolbox')
  // Decoder settings must precede the input. Output threading is independent.
  for (const command of [software, hardware]) {
    const [input, output] = command.split('-i pipe:0')
    expect(input).toContain('-thread_type:v slice')
    expect(output).not.toContain('-thread_type')
  }
  expect(hardware).toContain('-c:v h264_videotoolbox')
  expect(hardware).toContain('-allow_sw 0')
  expect(hardware).toContain('-bf 0')
  expect(hardware).toContain('-g 60')
  expect(hardware).not.toContain('libx264')
  const audio = await encode('audio/webm', 'videotoolbox')
  expect(audio).toContain('-vn')
  expect(audio).not.toContain('-thread_type')
  expect(audio).not.toContain('-c:v')
})
