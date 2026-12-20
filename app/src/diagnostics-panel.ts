/**
 * The diagnostics panel: one small panel behind three buttons, each with
 * its own reach. The rail's speaks for this device, the room bar's for the
 * room on screen (its call, while on it), and the call's More menu for the
 * call. What it copies is built by `gatherAgentDiagnostics` in main.ts and
 * agent-diagnostics.ts; this file opens, places and closes the panel, and
 * says whether the room's detailed statistics are on, with the owner's
 * switch.
 *
 * A native popover, so it sits in the top layer over the call and closes on
 * Escape or a click elsewhere. It is a dialog, not a menu: it holds a status
 * line as well as buttons. On a phone it is a sheet from the bottom edge.
 */
import { placeMenu } from './menu.js'

export type DiagnosticsScope = 'device' | 'room' | 'call'

export const SCOPE_WORDS: Record<DiagnosticsScope, { heading: string; reach: string }> = {
  device: { heading: 'This device', reach: 'The app, your account, its relays and settings, as this device sees them.' },
  room: { heading: 'This room', reach: 'This room as this device sees it: its relays, its node and who is here.' },
  call: { heading: 'This call', reach: 'This call as this device sees it: each connection, its route and what is arriving.' },
}

/** Detailed statistics in the room on screen, for the panel to say. */
export interface DiagnosticsSharing {
  on: boolean
  /** Unix seconds the room's "on" runs to. */
  until?: number
  /** This device holds the room's authority, so it may turn them on or off. */
  canSwitch: boolean
}

export interface DiagnosticsPanelHooks {
  report?(scope: DiagnosticsScope): void
  copy(scope: DiagnosticsScope, button: HTMLButtonElement, status: HTMLElement): Promise<void>
  runChecks(scope: DiagnosticsScope, opener: HTMLElement): void
  /** For the room the reach speaks for; undefined outside a room. */
  sharing?(scope: DiagnosticsScope): DiagnosticsSharing | undefined
  setSharing?(on: boolean, scope: DiagnosticsScope): Promise<void>
}

const clock = (seconds: number) => new Date(seconds * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

/** What the panel says about detailed statistics, for a room or call reach. */
export function sharingWords(sharing: DiagnosticsSharing | undefined): string {
  if (!sharing) return ''
  if (sharing.on) return `Detailed statistics are on in this room${sharing.until ? ` until ${clock(sharing.until)}` : ''}. Copy also asks the other devices here for a short report of their own.`
  return sharing.canSwitch
    ? 'Detailed statistics are off, so Copy holds this device\'s view only. Turn them on and Copy gathers every device\'s view here. They switch off by themselves within eight hours of you leaving the room.'
    : 'Detailed statistics are off, so Copy holds this device\'s view only. The person who made this room can turn them on.'
}

export interface DiagnosticsPanel {
  /** Wire a button that opens the panel, for one reach or for whichever
   *  the moment calls for (the room bar's: the call while on it). */
  attach(opener: HTMLElement, scope: DiagnosticsScope | (() => DiagnosticsScope)): void
  /** Open it from elsewhere, such as a menu item, placed by `opener`. */
  openFor(opener: HTMLElement, scope: DiagnosticsScope): void
  close(): void
  /** Say the room's detailed statistics again, if the panel is open. */
  refresh(): void
}

const SHEET = '(max-width: 599px)'

export function installDiagnosticsPanel(hooks: DiagnosticsPanelHooks, doc: Document = document): DiagnosticsPanel {
  const panel = doc.getElementById('diagnosticsPanel')!
  const title = doc.getElementById('diagnosticsPanelTitle')!
  const reach = doc.getElementById('diagnosticsPanelScope')!
  const copy = doc.getElementById('diagnosticsPanelCopy') as HTMLButtonElement
  const status = doc.getElementById('diagnosticsPanelStatus')!
  const checks = doc.getElementById('diagnosticsPanelChecks') as HTMLButtonElement
  const sharingLine = doc.getElementById('diagnosticsPanelSharing')!
  const switchRow = doc.getElementById('diagnosticsPanelSwitchRow')!
  const sharingSwitch = doc.getElementById('diagnosticsPanelSwitch') as HTMLInputElement
  let opener: HTMLElement | undefined
  let scope: DiagnosticsScope = 'device'

  const place = () => {
    if (!opener) return
    if (window.matchMedia(SHEET).matches) { panel.style.inset = ''; panel.style.left = ''; panel.style.top = ''; return }
    const anchor = opener.getBoundingClientRect()
    placeMenu(panel, anchor, 'end')
    // The rail can sit halfway down a short window. Keep its toggle clear.
    if (opener.id === 'railDiagnostics' && anchor.right + panel.offsetWidth + 16 <= innerWidth) {
      panel.style.left = `${anchor.right + 8}px`
      panel.style.top = `${Math.max(8, Math.min(anchor.top, innerHeight - panel.offsetHeight - 8))}px`
    }
  }

  panel.addEventListener('toggle', event => {
    const open = (event as ToggleEvent).newState === 'open'
    opener?.setAttribute('aria-expanded', String(open))
    if (open) return
    window.removeEventListener('resize', place)
    // Back to the button that opened it, unless the person has moved on.
    if (opener && (!doc.activeElement || doc.activeElement === doc.body || panel.contains(doc.activeElement))) opener.focus({ preventScroll: true })
  })

  const open = (from: HTMLElement, next: DiagnosticsScope) => {
    if (opener && opener !== from) opener.setAttribute('aria-expanded', 'false')
    opener = from
    scope = next
    title.textContent = `Diagnostics · ${SCOPE_WORDS[next].heading}`
    reach.textContent = SCOPE_WORDS[next].reach
    status.textContent = ''
    panel.dataset.scope = next
    renderSharing()
    if (!panel.matches(':popover-open')) panel.showPopover()
    place()
    window.addEventListener('resize', place)
    title.focus({ preventScroll: true })
  }

  function renderSharing(): void {
    const sharing = scope === 'device' ? undefined : hooks.sharing?.(scope)
    sharingLine.textContent = sharingWords(sharing)
    switchRow.hidden = !sharing?.canSwitch || !hooks.setSharing
    if (!sharingSwitch.disabled) sharingSwitch.checked = !!sharing?.on
  }

  sharingSwitch.addEventListener('change', () => {
    const on = sharingSwitch.checked
    sharingSwitch.disabled = true
    status.textContent = on ? 'Turning detailed statistics on…' : 'Turning detailed statistics off…'
    void (hooks.setSharing?.(on, scope) ?? Promise.resolve()).then(
      () => { status.textContent = on ? 'Detailed statistics are on for everyone in this room.' : 'Detailed statistics are off.' },
      (error: unknown) => { status.textContent = error instanceof Error ? error.message : 'That did not go through. Try again.' },
    ).finally(() => { sharingSwitch.disabled = false; renderSharing() })
  })

  copy.addEventListener('click', () => { void hooks.copy(scope, copy, status) })
  const report = doc.getElementById('diagnosticsPanelReport')
  if (report) {
    report.hidden = !hooks.report
    report.addEventListener('click', () => {
      panel.hidePopover()
      hooks.report?.(scope)
    })
  }
  checks.addEventListener('click', () => {
    const from = opener
    panel.hidePopover()
    if (from) hooks.runChecks(scope, from)
  })

  return {
    attach(button, buttonScope) {
      // Tell native light dismissal that this button belongs to the
      // popover. Otherwise pointer-up closes it and click opens it again.
      button.setAttribute('popovertarget', panel.id)
      button.addEventListener('click', event => {
        event.preventDefault() // Our handler also selects the scope and places the panel.
        if (panel.matches(':popover-open') && opener === button) { panel.hidePopover(); return }
        open(button, typeof buttonScope === 'function' ? buttonScope() : buttonScope)
      })
    },
    openFor: open,
    close() { if (panel.matches(':popover-open')) panel.hidePopover() },
    refresh() { if (panel.matches(':popover-open')) renderSharing() },
  }
}
