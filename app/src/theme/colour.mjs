// Colour maths for the contrast and separation tests: WCAG relative
// luminance, the Machado, Oliveira and Fernandes (2009) colour-vision
// simulation matrices (severity 1.0) and CIELAB distance (D65).

/** @param {string} hex `#rgb` or `#rrggbb` */
export function parseHex(hex) {
  let h = hex.trim().replace(/^#/, '')
  if (h.length === 3) h = [...h].map(c => c + c).join('')
  if (!/^[0-9a-f]{6}$/i.test(h)) throw new Error(`not a hex colour: ${hex}`)
  return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16) / 255)
}

/** Parses `#hex` or `rgb(r g b / a%)`; returns [r, g, b] in 0..1 and alpha. */
export function parseColour(value) {
  const v = value.trim()
  if (v.startsWith('#')) return { rgb: parseHex(v), alpha: 1 }
  const m = v.match(/^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:\s*[/,]\s*([\d.]+)(%?))?\s*\)$/)
  if (!m) throw new Error(`not a colour: ${value}`)
  let alpha = m[4] === undefined ? 1 : Number(m[4])
  if (m[5] === '%') alpha /= 100
  return { rgb: [Number(m[1]) / 255, Number(m[2]) / 255, Number(m[3]) / 255], alpha }
}

/** Composites a colour (possibly translucent) over an opaque one. */
export function over(fg, bg) {
  const a = parseColour(fg)
  const b = parseColour(bg)
  return a.rgb.map((c, i) => c * a.alpha + b.rgb[i] * (1 - a.alpha))
}

const lin = c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
const unlin = c => (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.max(c, 0) ** (1 / 2.4) - 0.055)

export function luminance(rgb) {
  const [r, g, b] = rgb.map(lin)
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/** WCAG contrast ratio of two opaque [r, g, b] triples. */
export function ratio(a, b) {
  const la = luminance(a)
  const lb = luminance(b)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

export const MACHADO = {
  protanopia: [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]],
  deuteranopia: [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.011820, 0.042940, 0.968881]],
  tritanopia: [[1.255528, -0.076749, -0.178779], [-0.078411, 0.930809, 0.147602], [0.004733, 0.691367, 0.303900]],
}

/** Simulates a colour-vision type on an [r, g, b] triple (0..1). */
export function simulate(rgb, kind) {
  if (kind === 'normal') return rgb
  const m = MACHADO[kind]
  const l = rgb.map(lin)
  return m.map(row => {
    const v = row[0] * l[0] + row[1] * l[1] + row[2] * l[2]
    return unlin(Math.min(1, Math.max(0, v)))
  })
}

export function toLab(rgb) {
  const [r, g, b] = rgb.map(lin)
  const x = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047
  const y = 0.2126729 * r + 0.7151522 * g + 0.072175 * b
  const z = (0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883
  const f = t => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116)
  const [fx, fy, fz] = [f(x), f(y), f(z)]
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)]
}

/** CIE76 distance between two [r, g, b] triples. */
export function deltaE(a, b) {
  const [l1, a1, b1] = toLab(a)
  const [l2, a2, b2] = toLab(b)
  return Math.hypot(l1 - l2, a1 - a2, b1 - b2)
}
