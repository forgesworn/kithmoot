import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// What other people see must not follow this device's theme (legal point 5):
// share marks painted on a shared screen, recording frames and the shared
// poll card. They may not read theme tokens or computed styles.
const FILES = ['share-marks.ts', 'recording-video.ts', 'veil-poll-result-card.ts']
const BANNED = ['getComputedStyle', 'getPropertyValue', 'var(--', 'data-theme', 'data-palette']

describe('never themed', () => {
  for (const file of FILES) {
    it(`${file} ignores the theme`, () => {
      const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
      for (const needle of BANNED) expect(source, `${file} contains ${needle}`).not.toContain(needle)
    })
  }

  it('keeps the share mark colours as they are', async () => {
    const { MARK_COLOURS } = await import('../share-marks.js')
    expect([...MARK_COLOURS]).toEqual(['#ffd447', '#5ec8ff', '#ff6b9d', '#7ee787', '#c792ea', '#ff9f5b', '#8fa6ff'])
  })
})
