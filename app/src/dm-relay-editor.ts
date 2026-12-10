import { nostrInboxRelayDraft } from './nostr-inbox-settings.js'
import type { DmRelayListLookup } from './dm-relay-lookup.js'

/** How long the settings page waits on each relay. It is a one-off read the
 *  person is watching, not a lookup in the middle of starting a conversation,
 *  so it can afford to hear a slow relay out. */
export const DM_RELAY_SETTINGS_LOOKUP_MS = 6_000

export const DM_RELAY_LOOKING = 'Looking up your list…'
export const DM_RELAY_DEFAULTS_READY = 'Public defaults are ready. Save them to receive Nostr messages and invitations, or edit the list.'
export const DM_RELAY_PARTIAL = 'Some relays did not answer, so this may not be your newest list. Check it before you save.'
export const DM_RELAY_UNCONFIRMED = 'We could not confirm your current list. Retry before saving, so a list you already have is not replaced.'

/** The parts of the Nostr inbox relays page the lookup drives. */
export interface DmRelayEditorView {
  setField(value: string, editable: boolean): void
  setSaveEnabled(enabled: boolean): void
  setRetryVisible(visible: boolean): void
  setStatus(text: string): void
}

/**
 * Fills the editor from what the relays said. The public defaults are
 * offered only when the account was confirmed to have no list; when that
 * could not be confirmed the editor stays locked and Save stays off, because
 * saving would replace a list that may well exist. Resolves to whether the
 * editor may be saved from. `current` is false once the account has changed
 * under the lookup, and the page is then left alone.
 */
export async function loadDmRelayEditor(view: DmRelayEditorView, lookup: () => Promise<DmRelayListLookup>, current: () => boolean): Promise<boolean> {
  view.setField('', false)
  view.setSaveEnabled(false)
  view.setRetryVisible(false)
  view.setStatus(DM_RELAY_LOOKING)
  let result: DmRelayListLookup
  try { result = await lookup() } catch { result = { status: 'unknown' } }
  if (!current()) return false
  if (result.status === 'unknown') {
    view.setStatus(DM_RELAY_UNCONFIRMED)
    view.setRetryVisible(true)
    return false
  }
  if (result.status === 'absent') {
    view.setField(nostrInboxRelayDraft([]), true)
    view.setStatus(DM_RELAY_DEFAULTS_READY)
  } else {
    view.setField(nostrInboxRelayDraft(result.relays), true)
    view.setStatus(result.relays.length ? (result.everyoneAnswered ? '' : DM_RELAY_PARTIAL) : DM_RELAY_DEFAULTS_READY)
  }
  view.setSaveEnabled(true)
  return true
}

/**
 * Which account the page may save for. It is set only when a lookup for that
 * account found its list or confirmed it has none, and cleared the moment a
 * new lookup starts, so a save can never run on an unconfirmed page, or on
 * the answer to an older lookup, or for another account.
 */
export class DmRelayEditorGate<A> {
  #for: A | undefined
  #loads = 0

  /** Runs one lookup and lets the page save only if it ended well. */
  async load(account: A, active: () => A | undefined, view: DmRelayEditorView, lookup: () => Promise<DmRelayListLookup>): Promise<boolean> {
    const load = ++this.#loads
    this.#for = undefined
    const ready = await loadDmRelayEditor(view, lookup, () => active() === account && load === this.#loads)
    if (ready && load === this.#loads) this.#for = account
    return ready && load === this.#loads
  }

  /** Whether `account` may be saved for right now. */
  allows(account: A | undefined): boolean {
    return account !== undefined && this.#for === account
  }
}
