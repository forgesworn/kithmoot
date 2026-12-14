import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
// @ts-expect-error plain ESM modules with JSDoc types
import { combinations } from './resolve.mjs'
// @ts-expect-error plain ESM modules with JSDoc types
import { deltaE, over, parseColour, ratio, simulate } from './colour.mjs'

const tokens = JSON.parse(readFileSync(new URL('./tokens.json', import.meta.url), 'utf8'))
const sets: { theme: string; more: boolean; palette: string; values: Record<string, string> }[] = combinations(tokens)

function rgbOf(values: Record<string, string>, ref: string, ground?: number[]): number[] {
  const value = ref.startsWith('#') ? ref : values[ref]
  if (!value) throw new Error(`no token ${ref}`)
  const parsed = parseColour(value)
  if (parsed.alpha === 1) return parsed.rgb
  if (!ground) throw new Error(`${ref} is translucent and needs a ground`)
  return parsed.rgb.map((c: number, i: number) => c * parsed.alpha + ground[i] * (1 - parsed.alpha))
}

const label = (s: (typeof sets)[number]) => `${s.theme}${s.more ? '+more' : ''} / ${s.palette}`

describe('contrast', () => {
  it('has twelve combinations', () => {
    expect(sets).toHaveLength(12)
  })

  for (const set of sets) {
    it(`every check passes for ${label(set)}`, () => {
      const high = set.theme.startsWith('contrast')
      const failures: string[] = []
      for (const check of tokens.checks) {
        const min: number = high ? check.contrastMin : check.min
        const pairs: [string, string][] = check.pairs ?? check.fg.flatMap((fg: string) => check.bg.map((bg: string) => [fg, bg]))
        for (const [fg, bg] of pairs) {
          const ground = check.over ? parseColour(check.over).rgb : undefined
          const back = rgbOf(set.values, bg, ground)
          const front = check.over
            ? over(set.values[fg], check.over)
            : rgbOf(set.values, fg, back)
          const result = ratio(front, back)
          if (result < min) failures.push(`${set.theme} / ${set.palette}${set.more ? ' / more' : ''} / ${fg} on ${bg}: ${result.toFixed(2)} < ${min}`)
        }
      }
      expect(failures).toEqual([])
    })
  }
})

describe('separation', () => {
  const kinds = ['normal', 'protanopia', 'deuteranopia', 'tritanopia']
  const { tokens: names, palette, minDeltaE } = tokens.separation
  for (const set of sets.filter(s => s.palette === palette)) {
    it(`${names.join(', ')} stay apart for ${label(set)}`, () => {
      const failures: string[] = []
      for (const kind of kinds) {
        for (let i = 0; i < names.length; i++) {
          for (let j = i + 1; j < names.length; j++) {
            const a = simulate(rgbOf(set.values, names[i]), kind)
            const b = simulate(rgbOf(set.values, names[j]), kind)
            const d = deltaE(a, b)
            if (d < minDeltaE) failures.push(`${label(set)} ${kind}: ${names[i]} vs ${names[j]} = ${d.toFixed(1)} < ${minDeltaE}`)
          }
        }
      }
      expect(failures).toEqual([])
    })
  }
})
