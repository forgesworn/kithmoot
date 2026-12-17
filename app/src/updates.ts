import { registerSW } from 'virtual:pwa-register'
import { installReleaseNotes } from './release-notes.js'

/** Activation can finish without controllerchange on an uncontrolled first
 * visit. Observe the worker itself, and never leave a failed attempt pending. */
function activateUpdate(registration: ServiceWorkerRegistration): Promise<void> {
  // active can still be activating, or already activated by another tab.
  const worker = registration.waiting ?? registration.installing ?? registration.active
  if (!worker) return Promise.reject(new Error('No update is ready'))
  return new Promise((resolve, reject) => {
    let requested = false
    const finish = (error?: Error) => {
      clearTimeout(timeout)
      worker.removeEventListener('statechange', changed)
      if (error) reject(error)
      else resolve()
    }
    const changed = () => {
      if (worker.state === 'activated') finish()
      else if (worker.state === 'redundant') finish(new Error('Update became redundant'))
      else if (worker.state === 'installed' && !requested) {
        requested = true
        try { worker.postMessage({ type: 'SKIP_WAITING' }) }
        catch { finish(new Error('Could not activate update')) }
      }
    }
    const timeout = setTimeout(() => finish(new Error('Update timed out')), 10_000)
    worker.addEventListener('statechange', changed)
    changed()
  })
}

export interface UpdateBlock {
  reason: string
  action?: {
    label: string
    pendingLabel?: string
    run: () => void | Promise<void>
  }
}

/** Other tabs can activate a worker too. None may reload this page without
 * this user's consent, even when migrating from an auto-update worker.
 *
 * A recoverable blocker carries the exact action the button will take. That
 * lets a phone leave a live call and update without sending somebody off to
 * find controls which may be below a large update notice. */
export function installUpdates(blockedReason: () => string | UpdateBlock | undefined, reload: () => void = () => location.reload()): void {
  const notes = installReleaseNotes()
  const notice = document.getElementById('updateNotice')!
  const button = document.getElementById('updateApp') as HTMLButtonElement
  const defaultMessage = notice.querySelector('span')!.textContent ?? 'Update when you are ready. Your room will reopen.'
  let activated = false
  let approved = false
  let preparing = false
  let reloading = false
  let registration: ServiceWorkerRegistration | undefined
  const block = (): UpdateBlock | undefined => {
    const current = blockedReason()
    return typeof current === 'string' ? { reason: current } : current
  }
  const defer = (current: UpdateBlock) => {
    approved = false
    button.disabled = false
    button.textContent = current.action?.label ?? 'Update now'
    notice.querySelector('span')!.textContent = current.reason
    notice.hidden = false
  }
  const show = () => {
    const current = block()
    if (current) defer(current)
    else {
      button.disabled = false
      button.textContent = 'Update now'
      notice.querySelector('span')!.textContent = defaultMessage
      notice.hidden = false
    }
  }
  const reloadOnce = () => {
    if (reloading) return
    // Activation is asynchronous: consent cannot discard work started while
    // the worker was installing, or end a call that has since started.
    const current = block()
    if (current) { defer(current); return }
    reloading = true
    approved = false
    reload()
  }
  const prepare = async (): Promise<boolean> => {
    const current = block()
    if (!current) return true
    if (!current.action) { defer(current); return false }
    // Reveal a destructive action before the same button can run it.
    if (button.textContent !== current.action.label) { defer(current); return false }
    preparing = true
    button.disabled = true
    button.textContent = current.action.pendingLabel ?? 'Getting ready…'
    try { await current.action.run() }
    catch {
      preparing = false
      defer({ ...current, reason: 'Could not leave the call. Try again.' })
      return false
    }
    const remaining = block()
    if (remaining) { preparing = false; defer(remaining); return false }
    preparing = false
    return true
  }
  const desktop = window.kithmootDesktop
  if (import.meta.env.VITE_DESKTOP === 'true' && desktop?.updateState && desktop.installUpdate && desktop.onUpdateState) {
    const title = notice.querySelector('strong')!
    let warning = false
    let warned = false
    let otherCopy = false
    const receive = (state: { phase: string; version?: string; unverified?: boolean; interrupted?: boolean; otherCopy?: boolean }) => {
      // An offered update that failed its signature or hash check is the
      // one failure worth interrupting for: it may mean the download server
      // is not what it should be. Said once, and never over a ready update.
      if (state.phase === 'error' && state.unverified) {
        if (warned || (!notice.hidden && !warning)) return
        warned = warning = true
        title.textContent = 'Update not installed'
        notice.querySelector('span')!.textContent = 'KithMoot was offered an update it could not verify against its signing key, so it did not install it. This version keeps working, and KithMoot will check again later.'
        button.disabled = false
        button.textContent = 'Dismiss'
        notice.hidden = false
        return
      }
      if (state.phase !== 'ready') return
      notes.offer(state.version)
      warning = false
      otherCopy = !!state.otherCopy
      title.textContent = otherCopy ? 'Close the other copy of KithMoot'
        : state.interrupted ? 'Update interrupted' : 'Update ready'
      const current = block()
      if (current) defer(current)
      else {
        show()
        if (otherCopy || state.interrupted) {
          button.textContent = 'Retry update'
          notice.querySelector('span')!.textContent = otherCopy
            ? 'Another copy is running on this Mac. Quit that copy, then retry here.'
            : `This Mac reopened the previous version. Retry the update to ${state.version} and let KithMoot reopen itself.`
        } else {
          notice.querySelector('span')!.textContent = state.version
            ? `KithMoot ${state.version} is ready. Restart when you are ready.`
            : 'A signed KithMoot update is ready. Restart when you are ready.'
        }
      }
    }
    desktop.onUpdateState(receive)
    void desktop.updateState().then(receive).catch(() => {})
    button.addEventListener('click', async () => {
      if (warning) { warning = false; notice.hidden = true; return }
      if (preparing || reloading) return
      if (!await prepare()) return
      button.disabled = true
      button.textContent = 'Restarting…'
      otherCopy = false
      const installing = await desktop.installUpdate().catch(() => false)
      if (installing) { reloading = true; return }
      if (otherCopy) return
      button.disabled = false
      button.textContent = 'Try updating again'
      notice.querySelector('span')!.textContent = 'The update could not restart KithMoot. Try again.'
    })
    return
  }
  if (import.meta.env.VITE_DESKTOP === 'true') return
  registerSW({
    immediate: true,
    onNeedRefresh: () => { notes.offer(); show() },
    onNeedReload: () => {
      notes.offer()
      activated = true
      if (approved) reloadOnce()
      else if (!preparing) show()
    },
    onRegisteredSW: (_url, registered) => {
      if (!registered) return
      registration = registered
      let checking = false
      const check = async () => {
        if (checking || document.visibilityState !== 'visible' || !navigator.onLine) return
        // A pending worker already represents an update. Let onNeedRefresh
        // reveal it, including when one was already waiting on load.
        if (registered.waiting || registered.installing) return
        checking = true
        try {
          await registered.update()
        } catch {
          // Keep the current app usable offline and retry on the next check.
        } finally {
          checking = false
        }
      }
      // An installed PWA can stay open for days without a navigation. Check
      // during use and on return; registering once does not detect a deploy.
      window.setInterval(check, 60_000)
      window.addEventListener('focus', check)
      window.addEventListener('pageshow', check)
      window.addEventListener('online', check)
      document.addEventListener('visibilitychange', check)
      void check()
    },
  })
  button.addEventListener('click', async () => {
    if (approved || preparing || reloading) return
    if (!await prepare()) return
    approved = true
    button.disabled = true
    button.textContent = 'Updating…'
    try {
      if (!activated) {
        if (registration) await activateUpdate(registration)
        else throw new Error('Registration is not ready')
      }
      if (approved) reloadOnce()
    } catch {
      if (reloading) return
      approved = false
      button.disabled = false
      button.textContent = 'Try updating again'
      notice.querySelector('span')!.textContent = 'The update did not finish. Try again.'
    }
  })
}
