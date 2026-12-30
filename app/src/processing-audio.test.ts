import { afterEach, expect, it, vi } from 'vitest'
import { processingAudioContext } from './processing-audio.js'

afterEach(() => { vi.unstubAllGlobals() })

it('requests a silent sink on engines that support output selection', () => {
  class Context {
    get sinkId() { return this.options?.sinkId }
    constructor(readonly options?: { sinkId?: unknown }) {}
  }
  vi.stubGlobal('AudioContext', Context)
  expect(processingAudioContext()).toMatchObject({ options: { sinkId: { type: 'none' } } })
})

it('uses the default constructor when a browser only accepts device ids', () => {
  const attempts: unknown[] = []
  class Context {
    get sinkId() { return '' }
    constructor(options?: unknown) {
      attempts.push(options)
      if (options) throw new TypeError('Expected a device id')
    }
  }
  vi.stubGlobal('AudioContext', Context)
  expect(processingAudioContext()).toBeInstanceOf(Context)
  expect(attempts).toEqual([{ sinkId: { type: 'none' } }, undefined])
})

it('does not retry an unrelated audio failure', () => {
  const opened = vi.fn()
  vi.stubGlobal('AudioContext', class {
    get sinkId() { return '' }
    constructor() {
      opened()
      throw new Error('Device unavailable')
    }
  })
  expect(processingAudioContext).toThrow('Device unavailable')
  expect(opened).toHaveBeenCalledOnce()
})
