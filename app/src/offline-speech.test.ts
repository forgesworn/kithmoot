import { describe, expect, it, vi } from 'vitest'
import {
  createLoopbackSpeechEngine,
  isLocalOnlyEndpoint,
  OfflineSpeechManager,
  type OfflineSpeechEngine,
} from './offline-speech.js'

describe('offline speech and translation', () => {
  it('refuses remote endpoints so audio and text never silently leave the device', () => {
    expect(isLocalOnlyEndpoint('http://127.0.0.1:8765')).toBe(true)
    expect(isLocalOnlyEndpoint('http://[::1]:8765')).toBe(true)
    expect(isLocalOnlyEndpoint('http://localhost:8765')).toBe(true)
    for (const remote of ['https://api.example.com', 'http://192.168.1.20:8765', 'https://127.0.0.1:8765', 'http://user:pass@127.0.0.1:8765']) {
      expect(isLocalOnlyEndpoint(remote)).toBe(false)
      expect(() => createLoopbackSpeechEngine({ endpoint: remote, supportedSpeechLanguages: ['en'] })).toThrow(/loopback/)
    }
  })

  it('reports unavailable features and languages honestly without contacting any remote service', async () => {
    const manager = new OfflineSpeechManager()
    const audio = new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/ogg' })
    expect(await manager.transcribeVoiceNote({ sourceId: 'm1', audio })).toMatchObject({ ok: false, reason: 'no-engine' })
    expect(await manager.dictateDraft({ audio })).toMatchObject({ ok: false, reason: 'no-engine' })
    expect(await manager.translateMessage({ sourceId: 'm1', text: 'Bonjour', to: 'en' })).toMatchObject({ ok: false, reason: 'no-engine' })

    const engine: OfflineSpeechEngine = {
      id: 'local-test',
      label: 'Test local',
      honoursEphemeral: true,
      supportedSpeechLanguages: ['en'],
      supportedTranslationPairs: [{ from: 'fr', to: 'en' }],
      transcribe: vi.fn(async () => ({ text: 'Hello world', language: 'en' })),
      translate: vi.fn(async () => ({ text: 'Good morning', from: 'fr', to: 'en' })),
    }
    manager.setEngine(engine)

    expect(await manager.transcribeVoiceNote({ sourceId: 'm1', audio, language: 'ja' })).toMatchObject({ ok: false, reason: 'unsupported-language' })
    expect(await manager.translateMessage({ sourceId: 'm1', text: 'Hallo', from: 'de', to: 'en' })).toMatchObject({ ok: false, reason: 'unsupported-language' })
    expect(engine.transcribe).not.toHaveBeenCalled()
    expect(engine.translate).not.toHaveBeenCalled()
  })

  it('enforces disappearing-message expiry and retraction on derived transcripts and translations', async () => {
    let now = 1_800_000_000
    const retainingEngine: OfflineSpeechEngine = {
      id: 'retaining',
      label: 'Retaining local',
      honoursEphemeral: false,
      supportedSpeechLanguages: ['en'],
      supportedTranslationPairs: [{ from: 'fr', to: 'en' }],
      transcribe: vi.fn(async () => ({ text: 'should not run' })),
      translate: vi.fn(async () => ({ text: 'should not run', from: 'fr', to: 'en' })),
    }
    const manager = new OfflineSpeechManager({ now: () => now, engine: retainingEngine })
    const audio = new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/ogg' })

    // Skips processing when the engine cannot honour disappearing-message rules.
    expect(await manager.transcribeVoiceNote({ sourceId: 'm1', audio, expiresAt: now + 300 })).toMatchObject({ ok: false, reason: 'expiry-unhonoured' })
    expect(await manager.translateMessage({ sourceId: 'm1', text: 'Bonjour', from: 'fr', to: 'en', expiresAt: now + 300 })).toMatchObject({ ok: false, reason: 'expiry-unhonoured' })
    expect(retainingEngine.transcribe).not.toHaveBeenCalled()

    // Ephemeral-honouring engine succeeds, inherits expiry, and purges at deadline or retraction.
    manager.setEngine({
      ...retainingEngine,
      honoursEphemeral: true,
      transcribe: vi.fn(async () => ({ text: 'Meet at noon', language: 'en' })),
      translate: vi.fn(async () => ({ text: 'Meet at noon', from: 'fr', to: 'en' })),
    })
    const tr = await manager.transcribeVoiceNote({ sourceId: 'm1', audio, language: 'en', expiresAt: now + 60 })
    expect(tr).toMatchObject({ ok: true, record: { sourceId: 'm1', text: 'Meet at noon', expiresAt: now + 60 } })
    expect(manager.getDerived('m1', 'transcript')?.text).toBe('Meet at noon')

    const tl = await manager.translateMessage({ sourceId: 'm2', text: 'Salut', from: 'fr', to: 'en', expiresAt: now + 120 })
    expect(tl).toMatchObject({ ok: true, record: { sourceId: 'm2', text: 'Meet at noon', expiresAt: now + 120 } })
    manager.forgetSource('m2')
    expect(manager.getDerived('m2', 'translation')).toBeUndefined()

    // Advancing clock past expiry purges m1's transcript before display.
    now += 60
    expect(manager.getDerived('m1', 'transcript')).toBeUndefined()
  })

  it('cancels dictation and transcription on call entry and keeps dictation as a reviewable draft', async () => {
    let inCall = false
    let resolveTranscribe!: (value: { text: string }) => void
    const engine: OfflineSpeechEngine = {
      id: 'local',
      label: 'Local',
      honoursEphemeral: true,
      supportedSpeechLanguages: ['en'],
      supportedTranslationPairs: [],
      transcribe: vi.fn((_audio: Blob, { signal }: { language?: string; signal?: AbortSignal }) => new Promise<{ text: string; language?: string } | null>((resolve, reject) => {
        resolveTranscribe = resolve
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })),
    }
    const manager = new OfflineSpeechManager({ inCall: () => inCall, engine })
    const audio = new Blob([new Uint8Array([4, 5])], { type: 'audio/ogg' })

    const pending = manager.dictateDraft({ audio, language: 'en' })
    inCall = true
    manager.cancelAll()
    expect(await pending).toMatchObject({ ok: false, reason: 'cancelled' })

    // Starting while already on a call is refused immediately.
    expect(await manager.dictateDraft({ audio, language: 'en' })).toMatchObject({ ok: false, reason: 'call-active' })

    // Once off call, returns draft text for review rather than sending.
    inCall = false
    const review = manager.dictateDraft({ audio, language: 'en' })
    resolveTranscribe({ text: 'Draft for review' })
    expect(await review).toEqual({ ok: true, draftText: 'Draft for review' })
  })
})
