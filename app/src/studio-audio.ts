import { MIX_CONTROLS, type CallStudioState, type StudioSource } from '../../src/call-studio.js'
import type { StudioAudioSettings } from '../../src/programme-audio-strip.js'

export { StudioStrip, createStudioEqBand, STUDIO_EQ, STUDIO_EQ_BANDS, type StudioEqBand, type StudioAudioSettings } from '../../src/programme-audio-strip.js'

export const studioWorkletUrl = `${import.meta.env.BASE_URL}voice-worklet.js`

export function studioAudioSettings(state: CallStudioState | undefined, source: StudioSource): StudioAudioSettings | undefined {
  if (!state) return undefined
  const settings = {
    gain: state.get(source, 'gain'), gate: state.get(source, 'gate'),
    low: state.get(source, 'low'), mid: state.get(source, 'mid'), high: state.get(source, 'high'),
    compressor: state.get(source, 'compressor'), mute: state.get(source, 'mute'),
  }
  return Object.entries(settings).some(([key, value]) => value !== MIX_CONTROLS[key as keyof StudioAudioSettings].initial)
    ? settings : undefined
}
