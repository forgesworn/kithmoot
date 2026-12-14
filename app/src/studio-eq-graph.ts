import { MIX_CONTROLS } from '../../src/call-studio.js'
import { createStudioEqBand, STUDIO_EQ, STUDIO_EQ_BANDS, type StudioEqBand } from './studio-audio.js'

const frequencyScale = Math.log(1000)
const frequencies = Float32Array.from({ length: 240 }, (_, i) => 20 * Math.exp(frequencyScale * i / 239))
const tickFrequencies = [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000]
const colours = { low: '--warn', mid: '--link', high: '--agent' } as const
/** The hue is a second cue only: each handle also wears its letter. */
const letters = { low: 'L', mid: 'M', high: 'H' } as const

export function installStudioEqGraph(
  canvas: HTMLCanvasElement,
  preview: (band: StudioEqBand, value: number) => void,
  finish: (band: StudioEqBand, value?: number) => void,
) {
  const ink = canvas.getContext('2d')
  const context = typeof OfflineAudioContext !== 'undefined' ? new OfflineAudioContext(1, 1, 48000) : undefined
  const filters = context && STUDIO_EQ_BANDS.map(band => createStudioEqBand(context, band))
  const combined = new Float32Array(frequencies.length)
  const magnitude = new Float32Array(frequencies.length)
  const phase = new Float32Array(frequencies.length)
  let selected: { band: StudioEqBand; pointer: number; value: number; startY: number; initial: number } | undefined
  let values = { low: 0, mid: 0, high: 0 }
  let editable = false

  const plot = () => ({ left: 42, top: 15, width: canvas.clientWidth - 55, height: canvas.clientHeight - 42 })
  const x = (hz: number, area: ReturnType<typeof plot>) => area.left + area.width * Math.log(hz / 20) / frequencyScale
  const y = (db: number, area: ReturnType<typeof plot>) => area.top + area.height * (24 - db) / 48

  function draw(): void {
    const width = canvas.clientWidth, height = canvas.clientHeight
    if (!ink || !filters || !width || !height) return
    const scale = window.devicePixelRatio || 1
    canvas.width = Math.round(width * scale)
    canvas.height = Math.round(height * scale)
    ink.setTransform(scale, 0, 0, scale, 0, 0)
    const theme = getComputedStyle(canvas)
    const colour = (token: string) => theme.getPropertyValue(token).trim()
    const area = plot()
    const bottom = area.top + area.height
    const right = area.left + area.width
    const baseline = y(0, area)

    ink.font = '11px ui-monospace, monospace'
    ink.textBaseline = 'middle'
    ink.fillStyle = colour('--muted')
    for (const hz of tickFrequencies) {
      const at = x(hz, area)
      ink.beginPath()
      ink.moveTo(at, area.top)
      ink.lineTo(at, bottom)
      ink.strokeStyle = colour('--line')
      ink.stroke()
      const compact = width < 440
      if (compact && ![20, 100, 500, 2000, 10000].includes(hz)) continue
      ink.textAlign = hz === 20 ? 'left' : hz === 20000 ? 'right' : 'center'
      ink.fillText(hz < 1000 ? String(hz) : `${hz / 1000}k`, at, bottom + 14)
    }
    ink.textAlign = 'right'
    for (const db of [24, 12, 0, -12, -24]) {
      const at = y(db, area)
      ink.beginPath()
      ink.moveTo(area.left, at)
      ink.lineTo(right, at)
      ink.strokeStyle = colour(db === 0 ? '--control-line' : '--line')
      ink.stroke()
      ink.fillText(db > 0 ? `+${db}` : String(db), area.left - 9, at)
    }

    combined.fill(0)
    filters.forEach((filter, i) => {
      filter.gain.value = values[STUDIO_EQ_BANDS[i]!]
      filter.getFrequencyResponse(frequencies, magnitude, phase)
      for (let j = 0; j < combined.length; j++) combined[j] = combined[j]! + 20 * Math.log10(Math.max(.0001, magnitude[j]!))
    })
    const curve = new Path2D()
    combined.forEach((db, i) => {
      const at = x(frequencies[i]!, area)
      const level = y(db, area)
      if (i === 0) curve.moveTo(at, level)
      else curve.lineTo(at, level)
    })
    const fill = new Path2D(curve)
    fill.lineTo(right, baseline)
    fill.lineTo(area.left, baseline)
    fill.closePath()
    ink.fillStyle = colour('--accent')
    ink.globalAlpha = .18
    ink.fill(fill)
    ink.globalAlpha = 1
    ink.strokeStyle = colour('--accent')
    ink.lineWidth = 2
    ink.stroke(curve)

    STUDIO_EQ_BANDS.forEach(band => {
      const at = x(STUDIO_EQ[band].frequency, area)
      const level = y(values[band], area)
      ink.beginPath()
      ink.arc(at, level, selected?.band === band ? 7 : 5, 0, 2 * Math.PI)
      ink.fillStyle = colour('--bg')
      ink.fill()
      ink.strokeStyle = colour(colours[band])
      ink.stroke()
    })

    // The letters, in the ink and the size of the page's own text so they
    // follow the theme and the text size, centred above each handle.
    const size = Math.max(12, Number.parseFloat(theme.fontSize) || 14)
    ink.font = `600 ${size}px ${theme.fontFamily || 'system-ui, sans-serif'}`
    ink.fillStyle = colour('--text')
    ink.textAlign = 'center'
    ink.textBaseline = 'alphabetic'
    STUDIO_EQ_BANDS.forEach(band => {
      ink.fillText(letters[band], x(STUDIO_EQ[band].frequency, area), Math.max(size, y(values[band], area) - 11))
    })
  }

  function hit(event: PointerEvent): StudioEqBand | undefined {
    const rect = canvas.getBoundingClientRect(), area = plot()
    return STUDIO_EQ_BANDS.find(band => Math.hypot(event.clientX - rect.left - x(STUDIO_EQ[band].frequency, area),
      event.clientY - rect.top - y(values[band], area)) <= 20)
  }

  canvas.addEventListener('pointerdown', event => {
    if (!editable || selected || event.button !== 0) return
    const band = hit(event)
    if (!band) return
    selected = { band, pointer: event.pointerId, value: values[band], initial: values[band], startY: event.clientY }
    canvas.setPointerCapture(event.pointerId)
    draw()
  })
  canvas.addEventListener('pointermove', event => {
    if (!selected) {
      canvas.style.cursor = editable && hit(event) ? 'ns-resize' : ''
      return
    }
    if (selected.pointer !== event.pointerId) return
    const { band, initial, startY } = selected
    const { min, max } = MIX_CONTROLS[band]
    const gain = Math.round(initial + (startY - event.clientY) * 48 / plot().height)
    const value = Math.min(max, Math.max(min, gain))
    if (value !== selected.value) {
      selected.value = value
      preview(band, value)
    }
  })
  canvas.addEventListener('pointerup', event => {
    if (selected?.pointer !== event.pointerId) return
    const { band, value, initial } = selected
    selected = undefined
    finish(band, value === initial ? undefined : value)
    draw()
  })
  canvas.addEventListener('lostpointercapture', () => {
    if (!selected) return
    const { band } = selected
    selected = undefined
    finish(band)
    draw()
  })
  new ResizeObserver(draw).observe(canvas)
  matchMedia('(prefers-color-scheme: light)').addEventListener('change', draw)
  matchMedia('(prefers-contrast: more)').addEventListener('change', draw)
  document.addEventListener('kithmoot:appearance', draw)

  return (next: Record<StudioEqBand, number>, canEdit: boolean): void => {
    if (selected && !canEdit) selected = undefined
    if (editable === canEdit && STUDIO_EQ_BANDS.every(band => next[band] === values[band])) return
    editable = canEdit
    values = next
    canvas.dataset.editable = String(editable)
    draw()
  }
}
