/**
 * Call audio health: how much of each person's incoming audio was filled in
 * over the last ten seconds.
 *
 * Fed by the existing two-second `getStats()` pass (see `call-assist.ts`), so
 * it adds no polling of its own. Each inbound audio stream is judged on its
 * own, from counter deltas inside the window, never from lifetime totals.
 *
 * The trigger is concealment the listener could hear: NetEq's
 * `concealedSamples` less `silentConcealedSamples`. Loss and jitter-buffer
 * delay are reported beside it but never trigger a finding. In the call
 * bench, 2% random loss and 2% burst loss lost the same share of packets,
 * yet only the burst loss was audible (0.1-0.4% against 0.9-1.7% concealed
 * over three-minute runs), and jitter-buffer delay did not move between
 * clean and shaped runs (22-62 ms throughout).
 *
 * Two traps the rules below avoid:
 * - A stream that stops (the far end leaves, or a slot goes idle) fades out
 *   through concealment before it goes silent: about 0.4 s of audible
 *   concealment as one event, measured in Chromium. Patchy audio is many
 *   events, so a finding needs several.
 * - Seconds in which no packet arrived say nothing about audio quality, only
 *   that nothing was sent. They are left out of the window.
 */

type Stat = Record<string, unknown>

/** How far back a finding looks. */
export const AUDIO_WINDOW_MS = 10_000
/** How much judged audio a stream needs inside the window before it counts. */
export const AUDIO_MIN_JUDGED_MS = 6_000
/** A reading older than this means the poll has stopped: no finding. */
export const AUDIO_STALE_MS = 5_000
/**
 * Provisional. The audible share of the window that was filled in, at or
 * above which the audio is called patchy. Above every three-minute average
 * in the bench's lossy runs (worst 1.7%, under 2% burst loss). The bench kept
 * only whole-run totals, so a ten-second window may swing further than this
 * suggests; rerun it with per-second series before treating these as settled.
 */
export const AUDIO_PATCHY_SHARE = 0.02
/** Provisional. Concealment events needed in the window as well as the share. */
export const AUDIO_PATCHY_EVENTS = 3

export type Reading = {
  t: number
  packets: number
  lost?: number
  samples: number
  concealed: number
  silent: number
  events: number
  jbDelay?: number
  jbEmitted?: number
}

export type AudioWindow = {
  /** Milliseconds of the window in which packets were arriving. */
  judgedMs: number
  /** Audible share of received audio that was filled in, 0 to 1. */
  filled: number
  events: number
  /** Share of expected packets lost, 0 to 1, when the browser reports loss. */
  loss?: number
  jitterBufferMs?: number
}

const counter = (v: unknown): number | undefined => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined

function reading(stat: Stat, t: number): Reading | undefined {
  const packets = counter(stat.packetsReceived), samples = counter(stat.totalSamplesReceived)
  const concealed = counter(stat.concealedSamples), events = counter(stat.concealmentEvents)
  // Missing counters are no evidence, never zero.
  if (packets === undefined || samples === undefined || concealed === undefined || events === undefined) return undefined
  return {
    t, packets, samples, concealed, events,
    silent: counter(stat.silentConcealedSamples) ?? 0,
    lost: typeof stat.packetsLost === 'number' && Number.isFinite(stat.packetsLost) ? stat.packetsLost : undefined,
    jbDelay: counter(stat.jitterBufferDelay),
    jbEmitted: counter(stat.jitterBufferEmittedCount),
  }
}

/** Any counter going backwards means the stream was replaced or reset. */
function wentBack(a: Reading, b: Reading): boolean {
  return b.packets < a.packets || b.samples < a.samples || b.concealed < a.concealed || b.silent < a.silent ||
    b.events < a.events || (a.jbEmitted !== undefined && b.jbEmitted !== undefined && b.jbEmitted < a.jbEmitted)
}

/** One stream's window, or undefined without enough evidence. */
export function streamWindow(readings: readonly Reading[], now: number): AudioWindow | undefined {
  const last = readings.at(-1)
  if (!last || now - last.t > AUDIO_STALE_MS) return undefined
  const from = now - AUDIO_WINDOW_MS
  let judgedMs = 0, samples = 0, audible = 0, events = 0, packets = 0, lost = 0, lossKnown = true, jbDelay = 0, jbEmitted = 0
  for (let i = 1; i < readings.length; i++) {
    const a = readings[i - 1], b = readings[i]
    if (b.t <= from) continue
    const dPackets = b.packets - a.packets
    if (dPackets <= 0) continue
    // Clip the first pair at the window's edge by time share; counters are
    // cumulative, so a pair straddling the edge is weighted, not dropped.
    const share = a.t < from ? (b.t - from) / (b.t - a.t) : 1
    judgedMs += (b.t - Math.max(a.t, from))
    samples += (b.samples - a.samples) * share
    audible += Math.max(0, (b.concealed - a.concealed) - (b.silent - a.silent)) * share
    events += (b.events - a.events) * share
    packets += dPackets * share
    if (a.lost === undefined || b.lost === undefined) lossKnown = false
    else lost += Math.max(0, b.lost - a.lost) * share
    if (a.jbDelay !== undefined && b.jbDelay !== undefined && a.jbEmitted !== undefined && b.jbEmitted !== undefined) {
      jbDelay += (b.jbDelay - a.jbDelay) * share
      jbEmitted += (b.jbEmitted - a.jbEmitted) * share
    }
  }
  if (judgedMs < AUDIO_MIN_JUDGED_MS || samples <= 0) return undefined
  return {
    judgedMs, filled: Math.min(1, audible / samples), events: Math.round(events),
    loss: lossKnown && packets + lost > 0 ? lost / (packets + lost) : undefined,
    jitterBufferMs: jbEmitted > 0 ? jbDelay / jbEmitted * 1000 : undefined,
  }
}

export function patchy(window: AudioWindow): boolean {
  return window.filled >= AUDIO_PATCHY_SHARE && window.events >= AUDIO_PATCHY_EVENTS
}

/** Per connection, per inbound audio stream, about the last window's worth of readings. */
export class CallAudioHealth {
  #connections = new Map<string, Map<string, Reading[]>>()

  /** One `getStats()` report as rows, sampled at `now`. */
  update(key: string, rows: readonly object[], now: number): void {
    const streams = this.#connections.get(key) ?? new Map<string, Reading[]>()
    const seen = new Set<string>()
    for (const stat of rows as readonly Stat[]) {
      if (stat.type !== 'inbound-rtp' || stat.isRemote === true || (stat.kind ?? stat.mediaType) !== 'audio') continue
      const id = typeof stat.id === 'string' ? stat.id : typeof stat.ssrc === 'number' ? `ssrc:${stat.ssrc}` : undefined
      const next = id ? reading(stat, now) : undefined
      if (!id || !next) continue
      seen.add(id)
      const list = streams.get(id) ?? []
      const prev = list.at(-1)
      if (prev && wentBack(prev, next)) list.length = 0
      list.push(next)
      // Keep one reading before the window so its first pair can be clipped.
      while (list.length > 2 && list[1].t <= now - AUDIO_WINDOW_MS) list.shift()
      streams.set(id, list)
    }
    for (const id of [...streams.keys()]) if (!seen.has(id)) streams.delete(id)
    if (streams.size) this.#connections.set(key, streams)
    else this.#connections.delete(key)
  }

  forget(key: string): void { this.#connections.delete(key) }

  /** The worst judged stream on one connection, or undefined without evidence. */
  window(key: string, now: number): AudioWindow | undefined {
    let worst: AudioWindow | undefined
    for (const readings of this.#connections.get(key)?.values() ?? []) {
      const w = streamWindow(readings, now)
      if (!w) continue
      if (!worst || (patchy(w) && !patchy(worst)) || (patchy(w) === patchy(worst) && w.filled > worst.filled)) worst = w
    }
    return worst
  }
}

/** "about 1 in 25", "more than half": plain words for a share. */
export function shareWords(share: number): string {
  if (share >= 0.5) return 'more than half'
  const n = Math.max(2, Math.round(1 / share))
  return `about 1 in ${n <= 10 ? n : Math.round(n / 5) * 5}`
}

function list(names: readonly string[]): string {
  return names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
}

export type AudioSource = {
  /** A person's display name, when this connection carries only their audio. */
  name?: string
  /** Otherwise, words for the route that carries several people's audio. */
  via?: string
  window: AudioWindow
}

export type AudioFigures = { filledPercent: number; events: number; lossPercent?: number; jitterBufferMs?: number }

/** Figures for the support summary: numbers only, so no name can reach it. */
export function audioFigures(window: AudioWindow): AudioFigures {
  const round = (v: number) => Math.round(v * 10) / 10
  return {
    filledPercent: round(window.filled * 100), events: window.events,
    ...(window.loss !== undefined ? { lossPercent: round(window.loss * 100) } : {}),
    ...(window.jitterBufferMs !== undefined ? { jitterBufferMs: Math.round(window.jitterBufferMs) } : {}),
  }
}

/**
 * The call audio finding, or undefined when no stream has enough evidence.
 * Nothing is said under the threshold except that audio arrived cleanly.
 */
export function audioOutcome(sources: readonly AudioSource[]): {
  outcome: 'passed' | 'problem'; code: string; happened: string; next?: string; figures?: AudioFigures
} | undefined {
  if (!sources.length) return undefined
  const bad = sources.filter(source => patchy(source.window))
  if (!bad.length) {
    const named = [...new Set(sources.filter(source => source.name).map(source => source.name!))]
    return {
      outcome: 'passed', code: 'CALL_AUDIO_CLEAN',
      happened: sources.every(source => source.name) && named.length <= 3
        ? `Audio from ${list(named)} arrived cleanly over the last 10 seconds.`
        : 'Audio from everyone on the call arrived cleanly over the last 10 seconds.',
    }
  }
  const worst = bad.reduce((a, b) => b.window.filled > a.window.filled ? b : a)
  const names = [...new Set(bad.filter(source => source.name).map(source => source.name!))]
  const routes = [...new Set(bad.filter(source => !source.name).map(source => source.via ?? 'a shared route'))]
  const parts = [...names.length ? [`audio from ${list(names)}`] : [], ...routes.length ? [`audio arriving through ${list(routes)}`] : []]
  const subject = parts.join(' and ')
  const allMeasuredRoutesAffected = bad.length === sources.length && sources.length > 1
  return {
    outcome: 'problem', code: 'CALL_AUDIO_PATCHY',
    happened: `${subject[0].toUpperCase()}${subject.slice(1)} ${parts.length > 1 ? 'are' : 'is'} patchy: ${shareWords(worst.window.filled)} of the last 10 seconds was filled in.`,
    next: allMeasuredRoutesAffected
      ? 'Start by checking this device’s connection and any call relay. Compare your results with someone else in the call.'
      : 'Run this check on both devices while the sound is breaking up. Compare the results and check both connections and any call relay.',
    figures: audioFigures(worst.window),
  }
}
