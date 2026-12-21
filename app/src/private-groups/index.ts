import { openDestination } from '../shell.js'
import type { ScreenDriver } from './contract.js'
import { COPY } from './copy.js'
import { paired, type ScreenCtx, type Navigator, type PrivateGroupsDeps } from './ctx.js'
import { composerRefusal } from './composer-guard.js'
import { matchContact } from './contact-match.js'
import { ConversationPane } from './conversation.js'
import { createDriver, driverAvailable } from './driver-client.js'
import { closeDialogs } from './dialogs.js'
import { openPaired } from './paired.js'
import { openInvite, openJoin } from './exchange.js'
import { openMember } from './group-info.js'
import { addNewMenuItems, FILTER_KEY, GroupList, openNewGroup } from './list.js'
import { buildSettings, openSetup, SettingsSwitch, type SettingsParts } from './settings.js'
import { PrivateGroupsStore } from './store.js'

import { saveMlsOptIn } from '../mls-device-preference.js'

/** Fired on window when Private groups turns on or off, so the desktop menu can follow. */
export const CHANGED_EVENT = 'kithmoot:private-groups-changed'

/** What `main.ts` calls. Every method is inert while Private groups is off. */
export interface PrivateGroupsHost {
  readonly available: boolean
  sync(): void
  enabled(): boolean
  /** Extra Chats filter chips. */
  chips(): Array<[string, string]>
  /** The Chats filter that shows groups only. */
  readonly filter: string
  /** Whether the chosen filter hides every ordinary room. */
  hidesOrdinary(filter: string): boolean
  /** Add group rows to the Chats list. Call at the end of a list draw. */
  paintList(list: HTMLElement, filter: string): void
  /** Whether groups should keep the Chats list on screen with no ordinary rooms. */
  hasGroups(): boolean
  /** Text an ordinary room composer must not send, or undefined. */
  refusal(text: string): string | undefined
  /** The desktop menu's two File items. */
  openMovedChat(session: string): boolean
  openNewGroup(): void
  openJoin(): void
}

const INERT: PrivateGroupsHost = {
  available: false, sync() {}, enabled: () => false, chips: () => [], filter: FILTER_KEY, hidesOrdinary: () => false,
  openMovedChat: () => false, paintList() {}, hasGroups: () => false, refusal: () => undefined, openNewGroup() {}, openJoin() {},
}

/**
 * Mounts Private groups. Nothing is built unless a driver can exist in this
 * build. The switch row is the only element present while the switch is off:
 * every other screen is created when it goes on and removed when it goes off.
 */
export function mountPrivateGroups(deps: PrivateGroupsDeps): PrivateGroupsHost {
  const product = deps.product
  if (!driverAvailable(product)) return INERT
  const forcedSignIn = !product && import.meta.env.DEV === true && new URLSearchParams(location.search).has('pgSignedIn')
  const wrapped: PrivateGroupsDeps = { ...deps, signedIn: () => forcedSignIn || deps.signedIn() }
  if (!product && import.meta.env.DEV === true) {
    // Development builds can add contacts from a test, so the lookalike and exact matches can be shown.
    const real = deps.matchContact
    wrapped.matchContact = (key, name) => {
      const extra = (window as { __pgContacts?: Array<{ p: string; name?: string }> }).__pgContacts
      return extra ? matchContact(extra, key, name) : real(key, name)
    }
  }
  const pane = document.getElementById('settingsPane')
  const anchor = document.getElementById('bothySettingsOpen')
  if (!pane || !anchor) return INERT

  let generation = 0
  let state: { ctx: ScreenCtx; settings: SettingsParts; list: GroupList; conversation: ConversationPane; stopMenu: () => void; stop: () => void; driver: ScreenDriver } | undefined
  let lastAccount = wrapped.accountKey()
  let pendingScope: string | undefined
  let consentOpen = false
  let lastSignedIn = wrapped.signedIn()
  let joiningSession: string | undefined

  // A development build can start with the switch on, so a screenshot run needs no clicks.
  if (!product && import.meta.env.DEV === true && new URLSearchParams(location.search).has('pgOn')) saveMlsOptIn(true)
  const switchRow = product ? undefined : new SettingsSwitch(on => { if (on) void enable(); else disable() })
  switchRow?.mount(anchor)
  const enabled = () => product ? product.enabled() : !!switchRow?.enabled
  const sync = () => { if (enabled()) void enable(); else disable() }
  function waiting(session: string) {
    joiningSession = session
    if (state?.ctx.store.group(session)?.phase === 'active') { joiningSession = undefined; go.openGroup(session) }
  }

  const go: Navigator = {
    openGroup(session) {
      const s = state; if (!s) return
      openDestination('chats')
      document.documentElement.dataset.pgOpen = session
      s.conversation.open(session)
      s.ctx.deps.repaintList()
      import('../shell.js').then(shell => shell.openDetail())
    },
    closeGroup() {
      const s = state; if (!s) return
      s.conversation.close()
      delete document.documentElement.dataset.pgOpen
      import('../shell.js').then(shell => shell.closeDetail())
      const row = document.querySelector<HTMLElement>('#roomList [data-pg-row] .open')
      if (row && !s.conversation.session) row.focus({ preventScroll: true })
    },
    openInfo(session) {
      const s = state; if (!s) return
      if (s.conversation.session !== session) go.openGroup(session)
      if (!s.conversation.infoOpen) s.conversation.showInfo()
    },
    closeInfo() { state?.conversation.hideInfo() },
    openSetup() {
      if (!state) return
      if (paired(state.ctx)) product?.openDevice()
      else openSetup(state.ctx)
    },
    openNewGroup() {
      if (!state) return
      if (paired(state.ctx)) openPaired(state.ctx, { kind: 'create' }, waiting)
      else openNewGroup(state.ctx)
    },
    openInvite(session, resume) {
      if (!state) return
      if (paired(state.ctx)) openPaired(state.ctx, { kind: 'invite', session }, waiting)
      else openInvite(state.ctx, session, resume)
    },
    openJoin() {
      if (!state) return
      if (paired(state.ctx)) openPaired(state.ctx, { kind: 'join' }, waiting)
      else openJoin(state.ctx, () => { joiningSession = state?.ctx.store.snapshot.groups.find(g => g.phase === 'joining')?.session })
    },
    openSettings() {
      openDestination('settings')
      wrapped.showSettingsPage('privateGroups')
    },
    openMember(session, person) { if (state) openMember(state.ctx, session, person) },
    reviewConsent() { if (pendingScope && state && !consentOpen) void askConsent(state.driver, pendingScope) },
  }

  async function askConsent(driver: ScreenDriver, scope: string): Promise<void> {
    consentOpen = true
    const ok = await wrapped.confirm({ title: COPY['C-CN-1'], message: scope, confirmLabel: COPY['C-CN-2'], cancelLabel: COPY['C-CN-3'] })
    consentOpen = false; pendingScope = undefined
    if (!driver.paired) driver.answerConsent(ok)
    else if (ok && state?.driver === driver) driver.renewNow()
  }

  async function enable(): Promise<void> {
    if (state) return
    const mine = ++generation
    const driver = await createDriver(product).catch(() => undefined)
    if (mine !== generation || state || !enabled()) return
    if (!driver) { wrapped.announce('Private groups could not start. Reload KithMoot to try again.'); return }
    const store = new PrivateGroupsStore(driver)
    const shared = { deps: wrapped, store, go }
    const ctx: ScreenCtx = driver.paired ? { ...shared, driver } : { ...shared, driver }
    const stopConsent = driver.subscribe(event => {
      if (event.type === 'consent-needed') { pendingScope = event.scope; void askConsent(driver, event.scope) }
    })
    const settings = buildSettings(ctx, switchRow?.row ?? document.getElementById('mlsDeviceRow')!, pane!)
    const list = new GroupList(ctx)
    const conversation = new ConversationPane(ctx)
    document.getElementById('workspaceContent')?.append(conversation.el)
    const menu = document.getElementById('newMenu')
    const stopMenu = menu ? addNewMenuItems(ctx, menu) : () => {}
    const unsubscribe = store.subscribe(event => {
      if (driver.paired && event?.type === 'home' && event.link.state === 'paused' && ['signed-out', 'switch-off'].includes(event.link.reason)) {
        joiningSession = undefined; pendingScope = undefined
        closeDialogs(); conversation.reset()
        delete document.documentElement.dataset.pgOpen
      }
      wrapped.repaintList()
      // A group the person accepted opens by itself when its Welcome arrives.
      if (joiningSession && store.group(joiningSession)?.phase === 'active' && (!conversation.session || driver.paired)) { const target = joiningSession; joiningSession = undefined; go.openGroup(target) }
      void event
    })
    state = { ctx, settings, list, conversation, stopMenu, driver, stop: () => { unsubscribe(); stopConsent(); store.dispose() } }
    window.dispatchEvent(new Event(CHANGED_EVENT))
    wrapped.repaintList()
    if (!paired(ctx) && import.meta.env.DEV === true && import.meta.env.VITE_PRIVATE_GROUPS_UI === 'fake') void import('./gallery.js').then(g => g.runGallery(ctx, go))
  }

  function disable(): void {
    generation++
    const s = state
    if (!s) { wrapped.repaintList(); return }
    state = undefined
    joiningSession = undefined; pendingScope = undefined
    window.dispatchEvent(new Event(CHANGED_EVENT))
    closeDialogs()
    s.conversation.reset()
    delete document.documentElement.dataset.pgOpen
    s.conversation.el.remove()
    // Back out of the page that is about to disappear.
    const showing = document.querySelector<HTMLElement>('[data-settings-page="privateGroups"]:not([hidden])')
    if (showing) wrapped.showSettingsPage('relays', undefined, false)
    s.stopMenu(); s.settings.destroy(); s.stop()
    wrapped.repaintList()
  }

  // An account change or sign-out drops work in flight.
  setInterval(() => {
    const account = wrapped.accountKey(), signedIn = wrapped.signedIn()
    if (account !== lastAccount || signedIn !== lastSignedIn) {
      lastAccount = account; lastSignedIn = signedIn
      closeDialogs()
      if (state) { state.settings.refresh(); wrapped.repaintList() }
    }
  }, 1000)

  // Any ordinary room opened from the list takes the main pane back.
  document.addEventListener('click', event => {
    const open = (event.target as Element | null)?.closest('#roomList .open')
    if (open && !open.closest('[data-pg-row]') && state?.conversation.session) {
      state.conversation.close(false); delete document.documentElement.dataset.pgOpen
    }
  }, true)
  window.addEventListener('hashchange', () => { if (state?.conversation.session && location.hash.length > 1) { state.conversation.close(false); delete document.documentElement.dataset.pgOpen } })

  if (enabled()) void enable()

  return {
    available: true, sync,
    enabled: () => !!state,
    chips: () => state ? [state.list.chip()] : [],
    filter: FILTER_KEY,
    hidesOrdinary: filter => !!state && filter === FILTER_KEY,
    paintList: (list, filter) => { if (state) state.list.paintList(list, filter) },
    hasGroups: () => !!state && state.ctx.store.snapshot.groups.length > 0,
    refusal: text => composerRefusal(text),
    openMovedChat(session) {
      if (!state?.driver.paired || state.ctx.store.group(session)?.phase !== 'active') return false
      go.openGroup(session)
      return true
    },
    openNewGroup: () => go.openNewGroup(),
    openJoin: () => go.openJoin(),
  }
}
