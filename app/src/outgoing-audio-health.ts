/**
 * Outgoing audio health: skips in this device's microphone audio on its way
 * into the voice graph, since the microphone opened for this call.
 *
 * What a skip is, how it is counted and why it matters are in
 * `src/input-skips.ts`. In short: a moment of exact silence where the
 * browser's buffer ran dry, and the audio after it stays about 10 ms later
 * for the rest of the call. The count is measured on this device, before the
 * audio is sent, so it is evidence about this device and not the network.
 */

/** Seconds of input a verdict needs. The first three are never counted. */
export const OUTGOING_MIN_MEASURED_S = 10
/**
 * Provisional. Skips at or above which the finding asks for attention: by
 * then the person may be heard 30 ms or more later than when the call began.
 * There are no real-machine figures yet. In the call bench most calls had
 * none after the first seconds, and one had seven.
 */
export const OUTGOING_SKIPS_PROBLEM = 3

export type OutgoingSkips = { count: number; silentMs: number; measuredSeconds: number }

export type OutgoingFigures = { skips: number; silentMs: number }

export function outgoingAudioOutcome(skips: OutgoingSkips | undefined): {
  outcome: 'passed' | 'problem'; code: string; happened: string; next?: string; figures?: OutgoingFigures
} | undefined {
  if (!skips || !(skips.measuredSeconds >= OUTGOING_MIN_MEASURED_S)) return undefined
  const count = Math.max(0, Math.round(skips.count))
  if (count === 0) {
    return { outcome: 'passed', code: 'CALL_MIC_STEADY', happened: 'Your microphone’s audio has run without a skip since it opened for this call.' }
  }
  const times = count === 1 ? 'once' : count === 2 ? 'twice' : `${count} times`
  // The lasting delay was read in Chromium's code and measured in Chromium;
  // other browsers' buffers have not been checked.
  const happened = `Your microphone’s audio skipped ${times} since it opened for this call. A skip is a moment of silence. In Chrome-based browsers and the desktop app, each one can also leave you heard about 10 ms later for the rest of the call.`
  const figures = { skips: count, silentMs: Math.round(skips.silentMs) }
  if (count < OUTGOING_SKIPS_PROBLEM) return { outcome: 'passed', code: 'CALL_MIC_FEW_SKIPS', happened, figures }
  return {
    outcome: 'problem', code: 'CALL_MIC_SKIPPING', happened, figures,
    next: 'To clear any delay the skips added, leave the call and join again. That restarts the microphone.',
  }
}
