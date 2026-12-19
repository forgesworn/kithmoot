import { registerSW } from 'virtual:pwa-register'
import { installReleaseNotes } from './release-notes.js'
import { COUNTDOWN_SECONDS, createAutoApply, readPolicy, snoozeStore, type AutoApply, type CountdownView, type UpdatePolicy } from './auto-update.js'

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

/** What the page lends to applying an update without being asked. */
export interface AutomaticUpdate {
  /** Why nothing may be applied now (the manual gate plus every state that
   *  could lose work or a sign-in), or undefined. See auto-update.ts. */
  block: () => string | undefined
  /** What stops a countdown already under way: all of `block` except input. */
  blockWhileCounting: () => string | undefined
  /** Input at this moment: it holds a countdown, it does not end it. */
  inputPause: () => boolean
  /** Whether a remote signer, if one is in use, answers right now. */
  signerAnswers: () => Promise<boolean>
}

/** True from the moment an update starts restarting this window until it is gone (or failed). Joining a call and sending are refused meanwhile. */
export const updateRestarting = (): boolean => document.documentElement.dataset.updateRestarting === 'true'
const setRestarting = (on: boolean): void => { if (on) document.documentElement.dataset.updateRestarting = 'true'; else delete document.documentElement.dataset.updateRestarting }

const ask = <T>(worker: ServiceWorker, message: unknown, timeoutMs: number): Promise<T | undefined> => new Promise(resolve => {
  const channel = new MessageChannel()
  const timer = setTimeout(() => { channel.port1.close(); resolve(undefined) }, timeoutMs)
  channel.port1.onmessage = event => { clearTimeout(timer); channel.port1.close(); resolve(event.data as T) }
  try { worker.postMessage(message, [channel.port2]) } catch { clearTimeout(timer); channel.port1.close(); resolve(undefined) }
})

/** Other tabs can activate a worker too. None may reload this page. Only this
 * page reloads itself, and only when the person pressed Update now, or when
 * the countdown in auto-update.ts ran out with nothing in the way: no
 * unsaved work, no call, a sign-in and a room that come back by themselves,
 * every other tab idle too, and a build that allows it.
 * The automatic path never runs a blocker's own action (leave a call, drop a
 * draft). Cancel holds it off for an hour in every tab.
 *
 * A recoverable blocker carries the exact action the button will take. That
 * lets a phone leave a live call and update without sending somebody off to
 * find controls which may be below a large update notice. */
export function installUpdates(blockedReason: () => string | UpdateBlock | undefined, reload: () => void = () => location.reload(), automatic?: AutomaticUpdate): void {
  const notes = installReleaseNotes()
  const notice = document.getElementById('updateNotice')!
  const button = document.getElementById('updateApp') as HTMLButtonElement
  const defaultMessage = notice.querySelector('span')!.textContent ?? 'Update when you are ready. Your room will reopen.'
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
  // Nothing is sent while the window restarts: a message started now would be lost.
  document.addEventListener('submit', event => {
    if (updateRestarting() && (event.target as Element | null)?.id === 'chatForm') { event.preventDefault(); event.stopPropagation() }
  }, true)
  const cancelButton = document.getElementById('updateCancel') as HTMLButtonElement | null
  const noticeTitle = notice.querySelector('strong')!
  const noticeMessage = notice.querySelector('span')!
  const releaseIds = new WeakMap<ServiceWorker, number>()
  let releaseCount = 0
  let autoApply: AutoApply | undefined
  /** Desktop: say again what is ready, in the desktop's words, once a countdown ends. */
  let showDesktopReady: (() => void) | undefined
  let countdownPaused = false
  const renderCountdown = (view: CountdownView) => {
    if (!cancelButton) return
    if (view.kind === 'counting') {
      // "Updating in 10 s · Cancel". The numbers change every second and are
      // hidden from the screen reader; it is told once at the start, once when
      // the count is held and once more at 5 s, in the message below.
      noticeTitle.textContent = view.paused ? `Updating in ${view.seconds} s, paused` : `Updating in ${view.seconds} s`
      noticeTitle.setAttribute('aria-hidden', 'true')
      noticeMessage.classList.add('sr-only')
      if (view.paused !== countdownPaused) {
        countdownPaused = view.paused
        noticeMessage.textContent = view.paused ? 'The update is paused while you are working. Cancel stops it.' : `Updating in ${view.seconds} seconds. Cancel stops it.`
      } else if (!view.paused && (view.seconds === COUNTDOWN_SECONDS || view.seconds === 5)) noticeMessage.textContent = `Updating in ${view.seconds} seconds. Cancel stops it.`
      cancelButton.hidden = false
      button.disabled = false
      button.textContent = 'Update now'
      notice.hidden = false
    } else if (view.kind === 'applying') {
      noticeTitle.textContent = 'Updating'
      noticeTitle.removeAttribute('aria-hidden')
      noticeMessage.classList.remove('sr-only')
      cancelButton.hidden = true
      noticeMessage.textContent = 'Updating…'
      button.disabled = true
      button.textContent = 'Updating…'
      // The page may be a moment from going away: nothing new starts.
      if (desktop?.installUpdateAutomatically) setRestarting(true)
    } else {
      noticeTitle.removeAttribute('aria-hidden')
      noticeMessage.classList.remove('sr-only')
      cancelButton.hidden = true
      countdownPaused = false
      noticeTitle.textContent = 'Update ready'
      if (!reloading) setRestarting(false)
      if (!approved && !reloading) (showDesktopReady ?? show)()
    }
  }
  const markReady = () => {
    const waiting = registration?.waiting
    if (!waiting || !autoApply) return
    if (!releaseIds.has(waiting)) releaseIds.set(waiting, ++releaseCount)
    autoApply.ready(`${waiting.scriptURL}#${releaseIds.get(waiting)}`)
    autoApply.consider()
  }
  if (import.meta.env.VITE_DESKTOP === 'true' && desktop?.updateState && desktop.installUpdate && desktop.onUpdateState) {
    const title = notice.querySelector('strong')!
    let warning = false
    let warned = false
    let otherCopy = false
    let desktopAuto: AutoApply | undefined
    if (automatic && cancelButton && desktop.updatePolicy && desktop.updatePreflight && desktop.installUpdateAutomatically) {
      let storage: Storage | undefined
      try { storage = localStorage } catch { /* the snooze lasts for this window */ }
      desktopAuto = createAutoApply({
        // The signed manifest as the main process just read it; the main process decides again before it applies.
        policy: async (): Promise<UpdatePolicy | undefined> => {
          const policy = await desktop.updatePolicy!()
          return policy ? { applyWhenIdle: policy.applyWhenIdle === true } : undefined
        },
        block: automatic.block,
        blockWhileCounting: automatic.blockWhileCounting,
        inputPause: automatic.inputPause,
        // The main process can already say no (a relay in use, the window behind another, a Mac): ask before counting.
        preflight: async () => { const answer = await desktop.updatePreflight!(); return answer === 'ok' || answer === 'later' ? answer : 'never' },
        signerAnswers: automatic.signerAnswers,
        activateIfAllIdle: async () => (await desktop.installUpdateAutomatically!()) === true,
        reload: () => { reloading = true; noticeMessage.textContent = 'Restarting…' },
        render: renderCountdown,
        // A hidden window counts down too: the main process allows that only in the tray and idle.
        visible: () => true,
        snooze: snoozeStore(storage),
      })
      cancelButton.addEventListener('click', () => desktopAuto?.cancel())
      window.setInterval(() => desktopAuto?.consider(), 5_000)
    }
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
      if (!state.otherCopy && !state.interrupted) { desktopAuto?.ready(state.version ?? 'ready'); desktopAuto?.consider() }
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
          // Where a release may apply itself, say so; elsewhere it waits for the person.
          const itself = desktopAuto ? ' If you are not using it, KithMoot may restart itself after a short countdown, unless your call relay is running.' : ''
          notice.querySelector('span')!.textContent = (state.version
            ? `KithMoot ${state.version} is ready. Restart when you are ready.`
            : 'A signed KithMoot update is ready. Restart when you are ready.') + itself
        }
      }
    }
    showDesktopReady = () => { void desktop.updateState().then(receive).catch(() => {}) }
    desktop.onUpdateState(receive)
    void desktop.updateState().then(receive).catch(() => {})
    button.addEventListener('click', async () => {
      if (warning) { warning = false; notice.hidden = true; return }
      if (preparing || reloading) return
      desktopAuto?.halt()
      if (!await prepare()) return
      button.disabled = true
      button.textContent = 'Restarting…'
      setRestarting(true)
      otherCopy = false
      const installing = await desktop.installUpdate().catch(() => false)
      if (installing) { reloading = true; return }
      setRestarting(false)
      if (otherCopy) return
      button.disabled = false
      button.textContent = 'Try updating again'
      notice.querySelector('span')!.textContent = 'The update could not restart KithMoot. Try again.'
    })
    return
  }
  if (import.meta.env.VITE_DESKTOP === 'true') return
  let storage: Storage | undefined
  try { storage = localStorage } catch { /* no storage: the snooze lasts for this tab */ }
  if (automatic && cancelButton) {
    autoApply = createAutoApply({
      policy: async (): Promise<UpdatePolicy | undefined> => {
        const worker = registration?.waiting
        return worker ? readPolicy(await ask(worker, { type: 'KITHMOOT_UPDATE_POLICY' }, 3_000)) : undefined
      },
      block: automatic.block,
      blockWhileCounting: automatic.blockWhileCounting,
      inputPause: automatic.inputPause,
      signerAnswers: automatic.signerAnswers,
      activateIfAllIdle: async () => {
        const worker = registration?.waiting
        if (!worker) return false
        // The waiting worker asks every window, this one included, and
        // activates itself only if all answer idle and none is snoozed. The
        // countdown has run out, so a worker that takes over now reloads this
        // page at once instead of showing the manual notice for a moment.
        approved = true
        const activated = (await ask<{ activated?: boolean }>(worker, { type: 'KITHMOOT_ACTIVATE_IF_ALL_IDLE' }, 12_000))?.activated === true
        if (!activated) approved = false
        return activated
      },
      reload: async () => {
        approved = true
        try { await activateUpdate(registration!) } catch (error) { approved = false; throw error }
        if (approved) reloadOnce()
      },
      render: renderCountdown,
      visible: () => document.visibilityState === 'visible',
      snooze: snoozeStore(storage),
    })
    cancelButton.addEventListener('click', () => autoApply?.cancel())
    // A waiting worker asks each window whether it is idle before it takes over.
    navigator.serviceWorker?.addEventListener('message', event => {
      const data = event.data as { type?: unknown } | undefined
      const source = event.source as ServiceWorker | null
      if (data?.type !== 'KITHMOOT_UPDATE_IDLE_PROBE' || event.ports.length !== 1) return
      if (!source || typeof source.scriptURL !== 'string' || new URL(source.scriptURL).origin !== location.origin) return
      event.ports[0]!.postMessage(autoApply!.idleForProbe())
      event.ports[0]!.close()
    })
    window.setInterval(() => autoApply?.consider(), 5_000)
    document.addEventListener('visibilitychange', () => autoApply?.consider())
    window.addEventListener('focus', () => autoApply?.consider())
  } else {
    // Without the automatic path a window still has to answer a probe: not idle.
    navigator.serviceWorker?.addEventListener('message', event => {
      if ((event.data as { type?: unknown } | undefined)?.type !== 'KITHMOOT_UPDATE_IDLE_PROBE' || event.ports.length !== 1) return
      event.ports[0]!.postMessage({ idle: false, snoozed: false })
      event.ports[0]!.close()
    })
  }
  registerSW({
    immediate: true,
    onNeedRefresh: () => { notes.offer(); show(); markReady() },
    onNeedReload: () => {
      notes.offer()
      // Workbox signals control before activation can finish. Only the
      // click handler may reload, once the worker reaches activated.
      if (!approved && !preparing && !reloading) show()
    },
    onRegisteredSW: (_url, registered) => {
      if (!registered) return
      registration = registered
      markReady()
      let checking = false
      const check = async () => {
        if (checking || document.visibilityState !== 'visible' || !navigator.onLine) return
        // A worker being installed is mid-flight: leave it. A worker already
        // waiting is asked past, so a fixed (or withdrawn) release replaces
        // one that is waiting out its day; the browser makes no new worker
        // when the script is the one waiting.
        if (registered.installing) return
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
    autoApply?.halt()
    if (!await prepare()) return
    approved = true
    button.disabled = true
    button.textContent = 'Updating…'
    try {
      if (!registration) throw new Error('Registration is not ready')
      await activateUpdate(registration)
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
