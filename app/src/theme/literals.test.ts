import { readFileSync, readdirSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const dir = new URL('../', import.meta.url)
const css = readdirSync(dir).filter(f => f.endsWith('.css')).sort()
const LITERAL = /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/g

/** Colour literals allowed outside the token file. Aim for none: what is left
 *  is fixed artwork or a fallback inside var(), each with its reason. */
const ALLOWED: Record<string, number> = {
  // Fixed artwork with its own ground, identical in every theme: the privacy
  // dial instrument and the self-destruct effect. Also what is left of
  // one-off overlays (photo scrims at other opacities, glow shadows, the
  // share viewport's own ground) that are not part of a theme.
  'style.css': 121,
  // The speaking trace sits on its own dark strip, drawn in white.
  'audio-activity.css': 3,
  // Fallbacks inside var() for the detached board window, which may load
  // before the host's tokens are copied in.
  'boards-panel.css': 3,
  // The leave button's red and a camera tile's picture ground.
  'call-focus.css': 6,
  // A camera tile's picture ground and white outlines on a picture.
  'call-layout.css': 4,
  // Fallbacks inside var() and white initials on a coloured avatar.
  'chat-art-picker.css': 1,
  'chat-artwork.css': 1,
  'invitations.css': 2,
  'people-thread.css': 2,
  'people.css': 4,
  // Desktop window leave and call buttons, the same red as call-focus.css.
  'desktop.css': 6,
  // A drop shadow and a menu backdrop at their own opacities.
  'room-info.css': 1,
  'shell.css': 1,
}

const strip = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '')

describe('colour literals', () => {
  const counts = Object.fromEntries(css.filter(f => f !== 'theme-tokens.css').map(f => [f, (strip(readFileSync(new URL(f, dir), 'utf8')).match(LITERAL) ?? []).length]))

  for (const [file, count] of Object.entries(counts)) {
    it(`${file} stays within its allowance`, () => {
      expect(count, `${file} has ${count} colour literals; add a token instead`).toBeLessThanOrEqual(ALLOWED[file] ?? 0)
    })
  }
})

describe('colour media queries', () => {
  it('keeps prefers-color-scheme in the generated sheet only', () => {
    const offenders = css.filter(f => f !== 'theme-tokens.css' && strip(readFileSync(new URL(f, dir), 'utf8')).includes('prefers-color-scheme'))
    expect(offenders).toEqual([])
  })

  it('gives every prefers-contrast block a high contrast theme twin', () => {
    const missing: string[] = []
    for (const f of css.filter(f => f !== 'theme-tokens.css')) {
      const text = strip(readFileSync(new URL(f, dir), 'utf8'))
      const blocks = (text.match(/@media \(prefers-contrast: more\)/g) ?? []).length
      const twins = (text.match(/\[data-theme\^="contrast"\]/g) ?? []).length
      if (twins < blocks) missing.push(`${f}: ${blocks} blocks, ${twins} twins`)
    }
    expect(missing).toEqual([])
  })
})
