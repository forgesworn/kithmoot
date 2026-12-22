import { describe, expect, it } from 'vitest'
import { loadOfflineSpeechSettings, saveOfflineSpeechSettings } from './offline-speech-ui.js'

function memoryStorage(): Storage {
  const data = new Map<string, string>()
  return {
    get length() { return data.size },
    clear() { data.clear() },
    getItem(k: string) { return data.get(k) ?? null },
    key(i: number) { return [...data.keys()][i] ?? null },
    removeItem(k: string) { data.delete(k) },
    setItem(k: string, v: string) { data.set(k, v) },
  }
}

describe('offline-speech-ui settings', () => {
  it('defaults to off, refuses cloud endpoints, and accepts loopback local engines', () => {
    const store = memoryStorage()
    expect(loadOfflineSpeechSettings(store).enabled).toBe(false)

    const refused = saveOfflineSpeechSettings(store, {
      enabled: true,
      endpoint: 'https://cloud.example.com/speech',
      language: 'fr',
    })
    expect(refused.ok).toBe(false)
    if (!refused.ok) expect(refused.message).toContain('loopback')

    const accepted = saveOfflineSpeechSettings(store, {
      enabled: true,
      endpoint: 'http://127.0.0.1:8787',
      language: 'fr',
    })
    expect(accepted.ok).toBe(true)
    if (accepted.ok) {
      expect(accepted.engine?.id).toBe('loopback:http://127.0.0.1:8787')
      expect(loadOfflineSpeechSettings(store).endpoint).toBe('http://127.0.0.1:8787')
    }
  })
})
