// Electron delegates Web Bluetooth device selection to the application.
export function attachNearbyBluetooth(contents, trusted) {
  let scan
  function finish(deviceId = '') {
    const current = scan
    if (!current) return
    scan = undefined
    clearTimeout(current.timeout)
    current.callback?.(deviceId)
  }

  contents.on('select-bluetooth-device', (event, devices, callback) => {
    event.preventDefault()
    if (!scan || !trusted(contents) || scan.frame !== contents.mainFrame) return callback('')
    // Electron may deliver several updates during the same chooser request.
    scan.callback = callback
    const candidates = new Map()
    for (const { deviceId, deviceName } of devices) {
      if (typeof deviceId !== 'string' || !deviceId || deviceId.length > 256) continue
      const name = (typeof deviceName === 'string' ? deviceName.slice(0, 120).replace(/\p{C}/gu, '').trim() : '') || 'Unnamed device'
      candidates.set(deviceId, name)
      if (candidates.size === 32) break
    }
    scan.candidates = candidates
    try {
      scan.frame.send('desktop:nearby-bluetooth:devices', scan.id, [...candidates].map(([id, name]) => ({ id, name })))
    } catch {
      finish()
    }
  })
  contents.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => {
    if (isMainFrame && !isSameDocument) finish()
  })
  contents.on('render-process-gone', () => finish())
  contents.once('destroyed', () => finish())

  return {
    arm(id, frame) {
      if (scan) return false
      scan = { id, frame, timeout: setTimeout(finish, 45_000) }
      return true
    },
    choose(id, frame, deviceId) {
      if (scan?.id !== id || scan.frame !== frame || typeof deviceId !== 'string') return false
      if (deviceId && !scan.candidates?.has(deviceId)) return false
      finish(deviceId)
      return true
    },
    stop: () => finish(),
  }
}
