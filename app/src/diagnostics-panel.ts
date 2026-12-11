/**
 * The diagnostics panel: one small panel behind three buttons, each with
 * its own reach. The rail's speaks for this device, the room bar's for the
 * room on screen, the call bar's for the call. What it copies is built by
 * `gatherAgentDiagnostics` in main.ts and agent-diagnostics.ts; this file
 * only opens, places and closes the panel.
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

export interface DiagnosticsPanelHooks {
  copy(scope: DiagnosticsScope, button: HTMLButtonElement, status: HTMLElement): Promise<void>
  runChecks(scope: DiagnosticsScope, opener: HTMLElement): void
}

export interface DiagnosticsPanel {
  /** Wire a button that opens the panel, for one reach or for whichever
   *  the moment calls for (the room bar's: the call while on it). */
  attach(opener: HTMLElement, scope: DiagnosticsScope | (() => DiagnosticsScope)): void
  /** Open it from elsewhere, such as a menu item, placed by `opener`. */
  openFor(opener: HTMLElement, scope: DiagnosticsScope): void
  close(): void
}

const SHEET = '(max-width: 599px)'

export function installDiagnosticsPanel(hooks: DiagnosticsPanelHooks, doc: Document = document): DiagnosticsPanel {
  const panel = doc.getElementById('diagnosticsPanel')!
  const title = doc.getElementById('diagnosticsPanelTitle')!
  const reach = doc.getElementById('diagnosticsPanelScope')!
  const copy = doc.getElementById('diagnosticsPanelCopy') as HTMLButtonElement
  const status = doc.getElementById('diagnosticsPanelStatus')!
  const checks = doc.getElementById('diagnosticsPanelChecks') as HTMLButtonElement
  let opener: HTMLElement | undefined
  let scope: DiagnosticsScope = 'device'

  const place = () => {
    if (!opener) return
    if (window.matchMedia(SHEET).matches) { panel.style.inset = ''; panel.style.left = ''; panel.style.top = ''; return }
    placeMenu(panel, opener.getBoundingClientRect(), 'end')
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
    if (!panel.matches(':popover-open')) panel.showPopover()
    place()
    window.addEventListener('resize', place)
    title.focus({ preventScroll: true })
  }

  copy.addEventListener('click', () => { void hooks.copy(scope, copy, status) })
  checks.addEventListener('click', () => {
    const from = opener
    panel.hidePopover()
    if (from) hooks.runChecks(scope, from)
  })

  return {
    attach(button, buttonScope) {
      button.addEventListener('click', () => {
        if (panel.matches(':popover-open') && opener === button) { panel.hidePopover(); return }
        open(button, typeof buttonScope === 'function' ? buttonScope() : buttonScope)
      })
    },
    openFor: open,
    close() { if (panel.matches(':popover-open')) panel.hidePopover() },
  }
}
