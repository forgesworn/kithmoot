import { desktopNotesFor, webNotesFor, type ReleaseNotes } from './release-notes-data.js'
import './release-notes.css'

declare const __BUNDLED_RELEASE_NOTES__: ReleaseNotes

// The worker may have been waiting for days. Ask that worker directly,
// since the server may already be offering a later release.
async function waitingNotes(): Promise<ReleaseNotes | undefined> {
  const registration = await navigator.serviceWorker.getRegistration()
  const worker = registration?.waiting ?? registration?.active
  if (!registration || !worker) return
  const channel = new MessageChannel()
  try {
    const value = await new Promise<unknown>((resolve, reject) => {
      const timeout = setTimeout(() => resolve(undefined), 3000)
      channel.port1.onmessage = event => { clearTimeout(timeout); resolve(event.data) }
      try { worker.postMessage({ type: 'KITHMOOT_RELEASE_NOTES' }, [channel.port2]) }
      catch (error) { clearTimeout(timeout); reject(error) }
    })
    if (worker === (registration.waiting ?? registration.active)) return webNotesFor(value)
  } finally { channel.port1.close() }
}

async function desktopPreview(version?: string): Promise<ReleaseNotes | undefined> {
  if (!version) return
  const url = new URL(`whats-new.json?update=${Date.now()}`, new URL(import.meta.env.BASE_URL, location.href))
  const response = await fetch(url, { cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(8000) })
  if (response.ok) return desktopNotesFor((await response.json())?.desktop, version)
}

/** Text-only notes. Reading them never activates an update or leaves a call. */
export function installReleaseNotes(): { offer: (version?: string) => void } {
  const bundled = __BUNDLED_RELEASE_NOTES__
  let offered = false, version: string | undefined, generation = 0
  const offer = (nextVersion?: string) => { offered = true; version = nextVersion }
  const dialog = document.createElement('dialog')
  dialog.id = 'releaseNotes'; dialog.className = 'profileSettings'; dialog.setAttribute('aria-labelledby', 'releaseNotesTitle')
  dialog.innerHTML = '<div class="profileSettingsHeader"><h2 id="releaseNotesTitle">What’s new</h2><button type="button" data-notes-close>Close</button></div><div data-notes-body aria-live="polite"></div>'
  document.body.append(dialog)
  const body = dialog.querySelector<HTMLElement>('[data-notes-body]')!
  const close = () => { generation++; dialog.close() }
  dialog.querySelector('[data-notes-close]')!.addEventListener('click', close)
  dialog.addEventListener('cancel', () => { generation++ })
  const render = (notes?: ReleaseNotes, message?: string) => {
    body.replaceChildren()
    if (message) { const p = document.createElement('p'); p.textContent = message; body.append(p) }
    if (!notes) return
    const h = document.createElement('h3'), date = document.createElement('p'), list = document.createElement('ul')
    h.textContent = notes.title
    date.textContent = `${notes.desktopVersion ? 'Desktop ' + notes.desktopVersion : 'Web'} · ${notes.date}`
    for (const change of notes.changes) { const li = document.createElement('li'); li.textContent = change; list.append(li) }
    body.append(h, date, list)
  }
  const open = async (upcoming: boolean) => {
    const current = ++generation
    dialog.showModal()
    if (!upcoming) { render(bundled); return }
    render(undefined, 'Loading the changes in the offered update…')
    try {
      const target = version
      const notes = import.meta.env.VITE_DESKTOP === 'true' ? await desktopPreview(target) : await waitingNotes()
      if (current !== generation || !dialog.open) return
      if (!notes || target !== version) {
        render(undefined, 'Notes for this offered update are unavailable. You can close this window and update when ready.'); return
      }
      if (notes.id === bundled.id) {
        render(undefined, 'This update has no new release notes.'); return
      }
      render(notes, version ? 'Changes in the available desktop update' : 'Changes in the available web update')
    } catch {
      if (current === generation && dialog.open) render(undefined, 'Update notes could not be loaded. Your current app keeps working. Try again when online.')
    }
  }
  document.getElementById('updateChanges')?.addEventListener('click', () => void open(offered))
  document.getElementById('appWhatsNew')?.addEventListener('click', () => void open(false))
  const key = 'kithmoot.release-notes-seen'
  try {
    // The immediate reload after forgetting this browser must leave storage
    // clear. The consumed history flag never enters the URL or device store.
    if (history.state?.browserForgotten === true) {
      history.replaceState(null, '')
      return { offer }
    }
    const previous = localStorage.getItem(key)
    // Older profiles predate this marker. Check presence only, before main
    // creates an identity for a first visit. No identity value enters the notes.
    const returning = !!previous || ['kithmoot.participant', 'kithmoot.last-nostr-account', 'signet:login.pubkey'].some(name => localStorage.getItem(name) !== null)
    if (returning && previous !== bundled.id) {
      const notice = document.createElement('aside'); notice.id = 'releaseSummary'; notice.setAttribute('aria-label', 'Changes in this update')
      const title = document.createElement('strong'), details = document.createElement('button'), dismiss = document.createElement('button')
      title.textContent = 'KithMoot has been updated'; details.textContent = 'See what changed'; dismiss.textContent = 'Dismiss'
      details.type = dismiss.type = 'button'
      details.addEventListener('click', () => { notice.remove(); void open(false) })
      dismiss.addEventListener('click', () => notice.remove())
      notice.append(title, details, dismiss); document.getElementById('rail')!.before(notice)
    }
    localStorage.setItem(key, bundled.id)
  } catch { /* Storage can be unavailable; notes remain accessible. */ }
  return { offer }
}
