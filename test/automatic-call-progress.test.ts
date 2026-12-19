import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { guestProgress } from './automatic-call-progress.js'

it('leaves only step timings and distinct peer counts on disk before a timeout', () => {
  const dir = mkdtempSync(join(tmpdir(), 'guest-progress-'))
  try {
    const file = join(dir, 'guest-rejoin.jsonl')
    const log = guestProgress(file)
    log('reload', 2, 3)
    const read = () => readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    expect(read()).toEqual([{ ms: expect.any(Number), step: 'reload', cycle: 2, guest: 3 }])
    const row = { peer: 12, frames: 9, energy: 1, sinkTime: 2, epoch: 'private', credential: 'private' }
    log('ready', 2, 1, [row, row, { ...row, peer: 13, energy: 0, sinkTime: 0 }], 1)
    expect(read()[1]).toEqual({ ms: expect.any(Number), step: 'ready', cycle: 2, guest: 1,
      connected: 2, video: 2, audio: 1, playing: 1, passing: 1 })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
