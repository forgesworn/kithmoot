import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installStudioEqGraph } from './studio-eq-graph.js'

// The graph draws on a canvas, so the test gives it one that records what is
// written and just enough of the audio and DOM globals to get as far as drawing.
function stage() {
  const texts: { text: string; x: number }[] = []
  const ink = new Proxy({ fillText: (text: string, x: number) => { texts.push({ text, x }) } } as Record<string, unknown>, {
    get: (target, key: string) => key in target ? target[key] : () => {},
    set: () => true,
  })
  const canvas = {
    clientWidth: 480, clientHeight: 240, width: 0, height: 0, dataset: {} as Record<string, string>,
    getContext: () => ink, addEventListener: vi.fn(), getBoundingClientRect: () => ({ left: 0, top: 0 }),
    setPointerCapture: vi.fn(),
  } as unknown as HTMLCanvasElement
  return { canvas, texts }
}

beforeEach(() => {
  vi.stubGlobal('OfflineAudioContext', class {
    createBiquadFilter() { return { type: '', frequency: { value: 0 }, gain: { value: 0 }, getFrequencyResponse: (_f: Float32Array, m: Float32Array, p: Float32Array) => { m.fill(1); p.fill(0) } } }
  })
  vi.stubGlobal('ResizeObserver', class { observe() {} })
  vi.stubGlobal('matchMedia', () => ({ addEventListener: vi.fn() }))
  vi.stubGlobal('document', { addEventListener: vi.fn() })
  vi.stubGlobal('window', { devicePixelRatio: 1 })
  vi.stubGlobal('Path2D', class { constructor(_other?: unknown) {} moveTo() {} lineTo() {} closePath() {} })
  vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '#ffffff', fontSize: '16px', fontFamily: 'sans-serif' }))
})
afterEach(() => { vi.unstubAllGlobals() })

describe('equaliser graph', () => {
  it('writes L, M and H once per draw, left to right', () => {
    const { canvas, texts } = stage()
    const show = installStudioEqGraph(canvas, () => {}, () => {})
    show({ low: 3, mid: 0, high: -3 }, true)
    const letters = texts.filter(t => ['L', 'M', 'H'].includes(t.text))
    expect(letters.map(t => t.text)).toEqual(['L', 'M', 'H'])
    expect(letters[0]!.x).toBeLessThan(letters[1]!.x)
    expect(letters[1]!.x).toBeLessThan(letters[2]!.x)
  })

  it('draws the letters again on every redraw, still once each', () => {
    const { canvas, texts } = stage()
    const show = installStudioEqGraph(canvas, () => {}, () => {})
    show({ low: 3, mid: 0, high: -3 }, true)
    texts.length = 0
    show({ low: 1, mid: 2, high: 3 }, true)
    for (const letter of ['L', 'M', 'H']) expect(texts.filter(t => t.text === letter)).toHaveLength(1)
  })

  it('names the canvas as an image with the sliders as the way to set it', () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8')
    expect(html).toMatch(/<canvas id="studioEqGraph" role="img" aria-label="Equaliser curve\. Low, mid and high bands are set with the sliders below\.">/)
  })
})
