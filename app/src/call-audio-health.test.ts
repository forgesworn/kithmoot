import { describe, expect, it } from 'vitest'
import { AUDIO_WINDOW_MS, audioOutcome, CallAudioHealth, shareWords, type AudioWindow } from './call-audio-health.js'
import { finding, supportSummary } from './diagnostics.js'

/** A fake inbound audio stream: 48 kHz, 50 packets a second, sampled every 2 s. */
class Stream {
  packets = 0; lost = 0; samples = 0; concealed = 0; silent = 0; events = 0; jbDelay = 0; jbEmitted = 0
  constructor(readonly id = 'IT01-audio') {}
  /** Two seconds of audio, `audible` of it filled in, across `events` gaps. */
  tick({ audible = 0, silent = 0, events = 0, lostShare = 0, flowing = true, jbMs = 40 } = {}) {
    if (flowing) {
      const sent = 100
      const lost = Math.round(sent * lostShare)
      this.packets += sent - lost
      this.lost += lost
      this.jbEmitted += 96_000
      this.jbDelay += 96_000 * jbMs / 1000
    }
    this.samples += 96_000
    this.concealed += Math.round(96_000 * (audible + silent))
    this.silent += Math.round(96_000 * silent)
    this.events += events
    return this
  }
  row(): Record<string, unknown> {
    return {
      type: 'inbound-rtp', kind: 'audio', id: this.id, packetsReceived: this.packets, packetsLost: this.lost,
      totalSamplesReceived: this.samples, concealedSamples: this.concealed, silentConcealedSamples: this.silent,
      concealmentEvents: this.events, jitterBufferDelay: this.jbDelay, jitterBufferEmittedCount: this.jbEmitted,
    }
  }
}

function run(health: CallAudioHealth, key: string, streams: Stream[], ticks: number, at: number, each: (s: Stream, i: number) => void = s => { s.tick() }): number {
  for (let i = 0; i < ticks; i++) {
    at += 2000
    for (const s of streams) each(s, i)
    health.update(key, streams.map(s => s.row()), at)
  }
  return at
}

describe('call audio health window', () => {
  it('reports clean audio after enough judged time, and nothing before', () => {
    const health = new CallAudioHealth()
    const mic = new Stream()
    let at = run(health, 'direct:a:1', [mic], 1, 0)
    at = run(health, 'direct:a:1', [mic], 2, at)
    expect(health.window('direct:a:1', at)).toBeUndefined()
    at = run(health, 'direct:a:1', [mic], 3, at)
    const w = health.window('direct:a:1', at)!
    expect(w.filled).toBe(0)
    expect(w.judgedMs).toBe(AUDIO_WINDOW_MS)
    expect(w.loss).toBe(0)
    expect(w.jitterBufferMs).toBeCloseTo(40)
  })

  it('sums deltas over the last ten seconds only, not lifetime totals', () => {
    const health = new CallAudioHealth()
    const mic = new Stream()
    let at = run(health, 'k', [mic], 6, 0, s => { s.tick({ audible: 0.1, events: 5, lostShare: 0.1 }) })
    expect(health.window('k', at)!.filled).toBeCloseTo(0.1)
    at = run(health, 'k', [mic], 6, at)
    const w = health.window('k', at)!
    expect(w.filled).toBe(0)
    expect(w.events).toBe(0)
    expect(w.loss).toBe(0)
  })

  it('finds patchy audio and words it plainly', () => {
    const health = new CallAudioHealth()
    const mic = new Stream()
    const at = run(health, 'k', [mic], 6, 0, s => { s.tick({ audible: 0.05, events: 3, lostShare: 0.06, jbMs: 120 }) })
    const w = health.window('k', at)!
    expect(w.filled).toBeCloseTo(0.05)
    expect(w.events).toBe(15)
    const outcome = audioOutcome([{ name: 'Sam', window: w }])!
    expect(outcome.outcome).toBe('problem')
    expect(outcome.code).toBe('CALL_AUDIO_PATCHY')
    expect(outcome.happened).toBe('Audio from Sam is patchy: about 1 in 20 of the last 10 seconds was filled in.')
    expect(outcome.figures).toEqual({ filledPercent: 5, events: 15, lossPercent: 6, jitterBufferMs: 120 })
  })

  it('starts again when a replaced track resets the counters', () => {
    const health = new CallAudioHealth()
    const mic = new Stream()
    let at = run(health, 'k', [mic], 6, 0, s => { s.tick({ audible: 0.2, events: 10 }) })
    expect(health.window('k', at)!.filled).toBeCloseTo(0.2)
    // Same stats id, counters back near zero: a new receiver behind it.
    Object.assign(mic, new Stream(mic.id))
    at = run(health, 'k', [mic], 2, at)
    expect(health.window('k', at)).toBeUndefined()
    at = run(health, 'k', [mic], 3, at)
    const w = health.window('k', at)!
    expect(w.filled).toBe(0)
    expect(w.events).toBe(0)
  })

  it('drops a stream that disappears from the report and judges its replacement afresh', () => {
    const health = new CallAudioHealth()
    let at = run(health, 'k', [new Stream('old')], 6, 0, s => { s.tick({ audible: 0.3, events: 10 }) })
    at = run(health, 'k', [new Stream('new')], 2, at)
    expect(health.window('k', at)).toBeUndefined()
  })

  it('does not call a stream that stopped patchy', () => {
    const health = new CallAudioHealth()
    const mic = new Stream()
    let at = run(health, 'k', [mic], 4, 0)
    // The far end stops: one fade (about 0.4 s audible) then silent concealment, no packets.
    at = run(health, 'k', [mic], 1, at, s => { s.tick({ audible: 0.2, silent: 0.8, events: 1, flowing: true }) })
    at = run(health, 'k', [mic], 2, at, s => { s.tick({ silent: 1, flowing: false }) })
    const w = health.window('k', at)!
    expect(w.judgedMs).toBe(6000)
    expect(w.events).toBe(1)
    expect(audioOutcome([{ name: 'Sam', window: w }])!.outcome).toBe('passed')
  })

  it('ignores silent concealment', () => {
    const health = new CallAudioHealth()
    const at = run(health, 'k', [new Stream()], 6, 0, s => { s.tick({ silent: 0.3, events: 4 }) })
    expect(health.window('k', at)!.filled).toBe(0)
  })

  it('treats missing counters as no evidence', () => {
    const health = new CallAudioHealth()
    const mic = new Stream()
    let at = 0
    for (let i = 0; i < 6; i++) {
      at += 2000
      mic.tick({ audible: 0.2, events: 5 })
      const row = mic.row()
      delete row.concealmentEvents
      health.update('k', [row], at)
    }
    expect(health.window('k', at)).toBeUndefined()
  })

  it('says nothing once the poll has stopped', () => {
    const health = new CallAudioHealth()
    const at = run(health, 'k', [new Stream()], 6, 0)
    expect(health.window('k', at)).toBeDefined()
    expect(health.window('k', at + 6000)).toBeUndefined()
  })

  it('judges each stream on a connection apart and reports the worst', () => {
    const health = new CallAudioHealth()
    const at = run(health, 'k', [new Stream('mic'), new Stream('screen-audio')], 6, 0,
      s => { s.tick(s.id === 'screen-audio' ? { audible: 0.08, events: 4 } : {}) })
    expect(health.window('k', at)!.filled).toBeCloseTo(0.08)
  })

  it('forgets a closed connection', () => {
    const health = new CallAudioHealth()
    const at = run(health, 'k', [new Stream()], 6, 0)
    health.forget('k')
    expect(health.window('k', at)).toBeUndefined()
  })

  it('ignores outbound, remote and video rows', () => {
    const health = new CallAudioHealth()
    let at = 0
    for (let i = 0; i < 6; i++) {
      at += 2000
      health.update('k', [
        { type: 'outbound-rtp', kind: 'audio', id: 'o', packetsSent: i },
        { type: 'inbound-rtp', kind: 'video', id: 'v', packetsReceived: i * 100, totalSamplesReceived: 0, concealedSamples: 0, concealmentEvents: 0 },
      ], at)
    }
    expect(health.window('k', at)).toBeUndefined()
  })
})

describe('call audio outcome', () => {
  const clean: AudioWindow = { judgedMs: 10_000, filled: 0, events: 0, loss: 0, jitterBufferMs: 40 }
  const bad: AudioWindow = { judgedMs: 10_000, filled: 0.06, events: 9, loss: 0.08, jitterBufferMs: 90 }

  it('stays silent without evidence', () => {
    expect(audioOutcome([])).toBeUndefined()
  })

  it('needs several gaps as well as the share', () => {
    expect(audioOutcome([{ name: 'Sam', window: { ...bad, events: 2 } }])!.outcome).toBe('passed')
  })

  it('names clean sources when it can', () => {
    expect(audioOutcome([{ name: 'Sam', window: clean }, { name: 'Ada', window: clean }])!.happened)
      .toBe('Audio from Sam and Ada arrived cleanly over the last 10 seconds.')
    expect(audioOutcome([{ via: 'the room forwarder', window: clean }])!.happened)
      .toBe('Audio from everyone on the call arrived cleanly over the last 10 seconds.')
  })

  it('names a person on two devices once', () => {
    expect(audioOutcome([{ name: 'Sam', window: clean }, { name: 'Sam', window: clean }])!.happened)
      .toBe('Audio from Sam arrived cleanly over the last 10 seconds.')
    expect(audioOutcome([{ name: 'Sam', window: bad }, { name: 'Sam', window: bad }])!.happened)
      .toMatch(/^Audio from Sam is patchy/)
  })

  it('starts with shared paths when all measured routes are patchy', () => {
    const outcome = audioOutcome([{ name: 'Sam', window: bad }, { name: 'Ada', window: { ...bad, filled: 0.12 } }])!
    expect(outcome.happened).toBe('Audio from Sam and Ada is patchy: about 1 in 8 of the last 10 seconds was filled in.')
    expect(outcome.next).toContain('this device’s connection and any call relay')
    expect(outcome.figures!.filledPercent).toBe(12)
  })

  it('asks people to compare both directions when one source is patchy', () => {
    for (const sources of [[{ name: 'Sam', window: bad }], [{ name: 'Sam', window: bad }, { name: 'Ada', window: clean }]]) {
      const outcome = audioOutcome(sources)!
      expect(outcome.happened).toMatch(/^Audio from Sam is patchy/)
      expect(outcome.next).toContain('Run this check on both devices while the sound is breaking up.')
    }
  })

  it('describes shared routes without naming anyone', () => {
    const outcome = audioOutcome([{ via: 'the room forwarder', window: bad }, { name: 'Sam', window: bad }])!
    expect(outcome.happened).toBe('Audio from Sam and audio arriving through the room forwarder are patchy: about 1 in 15 of the last 10 seconds was filled in.')
  })

  it('words shares plainly', () => {
    expect(shareWords(0.02)).toBe('about 1 in 50')
    expect(shareWords(0.042)).toBe('about 1 in 25')
    expect(shareWords(0.05)).toBe('about 1 in 20')
    expect(shareWords(0.1)).toBe('about 1 in 10')
    expect(shareWords(0.34)).toBe('about 1 in 3')
    expect(shareWords(0.6)).toBe('more than half')
  })
})

describe('support summary with audio figures', () => {
  it('carries the numbers and never the name', () => {
    const outcome = audioOutcome([{ name: 'Sam Secretname', window: { judgedMs: 10_000, filled: 0.05, events: 12, loss: 0.061, jitterBufferMs: 88.4 } }])!
    const result = { ...finding('audio', outcome.outcome, outcome.code, outcome.happened, outcome.next), figures: outcome.figures }
    const summary = supportSummary('1.0.0', 'Web', [result])
    expect(summary).toContain('Call audio: Needs attention (CALL_AUDIO_PATCHY) · last 10 s: filled in 5%, 12 gaps, packets lost 6.1%, jitter buffer 88 ms')
    expect(summary).not.toContain('Sam')
    expect(summary).not.toContain('Secretname')
  })

  it('drops anything in the figures that is not a number', () => {
    const result = { ...finding('audio', 'problem', 'CALL_AUDIO_PATCHY', 'Audio from Sam is patchy.'),
      figures: { filledPercent: 'Sam 192.168.1.4' as unknown as number, events: 4 } }
    const summary = supportSummary('1.0.0', 'Web', [result])
    expect(summary).toContain('(CALL_AUDIO_PATCHY) · last 10 s: 4 gaps')
    expect(summary).not.toMatch(/Sam|192\.168/)
  })

  it('leaves passed audio out, as before', () => {
    const summary = supportSummary('1.0.0', 'Web', [finding('audio', 'passed', 'CALL_AUDIO_CLEAN', 'Audio from Sam arrived cleanly.')])
    expect(summary).not.toContain('Call audio')
  })
})
