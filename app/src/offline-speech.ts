/**
 * Optional local-only speech transcription, draft dictation and message translation.
 *
 * Strictly on-device / loopback: never silently contacts a remote service.
 * Keeps originals accessible, allows draft review before sending, shows clearly
 * when a language or feature is unavailable, stops on call interruption, and
 * applies source expiry and deletion rules to every derived transcript or
 * translation (skipping processing where those rules cannot be honoured).
 */

export interface OfflineSpeechEngine {
  readonly id: string
  readonly label: string
  /** True when the engine keeps no copy of inputs or outputs after returning. */
  readonly honoursEphemeral: boolean
  readonly supportedSpeechLanguages: readonly string[]
  readonly supportedTranslationPairs: readonly { from: string; to: string }[]
  transcribe?(audio: Blob, opts: { language?: string; signal?: AbortSignal }): Promise<{ text: string; language?: string } | null>
  translate?(text: string, opts: { from?: string; to: string; signal?: AbortSignal }): Promise<{ text: string; from?: string; to: string }>
}

export interface DerivedTextRecord {
  readonly sourceId: string
  readonly kind: 'transcript' | 'translation'
  readonly text: string
  readonly language?: string
  readonly createdAt: number
  /** Inherited from the source message/voice note (unix seconds). Undefined means permanent. */
  readonly expiresAt?: number
}

export interface OfflineTextOutcome {
  ok: true
  record: DerivedTextRecord
}

export interface OfflineTextUnavailable {
  ok: false
  reason: 'no-engine' | 'unsupported-language' | 'expiry-unhonoured' | 'source-expired' | 'call-active' | 'cancelled' | 'failed'
  message: string
}

export type OfflineSpeechResult = OfflineTextOutcome | OfflineTextUnavailable

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

/** Only strict loopback HTTP endpoints are accepted for local speech/translation servers. */
export function isLocalOnlyEndpoint(raw: string): boolean {
  try {
    const url = new URL(raw.trim())
    if (url.protocol !== 'http:') return false
    if (url.username || url.password) return false
    return LOOPBACK_HOSTS.has(url.hostname.toLowerCase())
  } catch {
    return false
  }
}

function normaliseLanguage(code?: string): string | undefined {
  const clean = code?.trim().toLowerCase()
  return clean && /^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/.test(clean) ? clean : undefined
}

/** Loopback adapter (for a local Whisper / Piper / Argos / llama server running on the same machine).
 *  Refuses any non-loopback endpoint so audio and messages never silently leave the device. */
export function createLoopbackSpeechEngine(opts: {
  endpoint: string
  label?: string
  honoursEphemeral?: boolean
  supportedSpeechLanguages: readonly string[]
  supportedTranslationPairs?: readonly { from: string; to: string }[]
  fetch?: typeof fetch
}): OfflineSpeechEngine {
  if (!isLocalOnlyEndpoint(opts.endpoint)) {
    throw new Error('Offline speech and translation only accepts a local loopback address (127.0.0.1 or [::1]).')
  }
  const base = opts.endpoint.replace(/\/+$/, '')
  const fetcher = opts.fetch ?? fetch
  const speechLangs = opts.supportedSpeechLanguages.map(l => l.toLowerCase())
  const translationPairs = (opts.supportedTranslationPairs ?? []).map(p => ({ from: p.from.toLowerCase(), to: p.to.toLowerCase() }))

  return {
    id: `loopback:${base}`,
    label: opts.label ?? 'Local speech engine',
    honoursEphemeral: opts.honoursEphemeral ?? true,
    supportedSpeechLanguages: speechLangs,
    supportedTranslationPairs: translationPairs,
    async transcribe(audio, { language, signal }) {
      const url = new URL(`${base}/transcribe`)
      if (language) url.searchParams.set('language', language)
      const res = await fetcher(url, {
        method: 'POST',
        headers: { 'content-type': audio.type || 'audio/ogg' },
        body: audio,
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal,
      })
      if (!res.ok) throw new Error(`Local speech engine answered ${res.status}.`)
      const body = await res.json() as { text?: unknown; language?: unknown }
      if (typeof body.text !== 'string') throw new Error('Local speech engine returned no text.')
      const text = body.text.trim()
      if (!text) return null
      return { text, ...(typeof body.language === 'string' ? { language: body.language } : {}) }
    },
    async translate(text, { from, to, signal }) {
      const res = await fetcher(`${base}/translate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, ...(from ? { from } : {}), to }),
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal,
      })
      if (!res.ok) throw new Error(`Local translation engine answered ${res.status}.`)
      const body = await res.json() as { text?: unknown; from?: unknown; to?: unknown }
      if (typeof body.text !== 'string') throw new Error('Local translation engine returned no text.')
      return {
        text: body.text,
        from: typeof body.from === 'string' ? body.from : from,
        to: typeof body.to === 'string' ? body.to : to,
      }
    },
  }
}

export class OfflineSpeechManager {
  #engine?: OfflineSpeechEngine
  readonly #now: () => number
  readonly #inCall: () => boolean
  readonly #derived = new Map<string, DerivedTextRecord>()
  readonly #controllers = new Set<AbortController>()

  constructor(opts: { now?: () => number; inCall?: () => boolean; engine?: OfflineSpeechEngine } = {}) {
    this.#now = opts.now ?? (() => Math.floor(Date.now() / 1000))
    this.#inCall = opts.inCall ?? (() => false)
    this.#engine = opts.engine
  }

  get engine(): OfflineSpeechEngine | undefined { return this.#engine }

  setEngine(engine: OfflineSpeechEngine | undefined): void {
    this.cancelAll()
    this.#engine = engine
  }

  /** Interrupt any active local transcription/dictation/translation (for example when a call starts). */
  cancelAll(): void {
    for (const controller of this.#controllers) controller.abort()
    this.#controllers.clear()
  }

  /** Purge every derived transcript/translation whose inherited expiry has passed. */
  purgeExpired(now = this.#now()): number {
    let removed = 0
    for (const [key, record] of this.#derived) {
      if (record.expiresAt !== undefined && record.expiresAt <= now) {
        this.#derived.delete(key)
        removed++
      }
    }
    return removed
  }

  /** Erase all derived text for a retracted, deleted or expired source message. */
  forgetSource(sourceId: string): void {
    for (const [key, record] of this.#derived) {
      if (record.sourceId === sourceId) this.#derived.delete(key)
    }
  }

  clearAll(): void {
    this.cancelAll()
    this.#derived.clear()
  }

  /** Return a derived transcript/translation only if its source has not expired. */
  getDerived(sourceId: string, kind: 'transcript' | 'translation', now = this.#now()): DerivedTextRecord | undefined {
    this.purgeExpired(now)
    const key = `${kind}:${sourceId}`
    const record = this.#derived.get(key)
    if (!record) return undefined
    if (record.expiresAt !== undefined && record.expiresAt <= now) {
      this.#derived.delete(key)
      return undefined
    }
    return record
  }

  async transcribeVoiceNote(opts: {
    sourceId: string
    audio: Blob
    language?: string
    expiresAt?: number
  }): Promise<OfflineSpeechResult> {
    const now = this.#now()
    this.purgeExpired(now)
    if (this.#inCall()) {
      return { ok: false, reason: 'call-active', message: 'Finish the call before transcribing a voice note locally.' }
    }
    if (opts.expiresAt !== undefined && opts.expiresAt <= now) {
      this.forgetSource(opts.sourceId)
      return { ok: false, reason: 'source-expired', message: 'This voice note has expired and cannot be transcribed.' }
    }
    const engine = this.#engine
    if (!engine?.transcribe) {
      return { ok: false, reason: 'no-engine', message: 'On-device transcription is not set up on this device. Nothing was sent to any remote service.' }
    }
    if (opts.expiresAt !== undefined && !engine.honoursEphemeral) {
      return { ok: false, reason: 'expiry-unhonoured', message: 'Skipped transcription because this local engine cannot guarantee erasure for disappearing messages.' }
    }
    const lang = normaliseLanguage(opts.language)
    if (lang && engine.supportedSpeechLanguages.length && !engine.supportedSpeechLanguages.includes(lang)) {
      return { ok: false, reason: 'unsupported-language', message: `Offline transcription for "${lang}" is not installed on this device.` }
    }

    const controller = new AbortController()
    this.#controllers.add(controller)
    try {
      const result = await engine.transcribe(opts.audio, { language: lang, signal: controller.signal })
      const finishedAt = this.#now()
      if (controller.signal.aborted || this.#inCall()) {
        return { ok: false, reason: 'cancelled', message: 'Transcription was interrupted.' }
      }
      if (opts.expiresAt !== undefined && opts.expiresAt <= finishedAt) {
        this.forgetSource(opts.sourceId)
        return { ok: false, reason: 'source-expired', message: 'This voice note expired before transcription finished.' }
      }
      const record: DerivedTextRecord = {
        sourceId: opts.sourceId,
        kind: 'transcript',
        text: result?.text ?? '',
        ...(result?.language ? { language: result.language } : lang ? { language: lang } : {}),
        createdAt: finishedAt,
        ...(opts.expiresAt !== undefined ? { expiresAt: opts.expiresAt } : {}),
      }
      this.#derived.set(`transcript:${opts.sourceId}`, record)
      return { ok: true, record }
    } catch (error) {
      if (controller.signal.aborted) return { ok: false, reason: 'cancelled', message: 'Transcription was cancelled.' }
      return { ok: false, reason: 'failed', message: error instanceof Error ? error.message : 'Local transcription failed.' }
    } finally {
      this.#controllers.delete(controller)
    }
  }

  /** Dictate audio into a draft string for the person to review before sending. Never sends automatically. */
  async dictateDraft(opts: { audio: Blob; language?: string; expiresAt?: number }): Promise<{ ok: true; draftText: string; language?: string } | OfflineTextUnavailable> {
    if (this.#inCall()) {
      return { ok: false, reason: 'call-active', message: 'Finish the call before dictating a draft.' }
    }
    const engine = this.#engine
    if (!engine?.transcribe) {
      return { ok: false, reason: 'no-engine', message: 'On-device dictation is not set up on this device. Nothing was sent to any remote service.' }
    }
    if (opts.expiresAt !== undefined && !engine.honoursEphemeral) {
      return { ok: false, reason: 'expiry-unhonoured', message: 'Skipped dictation because this local engine cannot honour disappearing-message rules.' }
    }
    const lang = normaliseLanguage(opts.language)
    if (lang && engine.supportedSpeechLanguages.length && !engine.supportedSpeechLanguages.includes(lang)) {
      return { ok: false, reason: 'unsupported-language', message: `Offline dictation for "${lang}" is not installed on this device.` }
    }
    const controller = new AbortController()
    this.#controllers.add(controller)
    try {
      const result = await engine.transcribe(opts.audio, { language: lang, signal: controller.signal })
      if (controller.signal.aborted || this.#inCall()) {
        return { ok: false, reason: 'cancelled', message: 'Dictation was interrupted.' }
      }
      return { ok: true, draftText: result?.text ?? '', ...(result?.language ? { language: result.language } : {}) }
    } catch (error) {
      if (controller.signal.aborted) return { ok: false, reason: 'cancelled', message: 'Dictation was cancelled.' }
      return { ok: false, reason: 'failed', message: error instanceof Error ? error.message : 'Local dictation failed.' }
    } finally {
      this.#controllers.delete(controller)
    }
  }

  async translateMessage(opts: {
    sourceId: string
    text: string
    from?: string
    to: string
    expiresAt?: number
  }): Promise<OfflineSpeechResult> {
    const now = this.#now()
    this.purgeExpired(now)
    if (opts.expiresAt !== undefined && opts.expiresAt <= now) {
      this.forgetSource(opts.sourceId)
      return { ok: false, reason: 'source-expired', message: 'This message has expired and cannot be translated.' }
    }
    const engine = this.#engine
    if (!engine?.translate) {
      return { ok: false, reason: 'no-engine', message: 'On-device translation is not set up on this device. Nothing was sent to any remote service.' }
    }
    if (opts.expiresAt !== undefined && !engine.honoursEphemeral) {
      return { ok: false, reason: 'expiry-unhonoured', message: 'Skipped translation because this local engine cannot guarantee erasure for disappearing messages.' }
    }
    const to = normaliseLanguage(opts.to)
    const from = normaliseLanguage(opts.from)
    if (!to) {
      return { ok: false, reason: 'unsupported-language', message: 'Choose a valid target language code.' }
    }
    const pairSupported = engine.supportedTranslationPairs.some(p =>
      p.to === to && (!from || p.from === from || p.from === '*'))
    if (!pairSupported) {
      return { ok: false, reason: 'unsupported-language', message: `Offline translation to "${to}" is not installed on this device.` }
    }

    const controller = new AbortController()
    this.#controllers.add(controller)
    try {
      const translated = await engine.translate(opts.text, { from, to, signal: controller.signal })
      const finishedAt = this.#now()
      if (controller.signal.aborted) return { ok: false, reason: 'cancelled', message: 'Translation was cancelled.' }
      if (opts.expiresAt !== undefined && opts.expiresAt <= finishedAt) {
        this.forgetSource(opts.sourceId)
        return { ok: false, reason: 'source-expired', message: 'This message expired before translation finished.' }
      }
      const record: DerivedTextRecord = {
        sourceId: opts.sourceId,
        kind: 'translation',
        text: translated.text,
        language: translated.to,
        createdAt: finishedAt,
        ...(opts.expiresAt !== undefined ? { expiresAt: opts.expiresAt } : {}),
      }
      this.#derived.set(`translation:${opts.sourceId}`, record)
      return { ok: true, record }
    } catch (error) {
      if (controller.signal.aborted) return { ok: false, reason: 'cancelled', message: 'Translation was cancelled.' }
      return { ok: false, reason: 'failed', message: error instanceof Error ? error.message : 'Local translation failed.' }
    } finally {
      this.#controllers.delete(controller)
    }
  }
}
