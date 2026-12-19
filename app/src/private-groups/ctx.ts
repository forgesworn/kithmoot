import type { ConfirmActionOptions } from '../confirm-action.js'
import type { PrivateGroupsDriver, PairedGroupsDriver, ScreenDriver } from './contract.js'
import type { PrivateGroupsStore } from './store.js'

/** What the host page gives the screens. Everything the screens need from `main.ts`, and nothing more. */
export interface PrivateGroupsDeps {
  product?: {
    load(): Promise<PairedGroupsDriver | undefined>
    enabled(): boolean
    openDevice(): void
  }
  /** Whether a Nostr account is signed in. */
  signedIn(): boolean
  /** The account's key, so work can be dropped when it changes. */
  accountKey(): string | undefined
  openSignIn(): void
  showSettingsPage(name: string, row?: HTMLElement, focus?: boolean): void
  confirm(options: ConfirmActionOptions): Promise<boolean>
  /** Compare an inviter's key with saved contacts. */
  matchContact(key: string, name: string): ContactMatch
  /** Redraw the Chats list, which calls back into `paintList`. */
  repaintList(): void
  /** Say something politely, outside any one screen. */
  announce(text: string): void
}

export type ContactMatch =
  | { kind: 'exact'; name: string }
  | { kind: 'lookalike'; name: string }
  | { kind: 'none' }

export interface Ctx<T extends ScreenDriver = PrivateGroupsDriver> {
  deps: PrivateGroupsDeps
  driver: T
  store: PrivateGroupsStore
  /** The screens open each other through this, so no module imports another's internals. */
  go: Navigator
}

export interface Navigator {
  openGroup(session: string): void
  closeGroup(): void
  openInfo(session: string): void
  closeInfo(): void
  openSetup(): void
  openNewGroup(): void
  openInvite(session: string, resume?: string): void
  openJoin(): void
  openSettings(): void
  openMember(session: string, person: string): void
  /** Show the consent prompt again, for "Review". */
  reviewConsent(): void
}


export type ScreenCtx = Ctx<PrivateGroupsDriver> | Ctx<PairedGroupsDriver>
export function paired(ctx: ScreenCtx): ctx is Ctx<PairedGroupsDriver> { return ctx.driver.paired === true }
