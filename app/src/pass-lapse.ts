/**
 * What to say when this device's pass for a room runs out during a call.
 *
 * A pass lasts twelve hours and is renewed from six, by the person's signer.
 * When the signer is away (a phone signer not answering in the background, a
 * Heartwood out of reach) the renewal fails quietly and is retried; once the
 * pass expires every other member refuses this device's presence and sweeps
 * it, even with media still connected. Without saying so this device showed
 * itself on the call while the others had dropped it: "joined, but no audio
 * or video". Now it takes itself off the call, publishing nothing, and says
 * why, with a way to ask the signer again.
 */

export type RenewalFailure = 'signer-slow' | 'signer' | 'storage' | 'cannot-renew' | 'left' | 'other'

export interface PassLapseState {
  /** The device can renew its own pass, rather than a paired device whose
   *  pass only the device holding the identity can renew. */
  renewsHere: boolean
  /** A renewal this notice asked for is waiting on the signer. */
  asking: boolean
  /** Why the last renewal this notice asked for failed. */
  failure?: RenewalFailure
}

export interface PassLapseNotice {
  text: string
  /** The button's words, or undefined for no button. */
  button?: string
  busy: boolean
}

export const PASS_LAPSED = 'Your pass for this room has run out, so the others can no longer see or hear you. Confirm with your signer to rejoin the call.'
export const PASS_LAPSED_PAIRED = 'This device’s pass for this room has run out, so the others can no longer see or hear you. Only the device that holds your identity can renew it: pair this device again from there.'
export const PASS_CONFIRM = 'Confirm with signer'

export function passLapseNotice({ renewsHere, asking, failure }: PassLapseState): PassLapseNotice {
  if (!renewsHere || failure === 'cannot-renew') return { text: PASS_LAPSED_PAIRED, busy: false }
  if (asking) return { text: 'Waiting for your signer to confirm. Open it, and you will rejoin the call.', button: PASS_CONFIRM, busy: true }
  switch (failure) {
    case 'signer': return { text: 'Your signer did not confirm, so you are still off the call. Open your signer, then try again.', button: PASS_CONFIRM, busy: false }
    case 'storage': return { text: 'This device could not keep its renewed pass, so you are still off the call. Try again.', button: PASS_CONFIRM, busy: false }
    case 'other': return { text: 'Your pass could not be renewed, so you are still off the call. Try again.', button: PASS_CONFIRM, busy: false }
    default: return { text: PASS_LAPSED, button: PASS_CONFIRM, busy: false }
  }
}
