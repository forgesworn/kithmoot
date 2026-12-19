import type { BoxAnswer } from './mls-box-client.js'
import type { VaultRefusal } from './mls-vault.js'

// The same device check runs before room creation, invitation work and
// manual delivery. A pending check cannot establish loss of enrolment.
export function roomDeviceAdvice(refusal: VaultRefusal): string {
  switch (refusal) {
    case 'witness-pending': return 'The witness has not confirmed this device. Check your connection and witness settings before trying again.'
    case 'stale': return 'The account or device state changed. Reopen the room panel for the current account.'
    case 'expired': return 'This device credential has expired. Review the device in witness settings.'
    case 'revoked': return 'This device is no longer authorised. Review your devices in witness settings.'
    case 'restore-fenced': return 'This device needs recovery. Open witness settings to review its status.'
    default: return 'The MLS device check did not pass. Check the selected account and device in witness settings.'
  }
}

export type MlsNodeAuthentication = { state: 'unavailable' | 'malformed' } |
  { state: 'not-signed'; refusal: VaultRefusal } | { state: 'refused'; status: number; code: string | null }
/** Node availability and local signing refusal are separate from enrolment.
 * Only fixed advice and validated client status fields enter the UI result. */
export function nodeAuthenticationHeld(answer: Exclude<BoxAnswer<{ installation: string }>, { state: 'ok' }>):
  { state: 'held'; reason: string; nodeAuthentication: MlsNodeAuthentication } {
  switch (answer.state) {
    case 'unavailable': return { state: 'held', reason: 'The selected Bothy could not be reached or its authentication did not finish. Check its connection and retry after the current operation has settled.', nodeAuthentication: { state: answer.state } }
    case 'malformed': return { state: 'held', reason: 'The selected Bothy returned an unsupported MLS capability reply. Check its supported version before continuing.', nodeAuthentication: { state: answer.state } }
    case 'refused': return { state: 'held', reason: 'The selected Bothy refused authenticated MLS access. Review the node permission with its keeper before continuing.', nodeAuthentication: { state: answer.state, status: answer.status, code: answer.code } }
    case 'not-signed': return { state: 'held', reason: answer.reason === 'denied'
      ? 'The selected Bothy authentication permission was not approved. Review the exact node and device permission before continuing.'
      : 'The protected signing state could not authorise this Bothy authentication request. Reopen witness settings and check its current state before continuing.', nodeAuthentication: { state: answer.state, refusal: answer.reason } }
  }
}
