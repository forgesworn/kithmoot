const retried = 'kithmoot:worker-reload-v1'

/** An older page can reload on controllerchange while the new worker is
 * activating. Safari may retain that state for this document's lifetime.
 * Only the unopened document may try again, once per history entry. */
export async function recoverUpdate(live: () => boolean): Promise<boolean> {
  try {
    if (history.state === retried) {
      history.replaceState(null, '')
      performance.mark('kithmoot-update-reopened')
      return false
    }
    const worker = navigator.serviceWorker?.controller
    if (!worker || worker.state !== 'activating' || history.state !== null) return false
    const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined
    if ((nav ? nav.type !== 'reload' : performance.navigation?.type !== 1) ||
        worker.scriptURL !== new URL('/j/sw.js', location.origin).href) return false
    // Allow a normal transition to settle. Never extend this grace period
    // for a missing registration or a document that is going away.
    const registration = await Promise.race([
      navigator.serviceWorker.getRegistration().then(async value => {
        await new Promise(resolve => setTimeout(resolve, 800))
        return value
      }),
      new Promise<undefined>(resolve => setTimeout(resolve, 1500)),
    ])
    if (!live() || document.documentElement.dataset.ordinaryStartup !== 'checking' ||
        !registration || registration.scope !== new URL('/j/', location.origin).href ||
        registration.active !== worker || registration.installing || registration.waiting ||
        worker !== navigator.serviceWorker.controller || worker.state !== 'activating' ||
        history.state !== null) return false
    // No account data or URL changes. Preserve any existing history state.
    history.replaceState(retried, '')
    if (history.state !== retried) return false
    location.reload()
    return true
  } catch {
    // Recovery is optional. All storage and worker gates remain in force.
    return false
  }
}
