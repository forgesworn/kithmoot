/**
 * The pre-deploy call gate's verdict for one synthetic call (#1283).
 *
 * Input is what the performance collector already measures: the per-pair audio
 * counters (test/performance-pairs.ts) and the listening probe's marker counts
 * (test/performance-listening.ts). The gate fails when any pair that should hear
 * each other cannot. Devices are anonymous numbers; nothing here names a room,
 * a person or an address.
 *
 * An impaired device is one the run deliberately constrains: its uplink is
 * capped and made lossy through the loopback relay, or its main thread is
 * slowed. What it sends is held to looser limits, because some loss and
 * concealment is the point of the scenario; what it receives is not, because
 * nothing shapes its downlink. It must still be heard: no pair may go silent,
 * lose a marker or play one twice.
 *
 * The one allowance is for a device whose uplink the run cuts: while the call
 * adapts, in the first seconds after the cut, each listener may lose one of its
 * markers. The reading counts those apart, and only for the devices that were cut.
 *
 * The run must also stay on the machine. Any request, socket or ICE server
 * beyond loopback fails it, and so does a refusal that cannot be shown to work.
 */
import type { PairReport } from './performance-pairs.js'

export interface ListeningSource {
  source: number; expected: boolean
  scored: number | null; missing: number | null; duplicated: number | null; unexpected: number | null
  shortestMarkerMs: number | null; maxRepeatDelayMs: number | null
  /** Markers due while a newly cut uplink settled; 0 for every other sender. */
  settlingScored: number | null; settlingMissing: number | null
}
export interface ListeningReceiver {
  device: number; presentation: string; captureValid: boolean; sources: ListeningSource[]
}
export interface GateInput {
  devices: number
  /** Devices 1..speakers send audio; every device receives. */
  speakers: number
  impaired: readonly number[]
  pairs: PairReport | undefined
  listening: readonly ListeningReceiver[] | undefined
  markerDurationMs: number
  /** Counts only. `probes` is how many clients had a deliberate request to an
   *  unreachable host refused, out of `clients`. */
  offLoopback: { requests: number; sockets: number; iceServers: number; probes: number; clients: number } | undefined
}
export type GateFailureKind = 'unmeasured' | 'invalid' | 'silent' | 'concealed' | 'loss' | 'missing' | 'duplicated' | 'unexpected' | 'off-loopback'
export interface GateFailure { sender: number | null; receiver: number | null; kind: GateFailureKind; detail: string }
export interface GateVerdict {
  pass: boolean
  limits: typeof GATE_LIMITS
  impaired: number[]
  expectedPairs: number
  failures: GateFailure[]
}

/** Percentages. On the M4, clean senders measured at most 0.44% concealed and
 *  0% lost; impaired senders 4.9% lost at host load 8 to 18 and 6.6% at 28. */
export const GATE_LIMITS = {
  clean: { concealedPct: 5, lossPct: 3 },
  impaired: { concealedPct: 10, lossPct: 8 },
} as const

/** Markers each listener may lose from a sender while its newly cut uplink settles. */
export const SETTLING_MISSES = 1

export function callGateVerdict(input: GateInput): GateVerdict {
  const impaired = new Set(input.impaired)
  const failures: GateFailure[] = []
  const fail = (sender: number | null, receiver: number | null, kind: GateFailureKind, detail: string) =>
    failures.push({ sender, receiver, kind, detail })
  const expected: Array<[number, number]> = []
  for (let sender = 1; sender <= input.speakers; sender++) {
    for (let receiver = 1; receiver <= input.devices; receiver++) if (sender !== receiver) expected.push([sender, receiver])
  }

  if (!input.pairs) fail(null, null, 'unmeasured', 'no per-pair audio report')
  else {
    for (const [sender, receiver] of expected) {
      const pair = input.pairs.audio.find(candidate => candidate.sender === sender && candidate.receiver === receiver)
      if (!pair) { fail(sender, receiver, 'unmeasured', 'no matched audio stream'); continue }
      if (pair.received <= 0) { fail(sender, receiver, 'silent', 'no audio packets'); continue }
      const limit = impaired.has(sender) ? GATE_LIMITS.impaired : GATE_LIMITS.clean
      if (pair.concealedPct === null) fail(sender, receiver, 'unmeasured', 'no concealment counter')
      else if (pair.concealedPct > limit.concealedPct) fail(sender, receiver, 'concealed', `${pair.concealedPct}% concealed`)
      if (pair.lossPct !== null && pair.lossPct > limit.lossPct) fail(sender, receiver, 'loss', `${pair.lossPct}% lost`)
    }
    for (const connection of input.pairs.unmatched) {
      fail(null, connection.device, 'unmeasured', `connection ${connection.connection}: ${connection.reason}`)
    }
  }

  if (!input.listening) fail(null, null, 'unmeasured', 'no listening report')
  else {
    for (let receiver = 1; receiver <= input.devices; receiver++) {
      if (!input.listening.some(reading => reading.device === receiver && reading.presentation !== 'share-popout')) {
        fail(null, receiver, 'unmeasured', 'no listening reading')
      }
    }
    for (const reading of input.listening) {
      const receiver = reading.device
      if (!reading.captureValid) { fail(null, receiver, 'invalid', 'listening capture incomplete'); continue }
      for (const source of reading.sources) {
        const sender = source.source
        if (!source.expected) {
          if (source.unexpected) fail(sender, receiver, 'unexpected', `${source.unexpected} markers that should not play`)
          continue
        }
        if (!source.scored) { fail(sender, receiver, 'unmeasured', 'no markers scored'); continue }
        if (source.missing) fail(sender, receiver, 'missing', `${source.missing} of ${source.scored} markers missing`)
        if ((source.settlingMissing ?? 0) > SETTLING_MISSES) {
          fail(sender, receiver, 'missing', `${source.settlingMissing} of ${source.settlingScored} markers missing while the link settled`)
        }
        if (source.duplicated) {
          // Loss on a deliberately impaired link can split one marker in two. A
          // split piece starts within the marker it came from; a second copy
          // of the sound starts at least one marker length later.
          const split = impaired.has(sender) && source.maxRepeatDelayMs !== null &&
            source.maxRepeatDelayMs < input.markerDurationMs
          if (!split) fail(sender, receiver, 'duplicated', `${source.duplicated} markers played twice, up to ${source.maxRepeatDelayMs} ms apart`)
        }
      }
    }
  }

  const away = input.offLoopback
  if (!away) fail(null, null, 'unmeasured', 'no loopback report')
  else {
    if (away.requests) fail(null, null, 'off-loopback', `${away.requests} requests beyond loopback`)
    if (away.sockets) fail(null, null, 'off-loopback', `${away.sockets} sockets beyond loopback`)
    if (away.iceServers) fail(null, null, 'off-loopback', `${away.iceServers} ICE servers beyond loopback`)
    if (away.probes < away.clients) fail(null, null, 'unmeasured', `the loopback refusal worked for ${away.probes} of ${away.clients} clients`)
  }

  return { pass: failures.length === 0, limits: GATE_LIMITS, impaired: [...impaired].sort((a, b) => a - b), expectedPairs: expected.length, failures }
}
