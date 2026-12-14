import { menuGroups, menuItem, wireMenu } from './menu.js'

/**
 * More, on the two bars that carry a call while it is off screen: the dock
 * over another room or the chats list, and the one-line bar over the call's
 * own conversation. At large text or a narrow screen those bars keep only
 * Mute, Return and More; what else they offered lives here.
 *
 * Nothing is duplicated: each item clicks the button that already does it
 * (hidden by CSS when the bar is tight, still in the page), so every handler
 * stays where it was. The pictures stay mounted behind the bar; this only
 * adds a menu.
 */

const byId = <T extends HTMLElement = HTMLElement>(id: string): T | null => document.getElementById(id) as T | null
const SHEET = '(max-width: 700px), (orientation: landscape) and (max-height: 540px) and (max-width: 1024px)'

interface Bar { opener: string; menu: string; leave: string; micSetup: string }
const BARS: Bar[] = [
  { opener: 'callDockMore', menu: 'callDockMoreMenu', leave: 'callDockLeave', micSetup: 'dockMicSetup' },
  { opener: 'callChatBarMore', menu: 'callChatBarMoreMenu', leave: 'callChatBarLeave', micSetup: 'chatMicSetup' },
]

/** Whether the gallery toggle is offered in the menu: only where the page has
 *  room for the gallery at all (not narrow, not short, at least 701 px wide). */
function wideEnough(): boolean {
  const root = document.documentElement
  return window.innerWidth >= 701 && !root.hasAttribute('data-tight-width') && !root.hasAttribute('data-tight-height')
}

for (const bar of BARS) {
  const opener = byId(bar.opener)
  const menuEl = byId(bar.menu)
  if (!opener || !menuEl) continue
  const build = (): void => {
    const sharing = document.querySelector<HTMLElement>('[data-stop-call-share]:not([hidden])')
    const stop = sharing && !sharing.closest('[hidden]') ? sharing : undefined
    const collapse = byId('callGalleryCollapse')
    menuGroups(menuEl, [
      menu => {
        menuItem(menu, 'Mic setup', () => byId(bar.micSetup)?.click(), { icon: 'mic', action: 'mic-setup' })
        if (stop) menuItem(menu, 'Stop sharing', () => stop.click(), { icon: 'screen', action: 'stop-sharing' })
        if (collapse && wideEnough()) {
          menuItem(menu, collapse.getAttribute('aria-expanded') === 'true' ? 'Hide gallery' : 'Show gallery', () => collapse.click(), { action: 'gallery' })
        }
      },
      menu => { menuItem(menu, 'Leave call', () => byId(bar.leave)?.click(), { icon: 'hangup', danger: true, action: 'leave' }) },
    ])
  }
  wireMenu(opener, menuEl, { beforeOpen: build, sheet: SHEET })
  menuEl.setAttribute('aria-label', 'More call options')
}
