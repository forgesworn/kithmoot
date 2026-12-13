// Compatibility surface for the original kithmoot-recap-v1 rehearsal.
import type { Event } from 'nostr-tools/pure'
import type { Contribution } from 'nostr-veil/proof'
import { recap, type RequestContext } from './veil-requests.js'

export { RECAP_MEMBERS, RECAP_SECONDS, RECAP_TARGET, RECAP_STATEMENT,
  requestBinding as recapBinding, type RequestContext as RecapContext } from './veil-requests.js'
export const { ticket: recapTicket, create: createRecapProposal, read: readRecapProposal, proposalBinding, proposalMembers } = recap

export function sealRecapOffer(proposal: Event, context: RequestContext, secret: Uint8Array, now: number) {
  return recap.seal(proposal, context, secret, now, 'recap')
}
export function openRecapOffer(envelope: string, proposal: Event, members: string[], serviceSecret: Uint8Array) {
  return recap.open(envelope, proposal, members, serviceSecret, 'recap')
}
export function signRecapProof(proposal: Event, members: string[], offers: Contribution[], serviceSecret: Uint8Array, now: number) {
  return recap.sign(proposal, members, offers, serviceSecret, now, 'recap')
}
export function verifyRecapProof(raw: unknown, proposal: Event, context: RequestContext, now: number) {
  return recap.verify(raw, proposal, context, now, 'recap')
}
