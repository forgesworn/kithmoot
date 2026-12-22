/**
 * Opt-in local-only speech and translation settings persistence (G1, G10, G31).
 *
 * Strictly on-device / loopback: refuses every non-loopback endpoint so audio
 * and message text never silently leave the device.
 */

import {
  createLoopbackSpeechEngine,
  isLocalOnlyEndpoint,
  type OfflineSpeechEngine,
} from './offline-speech.js'

const STORAGE_KEY = 'kithmoot.offline-speech.v1'

export interface OfflineSpeechSettings {
  enabled: boolean
  endpoint: string
  language: string
  speechLanguages: string[]
  translationPairs: Array<{ from: string; to: string }>
}

export const DEFAULT_OFFLINE_SPEECH_SETTINGS: OfflineSpeechSettings = {
  enabled: false,
  endpoint: '',
  language: 'en',
  speechLanguages: ['en'],
  translationPairs: [
    { from: 'en', to: 'fr' },
    { from: 'fr', to: 'en' },
    { from: 'en', to: 'es' },
    { from: 'es', to: 'en' },
    { from: 'en', to: 'de' },
    { from: 'de', to: 'en' },
  ],
}

export function loadOfflineSpeechSettings(store: Storage): OfflineSpeechSettings {
  let raw: string | null = null
  try { raw = store.getItem(STORAGE_KEY) } catch { return { ...DEFAULT_OFFLINE_SPEECH_SETTINGS } }
  if (!raw) return { ...DEFAULT_OFFLINE_SPEECH_SETTINGS }
  try {
    const parsed = JSON.parse(raw) as Partial<OfflineSpeechSettings>
    const endpoint = typeof parsed.endpoint === 'string' && isLocalOnlyEndpoint(parsed.endpoint) ? parsed.endpoint.trim() : ''
    const language = typeof parsed.language === 'string' && /^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/i.test(parsed.language.trim())
      ? parsed.language.trim().toLowerCase()
      : 'en'
    return {
      enabled: parsed.enabled === true,
      endpoint,
      language,
      speechLanguages: Array.isArray(parsed.speechLanguages) && parsed.speechLanguages.every(l => typeof l === 'string')
        ? parsed.speechLanguages
        : [...DEFAULT_OFFLINE_SPEECH_SETTINGS.speechLanguages],
      translationPairs: Array.isArray(parsed.translationPairs)
        ? parsed.translationPairs.filter((p): p is { from: string; to: string } =>
            !!p && typeof p === 'object' && typeof p.from === 'string' && typeof p.to === 'string')
        : [...DEFAULT_OFFLINE_SPEECH_SETTINGS.translationPairs],
    }
  } catch {
    return { ...DEFAULT_OFFLINE_SPEECH_SETTINGS }
  }
}

export function saveOfflineSpeechSettings(
  store: Storage,
  next: { enabled: boolean; endpoint: string; language: string },
): { ok: true; settings: OfflineSpeechSettings; engine?: OfflineSpeechEngine } | { ok: false; message: string } {
  const endpoint = next.endpoint.trim()
  if (endpoint && !isLocalOnlyEndpoint(endpoint)) {
    return {
      ok: false,
      message: 'Offline speech and translation only accepts a local loopback address (127.0.0.1 or [::1]). Remote services are refused.',
    }
  }
  const language = next.language.trim().toLowerCase() || 'en'
  if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/.test(language)) {
    return { ok: false, message: 'Enter a valid language code such as en, fr, de or es.' }
  }
  const settings: OfflineSpeechSettings = {
    ...DEFAULT_OFFLINE_SPEECH_SETTINGS,
    enabled: next.enabled,
    endpoint,
    language,
  }
  try { store.setItem(STORAGE_KEY, JSON.stringify(settings)) } catch { /* ignore */ }
  const engine = buildOfflineSpeechEngine(settings)
  return { ok: true, settings, engine }
}

export function buildOfflineSpeechEngine(settings: OfflineSpeechSettings): OfflineSpeechEngine | undefined {
  if (!settings.enabled || !settings.endpoint || !isLocalOnlyEndpoint(settings.endpoint)) return undefined
  return createLoopbackSpeechEngine({
    endpoint: settings.endpoint,
    label: 'Local loopback engine',
    honoursEphemeral: true,
    supportedSpeechLanguages: settings.speechLanguages,
    supportedTranslationPairs: settings.translationPairs,
  })
}
