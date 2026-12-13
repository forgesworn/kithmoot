import type { Event } from 'nostr-tools/pure'
import { BrowserMlsGrantEndpoint } from './mls-grant-endpoint.js'
import { mlsBoxNode } from './mls-grant-ledger.js'
import { keeperInboxAuthRequest, keeperInboxPermissionCurrent, keeperInboxPermissionDevice } from './mls-keeper-inbox-auth.js'
import { verifiedMlsKeeperInboxWrap } from './mls-keeper-inbox-relay.js'
import type { MlsPrivateRevocationDestination } from './mls-revocation-outbox-store.js'
import type { MlsPrivateRevocationOptions } from './mls-revocation-outbox.js'
import type { VaultContext } from './mls-vault.js'

/** Deposit the retained private wrap on its original route only. There is
 * no directory lookup and no access to a public carrier. A returned id means
 * the node acknowledged deposit, never that anyone observed the deletion. */
export async function depositCredentialTombstone(ctx: VaultContext, destination: MlsPrivateRevocationDestination,
  retained: Event, input: Omit<MlsPrivateRevocationOptions, 'random' | 'withinEvidence'>): Promise<string> {
  const target = Object.freeze({ ...destination }), context = Object.freeze({ ...ctx })
  const { endpoint, vault, identity, consent } = input
  const now = () => Math.floor(Date.now() / 1000)
  const permit = keeperInboxAuthRequest({ v: 1, box: target.node, keeper: target.keeper,
    permission: input.permission, challenge: '00'.repeat(32), expires_at: now() + 120 })
  if (!(endpoint instanceof BrowserMlsGrantEndpoint) || !permit || permit.permission.id !== target.permissionId ||
      keeperInboxPermissionDevice(permit) !== target.transmittingDevice || !verifiedMlsKeeperInboxWrap(
        retained, target.keeper, now() - 9 * 86400, now() + 600)) throw new Error('Invalid private credential delivery.')
  const event = structuredClone(retained)
  const current = () => input.current() && input.routeId === target.routeId && identity.pubkey === context.persona &&
    vault.current(context) && keeperInboxPermissionCurrent(permit, now())
  if (!current()) throw new Error('Private credential delivery is held.')
  const boxes = await endpoint.pairedBoxes(context.persona)
  const saved = boxes.find(box => box.routeId === target.routeId && box.eventUrl === target.eventUrl)
  if (!current() || !saved || mlsBoxNode(saved) !== target.node) throw new Error('The saved private route changed.')
  const resumed = await endpoint.resume(context.persona)
  if (!current() || !resumed.some(box => box.routeId === target.routeId && box.eventUrl === target.eventUrl)) {
    throw new Error('The private route is unavailable.')
  }
  await endpoint.depositKeeperInbox(saved, { keeper: target.keeper, permission: permit.permission, event,
    vault, vaultContext: context, consent, current })
  if (!current()) throw new Error('Unconfirmed credential delivery.')
  return event.id
}
