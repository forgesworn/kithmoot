/** Loaded into a disposable forwarder process before anything else. On
 * SIGUSR2, consent to send runs out on each of its connections, just as
 * werift 0.24.4 does it after 30 seconds without a timely reply. Werift goes
 * on answering the browser's own checks, so the browser stays connected. */
import { Connection } from 'werift'

const seen = new Set(), { canSendApplicationData } = Connection.prototype
Connection.prototype.canSendApplicationData = function () { seen.add(this); return canSendApplicationData.call(this) }
process.on('SIGUSR2', () => {
  for (const connection of seen) if (!['closed', 'failed'].includes(connection.state)) {
    connection.stopConsentLifecycle()
    connection.consentFresh = false
    connection.setState('failed')
  }
})
