export function installArtworkDownload(): void {
  if (window.kithmootDesktop || !('serviceWorker' in navigator)) return
  const button = document.getElementById('saveOfflineArtwork') as HTMLButtonElement
  const status = document.getElementById('offlineArtworkStatus')!
  document.getElementById('offlineArtwork')!.hidden = false
  button.onclick = async () => {
    const registration = await navigator.serviceWorker.getRegistration().catch(() => undefined)
    if (!registration?.active) { status.textContent = 'Offline chat is still being prepared. Try again shortly.'; return }
    button.disabled = true
    const channel = new MessageChannel()
    const stop = (message: string) => {
      clearTimeout(timer)
      channel.port1.close()
      button.disabled = false
      status.textContent = message
    }
    const interrupted = () => stop('The download paused. Try again to finish saving the pack.')
    let timer = window.setTimeout(interrupted, 45_000)
    channel.port1.onmessage = ({ data }) => {
      clearTimeout(timer)
      if (data.failed) { interrupted(); return }
      if (data.saved === data.total) { stop('The complete artwork pack is saved on this device.'); return }
      status.textContent = `Saved ${data.saved} of ${data.total} artwork files.`
      timer = window.setTimeout(interrupted, 45_000)
    }
    status.textContent = 'Saving artwork for offline use…'
    try { registration.active.postMessage('save-offline-artwork', [channel.port2]) }
    catch { interrupted() }
  }
}
